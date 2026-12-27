// Background music, generated in code at render time.
//
// Why: worker/music/ ships with zero tracks, so the "Background music"
// toggle (on by default) used to add nothing. Downloading "royalty-free"
// tracks would mean trusting a third-party licence for every user video
// (and binary files in git). This instead synthesises an original ambient
// bed from plain sine partials -- chord pads, a soft piano-like arpeggio,
// a low root note and, for upbeat styles, a gentle pulse. No samples, no
// third-party composition, nothing to license, zero cost, and every render
// gets a seed-varied version (key, chord order, arpeggio pattern).
//
// A real track in worker/music/ still wins (see pickMusic in render.mjs):
// drop licensed .mp3 files there and they replace the generated bed.
// Set GENERATED_MUSIC=0 to turn the generated bed off entirely.
//
// Quality, honestly: this is a calm ambient bed designed to sit quietly
// under a voiceover (finalVideo mixes it at config.musicVolume, 0.12).
// It is not a produced song -- no drums beyond a soft pulse, no melody
// line a listener would hum. Under narration it reads as "soft cinematic
// music"; on its own it sounds like a synth pad loop.
import { writeFile } from "node:fs/promises";
import { config } from "./config.mjs";

// Formats whose recipe is "no music, pure clip sound" (src/lib/styles).
// The generated bed must never be laid over their native clip audio.
export const NO_MUSIC_TEMPLATES = new Set([
  "candy-conveyor", "face-squish-asmr", "glass-fruit-asmr", "timelapse-builds",
]);

// Chord voicings are MIDI note numbers. Each mood loops a 4-chord
// progression (4s per chord = one scene), played twice with a different
// arpeggio pattern, as a seamless 32s loop that finalVideo stream-loops.
const MOODS = {
  // Am - F - C - G: warm, neutral, works under almost any narration.
  cinematic: { chords: [[57, 60, 64], [53, 57, 60], [55, 60, 64], [55, 59, 62]],
    bpm: 72, pad: 0.16, arp: 0.20, bass: 0.16, pulse: 0, air: 0, bright: 0.35 },
  // C - G - Am - F with a soft pulse: motivational / success formats.
  uplifting: { chords: [[60, 64, 67], [55, 59, 62], [57, 60, 64], [53, 57, 60]],
    bpm: 84, pad: 0.15, arp: 0.22, bass: 0.18, pulse: 0.20, air: 0, bright: 0.45 },
  // Am - Am(add9) - F - E: low, sparse, dark. Horror / true crime.
  dark: { chords: [[45, 52, 57], [45, 52, 59], [41, 48, 53], [40, 47, 52]],
    bpm: 54, pad: 0.20, arp: 0.10, bass: 0.22, pulse: 0, air: 0.020, bright: 0.16 },
  // C major pentatonic pads, very soft, no pulse: islamic / bedtime.
  serene: { chords: [[60, 64, 67], [62, 67, 71], [60, 64, 69], [59, 62, 67]],
    bpm: 60, pad: 0.14, arp: 0.14, bass: 0.10, pulse: 0, air: 0.006, bright: 0.30 },
  // C - F - G - C, bouncy arpeggio + light pulse: cartoon / kids / comic.
  playful: { chords: [[60, 64, 67], [57, 60, 65], [59, 62, 67], [60, 64, 67]],
    bpm: 96, pad: 0.11, arp: 0.26, bass: 0.16, pulse: 0.16, air: 0, bright: 0.55 },
  // Dm9-ish dreamy pads, slow arpeggio: anime / fantasy.
  dreamy: { chords: [[57, 60, 64, 71], [53, 57, 60, 67], [55, 59, 62, 69], [52, 55, 59, 64]],
    bpm: 66, pad: 0.15, arp: 0.18, bass: 0.12, pulse: 0, air: 0.008, bright: 0.40 },
  // Square-ish arpeggio, brighter: pixel art.
  chiptune: { chords: [[57, 60, 64], [53, 57, 60], [55, 60, 64], [55, 59, 62]],
    bpm: 104, pad: 0.07, arp: 0.20, bass: 0.18, pulse: 0.22, air: 0, bright: 0.70, square: true },
  // Beat-led: music fan page / rapping formats. Still ducked under voice.
  beat: { chords: [[57, 60, 64], [57, 60, 64], [53, 57, 60], [55, 59, 62]],
    bpm: 92, pad: 0.10, arp: 0.18, bass: 0.26, pulse: 0.34, air: 0, bright: 0.50 },
  // Faint pad + air only: sound-only POV/ASMR formats that allow a bed.
  ambient: { chords: [[57, 60, 64], [55, 59, 62], [53, 57, 60], [55, 60, 64]],
    bpm: 58, pad: 0.11, arp: 0.06, bass: 0.08, pulse: 0, air: 0.014, bright: 0.22 },
};

