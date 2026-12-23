// Real AI video clips: one short shot from a text (or image) prompt.
//
// Providers are tried in VIDEO_PROVIDER_ORDER (default "veo-lite"):
//   "veo-lite"  Google Veo 3.1 Lite, 720p, 4/6/8s, native sound.
//               Current route is Vertex AI / Gemini Enterprise Agent
//               Platform (model veo-3.1-lite-generate-001): set
//               GOOGLE_CLOUD_PROJECT + GOOGLE_SERVICE_ACCOUNT_JSON (or
//               GOOGLE_ACCESS_TOKEN). The old Gemini-API preview ids
//               (veo-3.1-lite-generate-preview) were shut down 2026-10-22;
//               with only GEMINI_API_KEY this still tries the Gemini
//               predictLongRunning shape and VEO_MODEL must name a model
//               that route serves. Prices: VEO_LITE_PRICE_PER_SEC (audio,
//               default $0.05) / VEO_LITE_SILENT_PRICE_PER_SEC ($0.03).
//   "fal-wan"   fal Wan 2.2 Turbo 480p, only when FAL_KEY is set. Flat
//               FAL_WAN_PRICE_PER_CLIP (default $0.05), no native audio,
//               no duration control (fixed length, trimmed/padded later).
//
// makeClip never fails the whole video by itself: the pipeline catches a
// failure here and falls back to a still-image scene for that shot.
import { createSign } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { config } from "./config.mjs";
import { run } from "./ffmpeg.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- Safety: no real people, no sexual content, no gore ----------
// Checked here (engine) and again in src/app/api/videos/route.ts (website)
// before a job is even queued. Provider safety blocks are also mapped to
// the same friendly message, and the normal refund path returns credits.
const BLOCKED = [
  /\b(celebrity|famous person|public figure|politician|president|prime minister|king|queen|actor|actress|singer|rapper|footballer|influencer)\b/i,
  /\b(nude|nudity|naked|sexual|sex scene|erotic|porn\w*|lingerie|bikini model)\b/i,
  /\b(gore|gory|bloodbath|dismember\w*|decapitat\w*|mutilat\w*|corpse|dead body|graphic violence)\b/i,
  /\b(deepfake|face swap|lookalike of|impersonat\w+)\b/i,
];
export function assertSafePrompt(text) {
  const t = String(text ?? "");
  if (BLOCKED.some((re) => re.test(t))) {
    const err = new Error(
      "This idea breaks content rules: AI video cannot show real people, sexual content or gore. Please try a different idea. Your credits were refunded.");
    err.safety = true;
    throw err;
  }
}
const safetyError = (detail = "") => {
  const err = new Error(
    `The video model blocked this shot under its safety filter${detail ? ` (${String(detail).slice(0, 120)})` : ""}. Please try a different idea. Your credits were refunded.`);
  err.safety = true;
  return err;
};

// Veo only takes 16:9 or 9:16; square/portrait shots are centre-cropped
// to the chosen shape when the clip is normalised in render.mjs.
const veoAspect = (shape) => (shape?.id === "16:9" ? "16:9" : "9:16");
const falAspect = (shape) => (["16:9", "9:16", "1:1"].includes(shape?.id) ? shape.id : "9:16");
// Veo durations are discrete: 4, 6 or 8 seconds.
export const veoSeconds = (seconds) => (seconds <= 4 ? 4 : seconds <= 6 ? 6 : 8);

export function videoProviderOrder() {
  const known = ["veo-lite", "fal-wan"];
  const order = String(config.videoProviderOrder).split(",").map((x) => x.trim().toLowerCase())
    .filter((x, i, a) => known.includes(x) && a.indexOf(x) === i);
  return order.length ? order : ["veo-lite"];
}
const providerReady = (name) =>
  name === "fal-wan" ? Boolean(config.falKey)
  : Boolean(config.googleCloudProject || config.geminiKey);

