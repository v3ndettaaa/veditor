mod atomic_write;
mod pdf_open;
#[cfg(all(windows, feature = "save-probe"))]
mod save_probe;

use atomic_write::{AtomicWriteBeginResult, AtomicWriteManager, AtomicWriteResult};
use serde::Serialize;
use std::cmp::Ordering;
use std::io::Read;
#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{Emitter, Manager};

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// First `.pdf` (or any existing file) path passed on the command line that
/// launched this process, e.g. via a double-clicked file association.
/// Read once by the frontend on startup through [`take_startup_file`].
struct StartupFile(std::sync::Mutex<Option<String>>);

/// Set to true right before programmatically closing the main window after the
/// frontend custom unsaved-changes dialog approves the close.
struct AllowClose(AtomicBool);

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct RustFileNode {
    id: String,
    name: String,
    path: String,
    is_directory: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    children: Option<Vec<RustFileNode>>,
}

fn percent_decode_utf8(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let h1 = (bytes[i + 1] as char).to_digit(16);
            let h2 = (bytes[i + 2] as char).to_digit(16);
            if let (Some(a), Some(b)) = (h1, h2) {
                out.push(((a << 4) | b) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| input.to_string())
}

fn parse_pdf_candidate(raw: &str, cwd: Option<&Path>) -> Option<String> {
    let mut cleaned = raw.trim();
    if cleaned.is_empty() || cleaned.starts_with('-') {
        return None;
    }
    if (cleaned.starts_with('"') && cleaned.ends_with('"'))
        || (cleaned.starts_with('\'') && cleaned.ends_with('\''))
    {
        cleaned = cleaned[1..cleaned.len().saturating_sub(1)].trim();
    }
    let decoded = if let Some(rest) = cleaned.strip_prefix("file://") {
        let path_part = rest.strip_prefix("localhost").unwrap_or(rest);
        percent_decode_utf8(path_part)
    } else {
        cleaned.to_string()
    };

    let candidate = PathBuf::from(&decoded);
    let resolved = if candidate.is_absolute() {
        candidate
    } else if let Some(base) = cwd {
        base.join(&candidate)
    } else {
        candidate
    };

    if resolved.is_file() {
        Some(resolved.to_string_lossy().into_owned())
    } else {
        None
    }
}

fn first_file_arg(args: impl Iterator<Item = String>, cwd: Option<&Path>) -> Option<String> {
    args.skip(1) // skip argv[0], the executable path
        .find_map(|a| parse_pdf_candidate(&a, cwd))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DefaultPdfResult {
    ok: bool,
    os: &'static str,
    needs_system_confirm: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<String>,
}

#[tauri::command]
async fn set_default_pdf_opener() -> Result<DefaultPdfResult, String> {
    #[cfg(target_os = "linux")]
    {
        let exec_path = std::env::var("APPIMAGE")
            .ok()
            .filter(|v| !v.is_empty() && Path::new(v).exists())
            .or_else(|| {
                std::env::current_exe()
                    .ok()
                    .map(|p| p.to_string_lossy().into_owned())
            })
            .ok_or_else(|| "Could not determine veditor executable path".to_string())?;

        let home = std::env::var("HOME").map_err(|e| e.to_string())?;
        let data_home = std::env::var("XDG_DATA_HOME")
            .unwrap_or_else(|_| format!("{}/.local/share", home));
        let config_home = std::env::var("XDG_CONFIG_HOME")
            .unwrap_or_else(|_| format!("{}/.config", home));
        let apps_dir = PathBuf::from(&data_home).join("applications");
        std::fs::create_dir_all(&apps_dir).map_err(|e| e.to_string())?;

        let escaped = exec_path
            .replace('\\', "\\\\")
            .replace('"', "\\\"")
            .replace('$', "\\$")
            .replace('`', "\\`")
            .replace('%', "%%");
        let desktop_entry = format!(
            "[Desktop Entry]\nType=Application\nName=veditor\nGenericName=PDF Editor\nComment=PDF reader and annotation studio\nExec=\"{}\" %U\nIcon=veditor\nTerminal=false\nCategories=Office;Utility;Viewer;\nMimeType=application/pdf;\nStartupNotify=true\nStartupWMClass=veditor\n",
            escaped
        );
        let desktop_path = apps_dir.join("veditor.desktop");
        std::fs::write(&desktop_path, desktop_entry).map_err(|e| e.to_string())?;

        let _ = std::fs::create_dir_all(&config_home);
        let _ = std::process::Command::new("xdg-mime")
            .args(["default", "veditor.desktop", "application/pdf"])
            .status();
        let _ = std::process::Command::new("update-desktop-database")
            .arg(&apps_dir)
            .status();

        return Ok(DefaultPdfResult {
            ok: true,
            os: "linux",
            needs_system_confirm: false,
            message: None,
        });
    }

    #[cfg(target_os = "windows")]
    {
        let exe = std::env::current_exe()
            .map_err(|e| e.to_string())?
            .to_string_lossy()
            .into_owned();
        let open_cmd = format!("\"{}\" \"%1\"", exe);
        let icon_val = format!("\"{}\",0", exe);
        let _ = std::process::Command::new("reg")
            .args(["add", r"HKCU\Software\Classes\veditor.PDF", "/ve", "/d", "PDF Document", "/f"])
            .status();
        let _ = std::process::Command::new("reg")
            .args(["add", r"HKCU\Software\Classes\veditor.PDF\DefaultIcon", "/ve", "/d", &icon_val, "/f"])
            .status();
        let _ = std::process::Command::new("reg")
            .args(["add", r"HKCU\Software\Classes\veditor.PDF\shell\open\command", "/ve", "/d", &open_cmd, "/f"])
            .status();
        let _ = std::process::Command::new("reg")
            .args(["add", r"HKCU\Software\Classes\.pdf\OpenWithProgids", "/v", "veditor.PDF", "/t", "REG_NONE", "/d", "", "/f"])
            .status();
        let _ = std::process::Command::new("cmd")
            .args(["/C", "start", "", "ms-settings:defaultapps"])
            .status();

        return Ok(DefaultPdfResult {
            ok: true,
            os: "windows",
            needs_system_confirm: true,
            message: None,
        });
    }

    #[cfg(not(any(target_os = "linux", target_os = "windows")))]
    {
        Ok(DefaultPdfResult {
            ok: false,
            os: "web",
            needs_system_confirm: false,
            message: None,
        })
    }
}

/// Returns the path the app was launched with (file association / "Open
/// with"), if any, and clears it so a later reload doesn't reopen it.
#[tauri::command]
fn take_startup_file(state: tauri::State<StartupFile>) -> Option<String> {
    state.0.lock().unwrap().take()
}

/// Closes the main window immediately after the frontend custom dialog approves exit.
#[tauri::command]
fn force_close_window(app: tauri::AppHandle, state: tauri::State<AllowClose>) {
    state.0.store(true, AtomicOrdering::SeqCst);
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.destroy();
    } else {
        app.exit(0);
    }
}

fn validate_external_url(raw: &str) -> Result<&str, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return Err("Invalid external URL".to_string());
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("https://") || lower.starts_with("http://") || lower.starts_with("mailto:") {
        Ok(trimmed)
    } else {
        Err("Unsupported URL scheme".to_string())
    }
}

