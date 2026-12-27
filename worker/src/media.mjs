import { rm, writeFile } from "node:fs/promises";
import { config } from "./config.mjs";
import { STYLE_LOOKS } from "./script.mjs";
import { run } from "./ffmpeg.mjs";
import { shapeFor } from "./ratio.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Backoff with jitter: with up to 20 renders in parallel, identical fixed
// waits would make every job retry in the same second (thundering herd)
// and trip the provider limit again. Randomising 0.5x-1.5x spreads them.
const backoff = (baseMs, attempt) => sleep(baseMs * attempt * (0.5 + Math.random()));

// Providers that are busy sometimes say exactly how long to wait
// (Retry-After: seconds or an HTTP date). Honour it (capped, plus jitter)
// instead of guessing: guessing shorter just earns another 429, and with
// many parallel renders those extra 429s are the retry storm.
function retryAfterMs(res) {
  const h = res?.headers?.get?.("retry-after");
  if (!h) return 0;
  const secs = Number(h);
  const ms = Number.isFinite(secs) ? secs * 1000 : Date.parse(h) - Date.now();
  return Number.isFinite(ms) && ms > 0 ? Math.min(ms, 20000) : 0;
}
const waitBeforeRetry = async (res, baseMs, attempt) => {
  const ra = retryAfterMs(res);
  if (ra) await sleep(ra + Math.random() * 1000);
  else await backoff(baseMs, attempt);
};

// Circuit breaker, per provider, per engine process. After a few
// consecutive busy/limit answers the provider is skipped for a jittered
// cooldown and the fallback chain takes over immediately, so the remaining
// scenes of this video do not each pay a slow 429 first. (Cross-job
// protection is the quota reservation below; each GitHub job is its own
// process, so this breaker alone cannot see other jobs.)
const breakers = new Map();
export function breakerOpen(name) {
  const b = breakers.get(name);
  return Boolean(b && b.openUntil > Date.now());
}
export function breakerSuccess(name) { breakers.delete(name); }
export function breakerFailure(name, e) {
  if (!(e?.status === 429 || e?.status >= 500 || /limit|neurons|daily|quota/i.test(String(e?.message)))) return;
  const b = breakers.get(name) ?? { fails: 0, openUntil: 0 };
  b.fails += 1;
  if (b.fails >= Math.max(1, config.breakerThreshold)) {
    b.openUntil = Date.now() + config.breakerCooldownSec * 1000 * (0.5 + Math.random());
    console.warn(`Provider ${name} circuit open for ~${config.breakerCooldownSec}s after ${b.fails} busy/limit answers; using fallback`);
  }
  breakers.set(name, b);
}

// Daily free-quota reservation (migration 026): before spending free
// Cloudflare neurons or a free Gemini voice call, atomically reserve it in
// the database, shared across ALL parallel jobs. When the day's free pool
// is reserved out, the caller skips straight to the paid/next provider
// instead of 100 jobs discovering the limit through 429s. Fail-soft by
// design: no database handle (tests/showcase), reservation switched off,
// or migration 026 not applied yet all mean "behave exactly as before".
let quotaDb = null;
let quotaUnavailable = false;
export function setQuotaDb(db) { quotaDb = db; }
export async function reserveQuota(kind, amount, limit) {
  if (!config.quotaReservation || !quotaDb || quotaUnavailable || !(limit > 0)) return true;
  try {
    const { data, error } = await quotaDb.rpc("reserve_provider_quota",
      { p_kind: kind, p_amount: amount, p_limit: limit });
    if (error) throw error;
    return data !== false; // true = reserved, false = day's free pool is full
  } catch (e) {
    quotaUnavailable = true; // e.g. migration 026 not applied: stop asking
    console.warn(`quota reservation unavailable, continuing without it (${String(e?.message ?? e).slice(0, 120)})`);
    return true;
  }
}
const quotaFull = (what) => Object.assign(
  new Error(`Today's free ${what} quota is fully reserved; using the next provider`), { status: 429 });

// A hung request must never stall a video: every call has a deadline, and a
// timeout is marked 503 so image/voice fallbacks hand over to the next provider.
async function timedFetch(url, opts, timeoutMs, name) {
  try {
    return await fetch(url, { ...opts, signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    if (e?.name === "TimeoutError" || e?.name === "AbortError") {
      const err = new Error(`${name} timed out after ${Math.round(timeoutMs / 1000)}s`);
      err.status = 503;
      throw err;
    }
    // A plain network failure (DNS, reset, "fetch failed") is just as
    // transient as a timeout: mark it 503 so retries and the provider
    // fallback chain treat it that way instead of failing the video.
    const err = new Error(`${name} network error: ${String(e?.cause?.code ?? e?.message ?? e).slice(0, 120)}`);
    err.status = 503;
    throw err;
  }
}
// POST with retries: busy (429) or a short hiccup (5xx) waits and tries again
async function post(url, headers, body, name, tries = 4, timeoutMs = 90000) {
  for (let attempt = 1; ; attempt++) {
    const res = await timedFetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) }, timeoutMs, name);
    if (res.ok) return res.json();
    const text = (await res.text()).slice(0, 400);
    if ((res.status === 429 || res.status >= 500) && attempt < tries) {
      await waitBeforeRetry(res, res.status === 429 ? 3000 : 1500, attempt);
      continue;
    }
    const err = new Error(`${name} error ${res.status}: ${text}`);
    err.status = res.status;
    throw err;
  }
}

