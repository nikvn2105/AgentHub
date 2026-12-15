mod job_object;
mod log_writer;

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

use serde::Serialize;
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager, RunEvent, State, WindowEvent,
};
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_shell::process::{CommandChild, CommandEvent};
use tauri_plugin_shell::ShellExt;

use crate::job_object::ProcessJobObject;
use crate::log_writer::RotatingLogWriter;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const SHUTDOWN_GRACE_TIMEOUT: Duration = Duration::from_secs(5);
const SHUTDOWN_POLL_INTERVAL: Duration = Duration::from_millis(100);

enum ManagedChild {
    Sidecar {
        child: CommandChild,
        exited: Arc<AtomicBool>,
    },
    DevNode {
        child: Child,
    },
}

struct ManagedDaemon {
    pid: u32,
    child: ManagedChild,
    _job: Option<ProcessJobObject>,
}

impl ManagedDaemon {
    fn is_running(&mut self) -> bool {
        match &mut self.child {
            ManagedChild::Sidecar { exited, .. } => !exited.load(Ordering::SeqCst),
            ManagedChild::DevNode { child } => matches!(child.try_wait(), Ok(None)),
        }
    }

    fn force_kill(self) {
        let pid = self.pid;
        // Dropping the Windows Job Object (KILL_ON_JOB_CLOSE) terminates the whole tree.
        drop(self._job);
        force_kill_process_tree(pid);
        match self.child {
            ManagedChild::Sidecar { child, .. } => {
                let _ = child.kill();
            }
            ManagedChild::DevNode { mut child } => {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }
}

pub struct DaemonManager {
    daemon: Mutex<Option<ManagedDaemon>>,
    port: u16,
    log_writer: RotatingLogWriter,
}

#[derive(Serialize)]
pub struct DaemonStatus {
    pub running: bool,
    pub pid: Option<u32>,
    pub port: u16,
}

impl DaemonManager {
    fn new(port: u16) -> Self {
        let log_path = resolve_app_data_dir()
            .unwrap_or_else(|_| std::env::temp_dir().join("AgentHub"))
            .join("logs")
            .join("daemon.log");
        Self {
            daemon: Mutex::new(None),
            port,
            log_writer: RotatingLogWriter::new(log_path),
        }
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    fn locate_dev_daemon_entry() -> Option<PathBuf> {
        let candidates = [
            PathBuf::from("packages/daemon/dist/index.js"),
            PathBuf::from("../daemon/dist/index.js"),
            PathBuf::from("../../daemon/dist/index.js"),
        ];
        candidates.into_iter().find(|c| c.exists())
    }

    fn prefer_dev_node() -> bool {
        matches!(
            std::env::var("AGENTHUB_DEV_NODE_DAEMON").as_deref(),
            Ok("1") | Ok("true") | Ok("TRUE")
        )
    }

    pub fn start(&self, app: &AppHandle) -> Result<DaemonStatus, String> {
        let mut guard = self.daemon.lock().map_err(|e| e.to_string())?;
        if let Some(ref mut existing) = *guard {
            if existing.is_running() {
                return Ok(DaemonStatus {
                    running: true,
                    pid: Some(existing.pid),
                    port: self.port,
                });
            }
            *guard = None;
        }

        // Reuse an already healthy AgentHub daemon on this port (never spawn a duplicate).
        if is_agenthub_daemon_healthy(self.port) {
            self.log_writer.append(
                "tauri",
                format!(
                    "AgentHub daemon đã chạy sẵn trên cổng {}; bỏ qua spawn mới.",
                    self.port
                )
                .as_bytes(),
            );
            return Ok(DaemonStatus {
                running: true,
                pid: None,
                port: self.port,
            });
        }

        // Fail loudly if another process holds the port; never silently change port.
        ensure_port_available(self.port)?;

        let managed = if Self::prefer_dev_node() {
            self.spawn_dev_node()?
        } else {
            match self.spawn_sidecar(app) {
                Ok(m) => m,
                Err(sidecar_err) => {
                    if cfg!(debug_assertions) {
                        self.log_writer.append(
                            "tauri",
                            format!(
                                "Không spawn được sidecar trong chế độ dev ({sidecar_err}); thử chạy node."
                            )
                            .as_bytes(),
                        );
                        self.spawn_dev_node().map_err(|node_err| {
                            format!("{sidecar_err}; fallback node thất bại: {node_err}")
                        })?
                    } else {
                        return Err(sidecar_err);
                    }
                }
            }
        };

        let pid = managed.pid;
        *guard = Some(managed);
        Ok(DaemonStatus {
            running: true,
            pid: Some(pid),
            port: self.port,
        })
    }

    fn spawn_sidecar(&self, app: &AppHandle) -> Result<ManagedDaemon, String> {
        let port_str = self.port.to_string();
        let command = app
            .shell()
            .sidecar("binaries/agenthub-daemon")
            .map_err(|e| format!("Không tạo được lệnh sidecar agenthub-daemon: {e}"))?
            .args(["--port", &port_str])
            .env("AGENTHUB_PORT", &port_str);

        let (mut rx, child) = command
            .spawn()
            .map_err(|e| format!("Không thể khởi chạy sidecar agenthub-daemon: {e}"))?;

        let pid = child.pid();
        let job = match ProcessJobObject::attach_pid(pid) {
            Ok(j) => Some(j),
            Err(err) => {
                self.log_writer.append(
                    "tauri",
                    format!("Cảnh báo Job Object (PID {pid}): {err}").as_bytes(),
                );
                None
            }
        };

        let exited = Arc::new(AtomicBool::new(false));
        let exited_flag = Arc::clone(&exited);
        let logger = self.log_writer.clone();

        tauri::async_runtime::spawn(async move {
            while let Some(event) = rx.recv().await {
                match event {
                    CommandEvent::Stdout(line) => logger.append("stdout", &line),
                    CommandEvent::Stderr(line) => logger.append("stderr", &line),
                    CommandEvent::Error(err) => logger.append("error", err.as_bytes()),
                    CommandEvent::Terminated(payload) => {
                        logger.append(
                            "tauri",
                            format!(
                                "Sidecar thoát (code={:?}, signal={:?})",
                                payload.code, payload.signal
                            )
                            .as_bytes(),
                        );
                        exited_flag.store(true, Ordering::SeqCst);
                    }
                    _ => {}
                }
            }
            exited_flag.store(true, Ordering::SeqCst);
        });

        Ok(ManagedDaemon {
            pid,
            child: ManagedChild::Sidecar { child, exited },
            _job: job,
        })
    }

    fn spawn_dev_node(&self) -> Result<ManagedDaemon, String> {
        let entry = Self::locate_dev_daemon_entry().ok_or_else(|| {
            "Không tìm thấy packages/daemon/dist/index.js. Hãy chạy `npm run build` trước."
                .to_string()
        })?;

        let port_str = self.port.to_string();
        let mut cmd = Command::new("node");
        cmd.arg(entry)
            .args(["--port", &port_str])
            .env("AGENTHUB_PORT", &port_str)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        #[cfg(windows)]
        cmd.creation_flags(CREATE_NO_WINDOW);

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Không thể khởi chạy AgentHub daemon (dev node): {e}"))?;

        if let Some(stdout) = child.stdout.take() {
            let logger = self.log_writer.clone();
            std::thread::spawn(move || {
                for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                    logger.append("stdout", line.as_bytes());
                }
            });
        }
        if let Some(stderr) = child.stderr.take() {
            let logger = self.log_writer.clone();
            std::thread::spawn(move || {
                for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                    logger.append("stderr", line.as_bytes());
                }
            });
        }

        let pid = child.id();
        let job = ProcessJobObject::attach_pid(pid).ok();
        Ok(ManagedDaemon {
            pid,
            child: ManagedChild::DevNode { child },
            _job: job,
        })
    }

    pub fn stop(&self) -> Result<DaemonStatus, String> {
        let mut guard = self.daemon.lock().map_err(|e| e.to_string())?;
        if let Some(mut managed) = guard.take() {
            if managed.is_running() {
                if let Ok(token) = read_local_admin_token() {
                    let _ = request_graceful_shutdown(self.port, &token);
                }
                let deadline = Instant::now() + SHUTDOWN_GRACE_TIMEOUT;
                while managed.is_running() && Instant::now() < deadline {
                    std::thread::sleep(SHUTDOWN_POLL_INTERVAL);
                }
                if managed.is_running() {
                    self.log_writer.append(
                        "tauri",
                        format!(
                            "Daemon PID {} không thoát sau {}s, cưỡng bức dừng cây tiến trình.",
                            managed.pid,
                            SHUTDOWN_GRACE_TIMEOUT.as_secs()
                        )
                        .as_bytes(),
                    );
                    managed.force_kill();
                }
            }
        }
        Ok(DaemonStatus {
            running: false,
            pid: None,
            port: self.port,
        })
    }

    pub fn status(&self) -> DaemonStatus {
        let mut guard = match self.daemon.lock() {
            Ok(g) => g,
            Err(_) => {
                return DaemonStatus {
                    running: false,
                    pid: None,
                    port: self.port,
                }
            }
        };
        if let Some(ref mut managed) = *guard {
            if managed.is_running() {
                return DaemonStatus {
                    running: true,
                    pid: Some(managed.pid),
                    port: self.port,
                };
            }
        }
        *guard = None;
        DaemonStatus {
            running: is_agenthub_daemon_healthy(self.port),
            pid: None,
            port: self.port,
        }
    }
}

fn ensure_port_available(port: u16) -> Result<(), String> {
    match TcpListener::bind(("127.0.0.1", port)) {
        Ok(listener) => {
            drop(listener);
            Ok(())
        }
        Err(err) => Err(format!(
            "Cổng {port} đang bị tiến trình khác chiếm dụng (không phải AgentHub daemon): {err}"
        )),
    }
}

fn http_loopback_request(
    port: u16,
    method: &str,
    path: &str,
    bearer_token: Option<&str>,
    timeout: Duration,
) -> Option<(u16, String)> {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = TcpStream::connect_timeout(&addr, timeout).ok()?;
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));

    let mut req = format!(
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\nContent-Length: 0\r\n"
    );
    if let Some(token) = bearer_token {
        req.push_str(&format!("Authorization: Bearer {token}\r\n"));
    }
    req.push_str("\r\n");

    stream.write_all(req.as_bytes()).ok()?;
    let mut raw = String::new();
    let _ = stream.read_to_string(&mut raw);
    let status_line = raw.lines().next()?;
    let status: u16 = status_line.split_whitespace().nth(1)?.parse().ok()?;
    let body = raw
        .split_once("\r\n\r\n")
        .map(|(_, b)| b.to_string())
        .unwrap_or_default();
    Some((status, body))
}

