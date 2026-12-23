// "Clone the structure, not the video": analyse a reference video the
// user has the rights to use, and return an ABSTRACT structure (hook
// type, shot list pattern, pacing, caption style) that a fresh, original
// video can be built from. Source footage, frames, audio, dialogue,
// faces and branding are never copied, stored or returned - frames are
// extracted to a temp dir, described by Gemini, then deleted.
//
// analyseStructure({ file } | { url }, rightsConfirmed: true)
// rightsConfirmed is mandatory: without it nothing is fetched or read.
import { spawn } from "node:child_process";
import { lookup as dnsLookup } from "node:dns/promises";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { config } from "./config.mjs";
import { durationOf } from "./ffmpeg.mjs";

const MAX_BYTES = () => {
  const n = Number(process.env.CLONE_MAX_BYTES ?? 50 * 1024 * 1024);
  return Number.isFinite(n) && n > 0 ? n : 50 * 1024 * 1024;
};
const TIMEOUT_MS = 20_000;
const VIDEO_TYPES = new Map([
  ["video/mp4", ".mp4"], ["video/quicktime", ".mov"], ["video/webm", ".webm"],
  ["video/x-matroska", ".mkv"], ["video/mpeg", ".mpg"],
]);

// ---- SSRF guard -----------------------------------------------------------

function ipv4Blocked(ip) {
  const p = ip.split(".").map(Number);
  if (p.length !== 4 || p.some((x) => !Number.isInteger(x) || x < 0 || x > 255)) return true;
  const [a, b] = p;
  return a === 0 || a === 10 || a === 127 || // this-host, private, loopback
    (a === 169 && b === 254) || // link-local (cloud metadata)
    (a === 172 && b >= 16 && b <= 31) || // private
    (a === 192 && b === 168) || // private
    (a === 192 && b === 0) || (a === 198 && (b === 18 || b === 19)) || // special / benchmarking
    (a === 100 && b >= 64 && b <= 127) || // CGNAT shared space
    (a === 192 && b === 0 && p[2] === 2) || (a === 198 && b === 51) || (a === 203 && b === 0) || // TEST-NET docs ranges
    a >= 240; // reserved + broadcast
}

export function isBlockedIp(ip) {
  const addr = String(ip ?? "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (net.isIPv4(addr)) return ipv4Blocked(addr);
  if (net.isIPv6(addr)) {
    if (addr === "::1" || addr === "::") return true; // loopback / unspecified
    if (addr.startsWith("::ffff:")) { // IPv4-mapped
      const tail = addr.slice(7);
      if (net.isIPv4(tail)) return ipv4Blocked(tail);
      const hex = tail.split(":").map((h) => parseInt(h, 16));
      if (hex.length === 2 && hex.every(Number.isFinite)) {
        return ipv4Blocked(`${hex[0] >> 8}.${hex[0] & 255}.${hex[1] >> 8}.${hex[1] & 255}`);
      }
      return true;
    }
    const first = parseInt(addr.split(":")[0] || "0", 16);
    if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique-local
    if ((first & 0xff00) === 0xff00) return true; // multicast
    if (addr.startsWith("2001:db8:")) return true; // documentation range
    return false;
  }
  return true; // not an IP at all -> blocked
}

// Validate a user-supplied URL before any fetch: https only, no embedded
// credentials, no localhost/.local names, default port only, and every
// DNS answer must be a public IP. `lookup` is injectable for tests.
// NOTE (residual risk): fetch() re-resolves DNS, so a hostile domain
// could rebind between this check and the fetch (TOCTOU). Redirects are
// re-validated hop by hop in download(); full IP pinning would need a
// custom TLS agent and is out of scope here.
export async function validateCloneUrl(rawUrl, { lookup = dnsLookup } = {}) {
  let url;
  try { url = new URL(String(rawUrl ?? "")); } catch { throw new Error("That is not a valid URL"); }
  if (url.protocol !== "https:") throw new Error("Only https:// video URLs are allowed");
  if (url.username || url.password) throw new Error("URLs with embedded credentials are not allowed");
  if (url.port && url.port !== "443") throw new Error("Only the standard https port (443) is allowed");
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") ||
      host.endsWith(".internal") || host.includes("%")) {
    throw new Error("That host is not allowed");
  }
  if (net.isIP(host)) {
    if (isBlockedIp(host)) throw new Error("That IP address is not allowed (private/loopback/link-local)");
    return url;
  }
  let answers;
  try {
    answers = await lookup(host, { all: true, verbatim: true });
  } catch {
    throw new Error(`Could not resolve host: ${host}`);
  }
  const list = Array.isArray(answers) ? answers : [answers];
  if (!list.length) throw new Error(`Could not resolve host: ${host}`);
  for (const a of list) {
    if (isBlockedIp(a?.address)) {
      throw new Error("That host resolves to a private/loopback/link-local address and is not allowed");
    }
  }
  return url;
}