const MOOD_FOR_STYLE = {
  horror: "dark", noir: "dark",
  islamic: "serene", "childrens-book": "serene",
  cartoon: "playful", comic: "playful", claymation: "playful", "3d": "playful",
  anime: "dreamy", fantasy: "dreamy",
  "pixel-art": "chiptune",
  satisfying: "ambient", "pov-asmr": "ambient",
  cinematic: "cinematic", realistic: "cinematic", history: "cinematic",
  "oil-painting": "cinematic", sketch: "cinematic",
};
const MOOD_FOR_TEMPLATE = {
  "scary-stories": "dark", "true-crime": "dark",
  "islamic-stories": "serene", "bedtime-stories": "serene",
  "motivational-stories": "uplifting", "success-mindset": "uplifting",
  "success-grindset": "uplifting", "motivational-podcast": "uplifting",
  "music-fan-page": "beat", "rapping-cats": "beat", "italian-brainrot": "beat",
  "meme-page": "playful", "oddly-specific-rankings": "playful",
  "funny-stories": "playful", "fun-facts": "playful", "dog-facts": "playful",
};

export function musicMoodFor(style, template) {
  return MOOD_FOR_TEMPLATE[template] ?? MOOD_FOR_STYLE[style] ?? "cinematic";
}

const SR = 22050; // plenty for a soft bed under voice; keeps synthesis fast
const CHORD_SEC = 4;
const LOOP_SEC = CHORD_SEC * 8; // progression twice, then loop seamlessly
const freq = (midi) => 440 * 2 ** ((midi - 69) / 12);

// Small seeded RNG so one video's bed is reproducible from its render seed.
function rng(seed) {
  let s = (seed >>> 0) || 1;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; };
}

