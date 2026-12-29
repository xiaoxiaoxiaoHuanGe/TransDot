//! An embedded desktop document with the configured WebView2 cookie origin.
//! Only the exact virtual document is intercepted. /api and /ws go directly
//! to the server. Rust never reads, persists or forwards session cookies.
use super::{open_settings, record_status, Shared};
use std::sync::Mutex;
use tauri::{AppHandle, LogicalSize, Manager, PhysicalPosition, PhysicalSize, WebviewWindow};

const ENTRY: &str = "/.transdot/panel";
pub const WIDTH: f64 = 464.0;
pub const HEIGHT: f64 = 708.0;
const QUICK_HEIGHT: f64 = 312.0;
const MIN_WIDTH: f64 = 356.0;
const MIN_HEIGHT: f64 = 454.0;

type Bounds = (PhysicalPosition<i32>, PhysicalSize<u32>);

#[derive(Default)]
struct Layout {
    ready: bool,
    quick: bool,
    pinned: bool,
    dark: Option<bool>,
    main: Option<Bounds>,
    previous: Option<(usize, u32)>,
}

#[derive(Default)]
pub struct Panel(Mutex<Layout>);

impl Layout {
    fn dismiss_on_shortcut(&self, visible: bool, minimized: bool) -> bool {
        self.ready && visible && !minimized
    }

    /// Returns whether the native window needs to be laid out before showing.
    fn prepare_mode(&mut self, quick: bool, visible: bool, current: Option<Bounds>) -> bool {
        if self.quick == quick {
            // Reopen on the cursor's monitor without replacing the saved main bounds.
            return quick && !visible;
        }
        if quick {
            self.main = current;
        }
        self.quick = quick;
        true
    }
}

pub fn shortcut_should_dismiss(window: &WebviewWindow) -> Result<bool, String> {
    // Query the OS before taking the layout lock. A minimized window can still
    // be marked visible on Windows and should be brought back, not hidden.
    let visible = window.is_visible().map_err(|e| e.to_string())?;
    let minimized = window.is_minimized().map_err(|e| e.to_string())?;
    let panel = window.state::<Panel>();
    let layout = panel.0.lock().map_err(|e| e.to_string())?;
    Ok(layout.dismiss_on_shortcut(visible, minimized))
}

pub fn dark_mode(app: &AppHandle) -> Option<bool> {
    let panel = app.state::<Panel>();
    let dark = panel.0.lock().ok()?.dark;
    dark
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    quick: bool,
    pinned: bool,
    copy_enabled: bool,
    shortcut: String,
    focus: bool,
}

pub fn panel_url(url: &url::Url, origin: &str) -> bool {
    url.as_str() == format!("{origin}{ENTRY}")
}

pub fn is_launch(url: &url::Url) -> bool {
    matches!(url.as_str(), "http://tauri.localhost/launch.html" |
        "https://tauri.localhost/launch.html" | "tauri://localhost/launch.html")
}

pub fn verify_panel(window: &WebviewWindow, state: &Shared) -> Result<(), String> {
    if window.label() != "remote" { return Err("不允许从此窗口操作".into()); }
    let expected = state.0.lock().map_err(|_| "配置状态不可用")?.server_url.clone();
    let url = window.url().map_err(|e| e.to_string())?;
    if expected.is_empty() || !super::origin_matches(url.as_str(), &expected) || !panel_url(&url, &expected) {
        return Err("桌面面板来源不匹配".into());
    }
    Ok(())
}

