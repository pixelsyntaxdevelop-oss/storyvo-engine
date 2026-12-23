// Free tests for AI video clips (no API calls):
//   MOCK_APIS=1 node src/test-video-clips.mjs
// 1) one mock clip at the right size/length with native sound
// 2) a full mock ai_video render (voice + captions + clip sound)
// 3) provider failure -> still-image fallback, video still finishes
//    (run 3 in a child process with MOCK_VIDEO_FAIL=1)
// 4) voice:"none" sound-only render (no narrator, no word captions)
// 5) safety refusal for real-people prompts
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { durationOf, run } from "./ffmpeg.mjs";
import { makeVideo } from "./pipeline.mjs";
import { shapeFor } from "./ratio.mjs";
import { normalizeClip } from "./render.mjs";
import { assertSafePrompt, makeClip, veoSeconds } from "./video-clips.mjs";

if (!process.env.MOCK_APIS) { console.error("Run with MOCK_APIS=1 (free)"); process.exit(1); }
const dir = await mkdtemp(path.join(tmpdir(), "storyvo-clip-test-"));
const p = (n) => path.join(dir, n);
const probe = async (file) => {
  const out = await run("ffprobe", ["-select_streams", "v:0", "-show_entries", "stream=width,height,codec_name",
    "-of", "csv=p=0", file]);
  const [codec, width, height] = out.trim().split(",");
  return { codec, width: Number(width), height: Number(height), seconds: await durationOf(file) };
};
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name} ${extra}`);
  if (!ok) process.exitCode = 1;
};

try {
  check("veoSeconds snaps to 4/6/8", veoSeconds(3) === 4 && veoSeconds(5) === 6 && veoSeconds(9) === 8);

  const shape = shapeFor({ ratio: "9:16" });
  if (process.env.MOCK_VIDEO_FAIL !== "1") {
  const clip = await makeClip({ prompt: "slow push-in, a lighthouse in a storm, no text, no watermark",
    seconds: 4, shape, seed: 7, file: p("raw.mp4") });
  const raw = await probe(p("raw.mp4"));
  check("mock clip size/duration", raw.width === 1080 && raw.height === 1920 && Math.abs(raw.seconds - 4) < 0.3,
    `${raw.width}x${raw.height} ${raw.seconds.toFixed(2)}s provider=${clip.provider} cost=$${clip.cost}`);
  const hasAudio = await normalizeClip({ clip: p("raw.mp4"), seconds: 2.5, file: p("norm.mp4"), shape });
  const norm = await probe(p("norm.mp4"));
  check("normalised clip trimmed + native sound kept", Math.abs(norm.seconds - 2.5) < 0.2 && hasAudio === true,
    `${norm.seconds.toFixed(2)}s audio=${hasAudio}`);

  let refused = false;
  try { assertSafePrompt("a famous celebrity dancing"); } catch (e) { refused = e.safety === true; }
  check("safety refusal (real people)", refused);
  }

  if (process.env.MOCK_VIDEO_FAIL === "1") {
    const r = await makeVideo({ id: "t", user_id: "t", prompt: "The lighthouse keeper", language: "en",
      style: "ai-cinematic", duration_sec: 12, watermark: false, caption_style: "classic",
      template: "custom", voice: "George", options: { ratio: "9:16", mode: "ai_video" } }, () => {});
    const out = await probe(r.file);
    check("provider failure falls back to stills", r.videoProviders.every((x) => x === "still-fallback") && out.width === 1080,
      `providers=${r.videoProviders.join(",")}`);
    await rm(r.dir, { recursive: true, force: true });
  } else {
    const r = await makeVideo({ id: "t", user_id: "t", prompt: "The lighthouse keeper", language: "en",
      style: "ai-cinematic", duration_sec: 12, watermark: false, caption_style: "classic",
      template: "custom", voice: "George", options: { ratio: "16:9", mode: "ai_video" } }, () => {});
    const out = await probe(r.file);
    check("mock ai_video render (16:9, voice+captions)",
      out.width === 1920 && out.height === 1080 && r.videoProviders.every((x) => x === "mock"),
      `${out.width}x${out.height} ${out.seconds.toFixed(1)}s providers=${r.videoProviders.join(",")}`);
    await rm(r.dir, { recursive: true, force: true });

    const r2 = await makeVideo({ id: "t", user_id: "t", prompt: "Rain on a cabin window, tea being poured",
      language: "en", style: "pov-asmr", duration_sec: 12, watermark: false, caption_style: "classic",
      template: "custom", voice: "George", options: { ratio: "9:16", mode: "ai_video", voice: "none" } }, () => {});
    const out2 = await probe(r2.file);
    check("voice:none sound-only render", out2.width === 1080 && Math.abs(out2.seconds - 12) < 0.5,
      `${out2.width}x${out2.height} ${out2.seconds.toFixed(1)}s`);
    await rm(r2.dir, { recursive: true, force: true });

    console.log("running fallback child (MOCK_VIDEO_FAIL=1)...");
    execFileSync(process.execPath, [new URL(import.meta.url).pathname],
      { stdio: "inherit", env: { ...process.env, MOCK_VIDEO_FAIL: "1" } });
  }
} finally {
  await rm(dir, { recursive: true, force: true });
}
console.log(process.exitCode ? "SOME CHECKS FAILED" : "ALL CHECKS PASSED");
