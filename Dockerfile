FROM rust:1-bookworm AS build
RUN rustup target add wasm32-unknown-unknown && cargo install wasm-pack --locked
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY core ./core
COPY server ./server
RUN cargo build --release --locked -p opis-server \
 && wasm-pack build core --target web --out-dir /pkg -- --features wasm

FROM debian:bookworm-slim AS vendor
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl unzip
COPY web/vendor.sh /web/vendor.sh
RUN sh /web/vendor.sh

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl tzdata \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --system --uid 10001 --home-dir /srv appuser && mkdir /data && chown appuser /data
WORKDIR /srv
COPY --from=build /src/target/release/opis-server /usr/local/bin/
COPY web ./web
COPY extension ./extension
COPY --from=vendor /web/vendor ./web/vendor
COPY --from=build /pkg ./web/pkg
USER appuser
ENV DATA_DIR=/data WEB_DIR=/srv/web EXT_DIR=/srv/extension
VOLUME ["/data"]
EXPOSE 8000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD curl -fsS http://127.0.0.1:8000/healthz || exit 1
CMD ["opis-server", "serve"]
