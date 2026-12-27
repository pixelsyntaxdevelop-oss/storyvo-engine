// The user's own uploaded song (Music Fan Page). Downloaded from the
// public uploads bucket — the website only ever stores URLs from that
// bucket (cleanUploadUrl in src/lib/video-request.ts), and we re-check
// the shape here so a hand-edited job row cannot point the engine at
// an arbitrary host. A bad song fails the video (credits refunded by
// the caller) rather than silently shipping generated music instead.
import { writeFile } from "node:fs/promises";
import { durationOf, run } from "./ffmpeg.mjs";

const MAX_BYTES = 30 * 1024 * 1024; // route caps uploads at 25 MB

export async function downloadSong(url, file, startSec = 0) {
  const u = String(url ?? "");
  if (!/^https:\/\/[^\s]+\/storage\/v1\/object\/public\/uploads\//.test(u))
    throw new Error("Song link was not accepted. Upload your song again.");
  const res = await fetch(u, { signal: AbortSignal.timeout(120_000) });
  if (!res.ok) throw new Error(`Your song could not be downloaded (${res.status}). Upload it again.`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (!buf.length || buf.length > MAX_BYTES)
    throw new Error("Your song file is empty or too large. Upload a smaller MP3.");
  await writeFile(file, buf);
  // Prove ffmpeg can actually read it before the render depends on it.
  const seconds = await durationOf(file).catch(() => 0);
  if (!(seconds > 0.5))
    throw new Error("That song file could not be read. Try an MP3 or M4A export.");
  // Pre-trim to the chosen start point (e.g. the chorus) into a WAV.
  // Doing it here, not with -ss on the looping render input, keeps the
  // loop restarting exactly at that point and the trim exact
  // (verified against ffmpeg: -ss + -stream_loop breaks atrim).
  const start = Math.min(Math.max(0, Number(startSec) || 0), Math.max(0, seconds - 1));
  const trimmed = `${file}.trim.wav`;
  await run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y",
    ...(start > 0 ? ["-ss", String(start)] : []), "-i", file,
    "-vn", "-c:a", "pcm_s16le", "-ar", "44100", trimmed]);
  return trimmed;
}
