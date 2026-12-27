// Sourced fact scripts: Gemini with Google Search grounding, so claims
// in the narration come with real web sources the caller can show.
//
// API shape VERIFIED 2026-12-22 against the official Google docs:
//   https://ai.google.dev/gemini-api/docs/google-search?generate-content=true
// - REST: POST /v1beta/models/<model>:generateContent with
//   tools: [{ "google_search": {} }]  (JS SDK spelling: { googleSearch: {} })
// - Response: candidates[0].groundingMetadata = {
//     webSearchQueries: string[],
//     searchEntryPoint: { renderedContent: "<html>" },  // Search
//       Suggestions widget - Google's terms require displaying it with
//       grounded results; we return it as searchSuggestionsHtml.
//     groundingChunks: [{ web: { uri, title } }],
//     groundingSupports: [{ segment: { startIndex, endIndex, text },
//                           groundingChunkIndices: number[] }] }
// - The newer Interactions API returns steps[] with url_citation
//   annotations instead; parseGrounding() accepts that shape too,
//   defensively, in case the endpoint/model changes under us.
// - Pricing (same page): Gemini 3+ bills per search query executed,
//   5,000 free/month then $14 per 1,000 ($0.014/query default below).
import { config } from "./config.mjs";
import { LANGUAGE_NAMES, cleanNarration, planScenes } from "./script.mjs";

const clean = (s) => String(s ?? "").replace(/\s+/g, " ").trim();

// Pull { sources, citations, queries, searchSuggestionsHtml } out of any
// of the documented response shapes. Never invents a source: if the API
// returned none, sources is [] and the caller must not claim grounding.
export function parseGrounding(data) {
  const sources = [];
  const seen = new Set();
  const addSource = (uri, title) => {
    const u = clean(uri);
    if (!u || seen.has(u)) return -1;
    seen.add(u);
    sources.push({ uri: u, title: clean(title) || u });
    return sources.length - 1;
  };
  const citations = [];
  let queries = [];
  let searchSuggestionsHtml = null;

  const meta = data?.candidates?.[0]?.groundingMetadata ??
    data?.candidates?.[0]?.grounding_metadata ?? null;
  if (meta) {
    queries = Array.isArray(meta.webSearchQueries) ? meta.webSearchQueries.map(clean).filter(Boolean) : [];
    searchSuggestionsHtml = meta.searchEntryPoint?.renderedContent ??
      meta.search_entry_point?.rendered_content ?? null;
    const chunks = Array.isArray(meta.groundingChunks) ? meta.groundingChunks
      : Array.isArray(meta.grounding_chunks) ? meta.grounding_chunks : [];
    const chunkSourceIndex = chunks.map((c) => {
      const web = c?.web ?? c?.image ?? c?.retrievedContext ?? c?.retrieved_context ?? {};
      return addSource(web.uri ?? web.sourceUri ?? web.source_uri, web.title);
    });
    const supports = Array.isArray(meta.groundingSupports) ? meta.groundingSupports
      : Array.isArray(meta.grounding_supports) ? meta.grounding_supports : [];
    for (const s of supports) {
      const seg = s?.segment ?? {};
      const indices = (s?.groundingChunkIndices ?? s?.grounding_chunk_indices ?? [])
        .map((i) => chunkSourceIndex[i]).filter((i) => Number.isInteger(i) && i >= 0);
      if (indices.length) {
        citations.push({
          text: clean(seg.text),
          startIndex: Number(seg.startIndex ?? seg.start_index ?? 0),
          endIndex: Number(seg.endIndex ?? seg.end_index ?? 0),
          sourceIndices: indices,
        });
      }
    }
  }

  // Interactions API shape: steps[].content[].annotations[] (url_citation)
  for (const step of Array.isArray(data?.steps) ? data.steps : []) {
    if (step?.type === "google_search_call") {
      queries.push(...(step.arguments?.queries ?? []).map(clean).filter(Boolean));
    }
    if (step?.type === "google_search_result") {
      for (const r of step.result ?? []) {
        if (r?.search_suggestions) searchSuggestionsHtml = r.search_suggestions;
      }
    }
    for (const block of step?.content ?? []) {
      for (const a of block?.annotations ?? []) {
        if (a?.type !== "url_citation" && !a?.url) continue;
        const idx = addSource(a.url, a.title);
        if (idx >= 0) {
          citations.push({
            text: clean(block.text).slice(Number(a.start_index ?? a.startIndex ?? 0),
              Number(a.end_index ?? a.endIndex ?? 0) || undefined),
            startIndex: Number(a.start_index ?? a.startIndex ?? 0),
            endIndex: Number(a.end_index ?? a.endIndex ?? 0),
            sourceIndices: [idx],
          });
        }
      }
    }
  }
  return { sources, citations, queries: [...new Set(queries)], searchSuggestionsHtml };
}

function mockSourcedScript({ topic, language, durationSec }) {
  const plan = planScenes(durationSec);
  const scenes = Array.from({ length: plan.scenes }, (_, i) => ({
    narration: i === 0
      ? `Here is what the sources say about ${topic}.`
      : `Mock fact ${i} about ${topic}, written only for testing.`,
    image_prompt: `documentary scene about ${topic}, part ${i + 1}, no text, no watermark`,
  }));
  return {
    mock: true,
    grounded: false, // mock sources are placeholders, never present as real
    script: { title: clean(topic).slice(0, 60), character: "", scenes },
    sources: [{ uri: "https://example.org/mock-source", title: "Mock source (test only)" }],
    citations: [{ text: scenes[0].narration, startIndex: 0, endIndex: scenes[0].narration.length, sourceIndices: [0] }],
    queries: [`${topic} facts`],
    searchSuggestionsHtml: null,
    language,
    cost: 0,
  };
}

