import { config } from "./config.mjs";
import { shapeFor } from "./ratio.mjs";
import { STYLE_RECIPES } from "./styles-data.mjs";

export const LANGUAGE_NAMES = {
  en: "English", es: "Spanish", fr: "French", de: "German", pt: "Portuguese", it: "Italian",
  ar: "Arabic", tr: "Turkish", id: "Indonesian", ur: "Urdu (in Urdu script)", hi: "Hindi (in Devanagari script)",
};

// How each style should look. Added to every image prompt so all scenes match.
// Must match the style ids in the website (src/lib/catalog.ts).
export const STYLE_LOOKS = {
  cinematic: "cinematic film still, dramatic lighting, shallow depth of field, anamorphic 35mm, rich color grade",
  realistic: "ultra realistic photograph, natural light, sharp detail, DSLR",
  "3d": "3D animated movie still, soft global illumination, expressive characters, high detail render",
  anime: "anime key visual, detailed painted background, vibrant colors, clean line art",
  cartoon: "bold 2D cartoon, thick outlines, flat bright colors, playful",
  "childrens-book": "children's picture book illustration, soft watercolor and gouache, warm and gentle",
  comic: "comic book panel, bold ink lines, halftone shading, dynamic composition",
  horror: "dark horror film still, moody fog, low key lighting, eerie, desaturated",
  noir: "black and white film noir, hard shadows, venetian blind light, 1940s",
  fantasy: "epic fantasy concept art, magical light, painterly, highly detailed",
  "oil-painting": "classical oil painting, visible brush strokes, museum quality, chiaroscuro",
  "pixel-art": "detailed 16-bit pixel art scene, limited palette, retro game",
  sketch: "detailed pencil and ink sketch with light watercolor wash",
  claymation: "claymation stop-motion still, handmade clay characters, miniature set",
  islamic: "beautiful painterly illustration, historical Middle Eastern setting, warm golden light, respectful; people appear only as distant silhouettes or seen from behind, faces never visible; landscapes, mosques, desert, geometric patterns",
  history: "historical documentary illustration, period-accurate clothes and buildings, painterly realism",
  // AI video styles (real moving shots, not stills)
  "ai-cinematic": "cinematic live-action film shot, dramatic lighting, shallow depth of field, rich color grade",
  "ai-anime": "anime film shot, detailed painted background, vibrant colors, clean line art",
  "ai-nature": "nature documentary footage, golden light, sharp detail, slow graceful movement",
  "pov-asmr": "first-person POV close-up, soft natural light, satisfying textures, calm and cosy",
  satisfying: "macro close-up of a satisfying process, bright clean light, smooth continuous motion",
};

// Which styles are made from real AI video clips instead of still images,
// and which have no narrator (the clips' own sound carries the video).
// Must match src/lib/catalog.ts STYLES (mode / voice / credits_per_video).
export const STYLE_MODES = {
  "ai-cinematic": { mode: "ai_video", credits_per_video: 4 },
  "ai-anime": { mode: "ai_video", credits_per_video: 4 },
  "ai-nature": { mode: "ai_video", credits_per_video: 4 },
  "pov-asmr": { mode: "ai_video", credits_per_video: 8, voice: "none" },
  satisfying: { mode: "ai_video", credits_per_video: 8, voice: "none" },
};
export const styleMode = (job) =>
  job?.options?.mode === "ai_video" || STYLE_MODES[job?.style]?.mode === "ai_video" ||
  STYLE_RECIPES[job?.template]?.mode === "ai_video" ? "ai_video" : "image";
export const voiceNone = (job) =>
  job?.options?.voice === "none" || STYLE_MODES[job?.style]?.voice === "none" ||
  STYLE_RECIPES[job?.template]?.voice === "none";

// What each template (niche) asks of the script. Must match template ids in the website.
export const TEMPLATE_HINTS = {
  "scary-stories": "A short horror story told in first person. Build dread, end with a chilling twist in the last line.",
  "motivational-stories": "A true or realistic story of someone who failed, kept going and won. End with one memorable lesson.",
  "history-facts": "A surprising, accurate history story with dates and names. Hook with the most surprising fact.",
  "fun-facts": "A fast list of 4-6 surprising, accurate facts on the topic, each one short and punchy.",
  "bedtime-stories": "A gentle, kind bedtime story for young children with a soft happy ending. No scary parts.",
  "islamic-stories": "A respectful, authentic story from Islamic history or the Quran and Sunnah, with its lesson. Never show the faces of prophets.",
  "bible-stories": "A respectful retelling of a Bible story, faithful to the text, with its lesson.",
  "true-crime": "A real, well documented case told carefully and factually, without graphic detail. Respect victims.",
  mythology: "A myth or legend retold vividly, naming the culture it comes from.",
  "what-if": "A 'what if' scenario explained step by step with real science, from first minutes to years later.",
  "relationship-drama": "A short dramatic story about family, friends or a relationship with a twist. Keep it clean.",
  "success-mindset": "Direct, energetic advice about discipline and habits with one concrete example.",
  philosophy: "One idea from a famous philosopher, explained simply with an everyday example.",
  "animal-facts": "Amazing, accurate facts about one animal, from most surprising to most useful.",
  "space-facts": "Mind-blowing, accurate facts about space and the universe with real numbers.",
  custom: "",
};

