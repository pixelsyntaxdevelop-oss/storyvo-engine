import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { config } from "./config.mjs";
import { durationOf } from "./ffmpeg.mjs";
import { inBatches, makeImage, makeVoice } from "./media.mjs";

// Run at most n jobs at once (keeps FFmpeg from fighting over the CPU).
function limiter(n) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= n || !queue.length) return;
    active++;
    const { fn, ok, bad } = queue.shift();
    fn().then(ok, bad).finally(() => { active--; next(); });
  };
  return (fn) => new Promise((ok, bad) => { queue.push({ fn, ok, bad }); next(); });
}
import { finalVideo, makeWhoosh, normalizeClip, pickMusic, sceneClip, transitionFor, writeCaptions } from "./render.mjs";
import { shapeFor } from "./ratio.mjs";
import { STYLE_LOOKS, styleMode, voiceNone, writeScript } from "./script.mjs";
import { assertSafePrompt, makeClip } from "./video-clips.mjs";
import { STYLE_RECIPES } from "./styles-data.mjs";
import { generateTitles } from "./titles.mjs";
import { writeSourcedScript } from "./search-facts.mjs";
import { findMoments, cutClips } from "./podcast-clipping.mjs";
import { run } from "./ffmpeg.mjs";

async function download(url, file) {
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(120_000) });
      if (!res.ok) throw new Error(`download failed ${res.status}`);
      await writeFile(file, Buffer.from(await res.arrayBuffer()));
      return file;
    } catch (e) {
      lastErr = e;
      if (attempt < 3) await new Promise((r) => setTimeout(r, 1500 * attempt));
    }
  }
  throw lastErr;
}

// One retry for a local encode step: ffmpeg failures here are almost
// always transient (a half-written input, a momentary resource squeeze),
// and redoing one clip is far cheaper than failing the whole video.
async function retryOnce(label, log, fn) {
  try { return await fn(); }
  catch (e) {
    log(`${label} failed once (${String(e.message).slice(0, 100)}), retrying`);
    await new Promise((r) => setTimeout(r, 1000));
    return fn();
  }
}

const TAIL = 0.6; // seconds of quiet after the last word

