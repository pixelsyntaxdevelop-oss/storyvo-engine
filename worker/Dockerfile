# Storyvo warm worker: ffmpeg + fonts + node baked in ONCE, so a video
# starts rendering ~1s after the click instead of paying the GitHub
# Actions cold setup (runner boot + checkout + apt install + npm ci,
# measured 20-80s) on every run. Same engine code, same database queue:
# claim_next_video is atomic, so this can run beside GitHub Actions and
# whichever claims a video first renders it.
#
# Build (from the repo root):  docker build -f worker/Dockerfile -t storyvo-engine .
# Run:                         docker run --env-file worker/.env -p 8080:8080 storyvo-engine
# Required env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, GEMINI_API_KEY,
# CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN (+ optional provider keys,
# ENGINE_WAKE_SECRET, WORKER_CONCURRENCY=2, PORT=8080).
# NEVER bake secrets into this image; pass them at run time only.
FROM node:22-bookworm-slim

RUN apt-get update -qq \
 && apt-get install -y -qq --no-install-recommends \
      ffmpeg fonts-noto-core fonts-montserrat fonts-inter fonts-cairo \
      fonts-vazirmatn fonts-baloo-2 fonts-mukta fonts-bebas-neue fonts-poppins \
      ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && fc-cache -f >/dev/null 2>&1 || true

WORKDIR /app
COPY worker/package.json worker/package-lock.json ./
RUN npm ci --omit=dev
COPY worker/ ./
# music/ etc. ride along in worker/; node_modules from the layer above
# must win over any local copy in the build context.
RUN npm ci --omit=dev --ignore-scripts >/dev/null 2>&1 || true

ENV PORT=8080 WORKER_CONCURRENCY=2 POLL_SECONDS=2
EXPOSE 8080
# No --drain: run forever, POST /wake interrupts the idle poll instantly.
CMD ["node", "src/index.mjs"]
