use std::{
    io::{BufRead, BufReader},
    process::{Command, Stdio},
    sync::{atomic::{AtomicBool, Ordering}, Mutex},
    time::Duration,
};
use tauri::{AppHandle, Manager, WebviewWindow};
use serde_json::Value;

struct UpdateMenu(tauri::menu::MenuItem<tauri::Wry>);
pub static CHECK_REQUESTED: AtomicBool = AtomicBool::new(false);
static RUNNING: AtomicBool = AtomicBool::new(false);
static DOWNLOAD: Mutex<Option<std::process::Child>> = Mutex::new(None);
static GUARD: Mutex<Option<std::sync::mpsc::Sender<bool>>> = Mutex::new(None);
struct Release;
impl Drop for Release {
    fn drop(&mut self) { RUNNING.store(false, Ordering::Release); }
}

pub fn activity(busy: bool) {
    if let Some(tx) = GUARD.lock().unwrap().take() { let _ = tx.send(busy); }
}

fn require_idle(app: &AppHandle) -> Result<(), String> {
    if let Some(remote) = app.get_webview_window("remote") {
        let (tx, rx) = std::sync::mpsc::channel();
        *GUARD.lock().unwrap() = Some(tx);
        remote.eval(r#"(() => {
          const busy = !document.querySelector('.window') ||
            document.querySelector('[data-update-busy=true], [aria-busy=true], dialog[open]') ||
            [...document.querySelectorAll('textarea')].some(t => t.value.length);
          window.__TAURI_INTERNALS__.invoke('panel_action',{action:busy?'update-busy':'update-idle'});
        })()"#).map_err(|_| "无法确认传输状态")?;
        if rx.recv_timeout(Duration::from_secs(3)).unwrap_or(true) {
            return Err("请先完成传输并处理草稿。".into());
        }
    }
    Ok(())
}

fn run(app: &AppHandle, action: &str) -> Result<Value,String> {
    if RUNNING.swap(true, Ordering::AcqRel) { return Err("正在处理更新，请稍后再试。".into()); }
    let _release = Release;
    if action == "install" { require_idle(app)?; }
    let helper = app.path().resource_dir().map_err(|e| e.to_string())?.join("tdot-update.exe");
    let mut command = Command::new(helper);
    #[cfg(windows)] {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    let mut child = command.arg(action)
        .stdout(Stdio::piped()).stderr(Stdio::null()).stdin(Stdio::null())
        .spawn().map_err(|_| "无法启动更新组件。")?;
    let reader = BufReader::new(child.stdout.take().unwrap());
    let download = action == "download";
    let mut local = Some(child);
    if download { *DOWNLOAD.lock().unwrap() = local.take(); }
    let mut result: Option<Value> = None;
    for line in reader.lines().map_while(Result::ok) {
        if let Ok(percent) = line.parse::<u8>() {
            if let Some(w) = app.get_webview_window("settings") {
                let _ = w.eval(format!("window.updateProgress?.({percent})"));
            }
        } else { result = serde_json::from_str(&line).ok(); }
    }
    let mut child = local.or_else(|| DOWNLOAD.lock().unwrap().take()).ok_or("下载已暂停")?;
    if !child.wait().is_ok_and(|s|s.success()) { return Err("更新已中断，可继续下载。".into()); }
    let result = result.ok_or("没有收到更新结果")?;
    if let Some(menu) = app.try_state::<UpdateMenu>() {
        let label = if result["Notify"] == true { "发现新版本…" } else { "检查更新…" };
        let _ = menu.0.set_text(label);
    }
    if action=="install" && result["Started"] == true { app.exit(0); }
    Ok(result)
}

#[tauri::command]
pub async fn app_update(app: AppHandle, window: WebviewWindow, action: String) -> Result<Value,String> {
    if window.label() != "settings" { return Err("仅允许在本地设置中更新".into()); }
    let action = if action == "status" && CHECK_REQUESTED.swap(false, Ordering::AcqRel) {
        "check".to_owned()
    } else { action };
    if action=="cancel" {
        if let Some(child)=DOWNLOAD.lock().unwrap().as_mut() { let _=child.kill(); }
        return Ok(Value::Null);
    }
    if !matches!(action.as_str(),"status"|"check"|"download"|"later"|"skip"|"install") {
        return Err("不支持的操作".into());
    }
    tauri::async_runtime::spawn_blocking(move || run(&app,&action)).await.map_err(|e|e.to_string())?
}

pub fn start(app: AppHandle, item: tauri::menu::MenuItem<tauri::Wry>) {
    app.manage(UpdateMenu(item));
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(6));
        loop {
            let mut delay=900;
            if let Ok(r)=run(&app,"auto") {
                delay=r["Delay"].as_u64().unwrap_or(900).clamp(900,86400);
                if let Some(w)=app.get_webview_window("settings") {
                    let _=w.eval("window.refreshUpdate?.()");
                }
            }
            std::thread::sleep(Duration::from_secs(delay));
        }
    });
}