export function planScenes(durationSec) {
  const scenes = Math.min(60, Math.max(3, Math.round(durationSec / config.secondsPerScene)));
  const words = Math.round(durationSec * config.wordsPerSecond);
  return { scenes, words, wordsPerScene: Math.max(6, Math.round(words / scenes)) };
}

const SHAPE_WORDS = {
  "9:16": "short vertical videos (TikTok, Reels, Shorts)",
  "16:9": "short landscape videos (YouTube)",
  "1:1": "short square videos (Instagram feed)",
  "4:5": "short portrait videos (Instagram and Facebook feed)",
};

// Every video gets its own storytelling approach (picked from its id), so the same topic never
// gives the same script twice.
const OPENINGS = ["a shocking fact", "a direct question to the viewer", "the middle of the action", "a bold claim that sounds wrong",
  "a tiny detail that turns out to matter", "a countdown or number", "\"you\" placing the viewer inside the moment", "a quiet, eerie scene"];
const ARCS = ["mystery that is solved at the end", "rise and fall", "before and after", "three surprising layers, each bigger",
  "chronological journey", "myth then truth", "problem, struggle, clever solution", "personal story that widens to the big picture"];
function hashString(str) { let h = 2166136261; for (const c of String(str)) h = Math.imul(h ^ c.charCodeAt(0), 16777619); return h >>> 0; }

function buildPrompt(job, plan) {
  const h = hashString(job.id ?? Math.random());
  const opening = OPENINGS[h % OPENINGS.length];
  const arc = ARCS[(h >>> 8) % ARCS.length];
  const lang = LANGUAGE_NAMES[job.language] ?? "English";
  const shapeWords = SHAPE_WORDS[shapeFor(job.options).id];
  const aiVideo = styleMode(job) === "ai_video";
  const noVoice = voiceNone(job);
  return `You write scripts for ${shapeWords}.

Topic from the user: """${job.prompt}"""
Narration language: ${lang}
Visual style: ${job.style}
${(TEMPLATE_HINTS[job.template] || STYLE_RECIPES[job.template]?.scriptHint) ? `Format: ${TEMPLATE_HINTS[job.template] || STYLE_RECIPES[job.template].scriptHint}\n` : ""}${job.options?.cloneStructure ? `Copy this STRUCTURE only (new original content, never the source footage): hook: ${job.options.cloneStructure.hook}; shots: ${(job.options.cloneStructure.shots ?? []).join(", ")}; pacing: ${job.options.cloneStructure.pacing}.\n` : ""}${job.options?.storyText ? `The user pasted their own story; retell it faithfully:\n"""${String(job.options.storyText).slice(0, 3000)}"""\n` : ""}Length: about ${job.duration_sec} seconds of narration, exactly ${plan.scenes} scenes, about ${plan.wordsPerScene} words of narration per scene (${plan.words} words total).

Storytelling for THIS video: open with ${opening}; shape it as ${arc}. Pick fresh, specific details (names, places, numbers) rather than the most common version of this story.

Rules:
- Scene 1 opens with a strong hook in the first sentence.
- "title" is a 3 to 6 word scroll-stopping hook shown big on screen for the first 2 seconds (e.g. "THE SHIP THAT KNEW", "NOBODY SAW THIS COMING"). No hashtags, no emojis, written in the video's language.
- The last scene ends the story with a satisfying payoff. No "like and subscribe".
- Narration is spoken text only: no stage directions, no emojis, no hashtags.
- Facts must be accurate. If the topic is religious, be respectful and accurate, and never depict the face of a prophet.
- "character" describes the main recurring character's look in English (age, clothes, hair, colors) so every image shows the same person. Use "" if there is no recurring character.
- Image prompts must be safe for work: no blood, gore, injuries, corpses, weapons aimed at people, nudity or drugs. Show fear or drama through light, shadows, places and faces instead.
- Each image_prompt is in English, describes ONE clear visual moment for that scene, and mentions the main character by their look when they appear. No text or letters in images.
${aiVideo ? `- This video is made of real AI video shots. Each scene also needs "shot_prompt": an English prompt for ONE short moving shot, written as camera movement, subject, action and lighting (for example "slow push-in, a lighthouse keeper climbs wet stone steps, lantern swinging, storm light through the window"). Repeat the SAME character description word for word in every shot_prompt where the character appears, so they look identical in every shot. End every shot_prompt with "no text, no watermark". Safe for work, no real or famous people.
` : ""}${noVoice ? `- There is NO narrator: the clips' own sound carries the video. "narration" is only a short on-screen label for the scene (a few words), and each shot_prompt must name the satisfying sounds of the shot (for example "soft tapping, gentle rain, knife slicing slowly").
` : ""}
${job.language === "ur" ? `- Also give "speech": the SAME narration word for word, written in Hindi Devanagari script (it is read aloud by a Hindi voice; keep Urdu words as spoken).\n` : ""}
Return JSON only:
{"title": string, "character": string, "scenes": [{"narration": string, ${job.language === "ur" ? '"speech": string, ' : ""}"image_prompt": string${aiVideo ? ', "shot_prompt": string' : ""}}]}`;
}