async function download(url, file) {
  const res = await timedFetch(url, {}, 30000, "Download");
  if (!res.ok) throw new Error(`Download failed ${res.status}`);
  await writeFile(file, Buffer.from(await res.arrayBuffer()));
}

// Runs tasks a few at a time (services limit how many requests run at once)
export async function inBatches(items, size, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i], i);
      }
    }),
  );
  return out;
}

// ======================= IMAGES =======================
// Providers are tried in IMAGE_PROVIDER_ORDER (default "cloudflare,deepinfra");
// fal is appended as a last fallback only when FAL_KEY is set. A provider that
// is missing its key, out of daily allowance, busy (429) or failing (5xx)
// hands over to the next one.
export function providerOrder() {
  const known = ["cloudflare", "deepinfra", "fal"];
  const order = String(config.imageProviderOrder).split(",").map((x) => x.trim().toLowerCase())
    .filter((x, i, a) => known.includes(x) && a.indexOf(x) === i);
  const list = order.length ? order : ["cloudflare", "deepinfra"];
  if (config.falKey && !list.includes("fal")) list.push("fal");
  return list;
}
const providerReady = (name) =>
  name === "cloudflare" ? Boolean(config.cfAccountId && config.cfApiToken)
  : name === "deepinfra" ? Boolean(config.deepinfraKey)
  : Boolean(config.falKey);
const fallbackable = (e) =>
  e?.status === 429 || e?.status >= 500 ||
  /limit|neurons|daily|not set up|missing|returned no (image|audio)|network error|timed out/i.test(String(e?.message));

// Try each provider in order; exported so the fallback order can be tested
// with fake providers (see test-image-fallback.mjs).
export async function tryProviders(order, make, ready = providerReady) {
  const errors = [];
  for (const name of order) {
    if (!ready(name)) { errors.push(`${name}: no key set`); continue; }
    if (breakerOpen(name)) { errors.push(`${name}: circuit open (busy/limit cooldown)`); continue; }
    try {
      // Reserve free neurons before spending them (schnell ~58/image,
      // klein ~160). Full = skip Cloudflare instantly; DeepInfra/fal next.
      if (name === "cloudflare" &&
          !(await reserveQuota("cf_neurons", config.cfImageModel.includes("flux-2") ? 160 : 58, config.cfNeuronDailyLimit))) {
        throw quotaFull("image");
      }
      const cost = await make(name);
      breakerSuccess(name);
      return { cost, provider: name };
    } catch (e) {
      breakerFailure(name, e);
      if (!fallbackable(e)) throw e;
      errors.push(`${name}: ${String(e.message).slice(0, 160)}`);
      console.warn(`Image provider ${name} unavailable, trying next (${String(e.message).slice(0, 100)})`);
    }
  }
  throw new Error(`All image providers failed. ${errors.join(" | ")}`.slice(0, 500));
}

