// Makes the sample media the website shows: one video per template, one picture per style,
// and a short clip of every voice. Run once after the API keys are set (about $1 in total):
//
//   GEMINI_API_KEY=... FAL_KEY=... node src/make-samples.mjs            -> ../public/samples
//   MOCK_APIS=1 node src/make-samples.mjs /tmp/samples-test             -> free test run
//
// Then commit public/samples to GitHub so the website can show them.
import { mkdir, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { makeVideo } from "./pipeline.mjs";
import { makeImage, makeVoice, VOICES } from "./media.mjs";
import { run } from "./ffmpeg.mjs";

const out = path.resolve(process.argv[2] ?? new URL("../../public/samples", import.meta.url).pathname);
const only = process.argv[3]; // optional: "templates", "styles" or "voices"

// Same ids, styles and first idea as src/lib/catalog.ts
const TEMPLATES = [
  ["scary-stories", "horror", "The elevator skipped floor 13"],
  ["motivational-stories", "cinematic", "The man rejected by 1,009 restaurants before KFC worked"],
  ["history-facts", "history", "Why the Titanic's lookouts had no binoculars"],
  ["fun-facts", "3d", "Things your body does while you sleep"],
  ["islamic-stories", "islamic", "The spider and the dove at the cave of Thawr"],
  ["bedtime-stories", "childrens-book", "The little cloud who was afraid of thunder"],
  ["true-crime", "noir", "The heist of the century in Antwerp"],
  ["mythology", "fantasy", "Why Medusa turned people to stone"],
  ["what-if", "cinematic", "What if the Moon disappeared tonight"],
  ["relationship-drama", "realistic", "My sister read my diary at my wedding"],
  ["success-mindset", "cinematic", "The 2-minute rule that beats procrastination"],
  ["philosophy", "oil-painting", "Marcus Aurelius on bad days"],
  ["animal-facts", "realistic", "How crows remember faces"],
  ["space-facts", "cinematic", "A day on Venus is longer than its year"],
  ["bible-stories", "oil-painting", "David and Goliath"],
  ["custom", "anime", "Top 5 hidden places in Istanbul"],
];
const STYLES = ["cinematic", "realistic", "3d", "anime", "cartoon", "childrens-book", "comic", "horror", "noir",
  "fantasy", "oil-painting", "pixel-art", "sketch", "claymation", "islamic", "history"];
const CAPTIONS = ["highlight", "scaling", "classic", "reveal"];

let total = 0;
const log = (s) => console.log(s);
// Free tiers allow only a few requests a minute, so wait a little between videos
const pause = () => new Promise((r) => setTimeout(r, Number(process.env.SAMPLE_PAUSE_SECONDS || 0) * 1000));

if (!only || only === "styles") {
  await mkdir(path.join(out, "styles"), { recursive: true });
  for (const [i, s] of STYLES.entries()) {
    const png = path.join(out, "styles", `${s}.png`);
    total += await makeImage({
      prompt: "a friendly storyteller holding an open old book, waist-up portrait, looking at the camera, cozy library background",
      character: "", style: s, seed: 42, file: png, index: i,
    });
    await run("ffmpeg", ["-y", "-i", png, "-vf", "scale=360:-2", "-q:v", "4", path.join(out, "styles", `${s}.jpg`)]);
    await rm(png);
    log(`style ${s} done`);
  }
}

if (!only || only === "voices") {
  await mkdir(path.join(out, "voices"), { recursive: true });
  for (const v of VOICES) {
    const file = path.join(out, "voices", `${v}.mp3`);
    if (existsSync(file)) { log(`voice ${v} already there`); continue; }
    try {
      // language "xx": always the real Gemini voice here, never the backup narrator
      total += await makeVoice({
        text: `Hi, I'm ${v}. Give me your idea, and I'll tell it like a story people can't stop watching.`,
        file, voice: v, language: "xx",
      });
    } catch (e) {
      if (e.status === 429) { log("voice limit reached for today; the rest will be made on the next run"); break; }
      throw e;
    }
    log(`voice ${v} done`);
    await pause();
  }
}

if (!only || only === "templates" || only === "templates-missing") {
  await mkdir(path.join(out, "templates"), { recursive: true });
  for (const [i, [id, style, idea]] of TEMPLATES.entries()) {
    // "templates-missing" only makes the videos that don't exist yet
    if (only === "templates-missing" && existsSync(path.join(out, "templates", `${id}.mp4`))) continue;
    const job = { id, user_id: "samples", prompt: idea, language: "en", style, template: id, duration_sec: 30,
      caption_style: CAPTIONS[i % CAPTIONS.length], voice: VOICES[i % VOICES.length], watermark: false };
    let r;
    try {
      r = await makeVideo(job, (s) => log(`  ${id}: ${s}`));
    } catch (e) {
      log(`template ${id} FAILED: ${String(e.message).slice(0, 200)}`);
      await pause();
      continue;
    }
    total += r.cost;
    // Small, fast-loading copy for the website (the full-size file is only for users)
    await run("ffmpeg", ["-y", "-i", r.file, "-vf", "scale=540:-2", "-c:v", "libx264", "-preset", "veryfast", "-crf", "28",
      "-c:a", "aac", "-b:a", "96k", "-movflags", "+faststart", path.join(out, "templates", `${id}.mp4`)]);
    await run("ffmpeg", ["-y", "-ss", "1.2", "-i", r.file, "-frames:v", "1", "-vf", "scale=540:-2", "-q:v", "4",
      path.join(out, "templates", `${id}.jpg`)]);
    await rm(r.dir, { recursive: true, force: true });
    log(`template ${id} done (${r.seconds.toFixed(1)}s, $${r.cost})`);
    await pause();
  }
}

console.log(`All samples saved in ${out}. Total API cost about $${total.toFixed(2)}`);

// Quick check of the backup narrator (Aura-2): node src/make-samples.mjs <out> aura-test
if (only === "aura-test") {
  const { config } = await import("./config.mjs");
  config.ttsProvider = "aura";
  await mkdir(path.join(out, "backup"), { recursive: true });
  for (const [v, lang] of [["George", "en"], ["Aria", "en"], ["Brian", "es"]]) {
    await makeVoice({
      text: lang === "es" ? "Hola. Dame tu idea y la contaré como una historia que nadie puede dejar de ver." :
        "The elevator skipped floor thirteen.\n\nAnd then, somewhere above me, someone pressed the button again.",
      file: path.join(out, "backup", `${v}-${lang}.mp3`), voice: v, language: lang,
    });
    log(`backup voice ${v} ${lang} done`);
  }
}

// Check that finished videos can be saved to Cloudflare R2: node src/make-samples.mjs <out> r2-test
if (only === "r2-test") {
  const { writeFile: wf } = await import("node:fs/promises");
  const { saveVideo } = await import("./storage.mjs");
  const tmp = path.join(out, "r2-test.mp4");
  await mkdir(out, { recursive: true });
  await wf(tmp, Buffer.alloc(60 * 1024 * 1024, 7)); // 60 MB: bigger than the old 50 MB Supabase limit
  const fakeDb = { storage: { from: () => ({ upload: async () => ({ error: new Error("fell back to Supabase") }) }) } };
  const url = await saveVideo(fakeDb, "test/r2-check.mp4", tmp, log);
  log(`R2 OK: ${url}`);
  await rm(tmp, { force: true });
}
