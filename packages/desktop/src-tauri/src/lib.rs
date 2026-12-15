use std::path::PathBuf;
use std::process::{Child, Command};
use std::sync::Mutex;
use serde::Serialize;
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager, State, WindowEvent,
};
use tauri_plugin_notification::NotificationExt;

pub struct DaemonManager {
    child: Mutex<Option<Child>>,
    port: u16,
}

#[derive(Serialize)]
pub struct DaemonStatus {
    pub running: bool,
    pub pid: Option<u32>,
    pub port: u16,
}

impl DaemonManager {
    fn new(port: u16) -> Self {
        Self {
            child: Mutex::new(None),
            port,
        }
    }

    fn locate_daemon_entry() -> Option<PathBuf> {
        let candidates = [
            PathBuf::from("packages/daemon/dist/index.js"),
            PathBuf::from("../daemon/dist/index.js"),
            PathBuf::from("../../daemon/dist/index.js"),
        ];
        for c in candidates {
            if c.exists() {
                return Some(c);
            }
        }
        None
    }

    pub fn start(&self) -> Result<DaemonStatus, String> {
        let mut guard = self.child.lock().map_err(|e| e.to_string())?;
        if let Some(ref mut existing) = *guard {
            if existing.try_wait().map_err(|e| e.to_string())?.is_none() {
                return Ok(DaemonStatus {
                    running: true,
                    pid: Some(existing.id()),
                    port: self.port,
                });
            }
        }

        let entry = Self::locate_daemon_entry().ok_or_else(|| {
            "Không tìm thấy packages/daemon/dist/index.js. Hãy chạy `npm run build` trước.".to_string()
        })?;

        let child = Command::new("node")
            .arg(entry)
            .env("AGENTHUB_PORT", self.port.to_string())
            .spawn()
            .map_err(|e| format!("Không thể khởi chạy AgentHub daemon: {e}"))?;

        let pid = child.id();
        *guard = Some(child);
        Ok(DaemonStatus {
            running: true,
            pid: Some(pid),
            port: self.port,
        })
    }

    pub fn stop(&self) -> Result<DaemonStatus, String> {
        let mut guard = self.child.lock().map_err(|e| e.to_string())?;
        if let Some(mut child) = guard.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
        Ok(DaemonStatus {
            running: false,
            pid: None,
            port: self.port,
        })
    }

    pub fn status(&self) -> DaemonStatus {
        let mut guard = match self.child.lock() {
            Ok(g) => g,
            Err(_) => {
                return DaemonStatus {
                    running: false,
                    pid: None,
                    port: self.port,
                }
            }
        };
        if let Some(ref mut child) = *guard {
            if matches!(child.try_wait(), Ok(None)) {
                return DaemonStatus {
                    running: true,
                    pid: Some(child.id()),
                    port: self.port,
                };
            }
        }
        *guard = None;
        DaemonStatus {
            running: false,
            pid: None,
            port: self.port,
        }
    }
}

fn resolve_local_token_path() -> Result<PathBuf, String> {
    if let Ok(explicit) = std::env::var("AGENTHUB_LOCAL_TOKEN_PATH") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return Ok(PathBuf::from(trimmed));
        }
    }

    #[cfg(windows)]
    {
        let local_app_data = std::env::var("LOCALAPPDATA")
            .map_err(|_| "Không xác định được biến môi trường LOCALAPPDATA.".to_string())?;
        Ok(PathBuf::from(local_app_data)
            .join("AgentHub")
            .join("local.token"))
    }

    #[cfg(not(windows))]
    {
        let home = std::env::var("HOME")
            .map_err(|_| "Không xác định được biến môi trường HOME.".to_string())?;
        Ok(PathBuf::from(home).join(".agenthub").join("local.token"))
    }
}

#[tauri::command]
fn get_local_admin_token() -> Result<String, String> {
    let token_path = resolve_local_token_path()?;
    let raw = std::fs::read_to_string(&token_path).map_err(|e| {
        format!(
            "Không thể đọc local.token tại {}: {e}",
            token_path.display()
        )
    })?;
    let trimmed = raw.trim().to_string();
    if trimmed.is_empty() {
        return Err("File local.token đang trống.".to_string());
    }
    Ok(trimmed)
}

#[tauri::command]
fn daemon_status(manager: State<'_, DaemonManager>) -> DaemonStatus {
    manager.status()
}

#[tauri::command]
fn start_daemon(manager: State<'_, DaemonManager>) -> Result<DaemonStatus, String> {
    manager.start()
}

#[tauri::command]
fn stop_daemon(manager: State<'_, DaemonManager>) -> Result<DaemonStatus, String> {
    manager.stop()
}

#[tauri::command]
fn restart_daemon(manager: State<'_, DaemonManager>) -> Result<DaemonStatus, String> {
    let _ = manager.stop();
    manager.start()
}

#[tauri::command]
fn send_os_notification(app: AppHandle, title: String, body: String) -> Result<(), String> {
    app.notification()
        .builder()
        .title(title)
        .body(body)
        .show()
        .map_err(|e| e.to_string())
}

fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let port: u16 = std::env::var("AGENTHUB_PORT")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(4789);

    tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .manage(DaemonManager::new(port))
        .invoke_handler(tauri::generate_handler![
            get_local_admin_token,
            daemon_status,
            start_daemon,
            stop_daemon,
            restart_daemon,
            send_os_notification
        ])
        .setup(|app| {
            let show_item = MenuItem::with_id(app, "show", "Mở AgentHub", true, None::<&str>)?;
            let restart_item = MenuItem::with_id(
                app,
                "restart_daemon",
                "Khởi động lại Daemon",
                true,
                None::<&str>,
            )?;
            let quit_item = MenuItem::with_id(app, "quit", "Thoát hoàn toàn", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_item, &restart_item, &quit_item])?;

            let mut tray_builder = TrayIconBuilder::new()
                .menu(&menu)
                .tooltip("AgentHub — AI Agent Command Center")
                .on_menu_event(|app_handle, event| match event.id.as_ref() {
                    "show" => show_main_window(app_handle),
                    "restart_daemon" => {
                        let mgr = app_handle.state::<DaemonManager>();
                        let _ = mgr.stop();
                        let _ = mgr.start();
                    }
                    "quit" => {
                        let mgr = app_handle.state::<DaemonManager>();
                        let _ = mgr.stop();
                        app_handle.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        show_main_window(tray.app_handle());
                    }
                });

            if let Some(icon) = app.default_window_icon().cloned() {
                tray_builder = tray_builder.icon(icon);
            }
            let _tray = tray_builder.build(app)?;

            // Auto-start daemon if built locally alongside desktop shell
            let mgr = app.state::<DaemonManager>();
            let _ = mgr.start();

            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                let _ = window.hide();
                api.prevent_close();
            }
        })
        .run(tauri::generate_context!())
        .expect("Failed to launch AgentHub Desktop");
}