// Returns { cost, provider } for the image (cost in dollars at paid prices).
const PERSON_WORDS = /\b(main character|man|woman|boy|girl|person|people|he|she|his|her|him|keeper|farmer|king|queen|prince|princess|child|children|mother|father|old man|old woman|young|villager|traveler|traveller|soldier|teacher|doctor|fisherman|shepherd|merchant|girl|baby|family|friend|brother|sister|husband|wife|prophet|messenger|warrior|hunter|baker|driver|worker|student|grandmother|grandfather)\b/i;
// An image prompt that is not English (narration leaked into it) draws
// gibberish. Strip non-Latin runs; if nothing usable is left, fall back to
// a plain storytelling scene instead of feeding Hindi/Urdu to the model.
export function cleanImagePrompt(prompt) {
  const cleaned = String(prompt ?? "")
    .replace(/[\u0900-\u097F\u0600-\u06FF\u0750-\u077F]+/g, " ")
    .replace(/\s+/g, " ").trim();
  return cleaned.split(" ").filter(Boolean).length >= 5
    ? cleaned
    : "an emotional storytelling moment in a detailed setting, expressive light";
}
// Safety retry keeps the SAME scene (place, subject, mood) with the
// frightening words taken out, instead of a generic empty shot that does
// not match the narration at all.
export function softenImagePrompt(prompt) {
  return cleanImagePrompt(prompt)
    .replace(/\b(blood|bloody|gore|corpse|dead body|killing|killed|murder|weapon|gun|knife|sword|attack|attacking|horror|terrifying|demon|monster|ghost|grave|tomb|fire burning|burning alive|war|battle|fight|fighting|wound|injured|pain|screaming)\b/gi, " ")
    .replace(/\s+/g, " ").trim() + ", calm and safe mood, soft light";
}
export async function makeImage({ prompt, character, style, seed, file, index, shape }) {
  const sh = shape ?? shapeFor();
  if (config.mock) return { cost: await mockImage(file, index, sh), provider: "mock" };
  const look = STYLE_LOOKS[style] ?? STYLE_LOOKS.cinematic;
  const scene = cleanImagePrompt(prompt);
  // The character look used to be glued onto EVERY scene, so the main
  // character appeared even in empty places/object shots and the picture
  // stopped matching the narration. Add it only when the scene actually
  // has the character (or another person) in it.
  const withCharacter = character && PERSON_WORDS.test(scene)
    ? `the main character (${character}), same face, same outfit in every scene`
    : "";
  const full = [scene, withCharacter, look,
    `single clear scene, exactly the described subject and action, no extra people, anatomically correct faces and hands, ${sh.composition} with the subject in the centre, no text, no letters, no signs, no watermark`].filter(Boolean).join(". ");
  // A different seed per scene: one shared seed made every picture come out
  // with near-identical composition, so scenes looked wrong/repeated.
  const sceneSeed = (Number(seed) || 0) + (Number(index) || 0) * 7919;
  const make = (pr) => tryProviders(providerOrder(), (name) =>
    name === "deepinfra" ? deepinfraImage(pr, sceneSeed, file, sh)
    : name === "fal" ? falImage(pr, sceneSeed, file, sh)
    : cloudflareImage(pr, sceneSeed, file, sh));
  try {
    return await make(full);
  } catch (e) {
    // A scene blocked by the safety filter is replaced by a calm, atmospheric shot in the same style,
    // so one scary or dramatic line never stops the whole video.
    if (/NSFW|safety|8007/i.test(String(e.message))) {
      return make(`${softenImagePrompt(prompt)}. ${look}. ${sh.composition}, no text, no letters, no watermark`);
    }
    // Quota/daily-limit failures will not heal in seconds; anything else
    // (a prompt the provider chokes on, a one-off 400) gets one more pass
    // through the whole chain with a short, simple version of the scene.
    if (/free image limit|daily|neurons|quota/i.test(String(e.message))) throw e;
    console.warn(`image retry with a simpler prompt (${String(e.message).slice(0, 100)})`);
    await sleep(1500 + Math.random() * 1500);
    const simple = `${cleanImagePrompt(prompt).slice(0, 220).replace(/\s+\S*$/, "")}. ${look}. ${sh.composition}, no text, no watermark`;
    return make(simple);
  }
}

// DeepInfra FLUX.1 schnell, native inference route (exact width/height/seed).
// Response parsing is defensive: the native route returns images[0] as a data
// URI; the OpenAI-compatible route returns data[0].b64_json. Both are handled.
export function parseDeepInfraImage(data) {
  const img = data?.images?.[0] ?? data?.data?.[0]?.b64_json ?? data?.image;
  if (typeof img !== "string" || !img) return null;
  const b64 = img.startsWith("data:") ? img.split(",")[1] : img;
  return b64 ? Buffer.from(b64, "base64") : null;
}
async function deepinfraImage(prompt, seed, file, shape) {
  if (!config.deepinfraKey) throw new Error("DeepInfra is not set up (DEEPINFRA_API_KEY missing)");
  const steps = 4;
  const data = await post(
    `https://api.deepinfra.com/v1/inference/${config.deepinfraImageModel}`,
    { Authorization: `Bearer ${config.deepinfraKey}` },
    { prompt: prompt.slice(0, 2000), width: shape.imageWidth, height: shape.imageHeight,
      num_inference_steps: steps, num_images: 1, seed },
    "DeepInfra image", 2, 60000);
  const buf = parseDeepInfraImage(data);
  if (!buf?.length) throw new Error("DeepInfra image service returned no image");
  await writeFile(file, buf);
  // Published price: $0.0005 x (width/1024) x (height/1024) x steps.
  return config.deepinfraImagePrice > 0 ? config.deepinfraImagePrice
    : 0.0005 * (shape.imageWidth / 1024) * (shape.imageHeight / 1024) * steps;
}

