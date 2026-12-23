// Free tests for the batch-2 worker modules (no API calls, no spend):
//   node src/test-batch2.mjs        (forces MOCK_APIS=1 itself)
// Covers make-showcase (dry-run, budget refusal, one mock style),
// clone-video (rights + SSRF guard + mock structure), podcast-clipping
// (generated test video), search-facts (mock + grounding parser),
// titles (fallback), series (schedule + email-not-configured).
process.env.MOCK_APIS = "1";
delete process.env.RESEND_API_KEY;
delete process.env.EMAIL_FROM;

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileP = promisify(execFile);
const here = path.dirname(new URL(import.meta.url).pathname);

let failures = 0;
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${extra ? ` ${extra}` : ""}`);
  if (!ok) failures++;
};
const throws = async (fn) => { try { await fn(); return null; } catch (e) { return e; } };

const { loadStyles, estimateCost } = await import("./make-showcase.mjs");
const { analyseStructure, validateCloneUrl, isBlockedIp } = await import("./clone-video.mjs");
const { findMoments, cutClips, probeStreams } = await import("./podcast-clipping.mjs");
const { writeSourcedScript, parseGrounding } = await import("./search-facts.mjs");
const { generateTitles } = await import("./titles.mjs");
const { nextRun, dueSeries, sendSeriesEmail } = await import("./series.mjs");
const { run } = await import("./ffmpeg.mjs");

const dir = await mkdtemp(path.join(tmpdir(), "storyvo-batch2-"));
try {
  // ---- showcase: style loading + estimate -------------------------------
  const styles = await loadStyles();
  check("showcase loads styles with examples",
    styles.length >= 5 && styles.every((s) => s.id && s.examples[0]),
    `(${styles.length} styles: ${styles.slice(0, 3).map((s) => s.id).join(",")}...)`);
  check("showcase mock estimate is $0", estimateCost(styles[0], 12) === 0);

  const runShowcase = (args, env) => execFileP(process.execPath,
    [path.join(here, "make-showcase.mjs"), ...args],
    { env: { ...process.env, ...env }, timeout: 300_000 })
    .then((r) => ({ code: 0, out: r.stdout + r.stderr }))
    .catch((e) => ({ code: e.code ?? 1, out: `${e.stdout ?? ""}${e.stderr ?? ""}` }));

  const dry = await runShowcase(["--dry-run", "--only", styles[0].id],
    { MOCK_APIS: "", SHOWCASE_BUDGET_USD: "" });
  check("showcase --dry-run prints estimate, spends nothing",
    dry.code === 0 && /total estimated cost/.test(dry.out) && /dry run/.test(dry.out));

  const refused = await runShowcase(["--only", styles[0].id, "--out", path.join(dir, "nope")],
    { MOCK_APIS: "", SHOWCASE_BUDGET_USD: "" });
  check("showcase REFUSES real run without SHOWCASE_BUDGET_USD",
    refused.code !== 0 && /REFUSING/.test(refused.out), `(exit ${refused.code})`);

  const mockOut = path.join(dir, "showcase");
  const mock = await runShowcase(["--only", styles[0].id, "--out", mockOut],
    { MOCK_APIS: "1", SHOWCASE_BUDGET_USD: "" });
  const mp4 = path.join(mockOut, `${styles[0].id}.mp4`);
  const webm = path.join(mockOut, `${styles[0].id}.webm`);
  const webp = path.join(mockOut, "cinematic.webp");
  check("showcase mock style made mp4+webm+webp",
    mock.code === 0 && existsSync(mp4) && existsSync(webm) && existsSync(webp),
    mock.code === 0 ? "" : mock.out.slice(-300));
  if (existsSync(mp4)) {
    const size = (await stat(mp4)).size;
    const probe = await run("ffprobe", ["-show_entries", "stream=codec_type,codec_name,width,height",
      "-of", "csv=p=0", mp4]);
    check("showcase mp4 is 720x1280 h264, no audio, under 1.5MB",
      /h264,video,720,1280/.test(probe) && !/audio/.test(probe) && size < 1.5 * 1024 * 1024,
      `(${(size / 1024).toFixed(0)} KB, ${probe.trim().replace(/\n/g, " | ")})`);
  }
  const again = await runShowcase(["--only", "cinematic", "--out", mockOut], { MOCK_APIS: "1" });
  check("showcase skips existing previews",
    again.code === 0 && /1 already done/.test(again.out));

  // ---- generated test video (speech bursts + pauses, colour changes) ----
  const testVideo = path.join(dir, "podcast.mp4");
  await run("ffmpeg", ["-y",
    "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=15:duration=45",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=45",
    "-af", "volume='if(between(t,2,14)+between(t,17,32)+between(t,35,44),0.8,0)':eval=frame",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-shortest", testVideo]);

  // ---- clone-video -------------------------------------------------------
  const noRights = await throws(() => analyseStructure({ file: testVideo }));
  check("clone refuses without rightsConfirmed", noRights?.code === "RIGHTS_REQUIRED");
  check("clone SSRF: http rejected",
    Boolean(await throws(() => validateCloneUrl("http://example.com/v.mp4"))));
  check("clone SSRF: loopback IP rejected",
    Boolean(await throws(() => validateCloneUrl("https://127.0.0.1/v.mp4"))));
  check("clone SSRF: IPv6 loopback + metadata IP rejected",
    Boolean(await throws(() => validateCloneUrl("https://[::1]/v.mp4"))) &&
    isBlockedIp("169.254.169.254") && isBlockedIp("10.0.0.5") &&
    isBlockedIp("::ffff:192.168.1.1") && !isBlockedIp("1.2.3.4"));
  check("clone SSRF: localhost name rejected",
    Boolean(await throws(() => validateCloneUrl("https://localhost/v.mp4"))));
  const privateDns = await throws(() => validateCloneUrl("https://videos.example.com/v.mp4",
    { lookup: async () => [{ address: "192.168.0.9", family: 4 }] }));
  check("clone SSRF: hostname resolving to private IP rejected", Boolean(privateDns));
  const publicDns = await validateCloneUrl("https://videos.example.com/v.mp4",
    { lookup: async () => [{ address: "1.2.3.4", family: 4 }] });
  check("clone SSRF: public https URL accepted", publicDns.hostname === "videos.example.com");
  const structure = await analyseStructure({ file: testVideo, rightsConfirmed: true });
  check("clone mock structure shape",
    structure.mock === true && structure.hook.type && structure.shots.length >= 3 &&
    structure.pacing.cutsPerMinute > 0 && structure.doNotCopy.includes("source footage"),
    `(${structure.shots.length} shots, ${structure.durationSec}s)`);

  // ---- podcast-clipping ---------------------------------------------------
  const moments = await findMoments(testVideo, { minClipSec: 10, maxClipSec: 30, maxMoments: 3 });
  check("podcast findMoments finds speech moments",
    moments.length >= 1 && moments.every((m) => m.durationSec >= 10 && m.durationSec <= 30),
    `(${moments.map((m) => `${m.startSec}-${m.endSec}s`).join(", ")})`);
  const clips = await cutClips(testVideo, moments.slice(0, 1), path.join(dir, "clips"));
  const clipMeta = await probeStreams(clips[0].file);
  check("podcast cutClips makes 1080x1920 clip",
    clipMeta.width === 1080 && clipMeta.height === 1920 && clipMeta.hasAudio,
    `(${clipMeta.width}x${clipMeta.height} ${clipMeta.seconds.toFixed(1)}s)`);

  // ---- search-facts -------------------------------------------------------
  const sourced = await writeSourcedScript({ topic: "the 38-minute war", durationSec: 30 });
  check("search-facts mock returns script + sources",
    sourced.mock === true && sourced.script.scenes.length >= 3 && sourced.sources.length >= 1);
  const parsed = parseGrounding({
    candidates: [{ groundingMetadata: {
      webSearchQueries: ["q1"],
      searchEntryPoint: { renderedContent: "<div>widget</div>" },
      groundingChunks: [{ web: { uri: "https://a.example/x", title: "A" } },
        { web: { uri: "https://b.example/y", title: "B" } }],
      groundingSupports: [{ segment: { startIndex: 0, endIndex: 10, text: "claim" },
        groundingChunkIndices: [1] }],
    } }],
  });
  check("search-facts parseGrounding chunks/supports/queries",
    parsed.sources.length === 2 && parsed.citations[0].sourceIndices[0] === 1 &&
    parsed.queries[0] === "q1" && parsed.searchSuggestionsHtml.includes("widget"));
  const parsedIx = parseGrounding({ steps: [
    { type: "google_search_call", arguments: { queries: ["q2"] } },
    { type: "model_output", content: [{ type: "text", text: "Spain won.",
      annotations: [{ type: "url_citation", url: "https://c.example/z", title: "C",
        start_index: 0, end_index: 10 }] }] },
  ] });
  check("search-facts parseGrounding interactions annotations",
    parsedIx.sources.length === 1 && parsedIx.citations.length === 1 && parsedIx.queries[0] === "q2");

  // ---- titles -------------------------------------------------------------
  const titles = await generateTitles({
    topic: "Why the Titanic lookouts had no binoculars",
    script: { scenes: [{ narration: "The lookouts had no binoculars that night." },
      { narration: "The key to the locker was missing." }] },
  });
  check("titles fallback shape + limits",
    titles.youtube.titles.length >= 1 && titles.youtube.titles.every((t) => t.length <= 100) &&
    titles.tiktok.caption.length <= 2200 && titles.hashtags.every((h) => /^#[a-z0-9]+$/.test(h)),
    `("${titles.youtube.titles[0]}" ${titles.hashtags.join(" ")})`);

  // ---- series -------------------------------------------------------------
  // 09:00 Dubai (UTC+4) = 05:00 UTC.
  const daily = { id: "s1", frequency: "daily", time: "09:00", utcOffsetMinutes: 240 };
  check("series nextRun daily with UTC offset",
    nextRun(daily, new Date("2026-12-22T04:00:00Z")).toISOString() === "2026-12-22T05:00:00.000Z" &&
    nextRun(daily, new Date("2026-12-22T06:00:00Z")).toISOString() === "2026-12-23T05:00:00.000Z");
  const weekly = { id: "s2", frequency: "weekly", time: "10:00", utcOffsetMinutes: 0, daysOfWeek: [1] };
  check("series nextRun weekly (Mondays)",
    nextRun(weekly, new Date("2026-12-22T00:00:00Z")).getUTCDay() === 1);
  const due = dueSeries([
    { ...daily, lastRunAt: "2026-12-21T05:00:00Z" },
    { ...daily, id: "done", lastRunAt: "2026-12-22T05:00:00Z" },
    { ...daily, id: "off", enabled: false },
  ], new Date("2026-12-22T06:00:00Z"));
  check("series dueSeries picks only due+enabled",
    due.length === 1 && due[0].series.id === "s1");
  const email = await sendSeriesEmail({ to: "owner@example.com", subject: "Ready", text: "hi" }, () => {});
  check("series email without env returns sent:false",
    email.sent === false && /not configured/.test(email.reason));
} finally {
  await rm(dir, { recursive: true, force: true });
}

console.log(failures ? `${failures} CHECK(S) FAILED` : "ALL CHECKS PASSED");
process.exit(failures ? 1 : 0);
