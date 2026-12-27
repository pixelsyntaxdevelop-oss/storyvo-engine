# Warm worker — 1-minute first video

Why: on GitHub Actions every render pays cold setup first (runner boot,
checkout, apt ffmpeg/fonts, npm ci): measured 20-80s before the engine
even starts, then 22-38s of engine for a 30s video. That alone can break
the 1-minute promise. A warm worker keeps ffmpeg/fonts/node installed
and the process running, so rendering starts ~1s after the click
(website POSTs /wake; 2s poll is the fallback).

## Options (Dec 2026 prices, verify before buying — Ahmed approves spend)
- Hetzner CX22/CAX11 VPS, 2 vCPU / 4GB: ~EUR 3.79-4.49/mo. Cheapest
  always-on. Run the Docker image (or plain node + apt ffmpeg) with
  WORKER_CONCURRENCY=2. One box = ~2 videos at once; add boxes to scale,
  they share the same atomic queue.
- Fly.io: shared-cpu-1x/512MB ~$3.69/mo always-on, shared-cpu-2x/2GB
  ~$13.39/mo. worker/fly.toml is ready. No free tier for new orgs.
- Cloudflare Containers: needs Workers Paid $5/mo; standard-2 (1 vCPU /
  6GiB) billed per 10ms while awake, cold start a few seconds, can sleep
  after idle. Good burst layer beside one warm box.
- Railway/Render always-on: ~$5-25/mo depending on size; simplest UI,
  priciest per vCPU.

## Run it (any Docker host)
    docker build -f worker/Dockerfile -t storyvo-engine .
    docker run -d --restart unless-stopped --env-file worker/.env \
      -p 8080:8080 storyvo-engine
    curl localhost:8080/healthz

Then set on the website (Cloudflare): ENGINE_WAKE_URL=https://<host>/wake
and ENGINE_WAKE_SECRET=<same secret as the worker>. GitHub Actions can
stay as overflow/backup; claim_next_video is atomic so nothing renders
twice. Set ENGINE_PARALLEL_RENDERS to the real total slot count so the
dashboard ETA stays honest.

## Honest limits
- 1 warm box (2 slots) + 100 users at once = user 100 waits ~50 rounds.
  100-at-once inside 1 minute needs ~100 parallel slots (see report):
  that is a fleet (many boxes / Cloudflare Containers / GitHub 20 slots
  x several accounts is NOT allowed to farm), plus paid image/voice
  quotas. Warmth removes setup; parallelism removes queueing. Both are
  needed, and provider quotas (free ~10 videos/day) bind first today.
- Do NOT keep a GitHub Actions job alive polling as a fake warm worker:
  Actions is for CI, not an always-on server; risk to the account.
  Scheduled runs only refresh the dependency cache (7-day eviction).
