import { spawn } from "node:child_process";

// Runs ffmpeg/ffprobe and returns what it printed. Throws with the last lines of the log on failure.
export function run(cmd, args, timeoutMs = 18 * 60 * 1000) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, ["-hide_banner", "-loglevel", "error", ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    // A hung ffmpeg must never hold a video (and its engine slot) until
    // the job timeout: kill it and let the retry logic take over. 18 min
    // is far beyond any real encode here (final renders are ~1 min).
    const killer = setTimeout(() => p.kill("SIGKILL"), timeoutMs);
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("error", (e) => { clearTimeout(killer); reject(e); });
    p.on("close", (code, signal) => {
      clearTimeout(killer);
      if (code === 0) resolve(out);
      else reject(new Error(signal === "SIGKILL"
        ? `${cmd} timed out after ${Math.round(timeoutMs / 60000)} minutes and was stopped`
        : `${cmd} failed: ${err.slice(-600)}`));
    });
  });
}

export async function durationOf(file) {
  const out = await run("ffprobe", ["-show_entries", "format=duration", "-of", "default=nw=1:nk=1", file]);
  const d = Number(out.trim());
  if (!Number.isFinite(d) || d <= 0) throw new Error(`Could not read length of ${file}`);
  return d;
}