#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
    let valid = validate_external_url(&url)?;

    #[cfg(target_os = "windows")]
    {
        let mut cmd = Command::new("rundll32.exe");
        cmd.args(["url.dll,FileProtocolHandler", valid]);
        cmd.creation_flags(CREATE_NO_WINDOW);
        if cmd.spawn().is_err() {
            Command::new("explorer.exe")
                .arg(valid)
                .spawn()
                .map_err(|e| format!("Failed to open external URL: {e}"))?;
        }
        return Ok(());
    }

    #[cfg(target_os = "linux")]
    {
        Command::new("xdg-open")
            .arg(valid)
            .spawn()
            .map_err(|e| format!("Failed to open external URL: {e}"))?;
        return Ok(());
    }

    #[cfg(not(any(target_os = "windows", target_os = "linux")))]
    {
        let _ = valid;
        Err("External URL opening is not supported on this platform".to_string())
    }
}

fn is_trusted_github_url(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.bytes().any(|b| b < 0x20 || b == 0x7f || b == b' ') {
        return false;
    }
    let Some(rest) = trimmed.strip_prefix("https://") else {
        return false;
    };
    let authority = rest.split('/').next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') || authority.contains(':') {
        return false;
    }
    let host = authority.to_ascii_lowercase();
    const ALLOWED: &[&str] = &[
        "github.com",
        "api.github.com",
        "objects.githubusercontent.com",
        "release-assets.githubusercontent.com",
    ];
    ALLOWED
        .iter()
        .any(|d| host == *d || host.ends_with(&format!(".{d}")))
}