// Cloudflare Workers AI. Default FLUX.1 schnell (~57.6 neurons/image, so the
// free 10,000 neurons/day cover ~173 images); FLUX.2 [klein] 4B (~160
// neurons, ~62 images/day) is sharper and follows prompts better, so it is
// the automatic fallback when schnell fails, and CLOUDFLARE_IMAGE_MODEL can
// put klein first again. Both draw natively in the chosen shape (768x1344
// for 9:16, 1344x768 for 16:9, 1024x1024 for 1:1, 896x1120 for 4:5).
// A daily-neuron-limit error is NOT retried on the other model: both spend
// from the same free pool, so it hands over to the next provider instead.
const SCHNELL = "@cf/black-forest-labs/flux-1-schnell";
const KLEIN = "@cf/black-forest-labs/flux-2-klein-4b";
async function cloudflareImage(prompt, _seed, file, shape) {
  const primary = config.cfImageModel;
  const models = [primary, primary.includes("flux-2") ? SCHNELL : KLEIN];
  const url = (m) => `https://api.cloudflare.com/client/v4/accounts/${config.cfAccountId}/ai/run/${m}`;
  const auth = { Authorization: `Bearer ${config.cfApiToken}` };
  const limitHit = (e) => /4006|neurons|daily|limit/i.test(String(e.message));
  let b64, used, lastErr;
  for (const model of models) {
    try {
      if (model.includes("flux-2")) {
        const form = new FormData();
        form.append("prompt", prompt.slice(0, 2000));
        form.append("width", String(shape.imageWidth));
        form.append("height", String(shape.imageHeight));
        b64 = (await postForm(url(model), auth, form, "Cloudflare image", 2, 60000))?.result?.image;
      } else {
        const data = await post(url(model), auth, { prompt: prompt.slice(0, 2000), steps: 4, width: shape.imageWidth, height: shape.imageHeight }, "Cloudflare image", 2, 60000);
        b64 = data?.result?.image;
      }
    } catch (e) {
      if (limitHit(e)) throw new Error("Today's free image limit is used up. Please try again tomorrow.");
      if (/NSFW|8007/i.test(String(e.message))) throw e; // safety replace happens in makeImage
      lastErr = e;
      console.warn(`${model} failed (${String(e.message).slice(0, 120)}), trying ${models[1] === model ? "next provider" : models[1]}`);
      continue;
    }
    if (b64) { used = model; break; }
  }
  if (!b64) throw lastErr ?? new Error("Image service returned no image");
  await writeFile(file, Buffer.from(b64, "base64"));
  // Cost of the model that actually drew it. klein 4B: 6 output tiles x
  // $0.000287; schnell: 57.6 neurons.
  return used.includes("flux-2") ? 6 * 0.000287 : (57.6 / 1000) * config.cfPricePer1kNeurons;
}

// Same retries as post(), for models that take a multipart form
async function postForm(url, headers, form, name, tries = 4, timeoutMs = 60000) {
  for (let attempt = 1; ; attempt++) {
    const res = await timedFetch(url, { method: "POST", headers, body: form }, timeoutMs, name);
    if (res.ok) return res.json();
    const text = (await res.text()).slice(0, 400);
    if ((res.status === 429 || res.status >= 500) && attempt < tries) {
      await waitBeforeRetry(res, res.status === 429 ? 3000 : 1500, attempt);
      continue;
    }
    const err = new Error(`${name} error ${res.status}: ${text}`);
    err.status = res.status;
    throw err;
  }
}

async function falImage(prompt, seed, file, shape) {
  const result = await post(`https://fal.run/${config.falImageModel}`, { Authorization: `Key ${config.falKey}` }, {
    prompt, image_size: { width: shape.imageWidth, height: shape.imageHeight }, num_inference_steps: 4, num_images: 1, seed, enable_safety_checker: true,
  }, "fal image", 2, 60000);
  const url = result.images?.[0]?.url;
  if (!url) throw new Error("Image model returned no image");
  if (result.has_nsfw_concepts?.[0]) throw new Error("NSFW: image blocked by the safety filter");
  await download(url, file);
  return config.falImagePrice;
}

// ======================= VOICE =======================
// Voice names users pick on the website, and the matching voice at each provider.
const GEMINI_VOICES = {
  George: "Charon", Brian: "Algenib", Aria: "Kore", Sarah: "Achernar", Roger: "Puck", Laura: "Laomedeia",
  // more narrators: same names as the voices themselves
  Orus: "Orus", Fenrir: "Fenrir", Zephyr: "Zephyr", Leda: "Leda", Aoede: "Aoede", Enceladus: "Enceladus",
  Gacrux: "Gacrux", Sulafat: "Sulafat", Sadaltager: "Sadaltager", Achird: "Achird", Vindemiatrix: "Vindemiatrix", Alnilam: "Alnilam",
};
export const VOICES = Object.keys(GEMINI_VOICES);

// Voice ids: old plain names ("George") and "gemini:Charon" use Gemini;
// "azure:en-US-AndrewMultilingualNeural" uses Azure AI Speech. Anything
// unknown falls back to the default Gemini voice, so old videos still work.
export function parseVoiceId(voice) {
  const v = String(voice ?? "").trim();
  if (v.startsWith("azure:") && /^[A-Za-z]{2,3}-[A-Za-z]{2,4}-[A-Za-z0-9]+$/.test(v.slice(6))) {
    return { provider: "azure", id: v.slice(6) };
  }
  if (v.startsWith("gemini:") && /^[A-Za-z]+$/.test(v.slice(7))) {
    return { provider: "gemini", id: v.slice(7), legacy: null };
  }
  if (VOICES.includes(v)) return { provider: "gemini", id: GEMINI_VOICES[v], legacy: v };
  return { provider: "gemini", id: GEMINI_VOICES[config.ttsVoice] ?? "Charon", legacy: config.ttsVoice };
}