#[cfg(windows)]
pub fn load(window: WebviewWindow, origin: String) {
    use webview2_com::{take_pwstr, WebResourceRequestedEventHandler,
        Microsoft::Web::WebView2::Win32::COREWEBVIEW2_WEB_RESOURCE_CONTEXT_DOCUMENT};
    use windows::{core::{HSTRING, PWSTR}, Win32::UI::Shell::SHCreateMemStream};
    let entry = format!("{origin}{ENTRY}");
    let handle = window.clone();
    // Use the same environment as the WebView. No local HTTP server, CORS
    // exception or second rendering surface is needed. Install before Navigate.
    let result = window.with_webview(move |view| {
        // SAFETY: this callback and the event handler run on the WebView2
        // thread. The stream owns a copy; take_pwstr frees the returned URI.
        let mount = || -> windows::core::Result<()> { unsafe {
            let core = view.controller().CoreWebView2()?;
            let environment = view.environment();
            let target = HSTRING::from(entry.as_str());
            core.AddWebResourceRequestedFilter(&target, COREWEBVIEW2_WEB_RESOURCE_CONTEXT_DOCUMENT)?;
            let mut token = 0;
            core.add_WebResourceRequested(
                &WebResourceRequestedEventHandler::create(Box::new(move |_, args| {
                    let Some(args) = args else { return Ok(()); };
                    let mut uri = PWSTR::null();
                    args.Request()?.Uri(&mut uri)?;
                    if take_pwstr(uri) != entry { return Ok(()); }
                    let stream = SHCreateMemStream(Some(include_bytes!("../../build/client.html")));
                    let response = environment.CreateWebResourceResponse(
                        stream.as_ref(), 200, &HSTRING::from("OK"),
                        &HSTRING::from("Content-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\n"),
                    )?;
                    args.SetResponse(&response)
                })),
                &mut token,
            )?;
            core.Navigate(&target)
        }};
        if let Err(error) = mount() {
            record_status(handle.app_handle(), &format!("无法载入桌面面板: {error}"));
            let _ = handle.eval("document.getElementById('status').textContent='无法打开桌面面板，请检查 WebView2 后从托盘完全退出并重启。'");
        }
    });
    if let Err(error) = result {
        record_status(window.app_handle(), &format!("WebView2 初始化失败: {error}"));
    }
}

#[cfg(not(windows))]
pub fn load(_: WebviewWindow, _: String) {}

fn snapshot(app: &AppHandle, focus: bool) -> Snapshot {
    let settings = app.state::<Shared>();
    let settings = settings.0.lock().unwrap_or_else(|e| e.into_inner());
    let panel = app.state::<Panel>();
    let layout = panel.0.lock().unwrap_or_else(|e| e.into_inner());
    Snapshot {
        quick: layout.quick,
        pinned: layout.pinned,
        copy_enabled: settings.copy_enabled,
        shortcut: settings.shortcut.clone(),
        focus,
    }
}

pub fn notify(app: &AppHandle, focus: bool) {
    if let Some(window) = app.get_webview_window("remote") {
        if let Ok(data) = serde_json::to_string(&snapshot(app, focus)) {
            let _ = window.eval(format!("window.dispatchEvent(new CustomEvent('tdot-panel',{{detail:{data}}}))"));
        }
    }
}

#[cfg(windows)]
fn foreground() -> Option<(usize, u32)> {
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowThreadProcessId};
    // SAFETY: only retain the opaque handle and its owner until quick send ends.
    unsafe {
        let hwnd = GetForegroundWindow();
        let mut pid = 0;
        if hwnd.is_null() || GetWindowThreadProcessId(hwnd, &mut pid) == 0 || pid == std::process::id() {
            return None;
        }
        Some((hwnd as usize, pid))
    }
}

#[cfg(not(windows))]
fn foreground() -> Option<(usize, u32)> { None }

fn restore_foreground(target: Option<(usize, u32)>) {
    #[cfg(windows)]
    if let Some((raw, pid)) = target {
        use windows_sys::Win32::UI::WindowsAndMessaging::{GetWindowThreadProcessId, SetForegroundWindow};
        // Only return to the same process. Windows can refuse this request.
        unsafe {
            let mut current_pid = 0;
            if GetWindowThreadProcessId(raw as _, &mut current_pid) != 0 && current_pid == pid {
                SetForegroundWindow(raw as _);
            }
        }
    }
}

fn centered(work: &tauri::PhysicalRect<i32, u32>, size: PhysicalSize<u32>) -> PhysicalPosition<i32> {
    PhysicalPosition::new(
        work.position.x + (work.size.width.saturating_sub(size.width) / 2) as i32,
        work.position.y + (work.size.height.saturating_sub(size.height) / 2) as i32,
    )
}

fn fit(work: &tauri::PhysicalRect<i32, u32>, size: PhysicalSize<u32>) -> PhysicalSize<u32> {
    PhysicalSize::new(size.width.min(work.size.width), size.height.min(work.size.height))
}

