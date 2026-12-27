import { readFile, rm } from "node:fs/promises";
import { createClient } from "@supabase/supabase-js";
import { checkConfig, config } from "./config.mjs";
import { makeVideo } from "./pipeline.mjs";
import { setQuotaDb } from "./media.mjs";
import { sendSeriesEmail } from "./series.mjs";
import { saveVideo } from "./storage.mjs";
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
// Shared daily free-quota reservation (migration 025, fail-soft until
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
  return `We could not make this video. ${tail}`;
}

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
  try {
    result = await makeVideo(job, log);
    const key = `${job.user_id}/${job.id}.mp4`;
    const data = { publicUrl: await saveVideo(db, key, result.file, log) };
    // Record which image provider made each scene (admin cost view); best effort only.
    let row, owner;
    try {
      [{ data: row }, { data: owner }] = await Promise.all([
        db.from("videos").select("meta").eq("id", job.id).single(),
        db.from("profiles").select("email, full_name").eq("id", job.user_id).single(),
      ]);
      await db.from("videos").update({ meta: { ...(row?.meta ?? {}),
        image_providers: result.imageProviders ?? [], video_providers: result.videoProviders ?? [],
        visual_mode: result.visualMode ?? "image", ratio: result.ratio ?? "9:16",
        titles: result.titles ?? null, sources: result.sources ?? [] } }).eq("id", job.id);
    } catch (e) { console.warn(`could not save image providers: ${e.message}`); }
    await saveUsage(job, result.usage, (Date.now() - t0) / 1000);
    const { error } = await db.rpc("finish_video", { p_video: job.id, p_url: data.publicUrl, p_cost: result.cost });
    if (error) throw error;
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
  } catch (e) {
    console.error(`[${job.id.slice(0, 8)}] failed:`, e);
    // Keep the real cost + usage even for failed videos, so the admin
    // page shows true spending. The refund itself must always run, so
    // the bookkeeping above it can never throw past this point.
    try { await db.from("videos").update({ cost_usd: e.cost ?? 0 }).eq("id", job.id); }
    catch (e2) { console.warn(`could not save failed cost: ${e2.message}`); }
    await saveUsage(job, e.usage, (Date.now() - t0) / 1000);
    const { error: rErr } = await db.rpc("refund_video", { p_video: job.id, p_error: friendly(e) });
    if (rErr) console.error(`[${job.id.slice(0, 8)}] refund failed:`, rErr.message);
  } finally {
    if (result?.dir) await rm(result.dir, { recursive: true, force: true });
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
if (DRAIN && START_JITTER_SECONDS > 0) await sleep(START_JITTER_SECONDS);
while (!stopping) {
  // Batch limits are checked BEFORE claiming, so a job never holds a video
  // it cannot finish. claim_next_video is atomic (FOR UPDATE SKIP LOCKED)
  // and fair (migration 023 round-robin by user; migration 024 adds the
  // paid priority lane, a 10-minute anti-starvation promotion for free
  // videos, and per-user concurrency caps), so parallel jobs can never
  // take the same one and one user's batch cannot block everyone else.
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
    else { await socialWork(); await sleep(config.pollSeconds); }
  } catch (e) {
    console.error("engine loop error:", e.message ?? e);
    if (DRAIN) process.exitCode = 1;
    if (DRAIN) break;
    await sleep(10);
  }
}
console.log("engine stopped");
