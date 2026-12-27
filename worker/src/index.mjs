import { readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createClient } from "@supabase/supabase-js";
import { checkConfig, config } from "./config.mjs";
import { makeVideo } from "./pipeline.mjs";
import { setQuotaDb } from "./media.mjs";
import { sendSeriesEmail } from "./series.mjs";
import { savePreview, saveVideo } from "./storage.mjs";
import { postPending, refreshStats } from "./social.mjs";

// The engine: takes the next waiting video from the database, makes it, uploads it.
//   node src/index.mjs          -> runs forever (a server such as Railway)
//   node src/index.mjs --drain  -> makes every waiting video, then exits (free GitHub Actions run)
const DRAIN = process.argv.includes("--drain");
// One GitHub Actions job makes at most this many videos, then exits and the
// workflow starts a fresh run if the queue is still long. That keeps every
// job well inside its 30-minute timeout however long the queue gets, and
// lets up to 20 jobs share a big queue (see .github/workflows/render.yml).
// 0 = no limit (a server running the engine forever).
const MAX_VIDEOS = Number(process.env.MAX_VIDEOS_PER_RUN || 0);
// Stop CLAIMING new videos after this many minutes (the one in progress
// still finishes), so a batch of slow videos cannot hit the job timeout
// mid-render. 0 = no cutoff.
const CLAIM_CUTOFF_MIN = Number(process.env.CLAIM_CUTOFF_MINUTES || 0);
// Only one parallel job does the social posting/stats work.
const SOCIAL = process.env.SOCIAL_WORK !== "0";
// Parallel slots stagger their first claim by slot number (the workflow
// sets START_JITTER_SECONDS = slot-1, so 0-19s): 20 jobs starting in the
// same second would fire 20 Gemini script calls at once and trip the
// free-tier per-minute limit; spreading them over ~20 seconds plus the
// model fallback chain keeps most calls under it. The wait happens
// BEFORE claiming, so no video sits in "processing" while waiting.
const START_JITTER_SECONDS = Number(process.env.START_JITTER_SECONDS || 0);
// Mock mode must never touch the real queue: it would claim real users'
// videos and "finish" them with fake pictures/voice. The render workflow
// hard-codes MOCK_APIS=0; safe mock testing uses render-test.yml, which has
// no database secrets at all. ALLOW_MOCK_QUEUE=1 is the deliberate local
// opt-in and is never set in any workflow.
if (config.mock && process.env.ALLOW_MOCK_QUEUE !== "1") {
  console.error("MOCK_APIS=1 refuses to run against the real queue. Use the render-test workflow (synthetic video, no database), or set ALLOW_MOCK_QUEUE=1 locally on purpose.");
  process.exit(1);
}
checkConfig();
// Safe self-check: says WHAT kind of key/URL was given, never the value itself
{
  const k = (config.supabaseKey || "").trim();
  const kind = k.startsWith("sb_secret_") ? "secret key (correct)" : k.startsWith("sb_publishable_") ? "PUBLISHABLE key (wrong one: needs the Secret key)"
    : k.startsWith("eyJ") ? "legacy JWT key" : k ? "unknown format" : "EMPTY";
  let host = "invalid URL";
  try { host = new URL(config.supabaseUrl).host; } catch {}
  console.log(`key check: ${kind}, length ${k.length}${k !== (config.supabaseKey || "") ? ", had extra spaces" : ""}; database host: ${host}`);
}
const db = createClient(config.supabaseUrl, config.supabaseKey, { auth: { persistSession: false } });
// Shared daily free-quota reservation (migration 026, fail-soft until
// applied): parallel jobs reserve Cloudflare neurons / Gemini voice calls
// atomically, so a used-up free pool sends them straight to the fallback
// provider instead of a 429 retry storm. See media.mjs reserveQuota().
setQuotaDb(db);
const sleep = (s) => new Promise((r) => setTimeout(r, s * 1000));
let stopping = false;
process.on("SIGTERM", () => (stopping = true)); // finish the current video, then stop
process.on("SIGINT", () => (stopping = true));