async function download(url, file) {
  let current = url;
  for (let hop = 0; hop <= 3; hop++) {
    const res = await fetch(current, {
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { Accept: "video/*" },
    });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const next = res.headers.get("location");
      if (!next || hop === 3) throw new Error("Too many redirects downloading the video");
      current = await validateCloneUrl(new URL(next, current).href); // re-check every hop
      continue;
    }
    if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`);
    const type = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    const ext = VIDEO_TYPES.get(type) ??
      (type === "application/octet-stream" ? path.extname(current.pathname).toLowerCase() : "");
    if (![...VIDEO_TYPES.values()].includes(ext)) {
      throw new Error(`That URL is not a supported video (content-type: ${type || "unknown"})`);
    }
    const declared = Number(res.headers.get("content-length") ?? 0);
    if (declared > MAX_BYTES()) throw new Error(`Video is too large (limit ${Math.round(MAX_BYTES() / 1048576)} MB)`);
    const chunks = [];
    let total = 0;
    for await (const chunk of res.body) {
      total += chunk.length;
      if (total > MAX_BYTES()) throw new Error(`Video is too large (limit ${Math.round(MAX_BYTES() / 1048576)} MB)`);
      chunks.push(chunk);
    }
    const out = `${file}${ext}`;
    await writeFile(out, Buffer.concat(chunks));
    return out;
  }
  throw new Error("Too many redirects downloading the video");
}

// ---- frame/metadata extraction (temp only, always deleted) ---------------

function runCapture(cmd, args) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let out = ""; let err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("error", reject);
    p.on("close", (code) => (code === 0 ? resolve({ out, err })
      : reject(new Error(`${cmd} failed: ${err.slice(-400)}`))));
  });
}

async function probe(file) {
  const { out } = await runCapture("ffprobe", ["-hide_banner", "-loglevel", "error",
    "-select_streams", "v:0", "-show_entries", "stream=width,height,codec_name,avg_frame_rate",
    "-of", "json", file]);
  const stream = JSON.parse(out)?.streams?.[0];
  if (!stream) throw new Error("No video stream found in that file");
  const [num, den] = String(stream.avg_frame_rate ?? "0/1").split("/").map(Number);
  return {
    width: stream.width ?? null, height: stream.height ?? null,
    codec: stream.codec_name ?? null,
    fps: den ? Math.round((num / den) * 100) / 100 : null,
    seconds: await durationOf(file),
  };
}

async function extractFrames(file, dir, seconds) {
  const count = Math.min(6, Math.max(2, Math.round(seconds / 5)));
  const frames = [];
  for (let i = 0; i < count; i++) {
    const at = Math.max(0.1, (seconds * (i + 0.5)) / count);
    const out = path.join(dir, `frame${i}.jpg`);
    await runCapture("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y",
      "-ss", String(at), "-i", file, "-frames:v", "1",
      "-vf", "scale='min(512,iw)':-2", "-q:v", "5", out]);
    frames.push({ atSec: Math.round(at * 10) / 10, file: out });
  }
  return frames;
}

// ---- structure ------------------------------------------------------------

const round1 = (n) => Math.round(Number(n) * 10) / 10;

// Deterministic structure for MOCK_APIS=1 / tests: same shape as the
// Gemini result, derived only from the duration.
export function mockStructure(meta) {
  const seconds = Math.max(4, meta?.seconds ?? 30);
  const shotLen = 4;
  const shots = [];
  for (let t = 0, i = 0; t < seconds; t += shotLen, i++) {
    shots.push({
      startSec: round1(t), endSec: round1(Math.min(seconds, t + shotLen)),
      shotType: i === 0 ? "close-up hook shot" : ["medium shot", "wide shot", "close-up detail"][i % 3],
      camera: ["slow push-in", "static", "slow pan"][i % 3],
      visualPattern: i === 0 ? "bold subject fills the frame immediately"
        : "one clear subject per shot, background changes each cut",
    });
  }
  return {
    mock: true,
    durationSec: round1(seconds),
    hook: { type: "question", firstSeconds: 3,
      description: "Opens mid-action with a question the rest of the video answers" },
    shots,
    pacing: { avgShotSec: shotLen, cutsPerMinute: Math.round(60 / shotLen),
      rhythm: "fast hook, steady middle, quick payoff at the end" },
    captions: { style: "large bold words, few at a time", placement: "lower third" },
    audioPattern: "voiceover over quiet background music",
    structureSummary: "Hook in 3s, one idea per shot, payoff in the final shot",
    remakePrompt: "Make an ORIGINAL video with this structure only: question hook, " +
      "4-second shots, one subject per shot, bold captions, payoff at the end. " +
      "New topic, new words, new visuals - do not copy the reference.",
    doNotCopy: ["source footage", "dialogue/wording", "faces or identity", "logos/branding", "music"],
  };
}

function normaliseStructure(raw, meta) {
  const fb = mockStructure(meta);
  const shots = (Array.isArray(raw?.shots) ? raw.shots : [])
    .map((s) => ({
      startSec: round1(s?.startSec ?? 0), endSec: round1(s?.endSec ?? 0),
      shotType: String(s?.shotType ?? "shot").slice(0, 80),
      camera: String(s?.camera ?? "static").slice(0, 80),
      visualPattern: String(s?.visualPattern ?? "").slice(0, 200),
    })).filter((s) => s.endSec > s.startSec).slice(0, 30);
  return {
    mock: false,
    durationSec: round1(meta.seconds),
    hook: {
      type: String(raw?.hook?.type ?? fb.hook.type).slice(0, 40),
      firstSeconds: Math.min(10, Math.max(1, Number(raw?.hook?.firstSeconds) || 3)),
      description: String(raw?.hook?.description ?? "").slice(0, 300),
    },
    shots: shots.length ? shots : fb.shots,
    pacing: {
      avgShotSec: round1(raw?.pacing?.avgShotSec) || fb.pacing.avgShotSec,
      cutsPerMinute: Math.round(Number(raw?.pacing?.cutsPerMinute)) || fb.pacing.cutsPerMinute,
      rhythm: String(raw?.pacing?.rhythm ?? fb.pacing.rhythm).slice(0, 200),
    },
    captions: {
      style: String(raw?.captions?.style ?? fb.captions.style).slice(0, 120),
      placement: String(raw?.captions?.placement ?? fb.captions.placement).slice(0, 60),
    },
    audioPattern: String(raw?.audioPattern ?? fb.audioPattern).slice(0, 200),
    structureSummary: String(raw?.structureSummary ?? "").slice(0, 400),
    remakePrompt: String(raw?.remakePrompt ?? fb.remakePrompt).slice(0, 600),
    doNotCopy: fb.doNotCopy,
  };
}

async function geminiStructure(frames, meta) {
  if (!config.geminiKey) throw new Error("Missing GEMINI_API_KEY for video structure analysis");
  const parts = [{
    text: `These are frames from a reference short video (${round1(meta.seconds)}s, ` +
      `${meta.width}x${meta.height}). Describe ONLY its abstract structure so an ` +
      `original video can follow the same pattern. Do NOT transcribe dialogue, ` +
      `name people/brands, or describe anything that would copy this specific ` +
      `video's content - patterns only (hook type, shot types, camera moves, pacing, ` +
      `caption style, audio pattern). Frame times: ${frames.map((f) => `${f.atSec}s`).join(", ")}.
Return JSON only:
{"hook":{"type":string,"firstSeconds":number,"description":string},
 "shots":[{"startSec":number,"endSec":number,"shotType":string,"camera":string,"visualPattern":string}],
 "pacing":{"avgShotSec":number,"cutsPerMinute":number,"rhythm":string},
 "captions":{"style":string,"placement":string},"audioPattern":string,
 "structureSummary":string,"remakePrompt":string}`,
  }];
  for (const f of frames) {
    parts.push({ inlineData: { mimeType: "image/jpeg",
      data: (await readFile(f.file)).toString("base64") } });
  }
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${config.geminiModel}:generateContent`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": config.geminiKey },
      body: JSON.stringify({ contents: [{ role: "user", parts }],
        generationConfig: { responseMimeType: "application/json", temperature: 0.3 } }),
      signal: AbortSignal.timeout(120_000),
    });
  if (!res.ok) throw new Error(`Structure analysis error ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const data = await res.json();
  const text = data.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";
  try {
    return normaliseStructure(JSON.parse(text.replace(/^```(json)?|```$/g, "").trim()), meta);
  } catch {
    throw new Error("Structure analysis returned an unreadable answer");
  }
}