fn run_cmd_with_timeout(mut cmd: Command, timeout: Duration) -> Result<(bool, Vec<u8>, Vec<u8>), String> {
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(target_os = "windows")]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let mut child = cmd.spawn().map_err(|e| format!("Failed to start network process: {e}"))?;
    let mut stdout_pipe = child.stdout.take();
    let mut stderr_pipe = child.stderr.take();

    let out_handle = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(ref mut pipe) = stdout_pipe {
            let _ = pipe.read_to_end(&mut buf);
        }
        buf
    });
    let err_handle = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(ref mut pipe) = stderr_pipe {
            let _ = pipe.read_to_end(&mut buf);
        }
        buf
    });

    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(s)) => break s,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = out_handle.join();
                    let _ = err_handle.join();
                    return Err("Connection to GitHub servers timed out.".to_string());
                }
                std::thread::sleep(Duration::from_millis(40));
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("Network command failed: {e}"));
            }
        }
    };

    let stdout = out_handle.join().unwrap_or_default();
    let stderr = err_handle.join().unwrap_or_default();
    Ok((status.success(), stdout, stderr))
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct TauriUpdateProgress {
    state: &'static str,
    bytes_received: u64,
    status_text: String,
}

#[tauri::command]
async fn native_check_github_release(timeout_ms: Option<u64>) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let clamped_ms = timeout_ms.unwrap_or(5000).clamp(1500, 15000);
        let secs = ((clamped_ms + 999) / 1000).max(2).to_string();
        let connect_secs = secs.clone();
        let timeout_dur = Duration::from_millis(clamped_ms);
        let curl_bin = if cfg!(target_os = "windows") {
            "curl.exe"
        } else {
            "curl"
        };

        // Primary: GitHub Releases JSON API (gives tag + downloadable installer assets).
        let mut api_cmd = Command::new(curl_bin);
        api_cmd.args([
            "-fsSL",
            "--connect-timeout",
            &connect_secs,
            "--max-time",
            &secs,
            "-H",
            "Accept: application/vnd.github+json",
            "-H",
            "User-Agent: veditor",
            "https://api.github.com/repos/v3ndettaaa/veditor/releases/latest",
        ]);
        if let Ok((true, stdout, _)) = run_cmd_with_timeout(api_cmd, timeout_dur) {
            let body = String::from_utf8_lossy(&stdout).into_owned();
            if let Ok(val) = serde_json::from_str::<serde_json::Value>(&body) {
                if val.get("tag_name").and_then(|v| v.as_str()).is_some() {
                    return Ok(body);
                }
            }
        }

        // Fallback: GitHub web `/releases/latest` redirect avoids the 60/hr unauthenticated API limit.
        let mut head_cmd = Command::new(curl_bin);
        head_cmd.args([
            "-sI",
            "--connect-timeout",
            &connect_secs,
            "--max-time",
            &secs,
            "-H",
            "User-Agent: veditor",
            "https://github.com/v3ndettaaa/veditor/releases/latest",
        ]);
        let (ok, stdout, stderr) = run_cmd_with_timeout(head_cmd, timeout_dur)?;
        if ok {
            let headers = String::from_utf8_lossy(&stdout);
            for line in headers.lines() {
                let lower = line.to_ascii_lowercase();
                if let Some(rest) = lower.strip_prefix("location:") {
                    let _ = rest;
                    if let Some((_, val)) = line.split_once(':') {
                        let loc = val.trim();
                        if let Some(idx) = loc.find("/releases/tag/") {
                            let raw_tag = &loc[idx + "/releases/tag/".len()..];
                            let tag = raw_tag
                                .split(|c| c == '?' || c == '#' || c == '/')
                                .next()
                                .unwrap_or("")
                                .trim();
                            if !tag.is_empty() {
                                let synth = serde_json::json!({
                                    "tag_name": tag,
                                    "name": format!("veditor {tag}"),
                                    "html_url": format!("https://github.com/v3ndettaaa/veditor/releases/tag/{tag}"),
                                    "assets": []
                                });
                                return Ok(synth.to_string());
                            }
                        }
                    }
                }
            }
        }

        let err_detail = String::from_utf8_lossy(&stderr).trim().to_string();
        if err_detail.is_empty() {
            Err("Could not reach GitHub servers.".to_string())
        } else {
            Err(format!("Could not reach GitHub servers: {err_detail}"))
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

fn sanitize_update_filename(raw: &str) -> String {
    let base = Path::new(raw)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("veditor-update.bin");
    let cleaned: String = base
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = cleaned.trim_start_matches('.');
    if trimmed.is_empty() {
        "veditor-update.bin".to_string()
    } else {
        trimmed.to_string()
    }
}

#[tauri::command]
fn native_get_arch() -> &'static str {
    std::env::consts::ARCH
}

