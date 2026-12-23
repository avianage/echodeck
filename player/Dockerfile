# Build from this folder: docker build -t echo-player player/
FROM node:22-alpine

# ffmpeg transcodes to Opus; yt-dlp (a Python zipapp) downloads the audio and
# uses node for YouTube's JavaScript challenges.
RUN apk add --no-cache ffmpeg python3 ca-certificates
ADD --chmod=755 https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp /usr/local/bin/yt-dlp

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY src ./src
# The only folder it writes to (STATE_DIR). Mount a volume here to keep it across updates.
RUN mkdir state && chown node:node state

ENV NODE_ENV=production
USER node
CMD ["node", "src/main.js"]