// Messages users see when something goes wrong. Credits are always
// refunded automatically by refund_video (idempotent: only a queued/
// processing video is refunded, once, with a ledger entry). The user
// gets a clear, honest reason category -- never raw provider errors.
function friendly(e) {
  const m = String(e?.message ?? e);
  if (/content rules|safety filter|blocked|free image limit|refunded/i.test(m)) return m;
  const tail = "Your credits were refunded in full. Please try again in a few minutes.";
  if (/all image providers failed|image provider|image service/i.test(m))
    return `Our image service is busy right now, so this video could not be finished. ${tail}`;
  if (/voice service unavailable|voice.*returned no audio/i.test(m))
    return `Our voice service is busy right now, so this video could not be finished. ${tail}`;
  if (/script writer|no usable scenes|no scenes|unreadable answer/i.test(m))
    return `We could not write a script for this idea. ${tail} A slightly different topic usually works.`;
  if (/timed out|timeout/i.test(m))
    return `This video took too long to make and was stopped. ${tail}`;
  if (/ffmpeg|final render|scene .* clip/i.test(m))
    return `Something went wrong while putting this video together. ${tail}`;
  if (/upload|storage|R2|download failed/i.test(m))
    return `Your video was made but could not be saved. ${tail}`;
  return `We could not make this video. ${tail}`;
}

// Failures worth an automatic whole-video retry before refunding: busy
// providers, timeouts, network blips, local encode/upload hiccups. Daily
// quota exhaustion and content/safety refusals will not heal in seconds,
// so those refund immediately with their clear message instead of burning
// more free quota on retries that cannot succeed.
function isTransient(e) {
  const m = String(e?.message ?? e);
  if (/free image limit|free .* quota|daily|neurons|content rules|safety|blocked|NSFW|needs your uploaded|refunded/i.test(m)) return false;
  if (e?.retry) return true;
  if (e?.status === 429 || e?.status >= 500) return true;
  return /timed out|timeout|network error|fetch failed|ECONN|ETIMEDOUT|EAI_AGAIN|ffmpeg|upload|storage|download failed|all image providers failed|voice service unavailable|script writer|returned no (image|audio)|error (429|5\d\d)/i.test(m);
}
const MAX_JOB_TRIES = Math.max(1, Number(process.env.MAX_JOB_TRIES || 3));

// Write the real per-video usage (migration 024 columns + usage jsonb).
// Best effort only: before migration 024 is applied these columns do not
// exist and the update fails -- that must never fail or delay a video,
// so it is logged and swallowed. cost_usd (the estimated cost) is
// written separately by finish_video / the failure path as before.
async function saveUsage(job, usage, totalSeconds) {
  if (!usage) return;
  try {
    const full = { ...usage, total_seconds: Math.round(totalSeconds * 10) / 10 };
    const { error } = await db.from("videos").update({
      usage: full,
      images_count: usage.images ?? null,
      voice_chars: usage.voice_chars ?? null,
      voice_calls: usage.voice_calls ?? null,
      voice_provider: usage.voice_provider ?? null,
      script_input_tokens: usage.script_input_tokens ?? null,
      script_output_tokens: usage.script_output_tokens ?? null,
      render_seconds: usage.render_seconds ?? null,
    }).eq("id", job.id);
    if (error) console.warn(`usage not saved (migration 024 applied?): ${error.message}`);
  } catch (e) { console.warn(`usage not saved: ${e.message}`); }
}

