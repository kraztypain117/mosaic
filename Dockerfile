# syntax=docker/dockerfile:1
# Mosaic server image: one small container serving the web client, API,
# realtime gateway and the voice/video SFU.

# --- web client ---
FROM node:22-bookworm-slim AS client
WORKDIR /src/client
COPY client/package.json client/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY client/ ./
RUN npx tsc -b && npx vite build

# --- server ---
FROM rust:1-bookworm AS server
WORKDIR /src/server
# Build dependencies first so code changes don't rebuild them.
COPY server/Cargo.toml server/Cargo.lock ./
RUN mkdir src && echo 'fn main() {}' > src/main.rs && cargo build --release && rm -rf src
COPY server/src ./src
RUN touch src/main.rs && cargo build --release && mkdir -p /src/empty

# --- runtime: distroless (no shell, no package manager), runs as non-root ---
FROM gcr.io/distroless/cc-debian12:nonroot
COPY --from=server /src/server/target/release/mosaic-server /usr/local/bin/mosaic-server
COPY --from=client /src/client/dist /opt/mosaic/client
COPY --from=server --chown=nonroot:nonroot /src/empty /data
ENV MOSAIC_BIND=0.0.0.0:8080 \
    MOSAIC_DATA_DIR=/data \
    MOSAIC_CLIENT_DIR=/opt/mosaic/client \
    MOSAIC_MEDIA_PORT=50000
USER nonroot
WORKDIR /data
VOLUME /data
# 8080/tcp: web, API, gateway · 50000/udp: all voice and video
EXPOSE 8080/tcp 50000/udp
ENTRYPOINT ["/usr/local/bin/mosaic-server"]
CMD ["--config", "/data/mosaic.toml", "--init"]
