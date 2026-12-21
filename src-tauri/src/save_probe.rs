// Windows benchmark only. Observe a stalled WebView without depending on
// JavaScript modules, animation frames or the IPC route under test.
use std::{fs::OpenOptions, io::Write, path::PathBuf, time::Duration};
use tauri::Manager;

fn mark(name: &str, value: &str) {
    let Some(root) = option_env!("VEDITOR_BENCH_DIR") else {
        return;
    };
    let path = PathBuf::from(root).join("trial").join(name);
    if let Ok(mut file) = OpenOptions::new().write(true).create_new(true).open(path) {
        let _ = file.write_all(value.as_bytes());
    }
}

pub fn attach(builder: tauri::Builder<tauri::Wry>) -> tauri::Builder<tauri::Wry> {
    mark("native.txt", "started");
    builder
        .on_page_load(|_, payload| {
            mark("navigation.txt", payload.url().scheme());
        })
        .setup(|app| {
            mark("setup.txt", "ready");
            if let Some(view) = app.get_webview_window("main") {
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_secs(12));
                    mark("inspect.txt", "requested");
                    let script = r#"JSON.stringify({
                      origin:location.origin,state:document.readyState,visible:document.visibilityState,
                      native:!!window.__TAURI_INTERNALS__,boot:window.benchmarkBoot,app:!!window.app,
                      scripts:document.scripts.length,error:window.__appError?.slice(0,100),
                      title:document.title.slice(0,60)
                    })"#;
                    if let Err(error) = view.eval_with_callback(script, |result| {
                        mark("webview.txt", &result);
                    }) {
                        mark("webview.txt", &error.to_string());
                    }
                });
            }
            Ok(())
        })
}
