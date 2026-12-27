import { existsSync, readdirSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { config } from "./config.mjs";
import { run } from "./ffmpeg.mjs";
import { shapeFor } from "./ratio.mjs";

// Latin scripts use Montserrat Black (the usual short-video caption font).
// Urdu uses Naskh: the subtitle renderer (libass) shows Nastaliq fonts as empty boxes.
const FONTS = {
  ur: "Noto Naskh Arabic",
  ar: "Noto Naskh Arabic",
  hi: "Noto Sans Devanagari",
};
const fontFor = (lang) => FONTS[lang] ?? "Montserrat Black";
const NO_CAPS = new Set(["ur", "ar", "hi"]); // scripts with no upper case

// ---------- Moving pictures: slow zoom / pan so still images feel alive ----------
// Camera intensity scales every move: calm = half, normal = as before,
// energetic = 1.6x. With no camera option at all the moves are exactly the
// original seven, so old videos render the same as before.
export const CAMERA_INTENSITY = { calm: 0.6, normal: 1, energetic: 1.5 };
const n = (x) => String(Math.round(x * 1000) / 1000);
// Every move now travels on two axes (zoom + pan/tilt) with a smooth
// ease-in-out, and the default strength is higher, so pictures clearly move
// like a camera shot instead of looking like a still.
const E = (f) => `(0.5-0.5*cos(PI*on/${f}))`; // eased 0 -> 1 over the scene
const zc = (z) => `min(${z},1.6)`;
const MOVES = [
  // push in, drifting right
  (f, k) => `zoompan=z='${zc(`1.05+${n(0.24 * k)}*${E(f)}`)}':x='(iw-iw/zoom)*(0.3+0.35*${E(f)})':y='(ih-ih/zoom)*0.45'`,
  // pull back, drifting left
  (f, k) => `zoompan=z='${zc(`1.05+${n(0.24 * k)}*(1-${E(f)})`)}':x='(iw-iw/zoom)*(0.7-0.35*${E(f)})':y='(ih-ih/zoom)*0.5'`,
  // pan right with a slow push
  (f, k) => `zoompan=z='${zc(`${n(1.14 + 0.06 * k)}+${n(0.06 * k)}*${E(f)}`)}':x='(iw-iw/zoom)*${E(f)}':y='(ih-ih/zoom)*0.5'`,
  // tilt up, revealing the top
  (f, k) => `zoompan=z='${zc(`${n(1.12 + 0.08 * k)}+${n(0.08 * k)}*${E(f)}`)}':x='(iw-iw/zoom)*0.5':y='(ih-ih/zoom)*(1-${E(f)})'`,
  // pan left with a slow push
  (f, k) => `zoompan=z='${zc(`${n(1.14 + 0.06 * k)}+${n(0.06 * k)}*${E(f)}`)}':x='(iw-iw/zoom)*(1-${E(f)})':y='(ih-ih/zoom)*0.45'`,
  // push in on the upper third (faces, subjects)
  (f, k) => `zoompan=z='${zc(`1.04+${n(0.3 * k)}*${E(f)}`)}':x='(iw-iw/zoom)*0.5':y='(ih-ih/zoom)*(0.45-0.2*${E(f)})'`,
  // diagonal drift, bottom-left to top-right
  (f, k) => `zoompan=z='${zc(`${n(1.16 + 0.06 * k)}`)}':x='(iw-iw/zoom)*${E(f)}':y='(ih-ih/zoom)*(1-${E(f)})'`,
  // tilt down with a push
  (f, k) => `zoompan=z='${zc(`${n(1.1 + 0.08 * k)}+${n(0.1 * k)}*${E(f)}`)}':x='(iw-iw/zoom)*0.5':y='(ih-ih/zoom)*${E(f)}'`,
];
// Extra moves, added when the user picked a camera intensity.
const NEW_MOVES = [
  // handheld push: slow zoom with a gentle sway
  (f, k) => `zoompan=z='${zc(`1.1+${n(0.15 * k)}*${E(f)}`)}':x='(iw-iw/zoom)*(0.5+0.08*sin(on/11))':y='(ih-ih/zoom)*(0.5+0.06*cos(on/13))'`,
  // zoom pulse around the middle of the scene (emphasis moment)
  (f, k) => `zoompan=z='${zc(`${n(1.07 + 0.03 * k)}+${n(0.12 * k)}*exp(-pow(on-${Math.round(f * 0.4)},2)/${Math.max(1, Math.round(2 * (f * 0.09) ** 2))})`)}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)'`,
];

export async function sceneClip({ image, seconds, index, file, shape, options = {} }) {
  const { width: W, height: H } = shape ?? shapeFor();
  const { fps } = config;
  const frames = Math.max(1, Math.round(seconds * fps));
  const k = CAMERA_INTENSITY[options.camera] ?? 1;
  const moves = options.camera ? [...MOVES, ...NEW_MOVES] : MOVES;
  // Upscale first (2x) so the zoom moves smoothly instead of shaking
  const vf = [
    `scale=${W * 2}:${H * 2}:force_original_aspect_ratio=increase`,
    `crop=${W * 2}:${H * 2}`,
    `${moves[index % moves.length](frames, k)}:d=${frames}:s=${W}x${H}:fps=${fps}`,
    "format=yuv420p",
  ].join(",");
  await run("ffmpeg", ["-y", "-loop", "1", "-i", image, "-vf", vf, "-frames:v", String(frames),
    "-c:v", "libx264", "-preset", "ultrafast", "-crf", "18", "-threads", "2", "-r", String(fps), "-an", file]);
}

// This scene's piece of the voice track (padded with silence at the very end)
export async function sceneAudio({ voice, from = 0, seconds, file }) {
  await run("ffmpeg", ["-y", "-ss", from.toFixed(3), "-i", voice, "-af", `apad,atrim=0:${seconds.toFixed(3)}`,
    "-ar", "44100", "-ac", "2", file]);
}

// Normalise a real AI video clip to the same contract as sceneClip():
// exact shape size, fps, yuv420p, exact duration (trim long clips, freeze
// the last frame of short ones). The clip's own sound, if it has any, is
// saved next to it as <file>.wav so finalVideo can mix it in; returns
// true when there is native sound to mix.
export async function normalizeClip({ clip, seconds, file, shape }) {
  const { width: W, height: H } = shape ?? shapeFor();
  const vf = [
    `scale=${W}:${H}:force_original_aspect_ratio=increase`,
    `crop=${W}:${H}`,
    `fps=${config.fps}`,
    `tpad=stop_mode=clone:stop_duration=${seconds.toFixed(3)}`,
    `trim=0:${seconds.toFixed(3)}`,
    "setpts=PTS-STARTPTS",
    "format=yuv420p",
  ].join(",");
  await run("ffmpeg", ["-y", "-i", clip, "-vf", vf, "-an",
    "-c:v", "libx264", "-preset", "ultrafast", "-crf", "18", "-threads", "2", "-r", String(config.fps), file]);
  try {
    await run("ffmpeg", ["-y", "-i", clip, "-vn", "-af", `apad,atrim=0:${seconds.toFixed(3)}`,
      "-ar", "44100", "-ac", "2", `${file}.wav`]);
    return true;
  } catch {
    return false; // silent clip (e.g. fal Wan): nothing to mix
  }
}

// ---------- Captions (ASS subtitles) ----------
const esc = (s) => s.replace(/\\/g, "＼").replace(/[{}]/g, "").replace(/\s+/g, " ").trim();
const ts = (t) => {
  const cs = Math.max(0, Math.round(t * 100));
  const h = Math.floor(cs / 360000);
  const m = Math.floor((cs % 360000) / 6000);
  const s = Math.floor((cs % 6000) / 100);
  return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(cs % 100).padStart(2, "0")}`;
};

// Every word gets its own moment, timed by its length inside the spoken part of the scene.
// Words are grouped into bites of 3 (2 for long words) that sit on screen together.
// Visible letters only: Devanagari/Urdu combining marks are not extra
// letters. Counting raw string length made Hindi/Urdu caption groups break
// after 1-2 words (flashing too fast) and skewed word timing.
const visibleLetters = (w) => (String(w).match(/\p{L}|\p{N}/gu) ?? []).length;
function timeWords(text, start, seconds, maxWords = 3, maxLetters = 16) {
  const words = esc(text).split(" ").filter(Boolean);
  const weight = (w) => visibleLetters(w) + 2 +
    (/[,;:]$/.test(w) ? 2 : 0) + (/[.!?।۔]$/.test(w) ? 4 : 0); // pauses after punctuation
  const total = words.reduce((s, w) => s + weight(w), 0) || 1;
  let t = start;
  const timed = words.map((w) => {
    const d = (weight(w) / total) * seconds;
    const x = { word: w, start: t, end: t + d };
    t += d;
    return x;
  });
  const groups = [];
  let g = [];
  for (const w of timed) {
    g.push(w);
    const letters = g.reduce((s, x) => s + visibleLetters(x.word), 0);
    if (g.length === maxWords || letters > maxLetters) { groups.push(g); g = []; }
  }
  if (g.length) groups.push(g);
  return groups;
}

// Colours in ASS are &HBBGGRR&
const ACCENT = "&H47B5FF&"; // Storyvo amber #ffb547
const BLACK = "&H000000&";

const YELLOW = "&H00E6FF&"; // #ffe600
const CYAN = "&HFFF04D&";   // #4df0ff

// Highlight colours users can pick (ASS &HBBGGRR&)
export const CAPTION_COLORS = {
  amber: "&H47B5FF&", yellow: "&H00E6FF&", cyan: "&HFFF04D&",
  pink: "&HA24DFF&", green: "&H6DFF8A&", white: "&HFFFFFF&",
};
// Caption fonts users can pick. The family must be installed where FFmpeg
// runs (GitHub Actions image + local); unknown/missing fonts fall back in
// libass. Arabic/Urdu and Hindi keep script-safe fonts (see writeCaptions).
export const CAPTION_FONTS = {
  montserrat: "Montserrat Black", poppins: "Poppins ExtraBold", inter: "Inter ExtraBold",
  bebas: "Bebas Neue", cairo: "Cairo ExtraBold", vazirmatn: "Vazirmatn ExtraBold",
  baloo: "Baloo 2 ExtraBold", mukta: "Mukta ExtraBold",
};
// Safe keyword -> emoji list for the "emoji" caption style (English keywords).
const EMOJI = { money: "💰", fire: "🔥", love: "❤️", heart: "❤️", star: "⭐", king: "👑",
  queen: "👑", ghost: "👻", scary: "😱", fear: "😱", night: "🌙", moon: "🌙", sun: "☀️",
  sea: "🌊", ocean: "🌊", ship: "🚢", storm: "⛈️", rain: "🌧️", snow: "❄️", cat: "🐱",
  dog: "🐶", lion: "🦁", gold: "🏆", win: "🏆", winner: "🏆", secret: "🤫", magic: "✨",
  time: "⏰", world: "🌍", baby: "👶", happy: "😊", sad: "😢", angry: "😠", food: "🍔",
  home: "🏠", house: "🏠", book: "📖", story: "📖", light: "💡", dark: "🌑", death: "💀",
  war: "⚔️", sword: "⚔️", mountain: "⛰️", forest: "🌲", city: "🏙️", car: "🚗", plane: "✈️" };
const withEmoji = (word) => {
  const e = EMOJI[word.toLowerCase().replace(/[^a-z]/g, "")];
  return e ? `${word} ${e}` : word;
};
// Per-letter colour ramp (ASS has no true gradient text; this approximates it).
function gradientWord(word, from, to) {
  const rgb = (c) => [parseInt(c.slice(6, 8), 16), parseInt(c.slice(4, 6), 16), parseInt(c.slice(2, 4), 16)];
  const [r1, g1, b1] = rgb(from); const [r2, g2, b2] = rgb(to);
  const chars = [...word];
  return chars.map((ch, i) => {
    const t = chars.length > 1 ? i / (chars.length - 1) : 0;
    const hex = (v) => Math.round(v).toString(16).padStart(2, "0").toUpperCase();
    return `{\\1c&H${hex(b1 + (b2 - b1) * t)}${hex(g1 + (g2 - g1) * t)}${hex(r1 + (r2 - r1) * t)}&}${ch}`;
  }).join("") + "{\\r}";
}

// The caption looks users can pick on the setup page
function captionEvents(groups, style, upper, scale = 1, opts = {}) {
  // Per-letter styles (gradient, typewriter) split Devanagari conjuncts and
  // break Arabic/Urdu letter joining, so Hindi/Urdu/Arabic captions came
  // out with broken, wrong-looking words. For those scripts the same looks
  // are done per word instead, keeping every word's shaping intact.
  if (opts.complexScript && style === "gradient") style = "highlight";
  if (opts.complexScript && style === "typewriter") style = "reveal";
  const accent = CAPTION_COLORS[opts.captionColor] ?? ACCENT;
  const out = [];
  const fmt = (w) => (upper ? w.toUpperCase() : w);
  const line = (start, end, text) => `Dialogue: 0,${ts(start)},${ts(end)},Caption,,0,0,0,,${text}`;
  for (const g of groups) {
    const gStart = g[0].start;
    const gEnd = g.at(-1).end;
    const words = g.map((w) => fmt(w.word));
    if (style === "classic") {
      out.push(line(gStart, gEnd, `{\\fad(60,0)}${words.join(" ")}`));
      continue;
    }
    if (style === "minimal") {
      out.push(line(gStart, gEnd, `{\\fad(120,80)\\bord0\\shad2\\fs${Math.round(78 * scale)}}${g.map((w) => w.word).join(" ")}`));
      continue;
    }
    if (style === "karaoke") {
      // each word fills with the accent colour as it is spoken (\kf sweep)
      const text = g.map((w) => `{\\kf${Math.max(1, Math.round((w.end - w.start) * 100))}}${fmt(w.word)}`).join(" ");
      out.push(line(gStart, gEnd, `{\\1c${accent}\\2c&HFFFFFF&}${text}`));
      continue;
    }
    if (style === "typewriter") {
      const full = words.join(" ");
      const chars = [...full];
      const step = (gEnd - gStart) / Math.max(1, chars.length);
      for (let i = 1; i <= chars.length; i++) {
        out.push(line(gStart + step * (i - 1), i === chars.length ? gEnd : gStart + step * i,
          `{\\bord0\\shad2}${chars.slice(0, i).join("")}▌`));
      }
      continue;
    }
    if (style === "emoji") {
      out.push(line(gStart, gEnd, `{\\fad(60,0)}${g.map((w) => withEmoji(fmt(w.word))).join(" ")}`));
      continue;
    }
    if (style === "subtitle-bar") {
      out.push(line(gStart, gEnd, `{\\fad(80,40)\\bord12\\3c&H000000&\\shad0\\fs${Math.round(72 * scale)}}${g.map((w) => w.word).join(" ")}`));
      continue;
    }
    if (style === "comic") {
      out.push(line(gStart, gEnd, `{\\fad(40,0)\\frz-2\\bord14\\3c&HFFFFFF&\\1c&H000000&\\shad0}${words.join(" ")}`));
      continue;
    }
    if (style === "outline") {
      out.push(line(gStart, gEnd, `{\\fad(60,0)\\1a&HFF&\\3c&HFFFFFF&\\bord${Math.max(3, Math.round(5 * scale))}\\shad0}${words.join(" ")}`));
      continue;
    }
    if (style === "gradient") {
      out.push(line(gStart, gEnd, `{\\fad(60,0)}${words.map((w) => gradientWord(w, accent, CYAN)).join(" ")}`));
      continue;
    }
    if (style === "hormozi") {
      // one huge word in the centre of the screen
      for (const w of g) {
        out.push(line(w.start, w.end, `{\\an5\\fs${Math.round(170 * scale)}\\1c${accent}\\fscx115\\fscy115\\t(0,90,\\fscx100\\fscy100)}${fmt(w.word)}`));
      }
      continue;
    }
    for (let i = 0; i < g.length; i++) {
      const cur = g[i];
      if (style === "reveal") {
        out.push(line(cur.start, cur.end, `{\\1c${accent}\\fscx118\\fscy118\\t(0,90,\\fscx100\\fscy100)}${fmt(cur.word)}`));
        continue;
      }
      if (style === "bounce") {
        const text = g.map((w, j) => j === i
          ? `{\\1c${accent}\\fscx70\\fscy70\\t(0,110,\\fscx132\\fscy132)\\t(110,210,\\fscx100\\fscy100)}${fmt(w.word)}{\\r}`
          : fmt(w.word)).join(" ");
        out.push(line(cur.start, cur.end, text));
        continue;
      }
      if (style === "slide-up") {
        const text = g.map((w, j) => j === i
          ? `{\\1c${accent}\\fscy60\\blur3\\t(0,140,\\fscy100\\blur0)}${fmt(w.word)}{\\r}`
          : fmt(w.word)).join(" ");
        out.push(line(cur.start, cur.end, `{\\fad(50,0)}${text}`));
        continue;
      }
      if (style === "glow-pulse") {
        const text = g.map((w, j) => j === i
          ? `{\\1c&HFFFFFF&\\3c${accent}\\bord4\\blur2\\t(0,160,\\bord10\\blur7)\\t(160,320,\\bord4\\blur2)}${fmt(w.word)}{\\r}`
          : fmt(w.word)).join(" ");
        out.push(line(cur.start, cur.end, text));
        continue;
      }
      if (style === "two-color") {
        const text = g.map((w, j) => `{\\1c${j === i ? accent : j % 2 ? CYAN : "&HFFFFFF&"}}${fmt(w.word)}{\\r}`).join(" ");
        out.push(line(cur.start, cur.end, text));
        continue;
      }
      const text = g.map((w, j) => {
        if (j !== i) return fmt(w.word);
        if (style === "highlight") return `{\\1c${BLACK}\\3c${accent}\\bord${Math.max(6, Math.round(16 * scale))}}${fmt(w.word)}{\\r}`;
        if (style === "neon") return `{\\1c&HFFFFFF&\\3c${CYAN}\\bord6\\blur5\\fscx112\\fscy112}${fmt(w.word)}{\\r}`;
        if (style === "bold") return `{\\1c${YELLOW}\\fscx122\\fscy122\\frz-3\\t(0,80,\\frz0)}${fmt(w.word)}{\\r}`;
        if (style === "box") return `{\\1c${accent}}${fmt(w.word)}{\\r}`;
        return `{\\1c${accent}\\fscx128\\fscy128}${fmt(w.word)}{\\r}`; // scaling
      }).join(" ");
      out.push(line(cur.start, cur.end, text));
    }
  }
  return out;
}

// options: { ratio, position: "top" | "middle" | "bottom", hook: boolean }
// title = the on-screen hook text. Every size and margin comes from the shape
// (worker/src/ratio.mjs) so captions stay on screen at every ratio.
export async function writeCaptions({ scenes, language, watermark, captionStyle = "classic", options = {}, title = "", file, shape }) {
  const sh = shape ?? shapeFor(options);
  const scale = sh.captionScale;
  // Picked font, but Arabic/Urdu and Hindi keep script-safe families.
  const pickedFont = CAPTION_FONTS[options.captionFont];
  const font = ["ur", "ar"].includes(language)
    ? (["cairo", "vazirmatn"].includes(options.captionFont) ? pickedFont : fontFor(language))
    : language === "hi"
      ? (["baloo", "mukta", "poppins"].includes(options.captionFont) ? pickedFont : fontFor(language))
      : pickedFont ?? fontFor(language);
  const upper = typeof options.captionUpper === "boolean"
    ? options.captionUpper && !NO_CAPS.has(language)
    : !NO_CAPS.has(language) && !["highlight", "minimal", "subtitle-bar"].includes(captionStyle);
  const base = NO_CAPS.has(language) ? 100 : captionStyle === "reveal" ? 128 : captionStyle === "bold" ? 112 : 104;
  const size = Math.round(base * scale * ({ s: 0.8, m: 1, l: 1.2 }[options.captionSize] ?? 1));
  const position = ["top", "middle", "bottom"].includes(options.position) ? options.position : "bottom";
  // ASS alignment: 8 = top centre, 5 = middle centre, 2 = bottom centre.
  // "top" sits below the hook title so the two never overlap in the first seconds.
  const align = position === "top" ? 8 : position === "middle" ? 5 : 2;
  const marginV = position === "top" ? sh.topMargin : position === "middle" ? 0 : sh.bottomMargin;
  const marginX = Math.round(sh.width * 0.075);
  // box: an opaque rounded-looking box behind the words; neon: soft glow; bold: yellow outline look
  const outlineW = Math.max(3, Math.round((captionStyle === "box" ? 14 : captionStyle === "bold" ? 9 : 7) * scale));
  const shadowW = Math.round((captionStyle === "bold" ? 4 : captionStyle === "box" ? 0 : 3) * scale);
  const border = `${captionStyle === "box" ? 3 : 1},${outlineW},${shadowW}`;
  const back = captionStyle === "box" ? "&H38101010" : "&H64000000";
  const outline = captionStyle === "neon" ? "&H00F0FF4D" : "&H00000000";

  const lines = [];
  // options.captions === false: no word captions (sound-only styles),
  // but the hook title, watermark and outro below still show.
  for (const s of options.captions === false ? [] : scenes) {
    const wordsPerLine = [1, 2, 3, 4].includes(options.wordsPerLine) ? options.wordsPerLine : sh.maxWords;
    lines.push(...captionEvents(
      timeWords(s.narration, s.start, s.speech, wordsPerLine, Math.max(sh.maxLetters, wordsPerLine * 7)),
      captionStyle, upper, scale, { ...options, complexScript: NO_CAPS.has(language) }));
  }
  const end = scenes.at(-1).start + scenes.at(-1).seconds;
  if (watermark) lines.push(`Dialogue: 1,${ts(0)},${ts(end)},Mark,,0,0,0,,Made with ${esc(config.appName)}`);

  // Hook title: big words at the top for the first ~2.6 seconds, the thing that stops the scroll.
  // Wide screens fit it on one line; narrower shapes split it over two.
  const hook = esc(title || "").split(" ").reduce((acc, w) =>
    (acc && (acc + " " + w).length > 60 ? acc : acc ? `${acc} ${w}` : w), "");
  const hookSize = Math.round((NO_CAPS.has(language) ? 96 : 104) * scale);
  if (options.hook !== false && hook) {
    // Wrap by hand (WrapStyle 0 never wraps): as many words per line as fit
    // the width at this font size, so a long title can never run off-screen.
    const maxChars = Math.max(10, Math.floor((sh.width - 2 * Math.round(sh.width * 0.065)) / (hookSize * 0.62)));
    const hookLines = [];
    for (const w of hook.split(" ")) {
      const last = hookLines.at(-1);
      if (last && (last + " " + w).length <= maxChars) hookLines[hookLines.length - 1] = `${last} ${w}`;
      else hookLines.push(w);
    }
    const text = hookLines.join("\\N");
    const t = NO_CAPS.has(language) ? text : text.toUpperCase();
    const hookTags = {
      pop: "{\\fad(60,280)\\fscx40\\fscy40\\t(0,160,\\fscx118\\fscy118)\\t(160,300,\\fscx100\\fscy100)}",
      slide: `{\\fad(80,280)\\move(${Math.round(sh.width * 0.2)},${sh.hookMargin + hookSize},${Math.round(sh.width / 2)},${sh.hookMargin + hookSize},0,260)}`,
      minimal: "{\\fad(300,300)\\bord0\\shad2}",
    }[options.hookStyle] ?? "{\\fad(120,280)\\fscx70\\fscy70\\t(0,180,\\fscx104\\fscy104)\\t(180,320,\\fscx100\\fscy100)}";
    lines.push(`Dialogue: 2,${ts(0.05)},${ts(Math.min(2.8, end))},Hook,,0,0,0,,${hookTags}${t}`);
  }
  if (options.outro && end > 3) {
    const outroText = esc(String(options.outroText || "Follow for part 2")).slice(0, 40);
    const t = NO_CAPS.has(language) ? outroText : outroText.toUpperCase();
    lines.push(`Dialogue: 3,${ts(end - 2)},${ts(end)},Hook,,0,0,0,,{\\an5\\fad(200,200)\\fscx90\\fscy90\\t(0,220,\\fscx100\\fscy100)}${t}`);
  }
  const hookMarginX = Math.round(sh.width * 0.065);
  const markSize = Math.max(24, Math.round(40 * scale));

  const ass = `[Script Info]
ScriptType: v4.00+
PlayResX: ${sh.width}
PlayResY: ${sh.height}
WrapStyle: 0
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Caption,${font},${size},&H00FFFFFF,&H00FFFFFF,${outline},${back},-1,0,0,0,100,100,0,0,${border},${align},${marginX},${marginX},${marginV},1
Style: Hook,${font},${hookSize},&H00FFFFFF,&H00FFFFFF,&H00000000,&H90000000,-1,0,0,0,100,100,0,0,3,${Math.max(6, Math.round(18 * scale))},0,8,${hookMarginX},${hookMarginX},${sh.hookMargin},1
Style: Mark,Noto Sans,${markSize},&H60FFFFFF,&H60FFFFFF,&H90000000,&H00000000,-1,0,0,0,100,100,0,0,1,2,0,${sh.markAlign ?? 8},40,40,${sh.markMargin},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
${lines.join("\n")}
`;
  await writeFile(file, ass, "utf8");
}

// ---------- Background music (optional) ----------
// Put royalty-free .mp3 files in worker/music/. A file named after the style (horror.mp3) wins,
// otherwise any file is picked. No files = no music.
export function pickMusic(style, seed) {
  const dir = config.musicDir;
  if (!existsSync(dir)) return null;
  const files = readdirSync(dir).filter((f) => /\.(mp3|m4a|wav)$/i.test(f));
  if (!files.length) return null;
  const exact = files.find((f) => f.toLowerCase().startsWith(style.toLowerCase()));
  return path.join(dir, exact ?? files[seed % files.length]);
}

// ---------- Final video: pictures + transitions + voice + whooshes + music + captions ----------
// Scenes are joined with short crossfade / slide transitions (each clip except the last is made
// `transition` seconds longer, so the overlap does not shorten the video). A soft whoosh plays on
// every cut, the picture gets a light cinematic grade, and the voice track runs underneath as one piece.
const TRANSITIONS = ["fade", "smoothleft", "smoothup", "fadeblack", "smoothright", "circleopen", "slideup", "smoothdown"];
// User-picked transitions -> FFmpeg xfade name + matching sound.
// Notes: "fade" and "crossfade" are the same xfade; "flash" is a quick dip
// to white; "glitch" is pixelize + glitch sound (FFmpeg has no true glitch
// xfade); "whip-pan" uses the wind xfade, which smears like a whip pan.
export const TRANSITION_MAP = {
  fade: { xfade: "fade", sfx: "whoosh" },
  crossfade: { xfade: "fade", sfx: "whoosh" },
  "dip-black": { xfade: "fadeblack", sfx: "impact" },
  "dip-white": { xfade: "fadewhite", sfx: "flash" },
  "slide-left": { xfade: "slideleft", sfx: "whoosh" },
  "slide-right": { xfade: "slideright", sfx: "whoosh" },
  "slide-up": { xfade: "slideup", sfx: "whoosh" },
  wipe: { xfade: "wipeleft", sfx: "whoosh" },
  "zoom-punch": { xfade: "zoomin", sfx: "impact" },
  "whip-pan": { xfade: "hlwind", sfx: "whoosh" },
  circle: { xfade: "circleopen", sfx: "whoosh" },
  pixelize: { xfade: "pixelize", sfx: "glitch" },
  glitch: { xfade: "pixelize", sfx: "glitch" },
  flash: { xfade: "fadewhite", sfx: "flash" },
};
export const transitionFor = (options = {}) => TRANSITION_MAP[options.transition] ?? null; // null = Auto rotation

// Transition sounds, generated procedurally with FFmpeg (no external files,
// so no licensing questions - see worker/sfx/LICENSES.md).
export async function makeWhoosh(file, kind = "whoosh") {
  const recipes = {
    whoosh: ["-f", "lavfi", "-i", "anoisesrc=c=pink:d=0.55:a=0.6:r=44100",
      "-af", "highpass=f=250,lowpass=f=2800,afade=t=in:d=0.3:curve=exp,afade=t=out:st=0.3:d=0.25,volume=0.9"],
    impact: ["-f", "lavfi", "-i", "sine=frequency=68:d=0.55:r=44100",
      "-af", "afade=t=in:d=0.02,afade=t=out:st=0.12:d=0.43:curve=exp,volume=1.4"],
    glitch: ["-f", "lavfi", "-i", "anoisesrc=c=white:d=0.4:a=0.5:r=44100",
      "-af", "highpass=f=1200,tremolo=f=28:d=0.9,afade=t=out:st=0.25:d=0.15,volume=0.55"],
    flash: ["-f", "lavfi", "-i", "sine=frequency=1560:d=0.45:r=44100",
      "-af", "afade=t=in:d=0.01,afade=t=out:st=0.05:d=0.4:curve=exp,volume=0.5"],
  };
  await run("ffmpeg", ["-y", ...(recipes[kind] ?? recipes.whoosh), "-ac", "2", file]);
}

// Picture "looks" layered over the whole video. "auto" picks one that suits the visual style.
const LOOK_FOR_STYLE = { horror: "flicker", noir: "film", cinematic: "film", realistic: "film", history: "film",
  fantasy: "dreamy", anime: "dreamy", "childrens-book": "dreamy", "oil-painting": "dreamy", islamic: "dreamy" };
function lookFilter(look, style, inLabel, outLabel, shape) {
  const l = look === "auto" || !look ? LOOK_FOR_STYLE[style] ?? "clean" : look;
  switch (l) {
    case "film": return `${inLabel}eq=contrast=1.08:saturation=1.06,noise=alls=7:allf=t+u,vignette=PI/5${outLabel}`;
    case "dramatic": return `${inLabel}eq=contrast=1.2:saturation=1.1:gamma=0.94,vignette=PI/4${outLabel}`;
    case "flicker": return `${inLabel}eq=contrast=1.12:saturation=0.85:brightness='-0.02+0.025*sin(t*17)*sin(t*5.3)':eval=frame,noise=alls=10:allf=t+u,vignette=PI/3.6${outLabel}`;
    case "dreamy": return `${inLabel}split[dr0][dr1];[dr1]scale=iw/4:ih/4,gblur=sigma=6,scale=${shape.width}:${shape.height}[dr2];[dr0][dr2]blend=all_mode=screen:all_opacity=0.28,eq=saturation=1.12${outLabel}`;
    // Colour grades (LUT-style, done with eq/colorbalance/curves)
    case "teal-orange": return `${inLabel}colorbalance=rs=0.12:gs=-0.04:bs=-0.16:rh=-0.14:bh=0.18,eq=contrast=1.12:saturation=1.15,vignette=PI/5${outLabel}`;
    case "warm-vintage": return `${inLabel}colorbalance=rs=0.14:gs=0.04:bs=-0.14,eq=contrast=1.02:saturation=0.88:gamma=1.04,noise=alls=5:allf=t+u,vignette=PI/4.5${outLabel}`;
    case "cold-blue": return `${inLabel}colorbalance=rs=-0.14:bs=0.18,eq=contrast=1.08:saturation=0.92,vignette=PI/5${outLabel}`;
    case "bw": return `${inLabel}hue=s=0,eq=contrast=1.15,vignette=PI/4.5${outLabel}`;
    case "high-contrast": return `${inLabel}eq=contrast=1.32:saturation=1.12:gamma=0.92,vignette=PI/4${outLabel}`;
    case "pastel": return `${inLabel}eq=contrast=0.92:saturation=0.78:brightness=0.05:gamma=1.08${outLabel}`;
    case "cyberpunk": return `${inLabel}colorbalance=rs=0.16:bs=0.22:rh=-0.1:bh=0.14,eq=contrast=1.18:saturation=1.35,vignette=PI/4.5${outLabel}`;
    case "sepia": return `${inLabel}colorchannelmixer=.393:.769:.189:0:.349:.686:.168:0:.272:.534:.131,eq=contrast=1.05,vignette=PI/4.5${outLabel}`;
    case "faded-film": return `${inLabel}curves=all='0/0.08 0.5/0.52 1/0.94',eq=saturation=0.8,noise=alls=6:allf=t+u,vignette=PI/5${outLabel}`;
    case "vivid": return `${inLabel}eq=contrast=1.14:saturation=1.45,vignette=PI/6${outLabel}`;
    default: return `${inLabel}eq=contrast=1.05:saturation=1.1,vignette=PI/6${outLabel}`;
  }
}

// Optional overlay, one at a time, all procedural FFmpeg (no video assets).
// Particles (snow/rain/embers) are thresholded noise scrolled downwards and
// screened over the picture; labels are unique so this can sit in the graph.
export const OVERLAYS = ["grain", "dust", "light-leak", "vhs", "bokeh", "snow", "rain", "embers"];
function overlayFilter(overlay, inLabel, outLabel, shape) {
  // Particles are made at half size and scaled up: full-size noise+blur
  // pushed render time up by ~50%, half size keeps it under ~15%.
  const pw = Math.round(shape.width / 3), ph = Math.round(shape.height / 3);
  const particles = (blur, speed, tint) =>
    `${inLabel}split[ov0][ov1];[ov1]scale=${pw}:${ph},noise=alls=90:allf=t,format=gray,` +
    `lut=y='if(gt(val,228),255,0)',gblur=sigma=${blur},format=rgb24,${tint}` +
    `crop=${pw}:${ph}:0:'mod(t*${speed / 3}\,${ph})',scale=${shape.width}:${shape.height},format=yuva420p,colorchannelmixer=aa=0.85[ov2];` +
    `[ov0][ov2]overlay=0:0${outLabel}`;
  switch (overlay) {
    case "grain": return `${inLabel}noise=alls=18:allf=t+u${outLabel}`;
    case "dust": return `${inLabel}noise=alls=7:allf=t+u,drawgrid=w=iw/7:h=0:t=1:c=white@0.05${outLabel}`;
    case "light-leak": return `${inLabel}split[ov0][ov1];[ov1]gradients=s=${shape.width}x${shape.height}:c0=0xff7b2f:c1=0x2f0a00:x0=0:y0=0:x1=${shape.width}:y1=${shape.height}:d=1,format=rgb24[ov2];[ov0][ov2]blend=all_mode=screen:all_opacity=0.32${outLabel}`;
    case "vhs": return `${inLabel}rgbashift=rh=4:bh=-4,noise=alls=12:allf=t,drawgrid=w=0:h=4:t=1:c=black@0.18,eq=saturation=0.85${outLabel}`;
    case "bokeh": return `${inLabel}split[ov0][ov1];[ov1]scale=iw/8:ih/8,gblur=sigma=10,scale=${shape.width}:${shape.height},eq=brightness=0.08:saturation=1.3[ov2];[ov0][ov2]blend=all_mode=screen:all_opacity=0.4${outLabel}`;
    case "snow": return particles(1.2, 90, "colorchannelmixer=1:0:0:0:0:1:0:0:0:0:1,");
    case "rain": return particles(0.6, 420, "colorchannelmixer=0.7:0:0:0:0:0.85:0:0:0:0:1,");
    case "embers": return particles(1.6, 55, "colorchannelmixer=1:0:0:0:0:0.45:0:0:0:0:0.08,");
    default: return `${inLabel}null${outLabel}`;
  }
}
const VIGNETTE = { none: null, light: "vignette=PI/7", medium: "vignette=PI/4.5", strong: "vignette=PI/3.2" };

// Highest video bitrate that still fits the store: ~280 MB per file on R2, ~44 MB on Supabase.
// Never above 10 Mbps (already more than TikTok/Reels keep), so 1-3 minute videos stay at full quality.
export const maxVideoKbps = (seconds) => {
  const budgetMb = config.r2Bucket && config.r2PublicBase && config.cfApiToken ? 280 : 44;
  return Math.max(900, Math.min(10000, Math.floor((budgetMb * 8 * 1000) / Math.max(1, seconds) - 160)));
};

export async function finalVideo({ clips, starts, voice, whoosh, captions, music, seconds, seed = 0, look = "auto", style = "", progress = true, file, shape, options = {}, clipAudio = [], musicVolume }) {
  const sh = shape ?? shapeFor();
  const n = clips.length;
  const D = config.transition;
  const args = ["-y"];
  for (const c of clips) args.push("-i", c);
  // voice may be null (sound-only styles): then the clips' own sound
  // (clipAudio[i], delayed to each scene start) plus music carry the audio.
  let vIn = -1;
  let nextIn = n;
  if (voice) { args.push("-i", voice); vIn = nextIn++; }
  let wIn = -1;
  let mIn = -1;
  if (whoosh && n > 1) { args.push("-i", whoosh); wIn = nextIn++; }
  if (music) { args.push("-stream_loop", "-1", "-i", music); mIn = nextIn++; }
  const clipAudioIn = clipAudio.map((a) => {
    if (!a) return -1;
    args.push("-i", a);
    return nextIn++;
  });

  const f = [];
  let last = "[0:v]";
  for (let k = 1; k < n; k++) {
    const picked = transitionFor(options);
    const t = picked ? picked.xfade : TRANSITIONS[(k + seed) % TRANSITIONS.length];
    f.push(`${last}[${k}:v]xfade=transition=${t}:duration=${D}:offset=${starts[k].toFixed(3)}[x${k}]`);
    last = `[x${k}]`;
  }
  const subs = captions.replace(/\\/g, "/").replace(/:/g, "\\:").replace(/'/g, "\\'");
  const hasOverlay = OVERLAYS.includes(options.overlay);
  const vignette = VIGNETTE[options.vignette];
  f.push(lookFilter(options.grade ?? look, style, last, hasOverlay || vignette ? "[graded0]" : "[graded]", sh));
  if (hasOverlay) f.push(overlayFilter(options.overlay, "[graded0]", vignette ? "[graded1]" : "[graded]", sh));
  if (vignette) f.push(`${hasOverlay ? "[graded1]" : "[graded0]"}${vignette}[graded]`);
  if (progress) {
    // thin amber bar along the bottom that fills up as the video plays (keeps people watching to the end)
    f.push(`color=c=0xFFB547:s=${sh.width}x${sh.barHeight}:d=${seconds.toFixed(3)}:r=${config.fps}[bar]`);
    f.push(`[graded][bar]overlay=x='-w+w*t/${seconds.toFixed(3)}':y=H-${sh.barHeight}:shortest=1[barred]`);
    f.push(`[barred]subtitles='${subs}',format=yuv420p[v]`);
  } else {
    f.push(`[graded]subtitles='${subs}',format=yuv420p[v]`);
  }

  const T = seconds.toFixed(3);
  const mix = [];
  const parts = [];
  if (vIn >= 0) {
    mix.push(`[${vIn}:a]aresample=44100,apad,atrim=0:${T}[voice]`);
    parts.push("[voice]");
  }
  // Native clip sound: full level when there is no narrator, tucked
  // under the voice when there is one.
  clipAudioIn.forEach((idx, i) => {
    if (idx < 0) return;
    const ms = Math.max(0, Math.round((starts[i] ?? 0) * 1000));
    const vol = vIn >= 0 ? 0.25 : config.nativeSoundVolume;
    mix.push(`[${idx}:a]aresample=44100,adelay=${ms}|${ms},volume=${vol},apad,atrim=0:${T}[clip${i}]`);
    parts.push(`[clip${i}]`);
  });
  if (wIn > 0) {
    const cuts = starts.slice(1);
    f.push(`[${wIn}:a]asplit=${cuts.length}${cuts.map((_, i) => `[w${i}]`).join("")}`);
    cuts.forEach((c, i) => {
      const ms = Math.max(0, Math.round((c - 0.15) * 1000));
      f.push(`[w${i}]adelay=${ms}|${ms},volume=${config.whooshVolume}[wd${i}]`);
      parts.push(`[wd${i}]`);
    });
  }
  if (mIn > 0) {
    const fade = Math.max(0, seconds - 2).toFixed(2);
    mix.push(`[${mIn}:a]aresample=44100,volume=${musicVolume ?? config.musicVolume},atrim=0:${T},afade=t=in:d=1,afade=t=out:st=${fade}:d=2[bg]`);
    parts.push("[bg]");
  }
  if (!parts.length) {
    // No voice, no clip sound, no music: a silent track keeps players happy.
    mix.push(`anullsrc=r=44100:cl=stereo,atrim=0:${T}[voice]`);
    parts.push("[voice]");
  }
  f.push(...mix);
  f.push(parts.length > 1
    ? `${parts.join("")}amix=inputs=${parts.length}:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.95[a]`
    : `${parts[0]}anull[a]`);

  args.push("-filter_complex", f.join(";"), "-map", "[v]", "-map", "[a]",
    "-c:v", "libx264", "-preset", config.finalPreset || "veryfast", "-crf", "21", "-r", String(config.fps),
    // Storage takes files up to 50 MB: cap the bitrate so even grain/rain overlays and 5-minute videos fit
    "-maxrate", `${maxVideoKbps(seconds)}k`, "-bufsize", `${maxVideoKbps(seconds) * 2}k`,
    "-c:a", "aac", "-b:a", "160k", "-movflags", "+faststart", "-t", T, file);
  await run("ffmpeg", args);
}