pub fn fit_initial(window: &WebviewWindow) {
    if let (Ok(Some(monitor)), Ok(size)) = (window.current_monitor(), window.inner_size()) {
        let bounds = monitor.work_area();
        let next = fit(bounds, size);
        if next != size {
            window.set_size(next).ok();
            window.set_position(centered(bounds, next)).ok();
        }
    }
}

fn switch(window: &WebviewWindow, quick: bool, previous: Option<(usize, u32)>) -> tauri::Result<()> {
    let app = window.app_handle();
    let state = app.state::<Panel>();
    let visible = window.is_visible()?;
    let original = if quick { window.outer_position().ok().zip(window.inner_size().ok()) } else { None };
    let (restore, pinned) = {
        let mut layout = state.0.lock().unwrap_or_else(|e| e.into_inner());
        if quick && previous.is_some() { layout.previous = previous; }
        if !quick { layout.previous = None; }
        if !layout.prepare_mode(quick, visible, original) { return Ok(()); }
        (layout.main, layout.pinned)
    };
    if quick {
        window.set_min_size(Some(LogicalSize::new(MIN_WIDTH, 230.0)))?;
        let monitor = window.cursor_position().ok().and_then(|p| window.monitor_from_point(p.x, p.y).ok().flatten())
            .or(window.current_monitor()?);
        if let Some(monitor) = monitor {
            let size = fit(monitor.work_area(), LogicalSize::new(448.0, QUICK_HEIGHT).to_physical::<u32>(monitor.scale_factor()));
            window.set_position(centered(monitor.work_area(), size))?;
            window.set_size(size)?;
        } else {
            window.set_size(LogicalSize::new(448.0, QUICK_HEIGHT))?;
            window.center()?;
        }
    } else {
        window.set_min_size(Some(LogicalSize::new(MIN_WIDTH, MIN_HEIGHT)))?;
        if let Some((position, size)) = restore {
            let center = (position.x as f64 + size.width as f64 / 2.0,
                position.y as f64 + size.height as f64 / 2.0);
            if let Some(monitor) = window.monitor_from_point(center.0, center.1)? {
                window.set_position(position)?;
                window.set_size(fit(monitor.work_area(), size))?;
            } else {
                window.set_size(LogicalSize::new(WIDTH, HEIGHT))?;
                window.center()?;
            }
        }
    }
    window.set_always_on_top(quick || pinned)?;
    Ok(())
}

pub fn present(window: &WebviewWindow, quick: bool) -> Result<(), String> {
    let app = window.app_handle();
    let state = app.state::<Panel>();
    let quick = quick && state.0.lock().map_err(|e| e.to_string())?.ready;
    let previous = if quick { foreground() } else { None };
    if window.is_minimized().map_err(|e| e.to_string())? {
        window.unminimize().map_err(|e| e.to_string())?;
    }
    switch(window, quick, previous).map_err(|e| e.to_string())?;
    window.set_always_on_top(quick || snapshot(app, false).pinned).ok();
    window.show().map_err(|e| e.to_string())?;
    window.set_focus().ok();
    notify(app, true);
    Ok(())
}

pub fn dismiss(window: &WebviewWindow) {
    let app = window.app_handle();
    let state = app.state::<Panel>();
    let previous = state.0.lock().ok().and_then(|mut layout| layout.previous.take());
    let focused = window.is_focused().unwrap_or(false);
    // Windows still composites the window during its hide animation. Leave
    // the quick layout untouched until present() selects the next mode.
    window.hide().ok();
    if focused { restore_foreground(previous); }
}

pub fn reset(app: &AppHandle) {
    if let Ok(mut layout) = app.state::<Panel>().0.lock() {
        *layout = Layout::default();
    }
}

