// Every setting the engine needs. Prices are used to record what each video would cost at paid
// prices, so the admin page shows the true cost per user even while free tiers are used.
const num = (v, d) => (v === undefined || v === "" ? d : Number(v));

export const config = {
  mock: process.env.MOCK_APIS === "1", // 1 = no API calls at all, fake images/voice (for testing)

  supabaseUrl: process.env.SUPABASE_URL,
  supabaseKey: process.env.SUPABASE_SERVICE_ROLE_KEY,

  appName: process.env.APP_NAME || "Storyvo",

  // Script writer: Google Gemini (has a free tier)
  geminiKey: process.env.GEMINI_API_KEY,
  geminiModel: process.env.GEMINI_MODEL || "gemini-3.5-flash-lite",
  geminiInputPerM: num(process.env.GEMINI_INPUT_PER_M, 0.3), // $ per million input tokens
  geminiOutputPerM: num(process.env.GEMINI_OUTPUT_PER_M, 2.5), // $ per million output tokens

  // Voice primary: "gemini" (free tier, same key), "azure" (paid, needs
  // AZURE_SPEECH_KEY/REGION), "fal" (ElevenLabs, paid) or "aura" (Cloudflare).
  // Whatever the primary, the fallback chain in media.mjs still runs:
  // primary -> chosen voice's provider -> Gemini -> Azure (if key set) ->
  // Aura-2 (English/Spanish). Azure without a key is skipped silently, so
  // adding the key later needs no code change.
  ttsProvider: process.env.TTS_PROVIDER || "gemini",
  ttsVoice: process.env.TTS_VOICE || "George", // default voice
  geminiTtsModel: process.env.GEMINI_TTS_MODEL || "gemini-3.8-flash-lite-tts",
  geminiTtsInPerM: num(process.env.GEMINI_TTS_IN_PER_M, 0.5), // $ per million text tokens
  geminiTtsOutPerM: num(process.env.GEMINI_TTS_OUT_PER_M, 6), // $ per million audio tokens

  // Images: "cloudflare" (free daily allowance) or "fal" (paid)
  imageProvider: process.env.IMAGE_PROVIDER || "cloudflare",
  cfAccountId: process.env.CLOUDFLARE_ACCOUNT_ID,
  cfApiToken: process.env.CLOUDFLARE_API_TOKEN,
  r2Bucket: process.env.R2_BUCKET ?? "storyvo-videos",
  r2PublicBase: process.env.R2_PUBLIC_BASE ?? "https://media.storyvo.online",
  // Default FLUX.1 schnell (~57.6 neurons/image): the free 10,000 neurons/day
  // cover ~173 images (~21 videos of 8 scenes) instead of ~62 images (~7
  // videos) with FLUX.2 klein 4B (~160 neurons). Trade-off: schnell is a
  // little softer and follows detailed prompts less exactly than klein.
  // Klein stays as the automatic fallback, and setting
  // CLOUDFLARE_IMAGE_MODEL=@cf/black-forest-labs/flux-2-klein-4b restores
  // klein-first if quality matters more than the free allowance.
  cfImageModel: process.env.CLOUDFLARE_IMAGE_MODEL || "@cf/black-forest-labs/flux-1-schnell",
  // Image size comes from the chosen video shape (worker/src/ratio.mjs).
  cfPricePer1kNeurons: num(process.env.CLOUDFLARE_PRICE_PER_1K_NEURONS, 0.011),
  imageConcurrency: num(process.env.IMAGE_CONCURRENCY, 5), // pictures per video at once (was 2: 8 scenes took 4 rounds, 15 took 8)
  ffmpegConcurrency: num(process.env.FFMPEG_CONCURRENCY, 4), // scene clips encoded at once (zoompan is single-threaded)

  // Azure AI Speech neural voices (voice ids like "azure:en-US-AndrewMultilingualNeural")
  azureSpeechKey: process.env.AZURE_SPEECH_KEY,
  azureSpeechRegion: process.env.AZURE_SPEECH_REGION,
  azurePricePer1M: num(process.env.AZURE_PRICE_PER_1M_CHARS, 15), // $ per million characters, neural
  azureFallbackVoice: process.env.AZURE_FALLBACK_VOICE || "", // Azure fallback voice override (mapping in media.mjs when empty)

  // DeepInfra FLUX.1 schnell (image fallback; note: model deprecates 2027-01-31,
  // after which DeepInfra redirects to FLUX-2-klein-9b - check DEEPINFRA_IMAGE_MODEL then)
  deepinfraKey: process.env.DEEPINFRA_API_KEY,
  deepinfraImageModel: process.env.DEEPINFRA_IMAGE_MODEL || "black-forest-labs/FLUX-1-schnell",
  deepinfraImagePrice: num(process.env.DEEPINFRA_IMAGE_PRICE, 0), // 0 = use published formula
  imageProviderOrder: process.env.IMAGE_PROVIDER_ORDER || "cloudflare,deepinfra",

  // fal.ai (only if you switch a provider to "fal")
  falKey: process.env.FAL_KEY,
  falImageModel: process.env.FAL_IMAGE_MODEL || "fal-ai/flux-1/schnell",
  falImagePrice: num(process.env.FAL_IMAGE_PRICE, 0.003),
  falTtsModel: process.env.FAL_TTS_MODEL || "fal-ai/elevenlabs/tts/turbo-v2.5",
  falTtsPricePer1k: num(process.env.FAL_TTS_PRICE_PER_1K, 0.05),

  // AI video clips (styles with mode "ai_video"; see worker/src/video-clips.mjs).
  // NOTE: the old Gemini-API Veo preview ids were shut down 2026-10-22. The
  // current route is Vertex AI / Gemini Enterprise Agent Platform: set
  // GOOGLE_CLOUD_PROJECT + GOOGLE_SERVICE_ACCOUNT_JSON (or GOOGLE_ACCESS_TOKEN)
  // and VEO_MODEL=veo-3.1-lite-generate-001. With only GEMINI_API_KEY the
  // Gemini predictLongRunning shape is used and VEO_MODEL must name a model
  // that route still serves. Prices: Google Cloud pricing, Veo 3.1 Lite 720p.
  videoProviderOrder: process.env.VIDEO_PROVIDER_ORDER || "veo-lite",
  veoModel: process.env.VEO_MODEL || "",
  veoPricePerSec: num(process.env.VEO_LITE_PRICE_PER_SEC, 0.05), // 720p with audio
  veoSilentPricePerSec: num(process.env.VEO_LITE_SILENT_PRICE_PER_SEC, 0.03), // 720p silent
  googleCloudProject: process.env.GOOGLE_CLOUD_PROJECT || "",
  googleCloudLocation: process.env.GOOGLE_CLOUD_LOCATION || "us-central1",
  googleAccessToken: process.env.GOOGLE_ACCESS_TOKEN || "",
  googleServiceAccountJson: process.env.GOOGLE_SERVICE_ACCOUNT_JSON || "",
  // fal Wan 2.2 Turbo 480p is a flat price per clip (no native audio).
  falWanModel: process.env.FAL_WAN_MODEL || "fal-ai/wan/v2.2-a14b/text-to-video/turbo",
  falWanImageModel: process.env.FAL_WAN_IMAGE_MODEL || "fal-ai/wan/v2.2-a14b/image-to-video/turbo",
  falWanPricePerClip: num(process.env.FAL_WAN_PRICE_PER_CLIP, 0.05),
  videoConcurrency: num(process.env.VIDEO_CONCURRENCY, 3),
  videoClipTimeoutSec: num(process.env.VIDEO_CLIP_TIMEOUT_SEC, 180),
  nativeSoundVolume: num(process.env.NATIVE_SOUND_VOLUME, 0.8),

  // Video (output size comes from the chosen shape, worker/src/ratio.mjs)
  fps: 30,
  wordsPerSecond: 1.7, // Gemini voices read at about this pace (measured)
  secondsPerScene: 5, // ~5s a scene: 4s scenes forced 6-word lines that chopped the story up and flashed pictures too fast; 5s gives one complete spoken thought per picture (and fewer images to pay for)
  musicDir: process.env.MUSIC_DIR || new URL("../music/", import.meta.url).pathname,
  transition: num(process.env.TRANSITION_SECONDS, 0.4), // crossfade between scenes
  whooshVolume: num(process.env.WHOOSH_VOLUME, 0.35),
  musicVolume: num(process.env.MUSIC_VOLUME, 0.12),
  // Generated ambient music bed (worker/src/music.mjs) when worker/music/
  // has no real track. GENERATED_MUSIC=0 turns it off (voice only).
  generatedMusic: process.env.GENERATED_MUSIC !== "0",
  pollSeconds: num(process.env.POLL_SECONDS, 2), // warm worker idle poll; /wake interrupts it instantly
  finalPreset: process.env.FINAL_PRESET || "ultrafast", // measured locally: final encode ~15s vs ~29s (veryfast) on a weak CPU; file ~2.9x bigger at same crf, visual quality similar. Set FINAL_PRESET=veryfast to revert.
  // Showcase previews (make-showcase.mjs refuses to run without a budget)
  showcaseBudgetUsd: num(process.env.SHOWCASE_BUDGET_USD, 0),
  // Provider quota reservation + circuit breaker (media.mjs, migration 026).
  // With 20-100 renders starting together, every job would otherwise hammer
  // a free quota that is already used up. Before spending free quota a job
  // atomically reserves it in the database; when the day's reservation is
  // full it goes straight to the next provider (DeepInfra/Azure/Aura)
  // instead of collecting 429s. Fail-soft: until migration 026 is applied
  // (or with PROVIDER_QUOTA_RESERVATION=0) behaviour is exactly as before.
  quotaReservation: process.env.PROVIDER_QUOTA_RESERVATION !== "0",
  cfNeuronDailyLimit: num(process.env.CLOUDFLARE_NEURON_DAILY_LIMIT, 9500), // free pool is 10,000/day; keep a buffer
  geminiVoiceDailyLimit: num(process.env.GEMINI_VOICE_DAILY_LIMIT, 10), // free TTS calls/day
  breakerThreshold: num(process.env.PROVIDER_BREAKER_THRESHOLD, 3), // consecutive busy/limit answers before cooldown
  breakerCooldownSec: num(process.env.PROVIDER_BREAKER_COOLDOWN_SEC, 60),
  // Series ready email (optional): RESEND_API_KEY + EMAIL_FROM
  resendApiKey: process.env.RESEND_API_KEY || "",
  emailFrom: process.env.EMAIL_FROM || "",
};

export function checkConfig({ needDb = true } = {}) {
  const missing = [];
  if (needDb && !config.supabaseUrl) missing.push("SUPABASE_URL");
  if (needDb && !config.supabaseKey) missing.push("SUPABASE_SERVICE_ROLE_KEY");
  if (!config.mock) {
    if (!config.geminiKey) missing.push("GEMINI_API_KEY");
    if (config.imageProvider === "cloudflare" && !config.cfAccountId) missing.push("CLOUDFLARE_ACCOUNT_ID");
    if (config.imageProvider === "cloudflare" && !config.cfApiToken) missing.push("CLOUDFLARE_API_TOKEN");
    if ((config.imageProvider === "fal" || config.ttsProvider === "fal") && !config.falKey) missing.push("FAL_KEY");
  }
  if (missing.length) throw new Error(`Missing settings: ${missing.join(", ")}`);
}