// Synthesise one seamless stereo loop. Returns { sampleRate, left, right }
// as Float32Arrays normalised to a 0.85 peak (like a typical music file,
// so the existing MUSIC_VOLUME mix level stays right).
export function synthesizeMusic({ style = "", template = "", seed = 0 } = {}) {
  const mood = MOODS[musicMoodFor(style, template)];
  const rand = rng(seed * 2654435761 + 97);
  const transpose = [0, 0, 2, -2, 3, -3][Math.floor(rand() * 6)]; // vary the key
  const rotate = Math.floor(rand() * mood.chords.length);
  const chords = mood.chords.map((_, i) => mood.chords[(i + rotate) % mood.chords.length]);
  const total = SR * LOOP_SEC;
  const left = new Float32Array(total + SR * 2); // tail folds back for the loop
  const right = new Float32Array(total + SR * 2);
  const add = (bufL, bufR, start, samples, pan) => {
    const gl = Math.cos(((pan + 1) * Math.PI) / 4);
    const gr = Math.sin(((pan + 1) * Math.PI) / 4);
    for (let i = 0; i < samples.length; i++) {
      const at = start + i;
      if (at >= bufL.length) break;
      bufL[at] += samples[i] * gl;
      bufR[at] += samples[i] * gr;
    }
  };
  // One soft synth voice: fundamental + quiet harmonics, shaped envelope.
  const voice = (midi, seconds, gain, attack, release, square = false) => {
    const n = Math.floor(SR * seconds);
    const out = new Float32Array(n);
    const f = freq(midi + transpose);
    const detune = 1 + (rand() - 0.5) * 0.0015;
    for (let i = 0; i < n; i++) {
      const t = i / SR;
      const env = Math.min(1, t / attack) * Math.min(1, (seconds - t) / release);
      const ph = 2 * Math.PI * f * detune * t;
      out[i] = gain * env * env * (square
        ? Math.sin(ph) + 0.30 * Math.sin(3 * ph) + 0.12 * Math.sin(5 * ph)
        : Math.sin(ph) + 0.35 * Math.sin(2 * ph) + 0.12 * Math.sin(3 * ph));
    }
    return out;
  };

  for (let bar = 0; bar < 8; bar++) {
    const chord = chords[bar % chords.length];
    const at = Math.floor(bar * CHORD_SEC * SR);
    // Pad: every chord tone, spread across the stereo field, overlapping
    // the next chord so there are no gaps or clicks.
    chord.forEach((midi, i) => {
      const pan = chord.length === 1 ? 0 : -0.55 + (1.1 * i) / (chord.length - 1);
      add(left, right, at, voice(midi, CHORD_SEC + 2, mood.pad / chord.length, 1.4, 1.6), pan);
      add(left, right, at, voice(midi + 12, CHORD_SEC + 2, mood.pad / chord.length / 3, 1.8, 1.8), -pan);
    });
    // Bass root, one octave under the chord.
    add(left, right, at, voice(Math.min(...chord) - 12, CHORD_SEC + 1, mood.bass, 0.25, 0.8), 0);
    // Arpeggio: seeded walk over chord tones an octave up, piano-like decay.
    const beat = 60 / mood.bpm;
    const steps = Math.floor(CHORD_SEC / beat);
    let idx = Math.floor(rand() * chord.length);
    for (let s = 0; s < steps; s++) {
      if (rand() < 0.18) continue; // breathing room, not a metronome
      idx = Math.max(0, Math.min(chord.length * 2 - 1, idx + Math.floor(rand() * 5) - 2));
      const midi = chord[idx % chord.length] + 12 + (idx >= chord.length ? 7 : 0);
      const start = at + Math.floor(s * beat * SR);
      add(left, right, start, voice(midi, Math.min(1.6, beat * 3), mood.arp, 0.008, Math.min(1.4, beat * 2.6), mood.square),
        (s % 2 ? 0.35 : -0.35));
    }
    // Soft pulse on the half-bar for upbeat moods (sine pitch-drop).
    if (mood.pulse > 0) {
      for (const beatAt of [0, 2]) {
        const start = at + Math.floor(beatAt * beat * SR);
        const n = Math.floor(SR * 0.22);
        const kick = new Float32Array(n);
        let phase = 0;
        for (let i = 0; i < n; i++) {
          const t = i / SR;
          phase += (2 * Math.PI * (55 + 65 * Math.exp(-t * 30))) / SR;
          kick[i] = mood.pulse * Math.exp(-t * 14) * Math.sin(phase);
        }
        add(left, right, start, kick, 0);
      }
    }
  }
  // Air: heavily low-passed noise for dark/ambient moods, barely there.
  if (mood.air > 0) {
    let lp = 0;
    for (let i = 0; i < left.length; i++) {
      lp += 0.02 * ((rand() * 2 - 1) - lp);
      left[i] += lp * mood.air;
      right[i] += lp * mood.air * 0.9;
    }
  }
  // Master: gentle one-pole low-pass (mood brightness), fold the 2s tail
  // back over the head so the loop point is seamless, then normalise.
  // Low-pass the extended buffer first, then fold its last 2s over the
  // head as a true crossfade: out[0] continues from out[total-1] with no
  // click when finalVideo stream-loops the file.
  let lpL = 0, lpR = 0;
  for (let i = 0; i < left.length; i++) {
    lpL += mood.bright * (left[i] - lpL);
    lpR += mood.bright * (right[i] - lpR);
    left[i] = lpL; right[i] = lpR;
  }
  const outL = new Float32Array(total);
  const outR = new Float32Array(total);
  let peak = 0;
  for (let i = 0; i < total; i++) {
    if (i < SR * 2) {
      const a = i / (SR * 2);
      outL[i] = left[i] * a + left[total + i] * (1 - a);
      outR[i] = right[i] * a + right[total + i] * (1 - a);
    } else {
      outL[i] = left[i]; outR[i] = right[i];
    }
    peak = Math.max(peak, Math.abs(outL[i]), Math.abs(outR[i]));
  }
  const scale = peak > 0 ? 0.85 / peak : 1;
  for (let i = 0; i < total; i++) { outL[i] *= scale; outR[i] *= scale; }
  return { sampleRate: SR, left: outL, right: outR, mood: musicMoodFor(style, template) };
}

function wavBuffer({ sampleRate, left, right }) {
  const frames = left.length;
  const buf = Buffer.alloc(44 + frames * 4);
  buf.write("RIFF", 0); buf.writeUInt32LE(36 + frames * 4, 4); buf.write("WAVE", 8);
  buf.write("fmt ", 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(2, 22); buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 4, 28); buf.writeUInt16LE(4, 32); buf.writeUInt16LE(16, 34);
  buf.write("data", 36); buf.writeUInt32LE(frames * 4, 40);
  for (let i = 0; i < frames; i++) {
    buf.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(left[i] * 32767))), 44 + i * 4);
    buf.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(right[i] * 32767))), 46 + i * 4);
  }
  return buf;
}

// Write the generated bed for one render. Returns the file path, or null
// when this format must have no music / the bed is switched off. Callers
// treat any failure as "no music" -- music must never fail a render.
export async function makeGeneratedMusic({ style = "", template = "", seed = 0, file }) {
  if (!config.generatedMusic || NO_MUSIC_TEMPLATES.has(template)) return null;
  await writeFile(file, wavBuffer(synthesizeMusic({ style, template, seed })));
  return file;
}
