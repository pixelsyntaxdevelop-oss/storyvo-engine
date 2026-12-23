import { readFile, rm } from "node:fs/promises";
import { createClient } from "@supabase/supabase-js";
import { checkConfig, config } from "./config.mjs";
import { makeVideo } from "./pipeline.mjs";
import { sendSeriesEmail } from "./series.mjs";

// The engine: takes the next waiting video from the database, makes it, uploads it.
//   node src/index.mjs          -> runs forever (a server such as Railway)
//   node src/index.mjs --drain  -> makes every waiting video, then exits (free GitHub Actions run)
const DRAIN = process.argv.includes("--drain");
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
const sleep = (s) => new Promise((r) => setTimeout(r, s * 1000));
let stopping = false;
process.on("SIGTERM", () => (stopping = true)); // finish the current video, then stop
process.on("SIGINT", () => (stopping = true));

// Messages users see when something goes wrong (their credits are refunded automatically)
function friendly(e) {
  const m = String(e?.message ?? e);
  if (/content rules|safety filter|blocked|free image limit|refunded/i.test(m)) return m;
  return "We could not make this video. Your credits were refunded. Please try again.";
}

async function processOne(job) {
  const t0 = Date.now();
  const log = (s) => console.log(`[${job.id.slice(0, 8)}] ${s}`);
  log(`start: ${job.duration_sec}s ${job.language} ${job.style} (try ${job.attempts})`);
  let result;
  try {
    result = await makeVideo(job, log);
    const key = `${job.user_id}/${job.id}.mp4`;
    const { error: upErr } = await db.storage.from("videos")
      .upload(key, await readFile(result.file), { contentType: "video/mp4", upsert: true });
    if (upErr) throw upErr;
    const { data } = db.storage.from("videos").getPublicUrl(key);
    // Record which image provider made each scene (admin cost view); best effort only.
    try {
      const { data: row } = await db.from("videos").select("meta").eq("id", job.id).single();
      await db.from("videos").update({ meta: { ...(row?.meta ?? {}),
        image_providers: result.imageProviders ?? [], video_providers: result.videoProviders ?? [],
        visual_mode: result.visualMode ?? "image", ratio: result.ratio ?? "9:16",
        titles: result.titles ?? null, sources: result.sources ?? [] } }).eq("id", job.id);
      if (row?.meta?.series_id) {
        const { data: owner } = await db.from("profiles").select("email").eq("id", job.user_id).single();
        if (owner?.email) await sendSeriesEmail({ to: owner.email,
          subject: "Your Storyvo series video is ready",
          text: `Today's series video is ready in your studio: ${data.publicUrl}` }, log);
      }
    } catch (e) { console.warn(`could not save image providers: ${e.message}`); }
    const { error } = await db.rpc("finish_video", { p_video: job.id, p_url: data.publicUrl, p_cost: result.cost });
    if (error) throw error;
    log(`done in ${((Date.now() - t0) / 1000).toFixed(0)}s, ${result.seconds.toFixed(1)}s video, cost $${result.cost}`);
  } catch (e) {
    console.error(`[${job.id.slice(0, 8)}] failed:`, e);
    // keep the real cost even for failed videos, so the admin page shows true spending
    await db.from("videos").update({ cost_usd: e.cost ?? 0 }).eq("id", job.id);
    await db.rpc("refund_video", { p_video: job.id, p_error: friendly(e) });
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
while (!stopping) {
  try {
    const { data, error } = await db.rpc("claim_next_video");
    if (error) throw error;
    const job = Array.isArray(data) ? data[0] : data;
    if (job?.id) await processOne(job);
    else if (DRAIN) break;
    else await sleep(config.pollSeconds);
  } catch (e) {
    console.error("engine loop error:", e.message ?? e);
    if (DRAIN) process.exitCode = 1;
    if (DRAIN) break;
    await sleep(10);
  }
}
console.log("engine stopped");
