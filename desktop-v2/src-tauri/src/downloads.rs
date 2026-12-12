//! One ordered LAN receive stream per authenticated desktop panel. No web
//! command accepts a path, reads local files or overwrites an existing entry.
use super::{panel::verify_panel, Shared};
use std::{
    io::{ErrorKind, Write},
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::{ipc::{InvokeBody, Request}, Manager, State, WebviewWindow};
use tauri_plugin_notification::NotificationExt;
use tempfile::NamedTempFile;

const MAX_BYTES: u64 = 2 * 1024 * 1024 * 1024;
const MAX_CHUNK: usize = 1024 * 1024;

#[derive(Default)]
pub struct Downloads(Mutex<Option<Pending>>);

impl Downloads {
    pub fn cancel(&self) {
        if let Ok(mut active) = self.0.lock() {
            *active = None;
        }
    }
}

struct Pending {
    file: NamedTempFile,
    original: String,
    name: String,
    size: u64,
    written: u64,
}

#[derive(serde::Serialize)]
pub struct Ticket {
    id: String,
    name: String,
}

fn safe_name(name: &str) -> Result<(), String> {
    let base = name.split('.').next().unwrap_or_default().trim().to_ascii_uppercase();
    let numbered = base.strip_prefix("COM").or_else(|| base.strip_prefix("LPT"))
        .is_some_and(|suffix| suffix.chars().count() == 1 && "0123456789¹²³".contains(suffix));
    if name.is_empty() || name.ends_with(['.', ' ']) || name.encode_utf16().count() > 240
        || name.chars().any(|c| c.is_control() || "\\/:\"*?<>|".contains(c))
        || matches!(base.as_str(), "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$")
        || numbered || name.eq_ignore_ascii_case("desktop.ini") {
        return Err("文件名无效".into());
    }
    Ok(())
}

fn numbered_name(name: &str, n: u32) -> String {
    if n == 0 { return name.to_owned(); }
    match name.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() => format!("{stem} ({n}).{ext}"),
        _ => format!("{name} ({n})"),
    }
}

impl Pending {
    fn new(dir: &Path, name: &str, size: u64) -> Result<Self, String> {
        safe_name(name)?;
        if size > MAX_BYTES { return Err("单个文件不能超过 2 GB".into()); }
        let available = (0..10000).map(|n| numbered_name(name, n))
            .find(|candidate| !dir.join(candidate).exists())
            .ok_or("同名文件过多")?;
        let file = tempfile::Builder::new().prefix(".transdot-").suffix(".part")
            .rand_bytes(24).tempfile_in(dir).map_err(|e| e.to_string())?;
        Ok(Self { file, original: name.to_owned(), name: available, size, written: 0 })
    }

    fn id(&self) -> &str {
        // The random temporary file name is an opaque handle, never a path input.
        self.file.path().file_name().and_then(|v| v.to_str()).unwrap_or_default()
    }

    fn append(&mut self, offset: u64, data: &[u8]) -> Result<(), String> {
        if offset != self.written || data.is_empty() || data.len() > MAX_CHUNK
            || self.written + data.len() as u64 > self.size {
            return Err("接收分片长度或顺序有误".into());
        }
        self.file.write_all(data).map_err(|e| e.to_string())?;
        self.written += data.len() as u64;
        Ok(())
    }

    fn commit(mut self) -> Result<String, String> {
        if self.written != self.size { return Err("文件尚未接收完整".into()); }
        self.file.as_file().sync_all().map_err(|e| e.to_string())?;
        let dir = self.file.path().parent().ok_or("下载位置无效")?.to_owned();
        // The initial name is only a preview. Another program may have created
        // it while data was arriving. Never replace that file, even in a race.
        for n in 0..10000 {
            let name = if n == 0 { self.name.clone() } else { numbered_name(&self.original, n) };
            match self.file.persist_noclobber(dir.join(&name)) {
                Ok(_) => return Ok(name),
                Err(err) if err.error.kind() == ErrorKind::AlreadyExists => self.file = err.file,
                Err(err) => return Err(err.error.to_string()),
            }
        }
        Err("同名文件过多".into())
    }
}

