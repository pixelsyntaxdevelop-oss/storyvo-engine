// Makes one synthetic test video, without the database and without touching
// the real queue. This is what .github/workflows/render-test.yml runs.
// Test mode (free, no API quota):  MOCK_APIS=1 node src/test-render.mjs en 15
// Real APIs cost money/quota, so they need a deliberate opt-in:
//   ALLOW_REAL_TEST=1 GEMINI_API_KEY=... node src/test-render.mjs en 30
import { copyFile, rm } from "node:fs/promises";
import { makeVideo } from "./pipeline.mjs";

if (process.env.MOCK_APIS !== "1" && process.env.ALLOW_REAL_TEST !== "1") {
  console.error("Refusing to spend API quota on a test render. Set MOCK_APIS=1 (free), or ALLOW_REAL_TEST=1 on purpose.");
  process.exit(1);
}

const [language = "en", seconds = "30", prompt = "The lighthouse keeper who saved 40 sailors in the storm of 1898", style = "cinematic", caption_style = "classic", template = "history-facts"] =
  process.argv.slice(2);
const job = { id: "test", user_id: "test", prompt, language, style, duration_sec: Number(seconds), watermark: true, caption_style, template, voice: "George",
  options: JSON.parse(process.env.OPTIONS || "{}") };

const t0 = Date.now();
const r = await makeVideo(job);
const out = `test-${language}-${seconds}s-${caption_style}.mp4`;
await copyFile(r.file, out);
await rm(r.dir, { recursive: true, force: true });
console.log(`saved ${out}: ${r.seconds.toFixed(1)}s video, cost $${r.cost}, made in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