// Azure stand-ins for the Gemini narrator names, used when Azure is the
// fallback (or TTS_PROVIDER=azure) and the user picked a Gemini voice.
// Multilingual voices also read other languages, so this fallback is not
// limited to English/Spanish like Aura-2. AZURE_FALLBACK_VOICE overrides.
const AZURE_VOICES = {
  George: "en-US-AndrewMultilingualNeural", Brian: "en-US-BrianMultilingualNeural",
  Aria: "en-US-AriaNeural", Sarah: "en-US-JennyNeural",
  Roger: "en-US-GuyNeural", Laura: "en-US-EmmaMultilingualNeural",
};
const AZURE_MALE = new Set(["George", "Brian", "Roger", "Orus", "Fenrir", "Enceladus", "Sadaltager", "Achird", "Alnilam"]);
// Native Azure voices per narration language. An en-US voice reading Hindi
// or Arabic script mispronounces it badly; a native voice does not. Urdu
// narration is voiced from its Devanagari "speech" copy, so it takes the
// Hindi voice. AZURE_FALLBACK_VOICE still overrides everything.
const AZURE_NATIVE = {
  hi: { male: "hi-IN-MadhurNeural", female: "hi-IN-SwaraNeural" },
  ur: { male: "hi-IN-MadhurNeural", female: "hi-IN-SwaraNeural" },
  ar: { male: "ar-EG-ShakirNeural", female: "ar-EG-SalmaNeural" },
  es: { male: "es-ES-AlvaroNeural", female: "es-ES-ElviraNeural" },
  fr: { male: "fr-FR-HenriNeural", female: "fr-FR-DeniseNeural" },
  de: { male: "de-DE-ConradNeural", female: "de-DE-KatjaNeural" },
  pt: { male: "pt-BR-AntonioNeural", female: "pt-BR-FranciscaNeural" },
  it: { male: "it-IT-DiegoNeural", female: "it-IT-ElsaNeural" },
  tr: { male: "tr-TR-AhmetNeural", female: "tr-TR-EmelNeural" },
  id: { male: "id-ID-ArdiNeural", female: "id-ID-GadisNeural" },
};
export function azureFallbackVoiceId(legacy, language = "en") {
  if (config.azureFallbackVoice) return config.azureFallbackVoice;
  const native = AZURE_NATIVE[String(language).slice(0, 2)];
  if (native) return AZURE_MALE.has(legacy) ? native.male : native.female;
  return AZURE_VOICES[legacy] ?? (AURA_ES_MALE.has(legacy)
    ? "en-US-AndrewMultilingualNeural" : "en-US-EmmaMultilingualNeural");
}

