//! Partslab desktop: the Partslab UI in a native window.
//!
//! The UI and its local database are the same code as the PWA (SQLite-wasm in the webview's
//! private storage, merge engine conformance-tested against the Rust core), so desktop and
//! phones behave identically. The shell adds what a browser tab can't: one instance only (the
//! database allows a single writer), a remembered window size/position, links opening in the
//! system browser, and data that the OS never evicts.

mod store;

use tauri::Manager;

pub fn run() {
    let builder = tauri::Builder::default()
        // A second launch focuses the running window instead of opening a second writer.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.set_focus();
            }
        }))
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .plugin(tauri_plugin_opener::init())
        // Database file + photos for the UI worker, in the OS app data folder (see store.rs).
        .register_asynchronous_uri_scheme_protocol("partslab", |ctx, request, responder| {
            let dir = ctx.app_handle().path().app_data_dir().expect("app data dir");
            std::thread::spawn(move || responder.respond(store::handle(&dir, &request)));
        });
    #[cfg(feature = "selftest")]
    let builder = selftest::install(builder);
    builder.run(tauri::generate_context!()).expect("error while running Partslab");
}

/// End-to-end hook for CI: injects the script named by PARTSLAB_SELFTEST_JS into the page once it
/// has loaded, prints whatever the script reports and exits with its status.
#[cfg(feature = "selftest")]
mod selftest {
    use tauri::{Manager, Runtime};

    #[tauri::command]
    fn selftest_report<R: Runtime>(app: tauri::AppHandle<R>, ok: bool, log: String) {
        println!("{log}");
        println!("SELFTEST {}", if ok { "PASS" } else { "FAIL" });
        app.exit(if ok { 0 } else { 1 });
    }

    pub fn install<R: Runtime>(b: tauri::Builder<R>) -> tauri::Builder<R> {
        b.invoke_handler(tauri::generate_handler![selftest_report]).setup(|app| {
            let path = std::env::var("PARTSLAB_SELFTEST_JS").expect("PARTSLAB_SELFTEST_JS");
            let mut js = std::fs::read_to_string(path)?;
            for (k, v) in std::env::vars().filter(|(k, _)| k.starts_with("SELFTEST_")) {
                js = js.replace(&format!("__{k}__"), &v);
            }
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_secs(3));
                if let Some(w) = handle.get_webview_window("main") {
                    w.eval(&js).expect("eval");
                }
                std::thread::sleep(std::time::Duration::from_secs(120));
                println!("SELFTEST TIMEOUT");
                handle.exit(2);
            });
            Ok(())
        })
    }
}
