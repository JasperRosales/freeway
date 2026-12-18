//! The Freeway window: the page in ui/ plus commands that hand every action
//! to the same engine the CLI uses.

// No console window behind the app on Windows (release builds).
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

use freeway_core::paths::P;
use freeway_core::{Event, pipeline, run::which};
use serde_json::{Value, json};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_dialog::DialogExt;

type Reply = Result<Value, String>;

fn msg(err: anyhow::Error) -> String {
    err.to_string()
}

static BUSY: AtomicBool = AtomicBool::new(false);

#[tauri::command]
fn steps() -> Value {
    pipeline::steps_json()
}

#[tauri::command]
async fn status() -> Reply {
    Ok(pipeline::status().await)
}

#[tauri::command]
async fn setup(app: AppHandle) -> Reply {
    if BUSY.swap(true, Ordering::SeqCst) {
        return Err("Setup is already running.".into());
    }
    let emit = |e: Event| {
        let _ = app.emit("freeway:event", e);
    };
    let result = pipeline::setup(&emit, false).await;
    BUSY.store(false, Ordering::SeqCst);
    result.map_err(msg)
}

#[tauri::command]
async fn providers() -> Reply {
    pipeline::provider_list().await.map_err(msg)
}

#[tauri::command]
async fn add_key(platform: String, key: String) -> Reply {
    pipeline::add_provider_key(&platform, &key).await.map_err(msg)
}

#[tauri::command]
async fn remove_key(platform: String) -> Reply {
    pipeline::remove_provider_keys(&platform).await.map_err(msg)
}

#[tauri::command]
async fn stop() -> Reply {
    pipeline::stop_all().await;
    Ok(Value::Null)
}

#[tauri::command]
fn copy(app: AppHandle, text: String) -> Reply {
    app.clipboard().write_text(text).map_err(|e| e.to_string())?;
    Ok(Value::Null)
}

#[tauri::command]
fn dashboard_login() -> Reply {
    pipeline::dashboard_login().map_err(msg)
}

/// Open a dashboard, the activity log, or a web page in the default app.
#[tauri::command]
fn open(target: String) -> Reply {
    let result = match target.as_str() {
        "log" => open::that_detached(&P.log_file),
        "freellmapi" => open::that_detached(P.fla_url()),
        "omniroute" => open::that_detached(P.omni_url()),
        url if url.starts_with("http://") || url.starts_with("https://") => open::that_detached(url),
        _ => return Ok(Value::Null),
    };
    result.map_err(|e| e.to_string())?;
    Ok(Value::Null)
}

/// Start OpenCode in a new terminal window, in `dir`.
fn open_terminal(bin: &Path, dir: &Path) -> Result<(), String> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        // `start` opens a new console window (Windows Terminal, if it is the
        // default) in that folder. Paths cannot contain quotes on Windows.
        std::process::Command::new("cmd.exe")
            .args(["/d", "/c"])
            .raw_arg(format!("start \"OpenCode\" /D \"{}\" \"{}\"", dir.display(), bin.display()))
            .current_dir(dir)
            .creation_flags(DETACHED_PROCESS)
            .spawn()
            .map_err(|e| e.to_string())?;
        Ok(())
    }
    #[cfg(not(windows))]
    {
        use std::os::unix::process::CommandExt;
        let term = which("gnome-terminal")
            .or_else(|| which("x-terminal-emulator"))
            .ok_or("No terminal emulator found. Run \"opencode\" in a terminal yourself.")?;
        let mut cmd = std::process::Command::new(&term);
        if term.file_name().is_some_and(|n| n == "gnome-terminal") {
            cmd.arg(format!("--working-directory={}", dir.display())).arg("--").arg(bin);
        } else {
            cmd.arg("-e").arg(bin);
        }
        let mut child = cmd
            .current_dir(dir)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .process_group(0)
            .spawn()
            .map_err(|e| e.to_string())?;
        // Reap it when it exits, so it does not linger as a zombie.
        std::thread::spawn(move || child.wait());
        Ok(())
    }
}

/// Pick a folder and open OpenCode in a terminal there.
#[tauri::command]
async fn launch_opencode(app: AppHandle, window: WebviewWindow) -> Reply {
    let bin = which("opencode")
        .ok_or("OpenCode is not installed. Install it from https://opencode.ai, then press Sync again.")?;
    let projects = P.home.join("projects");
    let start: PathBuf = if projects.exists() { projects } else { P.home.clone() };
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog().file().set_title("Open OpenCode in…").set_directory(&start).set_parent(&window).pick_folder(
        move |picked| {
            let _ = tx.send(picked);
        },
    );
    let Some(picked) = rx.await.ok().flatten() else { return Ok(json!({ "launched": false })) };
    let dir = picked.into_path().map_err(|e| e.to_string())?;
    open_terminal(&bin, &dir)?;
    Ok(json!({ "launched": true, "dir": dir }))
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.show();
                let _ = w.set_focus();
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .invoke_handler(tauri::generate_handler![
            steps,
            status,
            setup,
            providers,
            add_key,
            remove_key,
            stop,
            copy,
            dashboard_login,
            open,
            launch_opencode
        ])
        .run(tauri::generate_context!())
        .expect("error while running Freeway");
}
