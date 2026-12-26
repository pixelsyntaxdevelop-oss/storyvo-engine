// Style showcase previews: one short (10-15s), silent, looping preview
// per style for the website, made from the style's best example prompt
// through the normal pipeline (ai_video styles use the real provider).
//
//   SHOWCASE_BUDGET_USD=5 node src/make-showcase.mjs            (real run)
//   node src/make-showcase.mjs --dry-run                        (plan+cost only)
//   MOCK_APIS=1 node src/make-showcase.mjs --only cinematic --out /tmp/show
//   options: --only id,id  --seconds 12  --out DIR  --force  --limit N
//
// Outputs per style (default public/samples/styles-v2/):
//   <id>.mp4  H.264 720x1280 CRF28 faststart, NO audio, under 1.5 MB
//   <id>.webm VP9 same size, no audio
//   <id>.webp poster frame
// Existing previews are skipped unless --force. A real (paid) run
// REFUSES to start without SHOWCASE_BUDGET_USD and stops as soon as
// the budget is reached; --dry-run and MOCK_APIS=1 spend nothing, so
// they are allowed without a budget (the estimate is still printed).
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { config } from "./config.mjs";
import { run } from "./ffmpeg.mjs";
import { makeVideo } from "./pipeline.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const MAX_MP4_BYTES = 1.5 * 1024 * 1024;
const DEFAULT_EXAMPLE = "A lighthouse keeper climbs the tower during a storm and lights the lamp";

// ---- style list: src/lib/styles/*.ts if present, else catalog.ts ---------
// Deliberately regex-based and format-tolerant: style objects carry
// id/name/mode/credits/examples, but exact formatting may change.

const unquote = (s) => s.replace(/\\(.)/g, "$1");

