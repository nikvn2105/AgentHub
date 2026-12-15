use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

const MAX_LOG_BYTES: u64 = 5 * 1024 * 1024; // 5 MiB per file, keep 1 rotated backup

#[derive(Clone)]
pub struct RotatingLogWriter {
    path: PathBuf,
    lock: Arc<Mutex<()>>,
}

impl RotatingLogWriter {
    pub fn new(path: PathBuf) -> Self {
        if let Some(parent) = path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        Self {
            path,
            lock: Arc::new(Mutex::new(())),
        }
    }

    pub fn append(&self, stream: &str, data: &[u8]) {
        if data.is_empty() {
            return;
        }
        let _guard = match self.lock.lock() {
            Ok(g) => g,
            Err(_) => return,
        };
        if let Ok(meta) = fs::metadata(&self.path) {
            if meta.len() >= MAX_LOG_BYTES {
                let backup = rotated_path(&self.path);
                let _ = fs::remove_file(&backup);
                let _ = fs::rename(&self.path, &backup);
            }
        }
        if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(&self.path) {
            let _ = write!(file, "[{stream}] ");
            let _ = file.write_all(data);
            if !data.ends_with(b"\n") {
                let _ = file.write_all(b"\n");
            }
        }
    }
}

fn rotated_path(path: &Path) -> PathBuf {
    let mut name = path.as_os_str().to_os_string();
    name.push(".1");
    PathBuf::from(name)
}
