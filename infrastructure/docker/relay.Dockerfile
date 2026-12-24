# rdcast-relay: servidor de mídia para produção ou self-hosting, com o Hub privado e player web.
# Build: docker build -f infrastructure/docker/relay.Dockerfile -t rdcast-relay .
# Run:   docker run --rm -p 8788:8788 -e RDCAST_RELAY_SECRET=<32+ bytes> -e RDCAST_HUB_KEY=<16+ chars> rdcast-relay

FROM node:22-bookworm-slim AS player
# ID público da aplicação Discord (Activity); vazio = Hub privado + /watch.
ARG VITE_DISCORD_CLIENT_ID=""
ENV VITE_DISCORD_CLIENT_ID=${VITE_DISCORD_CLIENT_ID}
WORKDIR /src/apps/discord-activity
COPY apps/discord-activity/package.json apps/discord-activity/package-lock.json ./
RUN npm ci
COPY apps/discord-activity/ ./
RUN npm run build

FROM rust:1-bookworm AS build
WORKDIR /src
# Copia apenas o workspace Rust (sem apps/discord-activity), mantendo esta camada
# 100% em cache quando só o frontend web muda.
COPY Cargo.toml Cargo.lock ./
COPY crates ./crates
COPY services ./services
COPY apps/desktop ./apps/desktop
COPY tools ./tools
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/src/target \
    cargo build --release --locked -p vellcast-relay --bin vellcast-relay \
 && cargo test --release --locked -p vellcast-relay \
 && mkdir -p /out \
 && cp /src/target/release/vellcast-relay /out/vellcast-relay

FROM debian:bookworm-slim
# /data: banco SQLite opcional (RDCAST_DB_PATH=/data/relay.db + volume).
RUN useradd --system --uid 10001 vellcast && mkdir -p /data && chown vellcast:vellcast /data
COPY --from=build /out/vellcast-relay /usr/local/bin/vellcast-relay
COPY --from=player /src/apps/discord-activity/dist /usr/share/vellcast/player
ENV VELLCAST_BIND=0.0.0.0:8788 \
    VELLCAST_STATIC_DIR=/usr/share/vellcast/player \
    VELLCAST_LOG_FORMAT=json \
    RUST_LOG=info
USER vellcast
EXPOSE 8788
HEALTHCHECK --interval=30s --timeout=3s --retries=3 \
  CMD ["/bin/bash", "-c", "exec 3<>/dev/tcp/127.0.0.1/8788 && printf 'GET /healthz HTTP/1.0\\r\\n\\r\\n' >&3 && grep -q ok <&3"]
# Mídia nunca é gravada. Só os metadados das salas, quando RDCAST_DB_PATH aponta para /data.
VOLUME ["/data"]
CMD ["/usr/local/bin/vellcast-relay"]