async function processOne(job) {
  const t0 = Date.now();
  const log = (s) => console.log(`[${job.id.slice(0, 8)}] ${s}`);
  log(`start: ${job.duration_sec}s ${job.language} ${job.style} (try ${job.attempts})`);
  let result;
  // Live progress -> videos.meta.progress (+ first-picture preview_url),
  // written fire-and-forget and throttled, so the dashboard moves within
  // seconds and the render never waits on a progress write.
  const metaBase = { ...(job.meta ?? {}) };
  let progressChain = Promise.resolve();
  let lastProgressAt = 0;
  const onProgress = ({ previewFile, ...prog }) => {
    const now = Date.now();
    if (!previewFile && now - lastProgressAt < 1500 && prog.pct < 94) return;
    lastProgressAt = now;
    progressChain = progressChain.then(async () => {
      if (previewFile && !metaBase.preview_url) {
        try { metaBase.preview_url = await savePreview(db, `${job.user_id}/previews/${job.id}.img`, previewFile, log); }
        catch (e) { console.warn(`preview skipped: ${e.message}`); }
      }
      const { error } = await db.from("videos").update({
        meta: { ...metaBase, progress: { ...prog, updated_at: new Date().toISOString() } },
      }).eq("id", job.id);
      if (error) console.warn(`progress not saved: ${error.message}`);
    }).catch(() => {});
  };
  onProgress({ stage: "start", pct: 3, label: "Starting your video" });
  let finished = false;
  let priorCost = 0; // API cost of failed tries, added to the final cost
  for (let jobTry = 1; ; jobTry++) {
  try {
    result = await makeVideo(job, log, onProgress);
    if (priorCost) result.cost = Math.round((result.cost + priorCost) * 10000) / 10000;
    const key = `${job.user_id}/${job.id}.mp4`;
    const data = { publicUrl: await saveVideo(db, key, result.file, log) };
    // Record which image provider made each scene (admin cost view); best effort only.
    let row, owner;
    try {
      [{ data: row }, { data: owner }] = await Promise.all([
        db.from("videos").select("meta").eq("id", job.id).single(),
        db.from("profiles").select("email, full_name").eq("id", job.user_id).single(),
      ]);
      await progressChain.catch(() => {});
      await db.from("videos").update({ meta: { ...(row?.meta ?? {}), ...metaBase,
        progress: { stage: "done", pct: 100, label: "Ready", updated_at: new Date().toISOString() },
        image_providers: result.imageProviders ?? [], video_providers: result.videoProviders ?? [],
        visual_mode: result.visualMode ?? "image", ratio: result.ratio ?? "9:16",
        titles: result.titles ?? null, sources: result.sources ?? [] } }).eq("id", job.id);
    } catch (e) { console.warn(`could not save image providers: ${e.message}`); }
    await saveUsage(job, result.usage, (Date.now() - t0) / 1000);
    let finishErr;
    for (let i = 1; i <= 3; i++) {
      const { error } = await db.rpc("finish_video", { p_video: job.id, p_url: data.publicUrl, p_cost: result.cost });
      if (!error) { finishErr = null; break; }
      finishErr = error;
      if (i < 3) await sleep(2 * i);
    }
    if (finishErr) throw finishErr;
    finished = true;
    // "Your video is ready" email AFTER finish_video: the dashboard shows the
    // video ready without waiting for the email round-trip.
    try {
      if (owner?.email && !owner.email.endsWith("@storyvo.internal")) {
        const series = !!row?.meta?.series_id;
        const title = String(job.prompt ?? "").slice(0, 90).replace(/[<>&"]/g, "");
        await sendSeriesEmail({ to: owner.email,
          subject: series ? "Today's series video is ready" : "Your Storyvo video is ready",
          text: `Your video "${title}" is ready.\nDownload: ${data.publicUrl}\nStudio: https://storyvo.online/dashboard`,
          html: `<div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;padding:24px;color:#111">
<p style="font-size:20px;font-weight:800;margin:0 0 4px">Your video is ready 🎬</p>
<p style="color:#555;margin:0 0 18px">"${title}"</p>
<a href="${data.publicUrl}" style="display:inline-block;background:#ff8a4a;color:#1b0f07;font-weight:700;padding:12px 20px;border-radius:12px;text-decoration:none">Download MP4</a>
<p style="margin:18px 0 0"><a href="https://storyvo.online/dashboard" style="color:#ff6b5a">Open your studio</a> to make the next one.</p>
<p style="color:#999;font-size:12px;margin-top:24px">Storyvo · AI short videos from one sentence</p></div>` }, log);
      }
    } catch (e) { console.warn(`ready email skipped: ${e.message}`); }
    log(`done in ${((Date.now() - t0) / 1000).toFixed(0)}s, ${result.seconds.toFixed(1)}s video, cost $${result.cost}`);
    break;
  } catch (e) {
    if (!finished && jobTry < MAX_JOB_TRIES && isTransient(e)) {
      // Automatic retry before any refund: most failures are a busy
      // provider or a one-off hiccup, and the user should simply get
      // their video a little later instead of a failure + refund.
      const waitS = Math.round((jobTry === 1 ? 10 : 30) * (0.7 + Math.random() * 0.6));
      priorCost += e.cost ?? 0;
      log(`try ${jobTry} failed (${String(e?.message ?? e).slice(0, 140)}); retrying in ${waitS}s`);
      onProgress({ stage: "retry", pct: 5, label: "That hit a snag — trying again automatically" });
      if (result?.dir) { await rm(result.dir, { recursive: true, force: true }); result = undefined; }
      await sleep(waitS);
      continue;
    }
    if (finished) { // video is done and recorded; nothing to refund or retry
      console.warn(`[${job.id.slice(0, 8)}] post-finish step failed (video already ready):`, e?.message ?? e);
      break;
    }
    console.error(`[${job.id.slice(0, 8)}] failed:`, e);
    // Keep the real cost + usage even for failed videos, so the admin
    // page shows true spending. The refund itself must always run, so
    // the bookkeeping above it can never throw past this point.
    try { await db.from("videos").update({ cost_usd: e.cost ?? 0 }).eq("id", job.id); }
    catch (e2) { console.warn(`could not save failed cost: ${e2.message}`); }
    await saveUsage(job, e.usage, (Date.now() - t0) / 1000);
    // Keep the RAW error where only the admin can read it (meta.last_error):
    // the public engine log deliberately prints no error detail, so without
    // this the real failure reason is lost and cannot be diagnosed later.
    try {
      const { data: rowNow } = await db.from("videos").select("meta").eq("id", job.id).single();
      await db.from("videos").update({ meta: { ...(rowNow?.meta ?? {}),
        last_error: String(e?.message ?? e).slice(0, 500),
        last_error_at: new Date().toISOString(), job_tries: jobTry } }).eq("id", job.id);
    } catch (e2) { console.warn(`could not save raw error: ${e2.message}`); }
    let rErr;
    for (let i = 1; i <= 3; i++) {
      const { error } = await db.rpc("refund_video", { p_video: job.id, p_error: friendly(e) });
      if (!error) { rErr = null; break; }
      rErr = error;
      if (i < 3) await sleep(2 * i);
    }
    if (rErr) console.error(`[${job.id.slice(0, 8)}] refund failed:`, rErr.message);
    break;
  } finally {
    if (result?.dir) await rm(result.dir, { recursive: true, force: true });
  }
  }
}

console.log(`${config.appName} engine started${config.mock ? " (TEST MODE: no paid APIs)" : ""}`);
// Series/autopilot: queue today's due series videos (migration 011).
try {
  const { data: made, error: sErr } = await db.rpc("claim_due_series");
  if (sErr) console.warn(`series check skipped: ${sErr.message}`);
  else if (made) console.log(`series: queued ${made} video(s)`);
} catch (e) { console.warn(`series check skipped: ${e.message}`); }
// Auto-posting to connected channels, and their views (never stops the engine)
let socialAt = 0;
async function socialWork() {
  if (!SOCIAL) return;
  if (Date.now() - socialAt < 5 * 60e3) return;
  socialAt = Date.now();
  try { await postPending(db); await refreshStats(db); } catch (e) { console.warn(`social skipped: ${e.message}`); }
}
const startedAt = Date.now();
let made = 0;

// ---- Warm-worker mode (no --drain): an always-on process (small VPS /
// Fly / Railway / Cloudflare Container) with ffmpeg+fonts already
// installed, so a new video starts in ~1s instead of paying the GitHub
// Actions cold setup (runner boot + checkout + apt + npm, 20-80s).
// The website can POST /wake (ENGINE_WAKE_URL) to interrupt the idle
// poll instantly; polling stays as the fallback if a wake is missed.
// WORKER_CONCURRENCY videos render at once in this one process: most of
// a render is waiting on script/image/voice APIs, so 2 slots on a
// 2-vCPU box means the second user does not wait for the first video.
// Drain mode (GitHub Actions) keeps exactly 1 slot per job, as before.
const CONCURRENCY = DRAIN ? 1 : Math.max(1, Number(process.env.WORKER_CONCURRENCY || 2));
let wakeResolve = null;
const wake = () => { wakeResolve?.(); wakeResolve = null; };
const sleepWakeable = (s) => Promise.race([
  sleep(s),
  new Promise((r) => { wakeResolve = r; }),
]);
if (!DRAIN) {
  const port = Number(process.env.PORT || 8080);
  const secret = process.env.ENGINE_WAKE_SECRET || "";
  createServer((req, res) => {
    if (req.url === "/healthz") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ ok: true, made, uptime_s: Math.round((Date.now() - startedAt) / 1000) }));
    }
    if (req.url === "/wake" && req.method === "POST") {
      if (secret && req.headers["x-engine-wake-secret"] !== secret) {
        res.writeHead(401); return res.end("no");
      }
      wake();
      res.writeHead(202); return res.end("waking");
    }
    res.writeHead(404); res.end("not found");
  }).listen(port, () => console.log(`warm worker listening on :${port} (/healthz, POST /wake), ${CONCURRENCY} render slot(s)`));
}