fn is_agenthub_daemon_healthy(port: u16) -> bool {
    match http_loopback_request(port, "GET", "/api/health", None, Duration::from_millis(600)) {
        Some((200, body)) => {
            body.contains("\"service\":\"agenthub-daemon\"") && body.contains("\"ok\":true")
        }
        _ => false,
    }
}

fn request_graceful_shutdown(port: u16, token: &str) -> bool {
    matches!(
        http_loopback_request(
            port,
            "POST",
            "/api/shutdown",
            Some(token),
            Duration::from_secs(2),
        ),
        Some((200, _))
    )
}

fn force_kill_process_tree(pid: u32) {
    #[cfg(windows)]
    {
        let mut cmd = Command::new("taskkill");
        cmd.args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW);
        let _ = cmd.status();
    }

    #[cfg(not(windows))]
    {
        let _ = Command::new("kill")
            .args(["-9", &pid.to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
}

fn resolve_app_data_dir() -> Result<PathBuf, String> {
    if let Ok(explicit) = std::env::var("AGENTHUB_DATA_DIR") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return Ok(PathBuf::from(trimmed));
        }
    }

    #[cfg(windows)]
    {
        let local_app_data = std::env::var("LOCALAPPDATA")
            .map_err(|_| "Không xác định được biến môi trường LOCALAPPDATA.".to_string())?;
        Ok(PathBuf::from(local_app_data).join("AgentHub"))
    }

    #[cfg(not(windows))]
    {
        let home = std::env::var("HOME")
            .map_err(|_| "Không xác định được biến môi trường HOME.".to_string())?;
        Ok(PathBuf::from(home).join(".agenthub"))
    }
}

