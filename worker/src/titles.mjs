// Titles / description / hashtags for YouTube Shorts and TikTok, from a
// finished script (or just a topic). Gemini when a key is set, a
// deterministic local fallback otherwise (and in MOCK_APIS=1 mode).
// Hard rule baked into the prompt and the fallback: only use facts that
// are already in the script/topic - never invent claims, numbers or
// superlatives ("best", "first", "secret") that the video does not make.
import { config } from "./config.mjs";

const STOP = new Set(("the a an and or of to in on for with is are was were be this that it its as at by from " +
  "you your we our they he she his her their not no yes do does did will would can could should into over " +
  "after before when what why how who one two all out up down about than then them there here").split(" "));

const clean = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
const clip = (s, n) => (s.length <= n ? s : `${s.slice(0, n - 1).trimEnd()}…`);

function scriptText(script) {
  if (!script) return "";
  if (typeof script === "string") return script;
  if (Array.isArray(script.scenes)) {
    return script.scenes.map((s) => s?.narration || s?.speech || "").filter(Boolean).join(" ");
  }
  return clean(script.narration || script.text || script.title || "");
}

function keywords(text, max = 8) {
  const seen = new Set();
  const out = [];
  for (const w of clean(text).toLowerCase().replace(/[^a-z0-9\s-]/g, " ").split(/\s+/)) {
    const word = w.replace(/^-+|-+$/g, "");
    if (word.length < 4 || STOP.has(word) || seen.has(word)) continue;
    seen.add(word);
    out.push(word);
    if (out.length >= max) break;
  }
  return out;
}

const tag = (w) => `#${w.replace(/[^a-z0-9]/gi, "")}`;
const titleCase = (s) => clean(s).replace(/\b\w/g, (c) => c.toUpperCase());

// Deterministic fallback: built only from words already in the input.
export function fallbackTitles({ script, topic, language = "en" } = {}) {
  const text = scriptText(script);
  const base = clean(topic) || clean(script?.title) ||
    clean(text.split(/(?<=[.!?])\s/)[0] ?? "").replace(/[.!?]+$/, "") || "A Short Story";
  const words = keywords(`${base} ${text}`);
  const firstSentence = clean(text.split(/(?<=[.!?])\s/)[0] ?? "");
  const youtubeTitles = [...new Set([
    clip(titleCase(base), 100),
    clip(base, 100),
    firstSentence ? clip(firstSentence.replace(/[.!?]+$/, ""), 100) : "",
    words.length >= 2 ? clip(`${titleCase(words.slice(0, 3).join(" "))}: The Story`, 100) : "",
  ].filter(Boolean))].slice(0, 5);
  const hashtags = [...new Set([...words.slice(0, 6).map(tag), "#shorts", "#story"])].slice(0, 8);
  const description = clip(
    [firstSentence, clean(text).slice(firstSentence.length).trim()].filter(Boolean).join(" ") || base,
    1000);
  return {
    source: "fallback",
    language,
    youtube: { titles: youtubeTitles, description, hashtags },
    tiktok: {
      caption: clip(`${base} ${hashtags.join(" ")}`, 2200),
      hashtags,
    },
    hashtags,
  };
}

function normalise(raw, input) {
  const fb = fallbackTitles(input);
  const list = (v, max, n) => (Array.isArray(v) ? v : [])
    .map((x) => clip(clean(x), n)).filter(Boolean).slice(0, max);
  const tags = (v) => [...new Set((Array.isArray(v) ? v : [])
    .map((x) => tag(clean(x).replace(/^#+/, ""))).filter((x) => x.length > 1))].slice(0, 10);
  const ytTitles = list(raw?.youtube?.titles ?? raw?.titles, 5, 100);
  const hashtags = tags(raw?.hashtags ?? raw?.youtube?.hashtags);
  return {
    source: "gemini",
    language: input.language ?? "en",
    youtube: {
      titles: ytTitles.length ? ytTitles : fb.youtube.titles,
      description: clip(clean(raw?.youtube?.description ?? raw?.description) || fb.youtube.description, 5000),
      hashtags: hashtags.length ? hashtags : fb.hashtags,
    },
    tiktok: {
      caption: clip(clean(raw?.tiktok?.caption ?? raw?.caption) || fb.tiktok.caption, 2200),
      hashtags: tags(raw?.tiktok?.hashtags).length ? tags(raw?.tiktok?.hashtags) : (hashtags.length ? hashtags : fb.hashtags),
    },
    hashtags: hashtags.length ? hashtags : fb.hashtags,
  };
}

// -> { source, youtube:{titles,description,hashtags}, tiktok:{caption,hashtags}, hashtags, warning? }
export async function generateTitles({ script, topic, language = "en" } = {}) {
  const input = { script, topic, language };
  const text = scriptText(script);
  if (!clean(topic) && !text) throw new Error("generateTitles needs a script or a topic");
  if (config.mock || !config.geminiKey) return fallbackTitles(input);
  const prompt = `You write posting text for a short vertical video.
Topic: ${clean(topic) || "(from the script)"}
Language: ${{ hi: "Hindi in Devanagari script", ur: "Urdu in Urdu script", ar: "Arabic" }[language] ?? language} (write titles/description/caption in this language and script only; hashtags may stay English)
Script: """${text.slice(0, 4000)}"""

Rules:
- Use ONLY facts already in the topic/script. Do NOT invent claims, numbers,
  dates, names, results, or superlatives (best/first/only/secret/viral).
- No clickbait the video does not pay off. No emojis in YouTube titles.
- 5 YouTube titles, each at most 100 characters, varied angles.
- YouTube description: 2-4 sentences summarising the script, then hashtags.
- TikTok caption: at most 300 characters plus hashtags.
- 5-8 hashtags, lowercase, no spaces inside a hashtag.

Return JSON only:
{"youtube":{"titles":[string],"description":string,"hashtags":[string]},
 "tiktok":{"caption":string,"hashtags":[string]},"hashtags":[string]}`;
  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${config.geminiModel}:generateContent`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": config.geminiKey },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          generationConfig: { responseMimeType: "application/json", temperature: 0.7 },
        }),
        signal: AbortSignal.timeout(30_000),
      });
    if (!res.ok) throw new Error(`Gemini error ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const data = await res.json();
    const answer = data.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";
    return normalise(JSON.parse(answer.replace(/^```(json)?|```$/g, "").trim()), input);
  } catch (e) {
    // Titles must never block publishing: fall back, but say so.
    return { ...fallbackTitles(input), warning: `Gemini titles failed, used fallback: ${e.message}` };
  }
}
