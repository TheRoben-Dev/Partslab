# desktop (Tauri 2)

The Partslab UI in a native window for Windows, macOS and Linux (AppImage for Steam Deck /
ROG Ally on SteamOS or Bazzite). Same UI and sync engine as the PWA; the database and photos
are plain files in the OS app data folder, served to the UI through the `partslab:` app
protocol (`src-tauri/src/store.rs`). See docs/architecture.md → Desktop app.

```bash
npm ci --prefix ../web && npm ci
npx tauri dev                    # against the Vite dev server
npx tauri build --bundles deb    # or appimage / nsis / msi / dmg
# end-to-end: real partslabd + the real binary under Xvfb
(cd src-tauri && cargo build --features "selftest tauri/custom-protocol")
e2e/run.sh ../target/debug/partslabd src-tauri/target/debug/partslab-desktop
```

Linux build deps: `libwebkit2gtk-4.1-dev libgtk-3-dev librsvg2-dev patchelf`.