// ---------- Google auth for the Vertex route ----------
let cachedToken = null;
async function googleToken() {
  if (config.googleAccessToken) return config.googleAccessToken;
  if (cachedToken && cachedToken.exp > Date.now() + 60000) return cachedToken.value;
  let sa;
  try { sa = JSON.parse(config.googleServiceAccountJson); } catch { throw new Error("GOOGLE_SERVICE_ACCOUNT_JSON is not valid JSON (missing setup)"); }
  if (!sa.client_email || !sa.private_key) throw new Error("GOOGLE_SERVICE_ACCOUNT_JSON needs client_email and private_key (missing setup)");
  const now = Math.floor(Date.now() / 1000);
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const unsigned = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({
    iss: sa.client_email, scope: "https://www.googleapis.com/auth/cloud-platform",
    aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600 })}`;
  const sig = createSign("RSA-SHA256").update(unsigned).sign(sa.private_key, "base64url");
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${unsigned}.${sig}` }),
  });
  if (!res.ok) throw new Error(`Google auth error ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  cachedToken = { value: data.access_token, exp: Date.now() + (data.expires_in ?? 3600) * 1000 };
  return cachedToken.value;
}

async function fetchJson(url, opts, name) {
  const res = await fetch(url, opts);
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* handled below */ }
  if (!res.ok) {
    if (/safety|blocked|policy|rai/i.test(text)) throw safetyError(text.slice(0, 120));
    const err = new Error(`${name} error ${res.status}: ${text.slice(0, 300)}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

// ---------- Veo 3.1 Lite ----------
async function veoClip({ prompt, imageFile, seconds, shape, seed, file, nativeSound }) {
  const clipSec = veoSeconds(seconds);
  const instance = { prompt: String(prompt).slice(0, 1800) };
  if (imageFile) {
    const mime = /\.jpe?g$/i.test(imageFile) ? "image/jpeg" : "image/png";
    instance.image = { bytesBase64Encoded: (await readFile(imageFile)).toString("base64"), mimeType: mime };
  }
  const parameters = {
    aspectRatio: veoAspect(shape), resolution: "720p", durationSeconds: clipSec,
    generateAudio: nativeSound !== false, sampleCount: 1,
    negativePrompt: "text, watermark, subtitles, logo, distorted faces, extra fingers",
    personGeneration: "allow_adult",
  };
  if (Number.isFinite(seed)) parameters.seed = Math.abs(Math.floor(seed)) % 4294967296;
  const deadline = Date.now() + config.videoClipTimeoutSec * 1000;

  let videoBytes = null;
  if (config.googleCloudProject) {
    // Vertex AI / Gemini Enterprise Agent Platform (current route).
    const model = config.veoModel || "veo-3.1-lite-generate-001";
    const loc = config.googleCloudLocation;
    const base = `https://${loc}-aiplatform.googleapis.com/v1/projects/${config.googleCloudProject}` +
      `/locations/${loc}/publishers/google/models/${model}`;
    const headers = { "Content-Type": "application/json", Authorization: `Bearer ${await googleToken()}` };
    const op = await fetchJson(`${base}:predictLongRunning`, {
      method: "POST", headers, body: JSON.stringify({ instances: [instance], parameters }) }, "Veo");
    if (!op?.name) throw new Error("Veo returned no operation to poll");
    for (;;) {
      if (Date.now() > deadline) throw new Error(`Veo clip timed out after ${config.videoClipTimeoutSec}s`);
      await sleep(8000);
      const done = await fetchJson(`${base}:fetchPredictOperation`, {
        method: "POST", headers, body: JSON.stringify({ operationName: op.name }) }, "Veo");
      if (!done?.done) continue;
      if (done.error) {
        if (/safety|blocked|policy|rai/i.test(JSON.stringify(done.error))) throw safetyError(done.error.message);
        throw new Error(`Veo error: ${String(done.error.message ?? JSON.stringify(done.error)).slice(0, 300)}`);
      }
      const resp = done.response ?? {};
      if ((resp.raiMediaFilteredCount ?? 0) > 0 || !(resp.videos?.length)) {
        throw safetyError(resp.raiMediaFilteredReasons?.[0] ?? resp.raiErrorMessage ?? "");
      }
      const v = resp.videos[0];
      if (v.bytesBase64Encoded) videoBytes = Buffer.from(v.bytesBase64Encoded, "base64");
      else if (v.gcsUri) {
        const url = `https://storage.googleapis.com/${v.gcsUri.replace(/^gs:\/\//, "")}`;
        const res = await fetch(url, { headers: { Authorization: headers.Authorization } });
        if (!res.ok) throw new Error(`Veo clip download failed ${res.status} (check bucket access)`);
        videoBytes = Buffer.from(await res.arrayBuffer());
      }
      break;
    }
  } else {
    // Gemini API shape. The Veo preview ids here were shut down
    // 2026-10-22, so this only works if VEO_MODEL names a served model.
    const model = config.veoModel || "veo-3.1-lite-generate-preview";
    const base = "https://generativelanguage.googleapis.com/v1beta";
    const headers = { "Content-Type": "application/json", "x-goog-api-key": config.geminiKey };
    const op = await fetchJson(`${base}/models/${model}:predictLongRunning`, {
      method: "POST", headers, body: JSON.stringify({ instances: [instance], parameters }) }, "Veo");
    if (!op?.name) throw new Error("Veo returned no operation to poll");
    for (;;) {
      if (Date.now() > deadline) throw new Error(`Veo clip timed out after ${config.videoClipTimeoutSec}s`);
      await sleep(8000);
      const done = await fetchJson(`${base}/${op.name}`, { headers }, "Veo");
      if (!done?.done) continue;
      if (done.error) {
        if (/safety|blocked|policy|rai/i.test(JSON.stringify(done.error))) throw safetyError(done.error.message);
        throw new Error(`Veo error: ${String(done.error.message ?? JSON.stringify(done.error)).slice(0, 300)}`);
      }
      const samples = done.response?.generateVideoResponse?.generatedSamples ?? [];
      const filtered = done.response?.generateVideoResponse?.raiMediaFilteredCount ?? 0;
      if (filtered > 0 || !samples.length) throw safetyError("");
      const uri = samples[0]?.video?.uri;
      if (!uri) throw new Error("Veo returned no video file");
      const res = await fetch(uri, { headers: { "x-goog-api-key": config.geminiKey } });
      if (!res.ok) throw new Error(`Veo clip download failed ${res.status}`);
      videoBytes = Buffer.from(await res.arrayBuffer());
      break;
    }
  }
  if (!videoBytes?.length) throw new Error("Veo returned an empty clip");
  await writeFile(file, videoBytes);
  const perSec = nativeSound === false ? config.veoSilentPricePerSec : config.veoPricePerSec;
  return { cost: clipSec * perSec, seconds: clipSec, hasAudio: nativeSound !== false };
}

// ---------- fal Wan 2.2 Turbo (480p, silent, fixed length) ----------
async function falWanClip({ prompt, imageFile, shape, seed, file }) {
  const model = imageFile ? config.falWanImageModel : config.falWanModel;
  const input = {
    prompt: String(prompt).slice(0, 1800), resolution: "480p",
    aspect_ratio: falAspect(shape), enable_safety_checker: true,
  };
  if (Number.isFinite(seed)) input.seed = Math.abs(Math.floor(seed)) % 2147483647;
  if (imageFile) {
    // fal takes an image URL; a data URI is the only way to send a local
    // still without extra storage. Untested against the real API.
    const mime = /\.jpe?g$/i.test(imageFile) ? "image/jpeg" : "image/png";
    input.image_url = `data:${mime};base64,${(await readFile(imageFile)).toString("base64")}`;
  }
  const headers = { "Content-Type": "application/json", Authorization: `Key ${config.falKey}` };
  const submit = await fetchJson(`https://queue.fal.run/${model}`, {
    method: "POST", headers, body: JSON.stringify(input) }, "fal Wan");
  if (!submit?.status_url || !submit?.response_url) throw new Error("fal Wan returned no queue urls");
  const deadline = Date.now() + config.videoClipTimeoutSec * 1000;
  for (;;) {
    if (Date.now() > deadline) throw new Error(`fal Wan clip timed out after ${config.videoClipTimeoutSec}s`);
    await sleep(5000);
    const st = await fetch(submit.status_url, { headers });
    if (st.status === 202) continue;
    const data = await st.json().catch(() => ({}));
    if (data.status === "COMPLETED") break;
    if (!st.ok) throw new Error(`fal Wan status error ${st.status}`);
  }
  const result = await fetchJson(submit.response_url, { headers }, "fal Wan");
  const url = result?.video?.url;
  if (!url) {
    if (/safety|blocked|policy/i.test(JSON.stringify(result))) throw safetyError("");
    throw new Error("fal Wan returned no video file");
  }
  const res = await fetch(url);
  if (!res.ok) throw new Error(`fal Wan clip download failed ${res.status}`);
  await writeFile(file, Buffer.from(await res.arrayBuffer()));
  return { cost: config.falWanPricePerClip, seconds: null, hasAudio: false };
}

// ---------- Mock clip: coloured moving test pattern, free ----------
const MOCK_COLORS = [["0x1d3557", "0xf4a261"], ["0x6a040f", "0xffba08"], ["0x2d6a4f", "0xb7e4c7"],
  ["0x3c096c", "0xff7aa2"], ["0x7f5539", "0xf3c98b"], ["0x023e8a", "0x90e0ef"]];
async function mockClip({ seconds, shape, seed = 0, file, nativeSound }) {
  if (process.env.MOCK_VIDEO_FAIL === "1") throw new Error("Mock video provider failure (simulated)");
  const [c0, c1] = MOCK_COLORS[Math.abs(Math.floor(seed)) % MOCK_COLORS.length];
  const dur = Math.max(1, seconds || 4);
  const args = ["-y", "-f", "lavfi",
    "-i", `gradients=s=${shape.width}x${shape.height}:c0=${c0}:c1=${c1}:seed=${(Math.abs(Math.floor(seed)) % 90) + 1}:d=${dur.toFixed(2)}:r=${config.fps}`];
  if (nativeSound !== false) {
    args.push("-f", "lavfi", "-i", `sine=frequency=${300 + (Math.abs(Math.floor(seed)) % 5) * 60}:duration=${dur.toFixed(2)}`,
      "-map", "0:v", "-map", "1:a", "-af", "volume=0.15", "-c:a", "aac", "-b:a", "128k", "-shortest");
  }
  args.push("-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p", file);
  await run("ffmpeg", args);
  return { cost: 0, seconds: dur, hasAudio: nativeSound !== false };
}

// One AI video shot. Retries each provider twice (3 tries), then moves to
// the next provider in VIDEO_PROVIDER_ORDER. Throws only when every
// provider failed (or the prompt is unsafe) - the pipeline then falls
// back to a still-image scene for this shot.
export async function makeClip({ prompt, imageFile, seconds = 4, shape, seed = 0, file, nativeSound = true }) {
  assertSafePrompt(prompt);
  if (config.mock) {
    const r = await mockClip({ seconds, shape, seed, file, nativeSound });
    return { ...r, provider: "mock" };
  }
  const errors = [];
  for (const name of videoProviderOrder()) {
    if (!providerReady(name)) { errors.push(`${name}: no key set`); continue; }
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const r = name === "fal-wan"
          ? await falWanClip({ prompt, imageFile, shape, seed, file })
          : await veoClip({ prompt, imageFile, seconds, shape, seed, file, nativeSound });
        return { ...r, provider: name };
      } catch (e) {
        if (e.safety) throw e; // never retry a safety block elsewhere
        errors.push(`${name} try ${attempt}: ${String(e.message).slice(0, 160)}`);
        if (attempt < 3) await sleep(4000 * attempt);
      }
    }
  }
  throw new Error(`All video providers failed. ${errors.join(" | ").slice(0, 500)}`);
}

export const clipFileExt = (file) => path.extname(file);
