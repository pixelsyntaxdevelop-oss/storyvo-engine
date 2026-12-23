// Makes one test video on this computer, without the database.
// Test mode (free):   MOCK_APIS=1 node src/test-render.mjs en 30
// Real APIs (costs ~$0.04): GEMINI_API_KEY=... FAL_KEY=... node src/test-render.mjs en 30 "your topic"
import { copyFile, rm } from "node:fs/promises";
import { makeVideo } from "./pipeline.mjs";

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