// Returns { cost, provider, chars, calls } for the voiceover (cost in
// dollars at paid prices; chars/calls are the real usage, for the admin
// cost view). Fallback chain, so one provider failing never kills the
// video: configured provider (fal/Aura/Azure) -> chosen voice's provider
// (Azure/Gemini) -> Gemini (free quota reserved first) -> Azure (only
// when AZURE_SPEECH_KEY/REGION are set; skipped silently without them,
// so the adapter is ready the day Ahmed adds a key) -> Aura-2
// (English/Spanish) -> clear error. Every step retries busy (429/5xx)
// answers with jittered, Retry-After-aware backoff, and the circuit
// breaker stops repeat calls to a provider that is already known busy.
export async function makeVoice({ text, file, voice, language = "en", options = {} }) {
  const chars = String(text).length;
  if (config.mock) return { cost: await mockVoice(text, file), provider: "mock", chars, calls: 1 };
  const chosen = parseVoiceId(voice);
  const legacy = chosen.legacy ?? "George"; // for Aura speaker matching
  const lang = String(language).slice(0, 2);
  const errors = [];
  const attempt = async (provider, calls, fn) => {
    if (breakerOpen(provider)) {
      errors.push(`${provider}: circuit open (busy/limit cooldown)`);
      return null;
    }
    try {
      const cost = await fn();
      breakerSuccess(provider);
      return { cost, provider, chars, calls };
    } catch (e) {
      breakerFailure(provider, e);
      errors.push(`${provider}: ${e.message}`);
      console.warn(`${provider} voice unavailable, trying next (${String(e.message).slice(0, 120)})`);
      return null;
    }
  };
  let r = null;
  // Aura-2 only speaks English/Spanish and the fal voice is English-first:
  // sending Hindi/Urdu/Arabic text to them produced garbled narration, so
  // for other languages they are skipped and Gemini (multilingual) leads.
  if (config.ttsProvider === "fal" && chosen.provider !== "azure" && lang === "en") {
    r = await attempt("fal", 1, () => falVoice(text, file, legacy));
  } else if (config.ttsProvider === "aura" && chosen.provider !== "azure" && (lang === "en" || lang === "es")) {
    r = await attempt("aura", splitText(text, 1800).length, () => auraVoice(text, file, legacy, lang));
  } else if (config.ttsProvider === "azure" && chosen.provider !== "azure" &&
             config.azureSpeechKey && config.azureSpeechRegion) {
    r = await attempt("azure", splitText(text, 1200).length,
      () => azureVoice(text, file, azureFallbackVoiceId(legacy, lang), options));
  }
  if (!r && chosen.provider === "azure") {
    // A picked non-multilingual voice from another language (e.g. en-US
    // Aria for a Hindi video) cannot read the script: swap in the native
    // voice for the narration language, keeping the gender. Multilingual
    // voices are left as picked.
    const voiceLang = chosen.id.slice(0, 2).toLowerCase();
    const spokenLang = lang === "ur" ? "hi" : lang;
    const id = /multilingual/i.test(chosen.id) || voiceLang === spokenLang
      ? chosen.id : azureFallbackVoiceId(legacy, lang);
    r = await attempt("azure", splitText(text, 1200).length, () => azureVoice(text, file, id, options));
  }
  if (!r && config.geminiKey) {
    // Reserve one of the day's free Gemini voice calls first; when they
    // are all reserved, go straight to Azure/Aura instead of a 429.
    r = await attempt("gemini", 1, async () => {
      if (!(await reserveQuota("gemini_voice", 1, config.geminiVoiceDailyLimit))) throw quotaFull("voice");
      return geminiVoice(text, file, chosen.provider === "gemini" ? chosen.id : GEMINI_VOICES[legacy], true, lang);
    });
  }
  if (!r && chosen.provider !== "azure" && config.ttsProvider !== "azure" &&
      config.azureSpeechKey && config.azureSpeechRegion) {
    r = await attempt("azure", splitText(text, 1200).length,
      () => azureVoice(text, file, azureFallbackVoiceId(legacy, lang), options));
  }
  if (!r && (lang === "en" || lang === "es") && config.cfAccountId && config.cfApiToken) {
    r = await attempt("aura", splitText(text, 1800).length, () => auraVoice(text, file, legacy, lang));
  }
  if (!r) throw new Error(`Voice service unavailable. ${errors.join(" | ")}`.slice(0, 500));
  return r;
}

// Split long narration into provider-sized parts on sentence boundaries.
export function splitText(text, maxChars) {
  const parts = [];
  let cur = "";
  for (const sentence of String(text).split(/(?<=[.!?।۔])\s+|\n+/).filter(Boolean)) {
    if (sentence.length > maxChars) {
      if (cur) { parts.push(cur); cur = ""; }
      for (let i = 0; i < sentence.length; i += maxChars) parts.push(sentence.slice(i, i + maxChars));
    } else if (cur && (cur + " " + sentence).length > maxChars) {
      parts.push(cur); cur = sentence;
    } else {
      cur = cur ? `${cur} ${sentence}` : sentence;
    }
  }
  if (cur) parts.push(cur);
  return parts.length ? parts : [String(text)];
}

// Join mp3 parts into one file with ffmpeg (used by Azure and Aura-2).
async function joinAudio(files, file) {
  if (files.length === 1) {
    await run("ffmpeg", ["-y", "-i", files[0], "-c:a", "copy", file]); // already mp3: no re-encode
    return;
  }
  const list = `${file}.txt`;
  await writeFile(list, files.map((f) => `file '${f}'`).join("\n"));
  await run("ffmpeg", ["-y", "-f", "concat", "-safe", "0", "-i", list, "-c:a", "libmp3lame", "-b:a", "160k", file]);
  await rm(list, { force: true });
}