fn resolve_local_token_path() -> Result<PathBuf, String> {
    if let Ok(explicit) = std::env::var("AGENTHUB_LOCAL_TOKEN_PATH") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return Ok(PathBuf::from(trimmed));
        }
    }
    Ok(resolve_app_data_dir()?.join("local.token"))
}

fn read_local_admin_token() -> Result<String, String> {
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
fn get_api_base(manager: State<'_, DaemonManager>) -> String {
    format!("http://127.0.0.1:{}", manager.port())
}

#[tauri::command]
fn get_local_admin_token() -> Result<String, String> {
    read_local_admin_token()
}

#[tauri::command]
fn daemon_status(manager: State<'_, DaemonManager>) -> DaemonStatus {
    manager.status()
}

#[tauri::command]
fn start_daemon(app: AppHandle, manager: State<'_, DaemonManager>) -> Result<DaemonStatus, String> {
    manager.start(&app)
}

#[tauri::command]
fn stop_daemon(manager: State<'_, DaemonManager>) -> Result<DaemonStatus, String> {
    manager.stop()
}

#[tauri::command]
fn restart_daemon(
    app: AppHandle,
    manager: State<'_, DaemonManager>,
) -> Result<DaemonStatus, String> {
    let _ = manager.stop();
    manager.start(&app)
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

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main_window(app);
        }))
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_notification::init())
        .manage(DaemonManager::new(port))
        .invoke_handler(tauri::generate_handler![
            get_api_base,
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
                        let _ = mgr.start(app_handle);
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

            let mgr = app.state::<DaemonManager>();
            if let Err(err) = mgr.start(app.handle()) {
                eprintln!("[AgentHub Desktop] {err}");
                let _ = app
                    .notification()
                    .builder()
                    .title("AgentHub không thể khởi động Daemon")
                    .body(err)
                    .show();
            }

            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                let _ = window.hide();
                api.prevent_close();
            }
        })
        .build(tauri::generate_context!())
        .expect("Failed to build AgentHub Desktop");

    app.run(|app_handle, event| match event {
        RunEvent::ExitRequested { .. } | RunEvent::Exit => {
            let mgr = app_handle.state::<DaemonManager>();
            let _ = mgr.stop();
        }
        _ => {}
    });
}