// Pulls the script out of whatever shape the model answered in ({scenes}, {script:{scenes}}, a bare list...)
export function normalise(raw) {
  if (Array.isArray(raw)) {
    // [ {title, character, scenes:[...]} ] - the whole script wrapped in a list
    const whole = raw.find((x) => x && typeof x === "object" && Array.isArray(x.scenes));
    if (whole) return normalise(whole);
    return { title: "", character: "", scenes: raw };
  }
  if (raw && typeof raw === "object") {
    if (Array.isArray(raw.scenes)) return raw;
    for (const v of Object.values(raw)) {
      if (v && typeof v === "object" && Array.isArray(v.scenes)) return { ...raw, ...v };
      if (Array.isArray(v) && v.some((x) => x && typeof x === "object" && ("narration" in x || "image_prompt" in x))) {
        return { ...raw, scenes: v };
      }
    }
    // Any other list of objects ("beats", "shots", "clips"...): use the longest one.
    const lists = Object.values(raw).filter((v) => Array.isArray(v) && v.some((x) => x && typeof x === "object"));
    if (lists.length) return { ...raw, scenes: lists.sort((a, b) => b.length - a.length)[0] };
  }
  return { scenes: [] };
}

// The model sometimes names fields differently ("voiceover", "visual",
// "label"...). Map them so a good answer is never thrown away.
const pickText = (o, keys) => {
  for (const k of keys) { const v = o?.[k]; if (typeof v === "string" && v.trim()) return v.trim(); }
  return "";
};
export function fixScene(s, noVoice = false) {
  if (!s || typeof s !== "object") return null;
  const shot = pickText(s, ["shot_prompt", "shotPrompt", "shot", "video_prompt", "motion_prompt"]);
  const image = pickText(s, ["image_prompt", "imagePrompt", "image", "visual", "visual_prompt", "prompt", "scene_description", "description", "scene", "action"]) || shot;
  let narration = pickText(s, ["narration", "voiceover", "voice_over", "text", "line", "script", "dialogue", "speech", "beat", "on_screen_text"]);
  if (!narration && noVoice) narration = pickText(s, ["label", "caption", "on_screen_text", "title"]);
  return { ...s, narration, image_prompt: image, ...(shot ? { shot_prompt: shot } : {}) };
}

// Each Gemini model has its own free daily quota: when one is used up (429)
// or busy (5xx), the next model writes the script instead.
const BACKUP_MODELS = ["gemini-3.5-flash", "gemini-2.5-flash-lite", "gemini-2.5-flash"];
export const scriptModels = () => [...new Set([config.geminiModel,
  ...String(process.env.GEMINI_FALLBACK_MODELS ?? "").split(",").map((s) => s.trim()).filter(Boolean), ...BACKUP_MODELS])];