const xmlEsc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
  .replace(/"/g, "&quot;").replace(/'/g, "&apos;");
// SSML styles some Azure voices support; unsupported style = Azure ignores or errors,
// so only send one when the catalog/options explicitly ask for it.
const AZURE_STYLES = new Set(["narration-professional", "cheerful", "sad", "whispering", "excited",
  "friendly", "hopeful", "calm", "serious", "gentle", "newscast", "documentary-narration"]);
const prosodyValue = (v) => (/^[+-]?\d{1,2}%$/.test(String(v ?? "")) ? String(v) : null);

// Azure AI Speech, REST + SSML, mp3 out. Keys come only from the environment.
async function azureVoice(text, file, voiceId, options = {}) {
  if (!config.azureSpeechKey || !config.azureSpeechRegion) {
    throw new Error("Azure voice is not set up (AZURE_SPEECH_KEY / AZURE_SPEECH_REGION missing)");
  }
  const locale = voiceId.split("-").slice(0, 2).join("-");
  const style = AZURE_STYLES.has(options.voiceStyle) ? options.voiceStyle : null;
  const rate = prosodyValue(options.voiceRate);
  const pitch = prosodyValue(options.voicePitch);
  const url = `https://${config.azureSpeechRegion}.tts.speech.microsoft.com/cognitiveservices/v1`;
  const parts = splitText(text, 1200);
  const files = new Array(parts.length);
  try {
    await inBatches(parts, 3, async (part, i) => {
      let inner = xmlEsc(part);
      if (rate || pitch) inner = `<prosody${rate ? ` rate="${rate}"` : ""}${pitch ? ` pitch="${pitch}"` : ""}>${inner}</prosody>`;
      if (style) inner = `<mstts:express-as style="${style}">${inner}</mstts:express-as>`;
      const ssml = `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xmlns:mstts="https://www.w3.org/2001/mstts" xml:lang="${locale}"><voice name="${voiceId}">${inner}</voice></speak>`;
      let audio;
      for (let attempt = 1; ; attempt++) {
        const res = await timedFetch(url, {
          method: "POST",
          headers: {
            "Ocp-Apim-Subscription-Key": config.azureSpeechKey,
            "Content-Type": "application/ssml+xml",
            "X-Microsoft-OutputFormat": "audio-24khz-48kbitrate-mono-mp3",
            "User-Agent": "Storyvo",
          },
          body: ssml,
        }, 60000, "Azure voice");
        if (res.ok) { audio = Buffer.from(await res.arrayBuffer()); break; }
        const msg = (await res.text()).slice(0, 300);
        if ((res.status === 429 || res.status >= 500) && attempt < 3) { await waitBeforeRetry(res, 2000, attempt); continue; }
        const err = new Error(`Azure voice error ${res.status}: ${msg}`);
        err.status = res.status;
        throw err;
      }
      if (!audio?.length) throw new Error("Azure voice returned no audio");
      const f = `${file}.azure${i}.mp3`;
      await writeFile(f, audio);
      files[i] = f;
    });
    await joinAudio(files, file);
  } finally {
    await Promise.all(files.filter(Boolean).map((f) => rm(f, { force: true })));
  }
  return (text.length / 1e6) * config.azurePricePer1M;
}

// Backup narrators, matched to each Gemini voice's gender and feel.
const AURA_EN = {
  George: "zeus", Brian: "orion", Aria: "athena", Sarah: "thalia", Roger: "apollo", Laura: "luna",
  Orus: "arcas", Fenrir: "mars", Zephyr: "andromeda", Leda: "aurora", Aoede: "callista", Enceladus: "hyperion",
  Gacrux: "hera", Sulafat: "iris", Sadaltager: "jupiter", Achird: "orpheus", Vindemiatrix: "minerva", Alnilam: "saturn",
};
const AURA_ES_MALE = new Set(["George", "Brian", "Roger", "Orus", "Fenrir", "Enceladus", "Sadaltager", "Achird", "Alnilam"]);

async function auraVoice(text, file, voice, lang) {
  const model = lang === "es" ? "@cf/deepgram/aura-2-es" : "@cf/deepgram/aura-2-en";
  const speaker = lang === "es" ? (AURA_ES_MALE.has(voice) ? "javier" : "celeste") : (AURA_EN[voice] ?? "zeus");
  const url = `https://api.cloudflare.com/client/v4/accounts/${config.cfAccountId}/ai/run/${model}`;
  // Aura reads up to ~2,000 characters at a time, so long scripts are voiced in parts and joined.
  const parts = splitText(text, 1800);
  const files = new Array(parts.length);
  await inBatches(parts, 3, async (part, i) => {
    let audio;
    for (let attempt = 1; ; attempt++) {
      const res = await timedFetch(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${config.cfApiToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ text: part, speaker, encoding: "mp3" }),
      }, 60000, "Backup voice");
      if (res.ok) {
        const type = res.headers.get("content-type") ?? "";
        if (type.includes("json")) {
          const j = await res.json();
          const b64 = j?.result?.audio ?? j?.audio;
          if (!b64) throw new Error("Backup voice returned no audio");
          audio = Buffer.from(b64, "base64");
        } else audio = Buffer.from(await res.arrayBuffer());
        break;
      }
      const msg = (await res.text()).slice(0, 300);
      if ((res.status === 429 || res.status >= 500) && attempt < 3) { await waitBeforeRetry(res, 2000, attempt); continue; }
      const err = new Error(`Backup voice error ${res.status}: ${msg}`);
      err.status = res.status;
      throw err;
    }
    const f = `${file}.part${i}.mp3`;
    await writeFile(f, audio);
    files[i] = f;
  });
  await joinAudio(files, file);
  await Promise.all(files.map((f) => rm(f, { force: true })));
  return (text.length / 1000) * 0.03; // $0.03 per 1k characters
}

