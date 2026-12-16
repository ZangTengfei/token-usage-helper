//! 轻量落盘日志：写到数据目录下 `logs/usage.log`，超过上限自动轮转为 `usage.log.1`。
//! 只记录来源名、行数、耗时与错误原因，不记录令牌、请求头或统计明细。
use std::{
    io::Write,
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
};

const MAX_BYTES: u64 = 1024 * 1024;
const MAX_LINE_CHARS: usize = 600;

static FILE: OnceLock<Mutex<PathBuf>> = OnceLock::new();

pub fn init(data_dir: &Path) {
    let dir = data_dir.join("logs");
    if std::fs::create_dir_all(&dir).is_err() {
        return;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
    }
    let _ = FILE.set(Mutex::new(dir.join("usage.log")));
}

fn sanitize(msg: &str) -> String {
    let one_line: String = msg
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    if one_line.chars().count() > MAX_LINE_CHARS {
        let cut: String = one_line.chars().take(MAX_LINE_CHARS).collect();
        format!("{cut}…")
    } else {
        one_line
    }
}

fn write(level: &str, msg: &str) {
    let Some(lock) = FILE.get() else { return };
    let Ok(path) = lock.lock() else { return };
    if std::fs::metadata(&*path).map(|m| m.len()).unwrap_or(0) >= MAX_BYTES {
        let _ = std::fs::rename(&*path, path.with_extension("log.1"));
    }
    let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&*path)
    else {
        return;
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = f.set_permissions(std::fs::Permissions::from_mode(0o600));
    }
    let ts = chrono::Local::now().format("%Y-%m-%d %H:%M:%S%.3f");
    let _ = writeln!(f, "{ts} [{level}] {}", sanitize(msg));
}

pub fn info(msg: impl AsRef<str>) {
    write("INFO", msg.as_ref());
}
pub fn warn(msg: impl AsRef<str>) {
    write("WARN", msg.as_ref());
}
pub fn error(msg: impl AsRef<str>) {
    write("ERROR", msg.as_ref());
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_flattens_and_truncates() {
        assert_eq!(sanitize("a\nb\tc"), "a b c");
        let long = "x".repeat(MAX_LINE_CHARS + 50);
        assert_eq!(sanitize(&long).chars().count(), MAX_LINE_CHARS + 1);
    }
}