function extractStyles(text) {
  const styles = [];
  const idRe = /["']?\bid["']?\s*:\s*["'`]([a-z0-9][a-z0-9-]*)["'`]/g;
  const hits = [...text.matchAll(idRe)];
  for (let i = 0; i < hits.length; i++) {
    const chunk = text.slice(hits[i].index, hits[i + 1]?.index ?? hits[i].index + 4000);
    // Prefer double quotes so apostrophes ("Children's Book") survive.
    const name = /["\']?\bname["\']?\s*:\s*"([^"]+)"/.exec(chunk)?.[1] ??
      /["\']?\bname["\']?\s*:\s*'([^']+)'/.exec(chunk)?.[1];
    const modeRaw = /["\']?\bmode["\']?\s*:\s*["'`](image_story|image|ai_video)["'`]/.exec(chunk)?.[1];
    const credits = Number(/credits(?:_per_video)?\s*:\s*([\d.]+)/.exec(chunk)?.[1] ?? NaN);
    let examples = [];
    const exBlock = /["\']?\bexamples["\']?\s*:\s*\[([\s\S]*?)\]/.exec(chunk)?.[1];
    if (exBlock) {
      examples = [...exBlock.matchAll(/"([^"]{8,})"|'([^']{8,})'|`([^`]{8,})`/g)]
        .map((m) => unquote(m[1] ?? m[2] ?? m[3]));
    }
    styles.push({
      id: hits[i][1],
      name: name ? unquote(name) : hits[i][1],
      mode: modeRaw === "ai_video" ? "ai_video" : "image",
      credits: Number.isFinite(credits) ? credits : null,
      examples,
      voiceNone: /["\']?\bvoice["\']?\s*:\s*["'`]none["'`]/.test(chunk),
      visualStyle: /["']?\bvisualStyle["']?\s*:\s*["'`]([a-z0-9-]+)["'`]/.exec(chunk)?.[1] ?? hits[i][1],
      caption: /["']?\bcaption["']?\s*:\s*["'`]([a-z0-9-]+)["'`]/.exec(chunk)?.[1] ?? "classic",
    });
  }
  return styles;
}

async function loadFromStylesDir() {
  const dir = path.join(ROOT, "src/lib/styles");
  if (!existsSync(dir)) return [];
  const files = (await readdir(dir)).filter((f) => /\.tsx?$/.test(f)).sort();
  const all = [];
  for (const f of files) all.push(...extractStyles(await readFile(path.join(dir, f), "utf8")));
  return all;
}

// Fallback: STYLES from src/lib/catalog.ts, example = first idea of the
// first template that uses the style.
async function loadFromCatalog() {
  const file = path.join(ROOT, "src/lib/catalog.ts");
  if (!existsSync(file)) return [];
  const text = await readFile(file, "utf8");
  const stylesBlock = /export const STYLES[^=]*=\s*\[([\s\S]*?)\n\];/.exec(text)?.[1] ?? "";
  const styles = extractStyles(stylesBlock);
  const templatesBlock = /export const TEMPLATES[^=]*=\s*\[([\s\S]*?)\n\];/.exec(text)?.[1] ?? "";
  const ideaByStyle = new Map();
  for (const m of templatesBlock.matchAll(/\bstyle\s*:\s*["'`]([a-z0-9-]+)["'`][\s\S]*?\bideas\s*:\s*\[\s*(?:"([^"]+)"|'([^']+)')/g)) {
    if (!ideaByStyle.has(m[1])) ideaByStyle.set(m[1], unquote(m[2] ?? m[3]));
  }
  for (const s of styles) {
    if (!s.examples.length && ideaByStyle.has(s.id)) s.examples = [ideaByStyle.get(s.id)];
  }
  return styles;
}

export async function loadStyles() {
  const fromDir = await loadFromStylesDir();
  const raw = fromDir.length ? fromDir : await loadFromCatalog();
  const seen = new Set();
  return raw.filter((s) => {
    if (seen.has(s.id)) return false;
    seen.add(s.id);
    if (!s.examples.length) s.examples = [DEFAULT_EXAMPLE];
    return true;
  });
}

// Rough paid-price estimate for one showcase, from config prices.
// ai_video: silent Veo rate (native sound is off for previews) + script
// and voice allowance. image: a few stills + script/voice allowance.
// Override with SHOWCASE_EST_AI_VIDEO_PER_SEC / SHOWCASE_EST_IMAGE_USD.
export function estimateCost(style, seconds = 12) {
  if (config.mock) return 0;
  if (style.mode === "ai_video") {
    const perSec = Number(process.env.SHOWCASE_EST_AI_VIDEO_PER_SEC ?? config.veoSilentPricePerSec);
    return Math.round((seconds * perSec + 0.03) * 10000) / 10000;
  }
  const flat = Number(process.env.SHOWCASE_EST_IMAGE_USD ?? 0.05);
  return Number.isFinite(flat) ? flat : 0.05;
}

// ---- transcode to web preview formats -------------------------------------

async function encodeMp4(src, out, seconds) {
  // CRF28 first; if the file is over the cap, re-encode at lower quality
  // (higher CRF number) with a hard bitrate ceiling until it fits.
  const attempts = [
    { crf: 28, maxrate: null }, { crf: 32, maxrate: "800k" },
    { crf: 36, maxrate: "600k" }, { crf: 40, maxrate: "450k" },
    { crf: 44, maxrate: "320k" },
  ];
  for (const a of attempts) {
    const args = ["-y", "-i", src, "-t", String(seconds), "-an",
      "-vf", "scale=720:1280:force_original_aspect_ratio=increase,crop=720:1280,fps=30",
      "-c:v", "libx264", "-preset", "medium", "-crf", String(a.crf),
      "-pix_fmt", "yuv420p", "-profile:v", "high"];
    if (a.maxrate) args.push("-maxrate", a.maxrate, "-bufsize", "1200k");
    args.push("-movflags", "+faststart", out);
    await run("ffmpeg", args);
    const { size } = await stat(out);
    if (size <= MAX_MP4_BYTES) return size;
  }
  const { size } = await stat(out);
  throw new Error(`preview mp4 is ${(size / 1048576).toFixed(2)} MB, over the 1.5 MB cap`);
}

async function encodeWebm(src, out, seconds) {
  const vf = "scale=720:1280:force_original_aspect_ratio=increase,crop=720:1280,fps=30";
  try {
    await run("ffmpeg", ["-y", "-i", src, "-t", String(seconds), "-an", "-vf", vf,
      "-c:v", "libvpx-vp9", "-crf", "36", "-b:v", "0", "-deadline", "good",
      "-cpu-used", "4", "-row-mt", "1", out]);
  } catch {
    await run("ffmpeg", ["-y", "-i", src, "-t", String(seconds), "-an", "-vf", vf,
      "-c:v", "libvpx", "-crf", "32", "-b:v", "700k", "-deadline", "good", "-cpu-used", "4", out]);
  }
}

async function encodePoster(src, out) {
  await run("ffmpeg", ["-y", "-ss", "1", "-i", src, "-frames:v", "1",
    "-vf", "scale=720:1280:force_original_aspect_ratio=increase,crop=720:1280",
    "-c:v", "libwebp", "-q:v", "80", out]);
}

// ---- CLI -------------------------------------------------------------------

export function parseArgs(argv) {
  const opts = { dryRun: false, force: false, only: null, seconds: 12, limit: null,
    out: path.join(ROOT, "public/samples/styles-v2") };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--force") opts.force = true;
    else if (a === "--only") opts.only = new Set(String(argv[++i] ?? "").split(",").map((s) => s.trim()).filter(Boolean));
    else if (a === "--seconds") opts.seconds = Number(argv[++i]);
    else if (a === "--limit") opts.limit = Number(argv[++i]);
    else if (a === "--out") opts.out = path.resolve(String(argv[++i] ?? ""));
    else throw new Error(`Unknown option: ${a}`);
  }
  opts.seconds = Math.min(15, Math.max(10, Number.isFinite(opts.seconds) ? opts.seconds : 12));
  return opts;
}

export async function main(argv = process.argv.slice(2), log = console.log) {
  const opts = parseArgs(argv);
  let styles = await loadStyles();
  if (!styles.length) throw new Error("No styles found in src/lib/styles/*.ts or src/lib/catalog.ts");
  if (opts.only) {
    const unknown = [...opts.only].filter((id) => !styles.some((s) => s.id === id));
    if (unknown.length) log(`warning: unknown style id(s): ${unknown.join(", ")}`);
    styles = styles.filter((s) => opts.only.has(s.id));
  }
  if (opts.limit) styles = styles.slice(0, opts.limit);
  if (!styles.length) throw new Error("No styles selected");

  const plan = styles.map((style) => {
    const files = ["mp4", "webm", "webp"].map((ext) => path.join(opts.out, `${style.id}.${ext}`));
    const exists = files.every((f) => existsSync(f));
    return { style, files, skip: exists && !opts.force, est: estimateCost(style, opts.seconds) };
  });
  const todo = plan.filter((p) => !p.skip);
  const totalEst = todo.reduce((a, p) => a + p.est, 0);
  log(`showcase plan: ${plan.length} style(s), ${todo.length} to make, ` +
    `${plan.length - todo.length} already done, ${opts.seconds}s each, out=${opts.out}`);
  for (const p of plan) {
    log(`  ${p.skip ? "skip" : "make"} ${p.style.id} (${p.style.mode}) est $${p.est.toFixed(2)}` +
      ` example: "${p.style.examples[0]}"`);
  }
  log(`total estimated cost: $${totalEst.toFixed(2)}${config.mock ? " (MOCK_APIS=1, no spend)" : ""}`);

  if (opts.dryRun) { log("dry run: nothing generated"); return { made: [], spent: 0, totalEst }; }

  const budget = Number(process.env.SHOWCASE_BUDGET_USD);
  if (!config.mock && (!Number.isFinite(budget) || budget <= 0)) {
    throw Object.assign(new Error(
      "REFUSING to run: set SHOWCASE_BUDGET_USD to the most this run may spend " +
      `(estimated $${totalEst.toFixed(2)}), or use --dry-run / MOCK_APIS=1`),
      { code: "BUDGET_REQUIRED" });
  }
  const cap = config.mock ? Infinity : budget;
  if (totalEst > cap) log(`note: estimate $${totalEst.toFixed(2)} exceeds budget $${cap.toFixed(2)}; will stop at the budget`);

  await mkdir(opts.out, { recursive: true });
  let spent = 0;
  const made = [];
  for (const p of todo) {
    if (spent + p.est > cap) {
      log(`budget reached ($${spent.toFixed(2)} spent of $${cap.toFixed(2)}); stopping before ${p.style.id}`);
      break;
    }
    log(`making ${p.style.id} (${p.style.mode})...`);
    // Styles that need the user's own upload (video, product photo) are
    // previewed with a normal story of the same look.
    const NEEDS_UPLOAD = new Set(["clone-any-video", "podcast-clipping", "shop"]);
    const special = NEEDS_UPLOAD.has(p.style.id);
    let result;
    for (const [n, example] of p.style.examples.slice(0, 3).entries()) {
      try {
        result = await makeVideo({
          id: `showcase-${p.style.id}`, user_id: "showcase",
          prompt: special ? (p.style.id === "shop" ? "A handmade ceramic coffee mug on a sunny kitchen table, product showcase"
            : example) : example,
          language: "en", style: p.style.visualStyle ?? p.style.id,
          duration_sec: opts.seconds, watermark: false, caption_style: p.style.caption ?? "classic",
          template: special ? "custom" : p.style.id, voice: "George",
          // Previews are silent, so no voiceover is needed: "none" skips the
          // voice service (saves its daily quota) and shows short on-screen lines.
          options: { ratio: "9:16", mode: special ? "image" : p.style.mode, nativeSound: false, music: false,
            voice: "none", captions: true },
        }, log);
        break;
      } catch (e) {
        // one style failing must not lose the others; try the next example
        log(`FAILED ${p.style.id} (example ${n + 1}): ${String(e.message).slice(0, 200)}`);
      }
    }
    if (!result) continue;
    try {
      const size = await encodeMp4(result.file, p.files[0], opts.seconds + 0.5);
      await encodeWebm(result.file, p.files[1], opts.seconds + 0.5);
      await encodePoster(result.file, p.files[2]);
      spent += result.cost;
      made.push(p.style.id);
      log(`done ${p.style.id}: mp4 ${(size / 1024).toFixed(0)} KB, cost $${result.cost.toFixed(2)}, spent $${spent.toFixed(2)}`);
    } finally {
      await rm(result.dir, { recursive: true, force: true });
    }
    if (spent >= cap) { log(`budget reached ($${spent.toFixed(2)}); stopping`); break; }
  }
  log(`showcase finished: ${made.length} made (${made.join(", ") || "none"}), spent $${spent.toFixed(2)}`);
  return { made, spent, totalEst };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => { console.error(e.message); process.exit(e.code === "BUDGET_REQUIRED" ? 2 : 1); });
}
