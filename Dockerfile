# syntax=docker/dockerfile:1
FROM rust:1.97-bookworm AS engine
WORKDIR /build
COPY core_engine/ .
RUN --mount=type=cache,target=/usr/local/cargo/registry cargo build --locked --release

FROM node:24.22.2-bookworm-slim AS web
ENV CI=true
RUN npm install -g pnpm@11.15.1 --ignore-scripts
WORKDIR /build
COPY backend/ backend/
COPY extension/ extension/
RUN pnpm --dir backend install --frozen-lockfile --ignore-scripts \
    && pnpm --dir backend build \
    && pnpm --dir backend install --prod --frozen-lockfile --ignore-scripts \
    && pnpm --dir extension install --frozen-lockfile --ignore-scripts \
    && pnpm --dir extension build

FROM scratch AS ytdlp-amd64
ADD --chmod=0755 --checksum=sha256:babeaad74de6d6457ea026b3934fff8de57e0d65a353d93895957af07c427046 https://github.com/yt-dlp/yt-dlp/releases/download/2026.12.06/yt-dlp_linux /yt-dlp
FROM scratch AS ytdlp-arm64
ADD --chmod=0755 --checksum=sha256:08f4e51c5b8ed97db1a9ee4b0a30d4865472223f8ebb8684dc343f726e2cac31 https://github.com/yt-dlp/yt-dlp/releases/download/2026.12.06/yt-dlp_linux_aarch64 /yt-dlp
FROM ytdlp-${TARGETARCH} AS ytdlp
FROM mwader/static-ffmpeg:9.1@sha256:dd09509d8c2152bfa601c8c20e3dd166bde906d37951b9f7e8bbd922267f5ac9 AS ffmpeg

FROM node:24.22.2-bookworm-slim
LABEL org.opencontainers.image.source="https://github.com/twarimitswe/Veloce"
WORKDIR /opt/veloce/backend
COPY --from=engine /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/
COPY --from=engine /build/target/release/core_engine /opt/veloce/core_engine/target/release/
COPY --from=ytdlp /yt-dlp /usr/local/bin/
COPY --from=ffmpeg /ffmpeg /ffprobe /usr/local/bin/
COPY --from=web /build/backend/package.json /build/backend/start.mjs ./
COPY --from=web /build/backend/dist ./dist
COPY --from=web /build/backend/node_modules ./node_modules
COPY --from=web /build/extension/build /opt/veloce/extension/build
RUN install -d -o node -g node /data /downloads
ENV NODE_ENV=production VELOCE_HOST=0.0.0.0 VELOCE_DB_PATH=/data/veloce.db VELOCE_BASE_DIR=/downloads
USER node
EXPOSE 14921
CMD ["node", "start.mjs"]
