import { spawn } from "node:child_process";

// Runs ffmpeg/ffprobe and returns what it printed. Throws with the last lines of the log on failure.
export function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, ["-hide_banner", "-loglevel", "error", ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("error", reject);
    p.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`${cmd} failed: ${err.slice(-600)}`))));
  });
}

export async function durationOf(file) {
  const out = await run("ffprobe", ["-show_entries", "format=duration", "-of", "default=nw=1:nk=1", file]);
  const d = Number(out.trim());
  if (!Number.isFinite(d) || d <= 0) throw new Error(`Could not read length of ${file}`);
  return d;
}