// -> abstract structure object (see mockStructure for the shape).
// Throws with err.code = "RIGHTS_REQUIRED" unless rightsConfirmed === true.
export async function analyseStructure({ file, url, rightsConfirmed } = {}) {
  if (rightsConfirmed !== true) {
    throw Object.assign(
      new Error("Confirm you own or have permission to use this video before analysing it"),
      { code: "RIGHTS_REQUIRED" });
  }
  if (!file && !url) throw new Error("analyseStructure needs a file or a url");
  const dir = await mkdtemp(path.join(tmpdir(), "storyvo-clone-"));
  try {
    let local = file;
    if (url) {
      const safe = await validateCloneUrl(url);
      local = await download(safe, path.join(dir, "source"));
    } else {
      const info = await stat(local).catch(() => null);
      if (!info?.isFile()) throw new Error(`File not found: ${file}`);
      if (info.size > MAX_BYTES()) {
        throw new Error(`Video is too large (limit ${Math.round(MAX_BYTES() / 1048576)} MB)`);
      }
    }
    const meta = await probe(local);
    if (config.mock) return { ...mockStructure(meta), source: { ...meta } };
    const frames = await extractFrames(local, dir, meta.seconds);
    const structure = await geminiStructure(frames, meta);
    return { ...structure, source: { ...meta } };
  } finally {
    await rm(dir, { recursive: true, force: true }); // frames/source never kept
  }
}