#[tauri::command]
async fn native_download_and_install_update(
    app: tauri::AppHandle,
    url: String,
    file_name: String,
    timeout_ms: Option<u64>,
) -> Result<String, String> {
    if !is_trusted_github_url(&url) {
        return Err("Untrusted update download URL".to_string());
    }
    let safe_name = sanitize_update_filename(&file_name);
    let connect_ms = timeout_ms.unwrap_or(7000).clamp(2500, 20000);

    tauri::async_runtime::spawn_blocking(move || {
        let updates_dir = std::env::temp_dir().join("veditor-updates");
        std::fs::create_dir_all(&updates_dir).map_err(|e| e.to_string())?;
        let dest = updates_dir.join(&safe_name);
        let _ = std::fs::remove_file(&dest);
        let dest_str = dest.to_string_lossy().into_owned();

        let connect_secs = ((connect_ms + 999) / 1000).max(3).to_string();
        let curl_bin = if cfg!(target_os = "windows") {
            "curl.exe"
        } else {
            "curl"
        };

        let mut cmd = Command::new(curl_bin);
        cmd.args([
            "-fsSL",
            "--connect-timeout",
            &connect_secs,
            "--speed-time",
            "10",
            "--speed-limit",
            "1024",
            "-H",
            "User-Agent: veditor",
            "-o",
            &dest_str,
            &url,
        ]);
        cmd.stdout(Stdio::null()).stderr(Stdio::piped());
        #[cfg(target_os = "windows")]
        cmd.creation_flags(CREATE_NO_WINDOW);

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed to start update downloader: {e}"))?;
        let mut stderr_pipe = child.stderr.take();
        let err_handle = std::thread::spawn(move || {
            let mut buf = Vec::new();
            if let Some(ref mut pipe) = stderr_pipe {
                let _ = pipe.read_to_end(&mut buf);
            }
            buf
        });

        let connect_deadline = Instant::now() + Duration::from_millis(connect_ms);
        let max_deadline = Instant::now() + Duration::from_secs(300);
        let mut last_emit = Instant::now() - Duration::from_secs(1);

        let status = loop {
            match child.try_wait() {
                Ok(Some(s)) => break s,
                Ok(None) => {
                    let bytes_now = std::fs::metadata(&dest).map(|m| m.len()).unwrap_or(0);
                    if bytes_now == 0 && Instant::now() >= connect_deadline {
                        let _ = child.kill();
                        let _ = child.wait();
                        let _ = err_handle.join();
                        let _ = std::fs::remove_file(&dest);
                        return Err("Could not connect to GitHub servers (timed out).".to_string());
                    }
                    if Instant::now() >= max_deadline {
                        let _ = child.kill();
                        let _ = child.wait();
                        let _ = err_handle.join();
                        let _ = std::fs::remove_file(&dest);
                        return Err("Update download timed out.".to_string());
                    }
                    if bytes_now > 0 && last_emit.elapsed() >= Duration::from_millis(180) {
                        last_emit = Instant::now();
                        let _ = app.emit(
                            "veditor://update-progress",
                            TauriUpdateProgress {
                                state: "downloading",
                                bytes_received: bytes_now,
                                status_text: "Downloading update package…".to_string(),
                            },
                        );
                    }
                    std::thread::sleep(Duration::from_millis(120));
                }
                Err(e) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = std::fs::remove_file(&dest);
                    return Err(format!("Update download error: {e}"));
                }
            }
        };

        let stderr_bytes = err_handle.join().unwrap_or_default();
        if !status.success() {
            let _ = std::fs::remove_file(&dest);
            let detail = String::from_utf8_lossy(&stderr_bytes).trim().to_string();
            if detail.is_empty() {
                return Err("Could not download update from GitHub.".to_string());
            }
            return Err(format!("Could not connect to GitHub: {detail}"));
        }

        let size = std::fs::metadata(&dest).map(|m| m.len()).unwrap_or(0);
        if size < 1024 {
            let _ = std::fs::remove_file(&dest);
            return Err("Downloaded update package was empty or invalid.".to_string());
        }

        let _ = app.emit(
            "veditor://update-progress",
            TauriUpdateProgress {
                state: "applying",
                bytes_received: size,
                status_text: "Launching installer…".to_string(),
            },
        );

        #[cfg(target_os = "windows")]
        {
            let lower = safe_name.to_ascii_lowercase();
            if lower.ends_with(".msi") {
                Command::new("msiexec")
                    .args(["/i", &dest_str])
                    .spawn()
                    .map_err(|e| format!("Failed to launch MSI installer: {e}"))?;
            } else if lower.ends_with(".exe") {
                Command::new(&dest)
                    .spawn()
                    .map_err(|e| format!("Failed to launch update installer: {e}"))?;
            } else {
                Command::new("explorer.exe")
                    .arg(&dest)
                    .spawn()
                    .map_err(|e| format!("Failed to open update package: {e}"))?;
            }
            return Ok("installer_launched".to_string());
        }

        #[cfg(target_os = "linux")]
        {
            let lower = safe_name.to_ascii_lowercase();
            if lower.ends_with(".appimage") {
                let _ = Command::new("chmod").args(["+x", &dest_str]).status();
            }
            Command::new("xdg-open")
                .arg(&dest)
                .spawn()
                .map_err(|e| format!("Failed to open update package: {e}"))?;
            return Ok("installer_launched".to_string());
        }

        #[cfg(not(any(target_os = "windows", target_os = "linux")))]
        {
            Ok("downloaded".to_string())
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Returns true on Linux when running under Hyprland or another tiling WM where
/// traditional Minimize/Maximize/Close window controls are redundant.
#[tauri::command]
fn is_tiling_wm() -> bool {
    #[cfg(target_os = "linux")]
    {
        for var in [
            "HYPRLAND_INSTANCE_SIGNATURE",
            "SWAYSOCK",
            "I3SOCK",
            "NIRI_SOCKET",
            "RIVER_SOCKET",
            "BSPWM_SOCKET",
        ] {
            if std::env::var_os(var).is_some_and(|v| !v.is_empty()) {
                return true;
            }
        }
        let mut combined = String::new();
        for var in [
            "XDG_CURRENT_DESKTOP",
            "XDG_SESSION_DESKTOP",
            "DESKTOP_SESSION",
            "GDMSESSION",
            "WINDOWMANAGER",
        ] {
            if let Ok(val) = std::env::var(var) {
                if !combined.is_empty() {
                    combined.push(':');
                }
                combined.push_str(&val.to_ascii_lowercase());
            }
        }
        let tokens: Vec<&str> = combined
            .split(|c: char| matches!(c, ':' | ' ' | '/' | ',' | '-'))
            .filter(|t| !t.is_empty())
            .collect();
        const TILING_WMS: &[&str] = &[
            "hyprland",
            "sway",
            "i3",
            "niri",
            "river",
            "bspwm",
            "awesome",
            "dwm",
            "qtile",
            "xmonad",
            "herbstluftwm",
            "leftwm",
            "wayfire",
            "labwc",
            "spectrwm",
            "stumpwm",
            "ratpoison",
            "dwl",
            "mango",
        ];
        return tokens.iter().any(|tok| TILING_WMS.contains(tok));
    }
    #[cfg(not(target_os = "linux"))]
    {
        false
    }
}

#[tauri::command]
async fn native_reveal_path(path: String) -> Result<bool, String> {
    let target = std::fs::canonicalize(path).map_err(|err| err.to_string())?;
    #[cfg(target_os = "windows")]
    let result = Command::new("explorer.exe").arg("/select,").arg(&target).spawn();
    #[cfg(not(target_os = "windows"))]
    let result = Command::new("xdg-open").arg(target.parent().unwrap_or(&target)).spawn();
    result.map(|_| true).map_err(|err| err.to_string())
}

/// Fast zero-JSON-overhead binary PDF reader executed on a native worker thread.
#[tauri::command]
async fn native_read_pdf_fast(path: String) -> Result<tauri::ipc::Response, String> {
    let bytes = tauri::async_runtime::spawn_blocking(move || std::fs::read(&path))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?;
    Ok(tauri::ipc::Response::new(bytes))
}

/// Atomic single-shot binary PDF writer executed on a native worker thread,
/// sharing the same concurrency lock as streaming write commands.
#[tauri::command]
async fn native_write_pdf_fast(
    state: tauri::State<'_, Arc<AtomicWriteManager>>,
    path: String,
    bytes: Vec<u8>,
    expected_revision: Option<String>,
) -> Result<bool, String> {
    let manager = Arc::clone(&*state);
    tauri::async_runtime::spawn_blocking(move || {
        manager
            .write_bytes(Path::new(&path), &bytes, expected_revision.as_deref())
            .map(|_| true)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Checks OS-level file identity across symlinks, aliases, junctions, and hard links.
#[tauri::command]
async fn native_paths_refer_to_same_file(
    path_a: String,
    path_b: String,
) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        atomic_write::paths_refer_to_same_file(Path::new(&path_a), Path::new(&path_b))
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Captures destination existence, OS identity, metadata, and SHA-256 (if
/// existing) immediately after the user picks a Save As target.
#[tauri::command]
async fn native_capture_destination_state(
    path: String,
) -> Result<atomic_write::DestinationState, String> {
    tauri::async_runtime::spawn_blocking(move || {
        atomic_write::capture_destination_state(Path::new(&path)).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn native_write_pdf_begin(
    webview: tauri::Webview,
    state: tauri::State<'_, Arc<AtomicWriteManager>>,
    path: String,
    expected_revision: Option<String>,
    expected_size: u64,
    disallow_same_file_as: Option<String>,
    destination_state: Option<atomic_write::DestinationState>,
) -> Result<AtomicWriteBeginResult, String> {
    let manager = Arc::clone(&*state);
    let owner = webview.label().to_string();
    let generation = manager.owner_generation(&owner);
    tauri::async_runtime::spawn_blocking(move || {
        match manager.begin_with_destination_state_for_owner(
            Path::new(&path),
            expected_revision,
            expected_size,
            disallow_same_file_as.as_deref().map(Path::new),
            destination_state.as_ref(),
            &owner,
            generation,
        ) {
            Ok(write_id) => AtomicWriteBeginResult::success(write_id),
            Err(err) => AtomicWriteBeginResult::failure(err),
        }
    })
    .await
    .map_err(|e| e.to_string())
}

// A distinct command prevents an older full-write backend from accepting a
// bare delta as a complete PDF. Base I/O stays off the WebView thread.
#[tauri::command]
async fn native_write_pdf_begin_incremental(
    webview: tauri::Webview,
    state: tauri::State<'_, Arc<AtomicWriteManager>>,
    path: String,
    target: atomic_write::IncrementalTarget,
    source_revision: String,
    base_size: u64,
    delta_size: u64,
) -> Result<AtomicWriteBeginResult, String> {
    let manager = Arc::clone(&*state);
    let owner = webview.label().to_string();
    let generation = manager.owner_generation(&owner);
    tauri::async_runtime::spawn_blocking(move || {
        manager
            .begin_incremental_for_owner(
                Path::new(&path),
                target,
                source_revision,
                base_size,
                delta_size,
                &owner,
                generation,
            )
            .unwrap_or_else(AtomicWriteBeginResult::failure)
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
async fn native_write_pdf_chunk(
    webview: tauri::Webview,
    state: tauri::State<'_, Arc<AtomicWriteManager>>,
    request: tauri::ipc::Request<'_>,
) -> Result<bool, String> {
    let write_id = request
        .headers()
        .get("x-veditor-write-id")
        .and_then(|v| v.to_str().ok())
        .map(str::to_string)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Missing x-veditor-write-id header".to_string())?;
    let chunk = match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) => bytes.clone(),
        _ => return Err("Expected raw binary PDF chunk".to_string()),
    };
    let manager = Arc::clone(&*state);
    let owner = webview.label().to_string();
    tauri::async_runtime::spawn_blocking(move || {
        manager
            .write_chunk_for_owner(&write_id, Some(&owner), &chunk)
            .map(|_| true)
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn native_write_pdf_commit(
    webview: tauri::Webview,
    state: tauri::State<'_, Arc<AtomicWriteManager>>,
    write_id: String,
) -> Result<AtomicWriteResult, String> {
    let manager = Arc::clone(&*state);
    let owner = webview.label().to_string();
    tauri::async_runtime::spawn_blocking(move || {
        match manager.commit_with_timings_for_owner(&write_id, Some(&owner)) {
            Ok((revision, timings)) => AtomicWriteResult::success(revision, timings),
            Err(err) => AtomicWriteResult::failure(err),
        }
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
async fn native_write_pdf_abort(
    webview: tauri::Webview,
    state: tauri::State<'_, Arc<AtomicWriteManager>>,
    write_id: String,
) -> Result<bool, String> {
    let manager = Arc::clone(&*state);
    let owner = webview.label().to_string();
    tauri::async_runtime::spawn_blocking(move || manager.abort_for_owner(&write_id, Some(&owner)))
        .await
        .map_err(|e| e.to_string())
}

const AUTORECOVER_SUFFIX: &str = ".snapshot.json";
const AUTORECOVER_TEMP_PREFIX: &str = ".veditor-ar-";

fn autorecover_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let base = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Failed to resolve app data dir: {e}"))?;
    Ok(base.join("autorecover"))
}

fn autorecover_key(doc_id: &str) -> String {
    // Two independent 64-bit FNV-1a hashes form a 32-hex-char safe filename key without extra deps.
    let mut h1: u64 = 0xcbf2_9ce4_8422_2325;
    let mut h2: u64 = 0xaf63_bd4c_8601_b7df;
    for &b in doc_id.as_bytes() {
        h1 ^= b as u64;
        h1 = h1.wrapping_mul(0x0100_0000_01b3);
        h2 ^= (b as u64).wrapping_add(0x9e);
        h2 = h2.wrapping_mul(0x0100_0000_01b3);
    }
    format!("{h1:016x}{h2:016x}")
}

#[tauri::command]
async fn autorecover_write_snapshot(
    app: tauri::AppHandle,
    doc_id: String,
    json_text: String,
) -> Result<bool, String> {
    if doc_id.is_empty() || json_text.is_empty() {
        return Err("Invalid AutoRecover snapshot arguments".to_string());
    }
    let dir = autorecover_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let key = autorecover_key(&doc_id);
        atomic_write::write_autorecover_snapshot(
            &dir,
            &key,
            AUTORECOVER_SUFFIX,
            AUTORECOVER_TEMP_PREFIX,
            json_text.as_bytes(),
        )
        .map(|()| true)
        .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn autorecover_list_snapshots(app: tauri::AppHandle) -> Result<Vec<String>, String> {
    let dir = autorecover_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let entries = match std::fs::read_dir(&dir) {
            Ok(e) => e,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(err) => return Err(err.to_string()),
        };

        let mut payloads = Vec::new();
        for entry in entries.flatten() {
            let path = entry.path();
            if !entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with(AUTORECOVER_TEMP_PREFIX) && name.ends_with(".tmp") {
                if !atomic_write::is_active_autorecover_temp(&path) {
                    let _ = std::fs::remove_file(&path);
                }
                continue;
            }
            if !name.ends_with(AUTORECOVER_SUFFIX) {
                continue;
            }
            match std::fs::read_to_string(&path) {
                Ok(text) => payloads.push(text),
                Err(_) => {
                    let _ = std::fs::remove_file(&path);
                }
            }
        }
        Ok(payloads)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn autorecover_delete_snapshot(app: tauri::AppHandle, doc_id: String) -> Result<bool, String> {
    if doc_id.is_empty() {
        return Ok(false);
    }
    let dir = autorecover_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let key = autorecover_key(&doc_id);
        let final_path = dir.join(format!("{key}{AUTORECOVER_SUFFIX}"));
        match std::fs::remove_file(&final_path) {
            Ok(()) => Ok(true),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(true),
            Err(err) => Err(err.to_string()),
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn autorecover_clear_all(app: tauri::AppHandle) -> Result<bool, String> {
    let dir = autorecover_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let entries = match std::fs::read_dir(&dir) {
            Ok(e) => e,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(true),
            Err(err) => return Err(err.to_string()),
        };
        for entry in entries.flatten() {
            if !entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.ends_with(AUTORECOVER_SUFFIX)
                || (name.starts_with(AUTORECOVER_TEMP_PREFIX)
                    && name.ends_with(".tmp")
                    && !atomic_write::is_active_autorecover_temp(&entry.path()))
            {
                let _ = std::fs::remove_file(entry.path());
            }
        }
        Ok(true)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn crawl_pdf_dir(dir: &Path, depth: usize) -> Vec<RustFileNode> {
    if depth > 16 {
        return Vec::new();
    }
    let entries = match std::fs::read_dir(dir) {
        Ok(e) => e,
        Err(_) => return Vec::new(),
    };

    let mut nodes = Vec::new();
    for entry in entries.flatten() {
        let path: PathBuf = entry.path();
        let name = match entry.file_name().into_string() {
            Ok(n) => n,
            Err(os) => os.to_string_lossy().into_owned(),
        };
        if name.starts_with('.') {
            continue;
        }
        let file_type = match entry.file_type() {
            Ok(ft) => ft,
            Err(_) => continue,
        };
        let path_str = path.to_string_lossy().into_owned();
        if file_type.is_dir() {
            let children = crawl_pdf_dir(&path, depth + 1);
            nodes.push(RustFileNode {
                id: path_str.clone(),
                name,
                path: path_str,
                is_directory: true,
                children: Some(children),
            });
        } else if file_type.is_file() && name.to_ascii_lowercase().ends_with(".pdf") {
            nodes.push(RustFileNode {
                id: path_str.clone(),
                name,
                path: path_str,
                is_directory: false,
                children: None,
            });
        }
    }

    nodes.sort_by(|a, b| match (a.is_directory, b.is_directory) {
        (true, false) => Ordering::Less,
        (false, true) => Ordering::Greater,
        _ => a.name.to_lowercase().cmp(&b.name.to_lowercase()),
    });

    nodes
}

/// Crawls an entire directory hierarchy in a single native Rust pass rather than
/// hundreds of sequential JS IPC calls.
#[tauri::command]
async fn native_build_file_tree(root_path: String) -> Result<Option<RustFileNode>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = PathBuf::from(&root_path);
        if !root.is_dir() {
            return Ok(None);
        }
        let root_name = root
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| root_path.clone());
        let children = crawl_pdf_dir(&root, 0);
        Ok(Some(RustFileNode {
            id: root_path.clone(),
            name: root_name,
            path: root_path,
            is_directory: true,
            children: Some(children),
        }))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Configures WebKitGTK on Linux (Arch/Hyprland/Wayland/AppImage/X11) so
/// hardware compositing stays stable without DMA-BUF swapchain corruption,
/// lag, or sandbox crashes inside FUSE AppImage mounts. Opt back in to DMA-BUF
/// with `VEDITOR_ENABLE_DMABUF=1`.
#[cfg(target_os = "linux")]
fn configure_linux_webview_env() {
    // Safety: called at process startup before spawning threads.
    unsafe {
        if std::env::var_os("WEBKIT_FORCE_SANDBOX").is_none() {
            std::env::set_var("WEBKIT_FORCE_SANDBOX", "0");
        }
        if std::env::var_os("WEBKIT_DISABLE_COMPOSITING_MODE").is_none() {
            std::env::set_var("WEBKIT_DISABLE_COMPOSITING_MODE", "0");
        }
        let enable_dmabuf = std::env::var_os("VEDITOR_ENABLE_DMABUF").is_some();
        let force_disable_dmabuf = std::env::var_os("VEDITOR_DISABLE_DMABUF").is_some();
        let is_wayland = std::env::var_os("WAYLAND_DISPLAY").is_some()
            || std::env::var("XDG_SESSION_TYPE")
                .map(|v| v.eq_ignore_ascii_case("wayland"))
                .unwrap_or(false);
        let is_appimage = std::env::var_os("APPIMAGE").is_some();
        let has_nvidia = Path::new("/proc/driver/nvidia/version").exists();

        if std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none()
            && (force_disable_dmabuf || (!enable_dmabuf && (is_wayland || is_appimage || has_nvidia)))
        {
            std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(target_os = "linux")]
    configure_linux_webview_env();

    let builder = tauri::Builder::default()
        .manage(StartupFile(std::sync::Mutex::new(first_file_arg(
            std::env::args(),
            std::env::current_dir().ok().as_deref(),
        ))))
        .manage(AllowClose(AtomicBool::new(false)))
        .manage(Arc::new(AtomicWriteManager::new()))
        .plugin(
            tauri::plugin::Builder::<_, ()>::new("veditor-write-lifecycle")
                .on_page_load(|webview, payload| {
                    if matches!(payload.event(), tauri::webview::PageLoadEvent::Started) {
                        if let Some(manager) = webview.try_state::<Arc<AtomicWriteManager>>() {
                            let _ = manager.abort_owner(webview.label());
                        }
                    }
                })
                .build(),
        )
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .on_window_event(|window, event| match event {
            tauri::WindowEvent::CloseRequested { api, .. } if window.label() == "main" => {
                let allow = window
                    .app_handle()
                    .state::<AllowClose>()
                    .0
                    .load(AtomicOrdering::SeqCst);
                if !allow {
                    api.prevent_close();
                    let _ = window.emit("veditor://close-requested", ());
                }
            }
            tauri::WindowEvent::Destroyed => {
                if let Some(manager) = window.app_handle().try_state::<Arc<AtomicWriteManager>>() {
                    let mut cleared_window_label = false;
                    for webview in window.webviews() {
                        if webview.label() == window.label() {
                            cleared_window_label = true;
                        }
                        let _ = manager.abort_owner(webview.label());
                    }
                    if !cleared_window_label {
                        let _ = manager.abort_owner(window.label());
                    }
                }
            }
            _ => {}
        })
        .invoke_handler(tauri::generate_handler![
            take_startup_file,
            force_close_window,
            open_external_url,
            native_check_github_release,
            native_download_and_install_update,
            native_get_arch,
            is_tiling_wm,
            native_reveal_path,
            native_read_pdf_fast,
            pdf_open::native_open_pdf,
            pdf_open::native_read_pdf_chunk,
            pdf_open::native_stream_pdf,
            pdf_open::native_restart_pdf,
            pdf_open::native_close_pdf,
            native_write_pdf_fast,
            native_paths_refer_to_same_file,
            native_capture_destination_state,
            native_write_pdf_begin,
            native_write_pdf_begin_incremental,
            native_write_pdf_chunk,
            native_write_pdf_commit,
            native_write_pdf_abort,
            native_build_file_tree,
            set_default_pdf_opener,
            autorecover_write_snapshot,
            autorecover_list_snapshots,
            autorecover_delete_snapshot,
            autorecover_clear_all
        ]);

    #[cfg(any(target_os = "windows", target_os = "linux"))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
        // A second launch (e.g. double-clicking another PDF) hands its path
        // here instead of starting a second window; forward it and refocus.
        if let Some(path) = first_file_arg(argv.into_iter(), Some(Path::new(&cwd))) {
            let _ = app.emit("open-file-path", path);
        }
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.set_focus();
            let _ = window.unminimize();
        }
    }));

    #[cfg(all(windows, feature = "save-probe"))]
    let builder = save_probe::attach(builder);

    builder
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
