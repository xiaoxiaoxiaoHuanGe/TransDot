//! Clipboard actions initiated by the user in the packaged panel.
use super::{panel, Shared};
use std::sync::atomic::{AtomicUsize, Ordering};
use tauri::{ipc::{InvokeBody, Request}, AppHandle, State, WebviewWindow};
use tauri_plugin_clipboard_manager::ClipboardExt;
use image::ImageDecoder;

static LAST: AtomicUsize = AtomicUsize::new(0);
pub(super) const LIMIT: usize = 12 * 1024 * 1024;

pub(super) fn decode(data: &[u8]) -> Result<tauri::image::Image<'static>, String> {
    if data.is_empty() || data.len() > LIMIT { return Err("图片不可用或超过 12 MB，请下载原图。".into()); }
    let bad = "无法解析图片，请下载原图。";
    let mut decoder = image::ImageReader::new(std::io::Cursor::new(data))
        .with_guessed_format().map_err(|_| bad)?.into_decoder().map_err(|_| bad)?;
    let (w,h) = decoder.dimensions();
    if w == 0 || h == 0 || u64::from(w) * u64::from(h) > 12_000_000 {
        return Err("图片超过 1200 万像素，请下载原图。".into());
    }
    let orientation = decoder.orientation().map_err(|_| bad)?;
    let mut image = image::DynamicImage::from_decoder(decoder).map_err(|_| bad)?;
    image.apply_orientation(orientation);
    let rgba = image.into_rgba8();
    let (width,height) = rgba.dimensions();
    Ok(tauri::image::Image::new_owned(rgba.into_raw(),width,height))
}

// The Tauri plugin exposes arboard errors as Display strings.
const OCCUPIED: &str = "The native clipboard is not accessible due to being held by another party.";

// The clipboard plugin wraps OS errors in a string. Only pass a numeric
// diagnostic through IPC, never the original message or clipboard data.
fn write_failure(error: &str) -> String {
    let label = "系统未能写入剪贴板，请重试。";
    let code = ["os error ", "error code: "].iter().find_map(|prefix| {
        let (_, tail) = error.split_once(*prefix)?;
        tail.split(|ch: char| !ch.is_ascii_digit()).next()?.parse::<u32>().ok()
    });
    match code {
        Some(n) => format!("{label} Win32 {n}"),
        None => label.to_owned(),
    }
}

fn retry(id: usize, mut write: impl FnMut() -> Result<(), String>) -> Result<(),String> {
    for delay in [0, 18, 45, 90] {
        if delay > 0 { std::thread::sleep(std::time::Duration::from_millis(delay)); }
        if LAST.load(Ordering::SeqCst) != id { return Err("已取消较早的复制。".into()); }
        match write() {
            Ok(()) => return Ok(()),
            Err(error) if error == OCCUPIED => continue,
            Err(error) => return Err(write_failure(&error)),
        }
    }
    Err("剪贴板暂时被占用，请稍后重试。".into())
}

#[tauri::command]
pub async fn manual_copy_image(
    window: WebviewWindow, app: AppHandle, state: State<'_,Shared>, request: Request<'_>,
) -> Result<(),String> {
    panel::verify_panel(&window,&state)?;
    let InvokeBody::Raw(data) = request.body() else { return Err("图片格式无效。".into()); };
    if data.len() > LIMIT { return Err("图片超过 12 MB，请下载原图。".into()); }
    let id = LAST.fetch_add(1,Ordering::SeqCst)+1;
    let bytes = data.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let image = decode(&bytes)?;
        retry(id, || app.clipboard().write_image(&image).map_err(|e| e.to_string()))
    }).await.map_err(|_|"图片复制未完成，请重试。".to_string())?
}

#[tauri::command]
pub async fn manual_copy_text(
    window: WebviewWindow, app: AppHandle, state: State<'_,Shared>, text: String,
) -> Result<(),String> {
    panel::verify_panel(&window,&state)?;
    if text.is_empty() || text.len() > 1024 * 1024 {return Err("文字为空或过长，请分批复制。".into());}
    let id = LAST.fetch_add(1,Ordering::SeqCst)+1;
    tauri::async_runtime::spawn_blocking(move || {
        retry(id, || app.clipboard().write_text(text.clone()).map_err(|e| e.to_string()))
    }).await.map_err(|_|"文字复制未完成，请重试。".to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn diagnostic_never_echoes_native_details() {
        let msg = write_failure("private (os error 5) secret");
        assert!(msg.ends_with("Win32 5") && !msg.contains("private") && !msg.contains("secret"));
        assert!(write_failure("error code: 1418").ends_with("Win32 1418"));
        assert_eq!(write_failure("private"), write_failure("error code: invalid"));
    }
    #[test]
    fn clipboard_contention_is_bounded() {
        let mut calls = 0;
        assert!(retry(0, || {calls+=1; if calls==3 {Ok(())} else {Err(OCCUPIED.into())}}).is_ok());
        assert_eq!(calls,3);
        calls=0;
        assert!(retry(0, || {calls+=1;Err(OCCUPIED.into())}).is_err());
        assert_eq!(calls,4);
        let error = retry(0, || { calls+=1; Err("conversion failed".into()) }).unwrap_err();
        assert!(!error.contains("占用"));
        assert_eq!(calls,5);
        assert!(retry(1, || panic!("stale write")).is_err());
    }
    #[test]
    fn handles_phone_jpeg_and_png_without_web_canvas() {
        for format in [image::ImageFormat::Jpeg,image::ImageFormat::Png] {
            let mut bytes=std::io::Cursor::new(Vec::new());
            image::DynamicImage::new_rgb8(3,2).write_to(&mut bytes,format).unwrap();
            let result=decode(bytes.get_ref()).unwrap();
            assert_eq!((result.width(),result.height()),(3,2));
            assert_eq!(result.rgba().len(),24);
        }
        assert!(decode(b"bad").is_err());
        assert!(decode(&vec![0u8;LIMIT+1]).is_err());
    }
}