// -> { script:{title,character,scenes}, sources:[{uri,title}], citations,
//      queries, searchSuggestionsHtml, grounded, cost, warning? }
// grounded is true only when the API actually returned sources.
export async function writeSourcedScript({ topic, language = "en", durationSec = 45 } = {}) {
  if (!clean(topic)) throw new Error("writeSourcedScript needs a topic");
  if (config.mock) return mockSourcedScript({ topic, language, durationSec });
  if (!config.geminiKey) throw new Error("Missing GEMINI_API_KEY for search-grounded scripts");
  const plan = planScenes(durationSec, language);
  const prompt = `Research this topic with Google Search, then write a short
factual video script using ONLY facts you found in the search results.
Topic: """${clean(topic)}"""
Narration language: ${LANGUAGE_NAMES[language] ?? language}. Write ALL narration and the title in that language and script only - no Roman/English words in Hindi/Urdu narration.
Length: about ${durationSec} seconds, exactly ${plan.scenes} scenes,
about ${plan.wordsPerScene} words of narration per scene (${plan.words} words total, count them).
Rules:
- Every factual claim must come from the search results. If sources
  disagree or a fact is unverified, leave it out. Never invent dates,
  numbers, names or quotes.
- Scene 1 hooks with the most surprising verified fact. Each scene follows
  from the one before it; the last scene lands the payoff.
- Narration is spoken text only: no citations, URLs, stage directions,
  emojis or hashtags in the narration itself. Write numbers, years and
  dates as spoken words in the narration language, never digits.
- image_prompt: English, 25-60 words, shows exactly what that scene's
  narration talks about (subject, action, place, mood), safe for work,
  no text, letters or signs in the image.
${language === "ur" ? '- Also give "speech" per scene: the SAME narration word for word in Hindi Devanagari script for the voice; "narration" stays in Urdu script for captions.\n' : ""}Return JSON only:
{"title": string, "character": "", "scenes": [{"narration": string, ${language === "ur" ? '"speech": string, ' : ""}"image_prompt": string}]}`;
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${config.geminiModel}:generateContent`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": config.geminiKey },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        // Official REST spelling (see header). No responseMimeType:
        // grounding + forced JSON mime is not documented together.
        tools: [{ google_search: {} }],
        generationConfig: { temperature: 0.4 },
      }),
      signal: AbortSignal.timeout(120_000),
    });
  if (!res.ok) throw new Error(`Grounded script error ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const data = await res.json();
  const text = data.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";
  if (!text) throw new Error("Grounded script came back empty (topic may break content rules)");

  let script = null;
  try {
    const raw = JSON.parse(text.replace(/^```(json)?|```$/g, "").trim());
    const scenes = (raw?.scenes ?? []).filter((s) => clean(s?.narration));
    if (scenes.length) {
      script = {
        title: clean(raw.title),
        character: clean(raw.character),
        scenes: scenes.map((s) => ({
          narration: cleanNarration(s.narration),
          ...(clean(s.speech) ? { speech: cleanNarration(s.speech) } : {}),
          image_prompt: clean(s.image_prompt) || `documentary scene about ${clean(topic)}, no text`,
        })),
      };
    }
  } catch { /* fall through to plain-text handling */ }
  if (!script) {
    // Model answered in prose: split its sentences across the planned
    // scenes rather than one giant scene (which wrecked timing/captions).
    const sentences = cleanNarration(text).split(/(?<=[.!?।۔])\s+/).filter(Boolean);
    const per = Math.max(1, Math.ceil(sentences.length / plan.scenes));
    const chunks = [];
    for (let i = 0; i < sentences.length; i += per) chunks.push(sentences.slice(i, i + per).join(" "));
    script = {
      title: clean(topic).slice(0, 60), character: "",
      scenes: (chunks.length ? chunks : [cleanNarration(text)]).map((narration, i) => ({
        narration,
        image_prompt: `documentary scene about ${clean(topic)}, part ${i + 1}, no text, no watermark`,
      })),
    };
  }

  const { sources, citations, queries, searchSuggestionsHtml } = parseGrounding(data);
  const u = data.usageMetadata ?? {};
  const perQuery = Number(process.env.GROUNDING_PRICE_PER_QUERY_USD ?? 0.014);
  const cost = ((u.promptTokenCount ?? 0) * config.geminiInputPerM +
    (u.candidatesTokenCount ?? 0) * config.geminiOutputPerM) / 1e6 +
    queries.length * (Number.isFinite(perQuery) ? perQuery : 0.014);
  return {
    mock: false,
    grounded: sources.length > 0,
    script, sources, citations, queries, searchSuggestionsHtml, language,
    cost: Math.round(cost * 10000) / 10000,
    ...(sources.length ? {} : {
      warning: "Gemini returned no grounding sources; treat this script as unverified",
    }),
  };
}

export const searchFacts = writeSourcedScript;
