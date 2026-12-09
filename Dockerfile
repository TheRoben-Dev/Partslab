# syntax=docker/dockerfile:1
FROM rust:1-bookworm AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY shared ./shared
COPY server ./server
RUN cargo build --release -p partslab-server --locked

# Web build stage goes here once /web exists (node:22 → npm ci → npm run build).

FROM gcr.io/distroless/cc-debian12:nonroot
COPY --from=build /src/target/release/partslabd /usr/bin/partslabd
ENV PARTSLAB_DATA_DIR=/data PARTSLAB_BACKUP_DIR=/backup PARTSLAB_LISTEN=0.0.0.0:8787 PARTSLAB_WEB_DIR=/web
VOLUME ["/data", "/backup"]
EXPOSE 8787
USER nonroot
ENTRYPOINT ["/usr/bin/partslabd"]
CMD ["serve"]
