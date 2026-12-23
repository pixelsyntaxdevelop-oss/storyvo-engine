# Storyvo video engine: Node + FFmpeg + fonts for English, Arabic/Urdu and Hindi captions
FROM node:22-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg fonts-noto-core fonts-montserrat fontconfig ca-certificates \
 && fc-cache -f \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm install --omit=dev
COPY src ./src
COPY music ./music

ENV NODE_ENV=production
CMD ["node", "src/index.mjs"]