async function askOnce(job, plan) {
  let res;
  let lastErr = "";
  let usedModel = "";
  for (const model of scriptModels()) {
    usedModel = model;
    try {
      res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: "POST",
        signal: AbortSignal.timeout(45000),
        headers: { "Content-Type": "application/json", "x-goog-api-key": config.geminiKey },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: buildPrompt(job, plan) }] }],
          generationConfig: { responseMimeType: "application/json", temperature: 1.0, seed: hashString(job.id ?? Math.random()) % 2 ** 31 },
        }),
      });
    } catch (e) {
      // Timeout / network blip on this model: the next model (and the
      // outer retry in writeScript) still gets its chance.
      res = null;
      lastErr = `${model} network: ${String(e?.cause?.code ?? e?.message ?? e).slice(0, 120)}`;
      console.warn(`script model ${model} unreachable, trying the next one`);
      continue;
    }
    if (res.ok) break;
    lastErr = `${model} ${res.status}: ${(await res.text()).slice(0, 200)}`;
    // Only a bad/revoked key (401/403) stops the chain; a model-specific
    // 400/404 or a busy 429/5xx hands over to the next model.
    if ([401, 403].includes(res.status)) break;
    console.warn(`script model ${model} unavailable (${res.status}), trying the next one`);
  }
  if (!res?.ok) {
    const err = new Error(`Script writer error ${lastErr}`);
    err.retry = !res || res.status === 429 || res.status >= 500;
    throw err;
  }
  const data = await res.json();
  const text = data.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";
  if (!text) {
    // An empty answer with a safety block is a real content refusal; an
    // empty answer without one is usually transient, so retry it.
    const blocked = data.promptFeedback?.blockReason ||
      /SAFETY|PROHIBITED|BLOCKLIST/i.test(String(data.candidates?.[0]?.finishReason ?? ""));
    if (blocked) throw new Error("This topic could not be written (it may break content rules). Try a different idea.");
    throw Object.assign(new Error("Script writer returned an empty answer"), { retry: true });
  }

  let script;
  try {
    script = normalise(JSON.parse(text.replace(/^```(json)?|```$/g, "").trim()));
  } catch {
    throw Object.assign(new Error("Script writer returned an unreadable answer"), { retry: true });
  }
  script.scenes = (script.scenes ?? []).map((s) => fixScene(s, voiceNone(job)))
    .filter((s) => s && (s.narration || voiceNone(job)) && s.image_prompt);
  if (script.scenes.length === 0) {
    console.warn(`script had no usable scenes; answer started: ${text.slice(0, 300).replace(/\s+/g, " ")}`);
    throw Object.assign(new Error("Script has no scenes"), { retry: true });
  }
  script.title = String(script.title ?? "").trim();
  script.character = String(script.character ?? "");

  const u = data.usageMetadata ?? {};
  const cost = ((u.promptTokenCount ?? 0) * config.geminiInputPerM + (u.candidatesTokenCount ?? 0) * config.geminiOutputPerM) / 1e6;
  // Real token usage for the admin cost view (migration 024 columns).
  return { script, cost, usage: { model: usedModel,
    inputTokens: u.promptTokenCount ?? 0, outputTokens: u.candidatesTokenCount ?? 0 } };
}

// Up to 4 tries: the free tier is sometimes busy (503/429) or answers in an odd shape.
export async function writeScript(job) {
  const plan = planScenes(job.duration_sec);
  if (config.mock) return mockScript(job, plan);
  let last;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      return await askOnce(job, plan);
    } catch (e) {
      last = e;
      if (!e.retry || attempt === 4) break;
      await new Promise((ok) => setTimeout(ok, 1500 * attempt * (0.5 + Math.random()))); // jitter: parallel jobs must not retry in lockstep
    }
  }
  throw last;
}

// Test script with no paid API: real sentences in the chosen language so captions can be checked.
const SAMPLES = {
  en: "In 1898 a storm hit the coast. One lighthouse keeper refused to leave. He climbed the tower all night. His lamp guided forty sailors home. By morning the sea was calm again. Nobody ever forgot his name.",
  ur: "انیس سو اٹھانوے میں ساحل پر طوفان آیا۔ ایک لائٹ ہاؤس کیپر نے جانے سے انکار کر دیا۔ وہ ساری رات مینار پر چڑھتا رہا۔ اس کے چراغ نے چالیس ملاحوں کو گھر پہنچایا۔ صبح تک سمندر پرسکون ہو گیا۔",
  hi: "अठारह सौ अट्ठानवे में तट पर तूफ़ान आया। एक लाइटहाउस रक्षक ने जाने से मना कर दिया। वह पूरी रात मीनार पर चढ़ता रहा। उसके दीपक ने चालीस नाविकों को घर पहुँचाया। सुबह तक समुद्र शांत हो गया।",
  ar: "في عام ألف وثمانمئة وثمانية وتسعين ضربت عاصفة الساحل. رفض حارس المنارة أن يغادر. صعد البرج طوال الليل. قاد مصباحه أربعين بحارا إلى بيوتهم.",
};

function mockScript(job, plan) {
  const sentences = (SAMPLES[job.language] ?? SAMPLES.en).split(/(?<=[.।۔])\s*/).filter(Boolean);
  const scenes = Array.from({ length: plan.scenes }, (_, i) => ({
    narration: sentences[i % sentences.length],
    image_prompt: `scene ${i + 1}`,
    shot_prompt: `slow push-in, scene ${i + 1} in motion, soft natural light, no text, no watermark`,
  }));
  return { script: { title: job.prompt, character: "", scenes }, cost: 0, usage: { model: "mock", inputTokens: 0, outputTokens: 0 } };
}
