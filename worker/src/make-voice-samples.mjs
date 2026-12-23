// Makes a 5-second sample for every voice in voices.json, for the setup page
// play buttons. Run ONCE by the owner after the Azure/Gemini keys are set:
//   cd worker && node src/make-voice-samples.mjs
// Existing samples are skipped, so re-running only fills the gaps.
// Samples land in public/samples/voices/<id>.mp3 (":" in ids becomes "__"
// so URLs stay clean) plus manifest.json listing which samples exist;
// the website reads that manifest to decide which play buttons to show.
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { checkConfig } from "./config.mjs";
import { makeVoice } from "./media.mjs";

checkConfig({ needDb: false });
const catalog = JSON.parse(await readFile(new URL("./voices.json", import.meta.url), "utf8"));
const voices = catalog.voices ?? catalog;
const out = path.join(process.cwd(), "..", "public", "samples", "voices");
await mkdir(out, { recursive: true });

const SAMPLE_TEXT = {
  en: "Every great story starts with a single moment. This is where ours begins.",
  es: "Toda gran historia comienza con un solo momento. Aquí empieza la nuestra.",
  fr: "Chaque grande histoire commence par un seul moment. Voici le début de la nôtre.",
  de: "Jede große Geschichte beginnt mit einem einzigen Moment. Hier beginnt unsere.",
  pt: "Toda grande história começa com um único momento. É aqui que a nossa começa.",
  it: "Ogni grande storia inizia con un solo momento. È qui che comincia la nostra.",
  ar: "كل قصة عظيمة تبدأ بلحظة واحدة. ومن هنا تبدأ قصتنا.",
  tr: "Her büyük hikaye tek bir anla başlar. Bizimki de burada başlıyor.",
  id: "Setiap cerita hebat dimulai dari satu momen. Di sinilah cerita kami dimulai.",
  ur: "ہر بڑی کہانی ایک لمحے سے شروع ہوتی ہے۔ ہماری کہانی یہیں سے شروع ہوتی ہے۔",
  hi: "हर बड़ी कहानी एक पल से शुरू होती है। हमारी कहानी यहीं से शुरू होती है।",
};
export const sampleFileName = (id) => `${id.replace(/:/g, "__")}.mp3`;

const manifestPath = path.join(out, "manifest.json");
let manifest = [];
try { manifest = JSON.parse(await readFile(manifestPath, "utf8")); } catch { /* first run */ }
const have = new Set(manifest);
let made = 0, skipped = 0, cost = 0;
for (const v of voices) {
  const file = path.join(out, sampleFileName(v.id));
  if (existsSync(file) && have.has(v.id)) { skipped++; continue; }
  const lang = v.languages?.[0] ?? "en";
  try {
    cost += await makeVoice({ text: SAMPLE_TEXT[lang] ?? SAMPLE_TEXT.en, file, voice: v.id, language: lang });
    have.add(v.id); made++;
    console.log(`sample ${v.id} done`);
  } catch (e) {
    console.warn(`sample ${v.id} failed: ${String(e.message).slice(0, 160)}`);
  }
}
await writeFile(manifestPath, JSON.stringify([...have].sort(), null, 2) + "\n");
console.log(`voice samples: ${made} made, ${skipped} already there, ${have.size} in manifest, cost about $${cost.toFixed(3)}`);
