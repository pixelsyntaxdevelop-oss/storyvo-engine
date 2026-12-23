// Podcast/long-video clipping: find self-contained moments with ffmpeg
// (silence detection for natural start/end points, scene detection as a
// bonus signal), then cut them to vertical 9:16 1080x1920 clips.
// No API calls - this runs entirely on the local file the user uploaded.
import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { durationOf } from "./ffmpeg.mjs";

function runCapture(cmd, args) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let out = ""; let err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("error", reject);
    p.on("close", (code) => (code === 0 ? resolve({ out, err })
      : reject(new Error(`${cmd} failed: ${err.slice(-500)}`))));
  });
}

export async function probeStreams(file) {
  const { out } = await runCapture("ffprobe", ["-hide_banner", "-loglevel", "error",
    "-show_entries", "stream=codec_type,width,height", "-of", "json", file]);
  const streams = JSON.parse(out)?.streams ?? [];
  const video = streams.find((s) => s.codec_type === "video");
  return {
    hasVideo: Boolean(video),
    hasAudio: streams.some((s) => s.codec_type === "audio"),
    width: video?.width ?? null, height: video?.height ?? null,
    seconds: await durationOf(file),
  };
}

// Silence spans [{start,end}] from ffmpeg silencedetect (stderr, info level).
async function silences(file, { noiseDb = -35, minSilenceSec = 0.7 } = {}) {
  const { err } = await runCapture("ffmpeg", ["-hide_banner", "-nostats",
    "-i", file, "-af", `silencedetect=noise=${noiseDb}dB:d=${minSilenceSec}`,
    "-f", "null", "-"]);
  const spans = [];
  let start = null;
  for (const line of err.split("\n")) {
    const s = /silence_start:\s*([\d.]+)/.exec(line);
    const e = /silence_end:\s*([\d.]+)/.exec(line);
    if (s) start = Number(s[1]);
    if (e && start !== null) { spans.push({ start, end: Number(e[1]) }); start = null; }
  }
  return spans;
}

// Scene-change timestamps from ffmpeg scene detection.
async function sceneCuts(file, threshold = 0.4) {
  const { err } = await runCapture("ffmpeg", ["-hide_banner", "-nostats",
    "-i", file, "-vf", `select='gt(scene,${threshold})',metadata=print`,
    "-an", "-f", "null", "-"]);
  const cuts = [];
  for (const m of err.matchAll(/pts_time:([\d.]+)/g)) cuts.push(Number(m[1]));
  return cuts;
}

const round2 = (n) => Math.round(n * 100) / 100;

// Speech segments are what is left between silences. A good clip is one
// or more whole speech segments (never cut mid-sentence if a silence
// boundary exists) totalling minClipSec..maxClipSec, preferring lengths
// near targetSec and segments containing a scene change (visual variety).
// -> [{ startSec, endSec, durationSec, score, reason }] best first,
//    non-overlapping.
export async function findMoments(file, {
  minClipSec = 15, maxClipSec = 60, targetSec = 35, maxMoments = 5,
} = {}) {
  const meta = await probeStreams(file);
  if (!meta.hasVideo) throw new Error("No video stream found in that file");
  const total = meta.seconds;
  let segments = [];
  if (meta.hasAudio) {
    const spans = await silences(file);
    let cursor = 0;
    for (const span of spans) {
      if (span.start - cursor > 1) segments.push({ start: cursor, end: span.start });
      cursor = Math.max(cursor, span.end);
    }
    if (total - cursor > 1) segments.push({ start: cursor, end: total });
  }
  let cuts = [];
  try { cuts = await sceneCuts(file); } catch { cuts = []; }

  const candidates = [];
  if (segments.length) {
    for (let i = 0; i < segments.length; i++) {
      let end = segments[i].end;
      for (let j = i; j < segments.length; j++) {
        end = segments[j].end;
        const dur = end - segments[i].start;
        if (dur > maxClipSec) break;
        if (dur >= minClipSec) {
          const sceneBonus = cuts.filter((c) => c > segments[i].start && c < end).length;
          candidates.push({
            startSec: round2(segments[i].start), endSec: round2(end),
            durationSec: round2(dur),
            score: round2(100 - Math.abs(dur - targetSec) + Math.min(10, sceneBonus * 2)),
            reason: `complete speech between pauses${sceneBonus ? `, ${sceneBonus} scene change(s)` : ""}`,
          });
        }
      }
    }
  }
  if (!candidates.length) {
    // No usable silence structure (music, constant noise, very short
    // file): fall back to even windows, snapped to scene cuts when near.
    const win = Math.min(maxClipSec, Math.max(minClipSec, Math.min(targetSec, total)));
    for (let start = 0; start + Math.min(minClipSec, total) <= total; start += win) {
      const end = Math.min(total, start + win);
      candidates.push({
        startSec: round2(start), endSec: round2(end), durationSec: round2(end - start),
        score: round2(50 - Math.abs(end - start - targetSec)),
        reason: "even window (no clear pauses found)",
      });
      if (end >= total) break;
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  const picked = [];
  for (const c of candidates) {
    if (picked.length >= maxMoments) break;
    if (picked.some((p) => c.startSec < p.endSec && c.endSec > p.startSec)) continue;
    picked.push(c);
  }
  return picked.sort((a, b) => a.startSec - b.startSec);
}

// Cut moments to vertical 1080x1920 MP4s (centre crop, H.264 + AAC,
// faststart). Returns [{ ...moment, file }].
export async function cutClips(file, moments, outDir) {
  if (!Array.isArray(moments) || !moments.length) throw new Error("cutClips needs at least one moment");
  const meta = await probeStreams(file);
  await mkdir(outDir, { recursive: true });
  const results = [];
  for (const [i, m] of moments.entries()) {
    const start = Math.max(0, Number(m.startSec) || 0);
    const dur = Math.max(1, (Number(m.endSec) || start + 1) - start);
    const out = path.join(outDir, `clip-${i + 1}.mp4`);
    const args = ["-hide_banner", "-loglevel", "error", "-y",
      "-ss", String(start), "-i", file, "-t", String(dur),
      "-vf", "scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,fps=30",
      "-c:v", "libx264", "-preset", "medium", "-crf", "20", "-pix_fmt", "yuv420p"];
    if (meta.hasAudio) args.push("-c:a", "aac", "-b:a", "160k", "-ar", "48000");
    else args.push("-an");
    args.push("-movflags", "+faststart", out);
    await runCapture("ffmpeg", args);
    results.push({ ...m, file: out });
  }
  return results;
}