// prompt -> script -> pictures or AI video shots + voice -> captions + music -> one MP4
// Returns the finished file and the API cost in dollars (at paid prices, even when a free tier was used).
export async function makeVideo(job, log = console.log, onProgress = null) {
  // Live progress for the dashboard (meta.progress): the user sees the
  // script/pictures/voice stages move within seconds instead of staring
  // at a bare "Making..." for the whole render. Best effort only -- a
  // progress write must never slow or fail the video itself.
  const progress = (stage, pct, label, extra = {}) => {
    try { onProgress?.({ stage, pct, label, ...extra }); } catch {}
  };
  const t0 = Date.now();
  const lap = (what) => log(`[time] ${what}: ${((Date.now() - t0) / 1000).toFixed(1)}s elapsed`);
  const dir = await mkdtemp(path.join(tmpdir(), "storyvo-"));
  const p = (name) => path.join(dir, name);
  let cost = 0;
  // Real usage for the admin cost view (migration 024): filled in as each
  // stage runs, returned on success and attached to the error on failure
  // so even a failed video shows what it actually consumed.
  const usage = { images: 0, video_shots: 0, voice_chars: 0, voice_calls: 0,
    voice_provider: null, script_model: null, script_input_tokens: 0,
    script_output_tokens: 0, scenes: 0, render_seconds: 0 };
  const shape = shapeFor(job.options);
  const options = job.options ?? {};
  const recipe = STYLE_RECIPES[job.template] ?? null;
  const animate = options.animate === true && styleMode(job) !== "ai_video";
  const aiVideo = styleMode(job) === "ai_video" || recipe?.mode === "ai_video";
  const noVoice = voiceNone(job) || recipe?.voice === "none";
  let sources = [];
  try {
    assertSafePrompt(job.prompt);
    if (job.template === "podcast-clipping") {
      // User's own long video -> best moments cut to 9:16, joined.
      if (!options.sourceUploadUrl) throw new Error("Podcast Clipping needs your uploaded video.");
      log("finding the best moments");
      await download(options.sourceUploadUrl, p("source.mp4"));
      const moments = await findMoments(p("source.mp4"),
        { maxMoments: 3, targetSec: Math.max(10, Number(job.duration_sec) || 30) });
      const cuts = await cutClips(p("source.mp4"), moments, dir);
      const list = cuts.map((c) => `file '${c.file}'`).join("\n");
      await writeFile(p("list.txt"), list);
      const out = p("final.mp4");
      await run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "concat", "-safe", "0",
        "-i", p("list.txt"), "-c", "copy", "-movflags", "+faststart", out]);
      const seconds = await durationOf(out);
      const titles = await generateTitles({ topic: job.prompt, language: job.language }).catch(() => null);
      usage.render_seconds = Math.round((Date.now() - t0) / 100) / 10;
      return { file: out, dir, cost: 0, seconds, title: "Podcast clip", titles, sources,
        ratio: "9:16", width: 1080, height: 1920, imageProviders: [], videoProviders: ["podcast-clipping"],
        visualMode: "ai_video", usage };
    }
    log("writing script");
    progress("script", 8, "Writing your script");
    let script, scriptCost = 0;
    if (job.draft?.scenes?.length) {
      // Reviewed script from the setup page: use exactly what user approved.
      script = { title: job.draft.title ?? "", character: job.draft.character ?? "",
        scenes: job.draft.scenes.filter((x) => x?.narration?.trim())
          .map((x) => ({ narration: x.narration, speech: x.speech,
            image_prompt: x.image_prompt || x.narration, shot_prompt: x.shot_prompt || x.image_prompt })) };
    } else if (options.search || job.template === "search-the-web") {
      const r = await writeSourcedScript({ topic: job.prompt, language: job.language,
        durationSec: Number(job.duration_sec) || 45 });
      script = r.script; scriptCost = r.cost ?? 0;
      if (r.usage) { usage.script_model = r.usage.model ?? null;
        usage.script_input_tokens = r.usage.inputTokens ?? 0;
        usage.script_output_tokens = r.usage.outputTokens ?? 0; }
      sources = (r.sources ?? []).map((x) => ({ title: x.title ?? x.uri, url: x.uri ?? x.url }));
    } else {
      const r = await writeScript(job);
      script = r.script; scriptCost = r.cost ?? 0;
      if (r.usage) { usage.script_model = r.usage.model ?? null;
        usage.script_input_tokens = r.usage.inputTokens ?? 0;
        usage.script_output_tokens = r.usage.outputTokens ?? 0; }
    }
    cost += scriptCost;
    usage.scenes = script.scenes.length;
    lap("script done");
    progress("script", 20, "Script ready — making pictures and voice", { scenes: script.scenes.length, title: script.title || undefined });
    // Titles are a separate Gemini call: run it alongside images/voice/render
    // instead of serially after the final encode (was pure added wait).
    const titlesP = generateTitles({ script, topic: job.prompt, language: job.language }).catch(() => null);
    const whooshP = makeWhoosh(p("whoosh.wav"), transitionFor(options)?.sfx ?? "whoosh")
      .then(() => p("whoosh.wav"))
      .catch(() => null); // a missing whoosh sound must never fail the video
    const seed = Math.floor(Math.random() * 1e9);
    const spoken = script.scenes.map((s) => s.speech || s.narration);

    // Scene timing: from the real voice track, or an even split of the
    // asked length for sound-only styles (no narrator).
    let scenes;
    let t;
    if (noVoice) {
      const total = Math.max(5, Number(job.duration_sec) || 30);
      const each = total / script.scenes.length;
      scenes = script.scenes.map((s, i) => ({ ...s, start: i * each, speech: each, seconds: each }));
      t = total;
    } else if (aiVideo || animate) {
      // Voice first so each AI shot is generated at its real scene length.
      log("making the voiceover");
      const v = await makeVoice({ text: spoken.join("\n\n"), file: p("voice.mp3"),
        voice: job.voice, language: job.language, options });
      cost += v.cost;
      usage.voice_chars = v.chars; usage.voice_calls = v.calls; usage.voice_provider = v.provider;
      ({ scenes, t } = await timeScenes(script, spoken, p("voice.mp3")));
    }

    const imageProviders = [];
    const videoProviders = [];
    const clipAudio = new Array(script.scenes.length).fill(null);

    if (aiVideo) {
      log(`making ${scenes.length} AI video shots`);
      const nativeSound = options.nativeSound !== false;
      let shotsDone = 0;
      const results = await inBatches(scenes, config.videoConcurrency, async (s, i) => {
        const seconds = s.seconds + (i < scenes.length - 1 ? config.transition : 0);
        const shotPrompt = [
          s.shot_prompt || s.image_prompt,
          script.character ? `Main character (same in every shot): ${script.character}.` : "",
          STYLE_LOOKS[job.style] ?? "",
          `${shape.composition}, no text, no watermark`,
        ].filter(Boolean).join(" ");
        try {
          let imageFile;
          if (options.productImageUrl) {
            imageFile = p("product.img");
            await download(options.productImageUrl, imageFile).catch(() => { imageFile = undefined; });
          }
          const r = await makeClip({ prompt: shotPrompt, imageFile, seconds, shape, seed: seed + i,
            file: p(`raw${i}.mp4`), nativeSound });
          const hasAudio = await normalizeClip({ clip: p(`raw${i}.mp4`), seconds, file: p(`clip${i}.mp4`), shape });
          if (hasAudio && nativeSound) clipAudio[i] = p(`clip${i}.mp4.wav`);
          return r;
        } catch (e) {
          if (e.safety) throw e;
          // One shot failing must never fail the whole video: fall back
          // to the old still-image scene (Ken Burns) for this shot.
          log(`shot ${i + 1} fell back to a still picture (${String(e.message).slice(0, 100)})`);
          const img = await makeImage({ prompt: s.image_prompt, character: script.character,
            style: job.style, seed, file: p(`img${i}.png`), index: i, shape });
          await sceneClip({ image: p(`img${i}.png`), seconds, index: i + seed,
            file: p(`clip${i}.mp4`), shape, options });
          progress("clips", 25 + Math.round((++shotsDone / scenes.length) * 50), `Making scene ${shotsDone} of ${scenes.length}`);
          return { cost: img.cost, provider: "still-fallback" };
        }
      });
      cost += results.reduce((a, r) => a + r.cost, 0);
      videoProviders.push(...results.map((r) => r.provider));
      usage.video_shots = results.filter((r) => r.provider !== "still-fallback").length;
      usage.images += results.filter((r) => r.provider === "still-fallback").length;
    } else {
      // The whole narration is voiced in ONE request (fewer calls = fits
      // free-tier limits), then split across scenes by text length.
      log(`making ${script.scenes.length} images and the voiceover`);
      // Faster: each scene's moving clip starts as soon as its picture and
      // the voice timing are ready, instead of waiting for every picture.
      const voiceP = noVoice ? Promise.resolve(null)
        : makeVoice({ text: spoken.join("\n\n"), file: p("voice.mp3"), voice: job.voice, language: job.language, options });
      const timingP = voiceP.then(async (v) => {
        // sound-only stories keep the even split made above
        if (!noVoice) ({ scenes, t } = await timeScenes(script, spoken, p("voice.mp3")));
        return v;
      });
      timingP.catch(() => {});
      const ffmpegSlot = limiter(config.ffmpegConcurrency);
      const early = [];
      let imagesDone = 0;
      const imageResults = await inBatches(script.scenes, config.imageConcurrency, async (s, i) => {
        const r = await makeImage({ prompt: s.image_prompt, character: script.character, style: job.style, seed, file: p(`img${i}.png`), index: i, shape });
        imagesDone++;
        // First finished picture doubles as the dashboard preview, so the
        // user sees real artwork from their video well before it is ready.
        progress("images", 20 + Math.round((imagesDone / script.scenes.length) * 45),
          `Making pictures ${imagesDone} of ${script.scenes.length}`,
          imagesDone === 1 ? { previewFile: p(`img${i}.png`) } : {});
        if (!animate) {
          // every clip but the last runs a little longer: covered by transition
          early[i] = timingP.then(() => ffmpegSlot(() => retryOnce(`scene ${i + 1} clip`, log, () => sceneClip({
            image: p(`img${i}.png`), seconds: scenes[i].seconds + (i < scenes.length - 1 ? config.transition : 0),
            index: i + seed, file: p(`clip${i}.mp4`), shape, options,
          }))));
          early[i].catch(() => {});
        }
        return r;
      });
      const voice = await timingP;
      cost += imageResults.reduce((a, r) => a + r.cost, 0) + (voice?.cost ?? 0);
      if (voice) { usage.voice_chars = voice.chars; usage.voice_calls = voice.calls;
        usage.voice_provider = voice.provider; }
      usage.images += imageResults.length;
      imageProviders.push(...imageResults.map((r) => r.provider));

      log("animating scenes");
      if (animate) {
        // "Animate every scene": each picture becomes a real AI clip
        // (image-to-video); a failed shot keeps the Ken Burns version.
        const results = await inBatches(scenes, config.videoConcurrency, async (s, i) => {
          const seconds = s.seconds + (i < scenes.length - 1 ? config.transition : 0);
          try {
            const r = await makeClip({ prompt: `${s.shot_prompt || s.image_prompt}, ${shape.composition}, no text, no watermark`,
              imageFile: p(`img${i}.png`), seconds: Math.min(6, Math.max(4, seconds)), shape,
              seed: seed + i, file: p(`raw${i}.mp4`), nativeSound: options.nativeSound !== false });
            const hasAudio = await normalizeClip({ clip: p(`raw${i}.mp4`), seconds, file: p(`clip${i}.mp4`), shape });
            if (hasAudio && options.nativeSound !== false) clipAudio[i] = p(`clip${i}.mp4.wav`);
            return r;
          } catch (e) {
            if (e.safety) throw e;
            log(`scene ${i + 1} kept as moving picture (${String(e.message).slice(0, 80)})`);
            await sceneClip({ image: p(`img${i}.png`), seconds, index: i + seed,
              file: p(`clip${i}.mp4`), shape, options });
            return { cost: 0, provider: "still-fallback" };
          }
        });
        cost += results.reduce((a, r) => a + r.cost, 0);
        videoProviders.push(...results.map((r) => r.provider));
        usage.video_shots = results.filter((r) => r.provider !== "still-fallback").length;
      } else {
        await Promise.all(early);
      }
    }
    lap("images/voice/clips done");
    progress("render", 78, "Pictures and voice ready — putting it together");
    log("adding captions, music and finishing");
    // Sound-only styles get no word captions unless the user turned them on.
    const captionOptions = noVoice && options.captions !== true ? { ...options, captions: false } : options;
    await writeCaptions({ scenes, language: job.language, watermark: job.watermark, captionStyle: job.caption_style,
      options: captionOptions, title: script.title, file: p("captions.ass"), shape });
    const out = p("final.mp4");
    const whooshFile = await whooshP;
    await retryOnce("final render", log, () => finalVideo({
      clips: scenes.map((_, i) => p(`clip${i}.mp4`)), starts: scenes.map((s) => s.start),
      voice: noVoice ? null : p("voice.mp3"), whoosh: whooshFile, captions: p("captions.ass"),
      music: options.music === false ? null : pickMusic(job.style, seed), seconds: t, seed,
      look: options.look ?? "auto", style: job.style, progress: options.progress !== false,
      file: out, shape, options, clipAudio,
    }));
    lap("final render done");
    progress("upload", 94, "Almost done — finishing your video");
    const titles = await titlesP;
    usage.render_seconds = Math.round((Date.now() - t0) / 100) / 10;
    usage.image_providers = imageProviders;
    usage.video_providers = videoProviders;
    return { file: out, dir, cost: Math.round(cost * 10000) / 10000, seconds: t, title: script.title, titles, sources,
      ratio: shape.id, width: shape.width, height: shape.height,
      imageProviders, videoProviders, visualMode: aiVideo || animate ? "ai_video" : "image", usage };
  } catch (e) {
    await rm(dir, { recursive: true, force: true });
    e.cost = Math.round(cost * 10000) / 10000;
    usage.render_seconds = Math.round((Date.now() - t0) / 100) / 10;
    e.usage = usage;
    throw e;
  }
}

async function timeScenes(script, spoken, voiceFile) {
  const speechTotal = await durationOf(voiceFile);
  const weights = spoken.map((x) => x.length + 8);
  const sum = weights.reduce((a, b) => a + b, 0);
  let t = 0;
  const scenes = script.scenes.map((s, i) => {
    const speech = (weights[i] / sum) * speechTotal;
    const last = i === script.scenes.length - 1;
    const scene = { ...s, start: t, speech, seconds: speech + (last ? TAIL : 0) };
    t += speech;
    return scene;
  });
  return { scenes, t: t + TAIL };
}