fn directory(window: &WebviewWindow) -> Result<PathBuf, String> {
    let dir = window.path().download_dir().map_err(|e| e.to_string())?;
    if !dir.is_absolute() { return Err("下载位置不可用".into()); }
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

#[tauri::command]
pub async fn lan_begin(window: WebviewWindow, state: State<'_, Shared>, downloads: State<'_, Downloads>,
                       name: String, size: u64) -> Result<Ticket, String> {
    verify_panel(&window, &state)?;
    let dir = directory(&window)?;
    let mut active = downloads.0.lock().map_err(|e| e.to_string())?;
    if active.is_some() { return Err("另一文件正在接收".into()); }
    let pending = Pending::new(&dir, &name, size)?;
    let ticket = Ticket { id: pending.id().to_owned(), name: pending.name.clone() };
    *active = Some(pending);
    Ok(ticket)
}

#[tauri::command]
pub async fn lan_append(window: WebviewWindow, state: State<'_, Shared>, downloads: State<'_, Downloads>,
                        request: Request<'_>) -> Result<(), String> {
    verify_panel(&window, &state)?;
    let InvokeBody::Raw(data) = request.body() else { return Err("分片格式无效".into()); };
    let id = request.headers().get("x-tdot-file").and_then(|v| v.to_str().ok()).ok_or("缺少接收编号")?;
    let offset = request.headers().get("x-tdot-offset").and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse::<u64>().ok()).ok_or("缺少分片位置")?;
    let mut active = downloads.0.lock().map_err(|e| e.to_string())?;
    let file = active.as_mut().filter(|f| f.id() == id).ok_or("接收已取消")?;
    let result = file.append(offset, data);
    if result.is_err() { *active = None; }
    result
}

#[tauri::command]
pub async fn lan_finish(window: WebviewWindow, state: State<'_, Shared>, downloads: State<'_, Downloads>,
                        id: String) -> Result<String, String> {
    verify_panel(&window, &state)?;
    let mut active = downloads.0.lock().map_err(|e| e.to_string())?;
    let file = active.take_if(|file| file.id() == id).ok_or("接收已取消")?;
    file.commit()
}

#[tauri::command]
pub fn lan_abort(window: WebviewWindow, state: State<'_, Shared>, downloads: State<'_, Downloads>,
                 id: String) -> Result<(), String> {
    verify_panel(&window, &state)?;
    let mut active = downloads.0.lock().map_err(|e| e.to_string())?;
    active.take_if(|file| file.id() == id);
    Ok(())
}

#[tauri::command]
pub async fn lan_open_folder(window: WebviewWindow, state: State<'_, Shared>) -> Result<(), String> {
    verify_panel(&window, &state)?;
    std::process::Command::new("explorer.exe").arg(directory(&window)?)
        .spawn().map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub async fn lan_received(window: WebviewWindow, state: State<'_, Shared>, count: u32) -> Result<(), String> {
    verify_panel(&window, &state)?;
    if count > 0 && !window.is_focused().unwrap_or(false) {
        window.app_handle().notification().builder().title("TransDot · 局域网快传")
            .body(format!("已接收并校验 {count} 个文件")).show().map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_paths_and_reserved_names_cannot_be_used_as_file_names() {
        for name in ["", ".", "..", "x.", "x ", "..\\other", "/abs", "abc:x", "COM2.txt",
                     "LPT²", "con .pdf", "nul", "CONOUT$", "x\0.txt", "desktop.ini"] {
            assert!(safe_name(name).is_err(), "{name:?}");
        }
        assert!(safe_name("湖边 01.jpg").is_ok());
    }

    #[test]
    fn commit_checks_offset_size_and_handles_both_early_and_late_collisions() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        std::fs::write(root.join("a.txt"), b"original").unwrap();
        let mut file = Pending::new(root, "a.txt", 3).unwrap();
        assert_eq!(file.name, "a (1).txt");
        assert!(file.append(2, b"x").is_err());
        assert!(file.append(0, b"abcd").is_err());
        file.append(0, b"abc").unwrap();
        std::fs::write(root.join("a (1).txt"), b"raced").unwrap();
        assert_eq!(file.commit().unwrap(), "a (2).txt");
        for (name, text) in [("a.txt", "original"), ("a (1).txt", "raced"), ("a (2).txt", "abc")] {
            assert_eq!(std::fs::read_to_string(root.join(name)).unwrap(), text);
        }
    }

    #[test]
    fn failures_and_cancellation_drop_only_the_pending_file() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        assert!(Pending::new(root, "big", MAX_BYTES + 1).is_err());
        assert!(Pending::new(root, "short", 42).unwrap().commit().is_err());
        drop(Pending::new(root, "cancelled", 5).unwrap());
        assert_eq!(std::fs::read_dir(root).unwrap().count(), 0);
        Pending::new(root, "empty", 0).unwrap().commit().unwrap();
        assert_eq!(std::fs::metadata(root.join("empty")).unwrap().len(), 0);
    }
}