#[tauri::command]
pub async fn panel_action(window: WebviewWindow, app: AppHandle, state: tauri::State<'_, Shared>, action: String)
    -> Result<Snapshot, String> {
    verify_panel(&window, &state)?;
    let panel = app.state::<Panel>();
    match action.as_str() {
        "state" => {}
        "update-busy" | "update-idle" => super::updates::activity(action == "update-busy"),
        "ready" => panel.0.lock().map_err(|e| e.to_string())?.ready = true,
        "light" | "dark" => {
            let dark = action == "dark";
            panel.0.lock().map_err(|e| e.to_string())?.dark = Some(dark);
            let theme = if dark { tauri::Theme::Dark } else { tauri::Theme::Light };
            window.set_theme(Some(theme)).ok();
            if let Some(settings) = app.get_webview_window("settings") {
                settings.set_theme(Some(theme)).ok();
                settings.eval("window.dispatchEvent(new Event('tdot-theme'))").ok();
            }
        }
        "locked" => {
            panel.0.lock().map_err(|e| e.to_string())?.ready = false;
            app.state::<super::downloads::Downloads>().cancel();
            switch(&window, false, None).map_err(|e| e.to_string())?;
        }
        "hide" => dismiss(&window),
        "expand" => present(&window, false)?,
        "quick" => present(&window, true)?,
        "minimize" => { window.minimize().map_err(|e| e.to_string())?; }
        "drag" => { window.start_dragging().map_err(|e| e.to_string())?; }
        "pin" => {
            let next = !snapshot(&app, false).pinned;
            window.set_always_on_top(next).map_err(|e| e.to_string())?;
            panel.0.lock().map_err(|e| e.to_string())?.pinned = next;
        }
        "settings" => {
            switch(&window, false, None).map_err(|e| e.to_string())?;
            notify(&app, false);
            window.set_always_on_top(false).ok();
            open_settings(&app)?;
        }
        _ => return Err("不支持的面板操作".into()),
    }
    Ok(snapshot(&app, false))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shortcut_dismisses_either_visible_panel() {
        let mut layout = Layout { ready: true, pinned: true, ..Default::default() };
        assert!(layout.dismiss_on_shortcut(true, false), "visible main panel hides");
        assert!(!layout.dismiss_on_shortcut(false, false), "tray opens quick send");
        layout.quick = true;
        assert!(layout.dismiss_on_shortcut(true, false), "second press dismisses quick send");
        assert!(!layout.dismiss_on_shortcut(true, true), "minimized panel should restore");
        assert!(!layout.dismiss_on_shortcut(false, false), "hidden panel should reopen");
        layout.ready = false;
        assert!(!layout.dismiss_on_shortcut(true, false), "pairing stays accessible");
    }

    #[test]
    fn reopening_hidden_quick_send_preserves_main_bounds() {
        let mut layout = Layout { ready: true, pinned: true, ..Default::default() };
        let main = (PhysicalPosition::new(-1310, 84), PhysicalSize::new(520, 780));
        let compact = (PhysicalPosition::new(736, 370), PhysicalSize::new(448, 284));
        assert!(layout.prepare_mode(true, true, Some(main)));
        assert!(!layout.prepare_mode(true, true, Some(compact)));
        for _ in 0..3 {
            assert!(layout.prepare_mode(true, false, Some(compact)));
            assert_eq!(layout.main, Some(main));
        }
        assert!(layout.prepare_mode(false, false, None));
        assert_eq!(layout.main, Some(main));
        assert!(layout.pinned);
        assert!(!layout.prepare_mode(false, false, None));
    }

    #[test]
    fn only_the_installed_entry_can_issue_panel_commands() {
        let origin = "https://host.example:9443";
        let valid = url::Url::parse(&format!("{origin}{ENTRY}")).unwrap();
        assert!(panel_url(&valid, origin));
        for other in ["/", "/.transdot/panel?other", "/.transdot/panel.html", "/.transdot/panel#other"] {
            assert!(!panel_url(&url::Url::parse(&format!("{origin}{other}")).unwrap(), origin));
        }
        assert!(!panel_url(&valid, "https://host.example"));
        assert!(!is_launch(&url::Url::parse("https://other.example/launch.html").unwrap()));
    }

    #[test]
    fn quick_panel_centers_in_the_work_area_not_on_the_taskbar() {
        let area = tauri::PhysicalRect {
            position: PhysicalPosition::new(-1920, 12),
            size: PhysicalSize::new(1920, 1040),
        };
        assert_eq!(centered(&area, PhysicalSize::new(440, 300)), PhysicalPosition::new(-1180, 382));
        assert_eq!(fit(&area, PhysicalSize::new(928, 1416)), PhysicalSize::new(928, 1040));
    }
}