async function slotLoop(slot) {
  if (DRAIN && START_JITTER_SECONDS > 0) await sleep(START_JITTER_SECONDS);
  while (!stopping) {
    // Batch limits are checked BEFORE claiming, so a job never holds a video
    // it cannot finish. claim_next_video is atomic (FOR UPDATE SKIP LOCKED)
    // and fair (migration 023 round-robin by user; 024 paid priority lane +
    // per-user concurrency caps; 025 first-video fast lane), so parallel
    // slots/jobs can never take the same video.
    if (DRAIN && MAX_VIDEOS > 0 && made >= MAX_VIDEOS) {
      console.log(`batch limit reached (${made} video(s)); a fresh run continues if the queue is still long`);
      await socialWork();
      break;
    }
    if (DRAIN && CLAIM_CUTOFF_MIN > 0 && Date.now() - startedAt > CLAIM_CUTOFF_MIN * 60e3) {
      console.log(`claim cutoff reached (${CLAIM_CUTOFF_MIN} min, ${made} video(s) made); a fresh run continues if needed`);
      await socialWork();
      break;
    }
    try {
      const { data, error } = await db.rpc("claim_next_video");
      if (error) throw error;
      const job = Array.isArray(data) ? data[0] : data;
      if (job?.id) { made++; await processOne(job); } // social work runs when the queue empties, never between videos
      else if (DRAIN) { await socialWork(); break; }
      else { if (slot === 0) await socialWork(); await sleepWakeable(config.pollSeconds); }
    } catch (e) {
      console.error("engine loop error:", e.message ?? e);
      if (DRAIN) { process.exitCode = 1; break; }
      await sleepWakeable(10);
    }
  }
}
await Promise.all(Array.from({ length: CONCURRENCY }, (_, i) => slotLoop(i)));
console.log("engine stopped");
