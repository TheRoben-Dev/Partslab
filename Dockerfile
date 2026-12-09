# syntax=docker/dockerfile:1
FROM node:22-bookworm-slim AS web
WORKDIR /src/web
COPY web/package.json web/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY shared /src/shared
COPY web ./
RUN npm run build

FROM rust:1-bookworm AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock rustfmt.toml ./
COPY shared ./shared
COPY server ./server
RUN cargo build --release -p partslab-server --locked \
 && mkdir -p /out/data /out/backup

FROM gcr.io/distroless/cc-debian12:nonroot
COPY --from=build /src/target/release/partslabd /usr/bin/partslabd
COPY --from=web /src/web/dist /web
# Pre-create volume dirs owned by nonroot (65532) so fresh volumes are writable.
COPY --from=build --chown=65532:65532 /out/data /data
COPY --from=build --chown=65532:65532 /out/backup /backup
ENV PARTSLAB_DATA_DIR=/data PARTSLAB_BACKUP_DIR=/backup PARTSLAB_LISTEN=0.0.0.0:8787 PARTSLAB_WEB_DIR=/web
VOLUME ["/data", "/backup"]
EXPOSE 8787
USER nonroot
ENTRYPOINT ["/usr/bin/partslabd"]
CMD ["serve"]
