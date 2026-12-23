// Renders every video shape with every caption position, free (mock APIs),
// and saves 3 frames from each render so a human can check nothing is cropped.
//   cd worker && MOCK_APIS=1 node src/test-ratios.mjs [output-dir]
// Output: <ratio>-<position>.mp4 plus <ratio>-<position>-{1,2,3}.jpg frames,
// and a dimensions table printed at the end (checked with ffprobe).
import { copyFile, mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { run } from "./ffmpeg.mjs";
import { makeVideo } from "./pipeline.mjs";
import { RATIO_IDS, SHAPES } from "./ratio.mjs";

if (process.env.MOCK_APIS !== "1") {
  console.error("Refusing to run without MOCK_APIS=1 (this test must stay free).");
  process.exit(1);
}

const outDir = process.argv[2] || "ratio-test-output";
await mkdir(outDir, { recursive: true });
const positions = ["top", "middle", "bottom"];
const rows = [];

for (const ratio of RATIO_IDS) {
  for (const position of positions) {
    const name = `${ratio.replace(":", "x")}-${position}`;
    const job = {
      id: "test", user_id: "test", prompt: "The lighthouse keeper", language: "en",
      style: "cinematic", duration_sec: 15, watermark: true, caption_style: "classic",
      template: "history-facts", voice: "George", options: { ratio, position },
    };
    const r = await makeVideo(job, () => {});
    const mp4 = path.join(outDir, `${name}.mp4`);
    await copyFile(r.file, mp4);
    await rm(r.dir, { recursive: true, force: true });

    const probe = await run("ffprobe", ["-v", "error", "-select_streams", "v:0",
      "-show_entries", "stream=width,height", "-of", "csv=p=0", mp4]);
    const [w, h] = probe.trim().split(",").map(Number);
    const want = SHAPES[ratio];
    const ok = w === want.width && h === want.height;
    rows.push({ ratio, position, size: `${w}x${h}`, ok });

    const times = [1, r.seconds / 2, Math.max(1, r.seconds - 1)];
    for (let i = 0; i < times.length; i++) {
      await run("ffmpeg", ["-y", "-ss", times[i].toFixed(2), "-i", mp4,
        "-frames:v", "1", "-q:v", "4", path.join(outDir, `${name}-${i + 1}.jpg`)]);
    }
    console.log(`${name}: ${w}x${h} ${ok ? "OK" : `WRONG (wanted ${want.width}x${want.height})`}, ${r.seconds.toFixed(1)}s, 3 frames saved`);
  }
}

const bad = rows.filter((r) => !r.ok);
console.log(`\n${rows.length - bad.length}/${rows.length} renders at the right size. Frames in ${outDir}/`);
if (bad.length) process.exit(1);