// Gemini TTS (free tier available). Returns raw 24 kHz PCM, which we turn into MP3.
const TTS_LANGUAGE = {
  hi: "Hindi", ur: "Urdu (written here in Devanagari script - pronounce the words as spoken Urdu/Hindustani)",
  ar: "Arabic", es: "Spanish", fr: "French", de: "German", pt: "Portuguese",
  it: "Italian", tr: "Turkish", id: "Indonesian", en: "English",
};
async function geminiVoice(text, file, voice, raw = false, language = "en") {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${config.geminiTtsModel}:generateContent`;
  // Naming the language matters: without it the voice sometimes read Hindi
  // with English pronunciation or translated a line. The instruction itself
  // must never be spoken.
  const instruction = `Read the following ${TTS_LANGUAGE[language] ?? "English"} text aloud exactly as written, in a warm, engaging storyteller voice with natural ${TTS_LANGUAGE[language] ?? "English"} pronunciation and a steady pace. Do not translate it, do not add or skip words, and do not read this instruction:`;
  const data = await post(url, { "x-goog-api-key": config.geminiKey }, {
    contents: [{ parts: [{ text: `${instruction}\n\n${text}` }] }],
    generationConfig: {
      responseModalities: ["AUDIO"],
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: raw ? voice : GEMINI_VOICES[voice] ?? "Charon" } } },
    },
  }, "Gemini voice", 2); // 2 tries only: a used-up free quota must hand over to Azure/Aura fast, not retry-storm
  let part = data.candidates?.[0]?.content?.parts?.find((p) => p.inlineData);
  let usageData = data;
  if (!part) {
    await sleep(2000 + Math.random() * 2000);
    const again = await post(url, { "x-goog-api-key": config.geminiKey }, {
      contents: [{ parts: [{ text: `${instruction}\n\n${text}` }] }],
      generationConfig: {
        responseModalities: ["AUDIO"],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: raw ? voice : GEMINI_VOICES[voice] ?? "Charon" } } },
      },
    }, "Gemini voice", 1);
    part = again.candidates?.[0]?.content?.parts?.find((p) => p.inlineData);
    usageData = again;
  }
  if (!part) throw new Error("Voice service returned no audio");
  const rate = Number(/rate=(\d+)/.exec(part.inlineData.mimeType ?? "")?.[1] ?? 24000);
  const pcm = `${file}.pcm`;
  await writeFile(pcm, Buffer.from(part.inlineData.data, "base64"));
  await run("ffmpeg", ["-y", "-f", "s16le", "-ar", String(rate), "-ac", "1", "-i", pcm, "-c:a", "libmp3lame", "-b:a", "160k", file]);
  await rm(pcm, { force: true });
  const u = usageData.usageMetadata ?? {};
  return ((u.promptTokenCount ?? 0) * config.geminiTtsInPerM + (u.candidatesTokenCount ?? 0) * config.geminiTtsOutPerM) / 1e6;
}

async function falVoice(text, file, voice) {
  const result = await post(`https://fal.run/${config.falTtsModel}`, { Authorization: `Key ${config.falKey}` }, { text, voice }, "fal voice");
  const url = result.audio?.url ?? result.audio_url?.url ?? result.url;
  if (!url) throw new Error("Voice model returned no audio");
  await download(url, file);
  return (text.length / 1000) * config.falTtsPricePer1k;
}

// ---------- Test stand-ins (MOCK_APIS=1): no API calls, no cost ----------
const COLORS = ["0x1d3557", "0x6a040f", "0x2d6a4f", "0x3c096c", "0x7f5539", "0x023e8a"];

async function mockImage(file, index, shape) {
  // MOCK_PHOTOS=<folder of pictures>: use real photos so speed tests are realistic
  if (process.env.MOCK_PHOTOS) {
    const { readdirSync } = await import("node:fs");
    const pics = readdirSync(process.env.MOCK_PHOTOS).filter((f) => /\.(webp|png|jpe?g)$/i.test(f)).sort();
    if (pics.length) {
      await run("ffmpeg", ["-y", "-i", `${process.env.MOCK_PHOTOS}/${pics[index % pics.length]}`,
        "-vf", `scale=${shape.imageWidth}:${shape.imageHeight}:force_original_aspect_ratio=increase,crop=${shape.imageWidth}:${shape.imageHeight}`,
        "-frames:v", "1", file]);
      return 0;
    }
  }
  const c = COLORS[index % COLORS.length];
  await run("ffmpeg", ["-y", "-f", "lavfi", "-i", `gradients=s=${shape.imageWidth}x${shape.imageHeight}:c0=${c}:c1=0xf4a261:seed=${index + 1}:d=1`,
    "-frames:v", "1", file]);
  return 0;
}

async function mockVoice(text, file) {
  const seconds = Math.max(2, Math.min(400, text.length / 15));
  await run("ffmpeg", ["-y", "-f", "lavfi", "-i", `sine=frequency=${220 + (text.length % 5) * 40}:duration=${seconds.toFixed(2)}`,
    "-af", "volume=0.2", "-c:a", "libmp3lame", "-b:a", "128k", file]);
  return 0;
}
