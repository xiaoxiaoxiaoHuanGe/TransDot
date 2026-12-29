import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
const root=new URL('../',import.meta.url)
const read=p=>fs.readFileSync(new URL(p,root),'utf8')

test('the first Tauri plugin handles repeat launches by opening the existing panel', () => {
  const main = read('src-tauri/src/main.rs')
  assert.match(main, /Builder::default\(\)\s*\.plugin\(tauri_plugin_single_instance::init/)
  assert.match(main, /tauri_plugin_single_instance::init\(\|app, args, _cwd\|[\s\S]*?open_panel\(app\)/)
  assert.match(main, /window\.unminimize\(\)/)
})

test('the remote WebView selects a stable per-user profile before navigation', () => {
  const main = read('src-tauri/src/main.rs')
  assert.match(main, /\.data_directory\(session_profile::directory\(app\)\?\)/)
  const profiles = read('src-tauri/src/session_profile.rs')
  assert.match(profiles, /app_local_data_dir\(\)/)
  assert.match(profiles, /if !legacy\.is_dir\(\) \{\s*return Ok\(root\.to_path_buf\(\)\)/,
    'v2.0.4 used the application data root, retaining its existing EBWebView profile')
  assert.match(profiles, /join\("webview-profile-v1"\)/)
  assert.doesNotMatch(profiles, /read_dir\(/, 'never choose from previous Windows logons')
})
test('desktop version is consistent across installer, Rust binary and package', () => {
  assert.equal(JSON.parse(read('package.json')).version, '2.5.5')
  const lock = JSON.parse(read('package-lock.json'))
  assert.equal(lock.version, '2.5.5')
  assert.equal(lock.packages[''].version, '2.5.5')
  assert.match(read('src-tauri/Cargo.lock'), /name = "transdot_desktop"\r?\nversion = "2\.5\.5"/)
  assert.equal(JSON.parse(read('src-tauri/tauri.conf.json')).version, '2.5.5')
  assert.match(read('src-tauri/Cargo.toml'), /^version = "2\.5\.5"\s*$/m)
})
test('the settings and main WebViews share background arguments for a shared Windows profile',()=>{
  const main=read('src-tauri/src/main.rs')
  assert.equal(main.match(/\.additional_browser_args\(BROWSER_ARGS\)/g)?.length,2)
  assert.match(main,/--disable-background-timer-throttling/)
  assert.match(main,/--disable-renderer-backgrounding/)
})
test('the isolated Windows smoke checks standby, real RTC bytes and a non-overwriting download',()=>{
  const smoke=read('scripts/smoke-windows.mjs')
  assert.match(smoke,/RUNNER_ENVIRONMENT, 'github-hosted'/)
  assert.match(smoke,/lan_discovery_v1/)
  assert.match(smoke,/kind: 'desktop', standby: true/)
  assert.match(smoke,/new RTCPeerConnection/)
  assert.match(smoke,/file_verified/)
  assert.match(smoke,/1024 \* 1024 \+ 37/)
  assert.match(smoke,/sha256/)
  assert.match(smoke,/ \(1\)\.bin/)
})
test('the installed panel can stream to Downloads without generic filesystem permissions',()=>{
  const main=read('src-tauri/src/main.rs')
  const remote=JSON.parse(read('src-tauri/capabilities/remote.json'))
  assert.ok(remote.permissions.every(p=>!p.startsWith('fs:')&&!p.startsWith('shell:')))
  assert.match(main,/downloads::lan_append/)
  const source=read('src-tauri/src/downloads.rs')
  assert.match(source,/InvokeBody::Raw/)
  assert.match(source,/\.download_dir\(\)/)
  assert.match(source,/persist_noclobber/)
  for(const cmd of ['lan_begin','lan_append','lan_finish','lan_abort','lan_open_folder','lan_received']) {
    assert.match(source.split('fn '+cmd+'(')[1]?.split('#[tauri::command]')[0] || '',/verify_panel/)
  }
})
test('Tauri uses system WebView2 instead of embedded Chromium',()=>{
 const config=JSON.parse(read('src-tauri/tauri.conf.json'))
 assert.equal(config.bundle.targets[0],'nsis')
 assert.equal(config.bundle.windows.webviewInstallMode.type,'downloadBootstrapper')
 assert.ok(!read('package.json').includes('electron'))
})
test('remote clipboard code requires server origin and authenticated session',()=>{
 const js=read('src-tauri/src/inject.js')
 assert.match(js,/TRUSTED_ORIGIN/)
 assert.match(js,/auth\/session/)
 assert.match(js,/message\.created/)
 assert.match(js,/copy_text/)
 assert.match(js,/copy_image_png/)
})
test('unique blue branded icon and Tauri tray included',()=>{
 assert.match(read('assets/transdot.svg'),/#1578f6/)
 assert.match(read('src-tauri/src/main.rs'),/TrayIconBuilder/)
})

test('remote HTTPS with a nonstandard port is authorized for native IPC',()=>{
 const capability=JSON.parse(read('src-tauri/capabilities/remote.json'))
 assert.ok(capability.remote.urls.includes('https://*:*'))
 assert.match(read('src-tauri/src/main.rs'),/origin_matches/)
})
test('installer supports simplified Chinese and optional English',()=>{
 const config=JSON.parse(read('src-tauri/tauri.conf.json'))
 assert.deepEqual(config.bundle.windows.nsis.languages,['SimpChinese','English'])
 assert.equal(config.bundle.windows.nsis.displayLanguageSelector,true)
 assert.equal(config.app.withGlobalTauri,true)
})
test('tray menu stays focused on daily actions and shortcut settings',()=>{
 const rust=read('src-tauri/src/main.rs')
 assert.match(rust,/CheckMenuItem::with_id\(\s*app, "toggle", "自动复制"/)
 assert.match(rust,/CheckMenuItem::with_id\(\s*app, "auto", "开机启动"/)
 assert.match(rust,/快捷键设置/)
 assert.match(rust,/打开面板/)
 assert.match(rust,/完全退出/)
 assert.match(rust,/PredefinedMenuItem::separator/)
 assert.doesNotMatch(rust,/MenuItem::with_id\(app, "diagnostics"/)
 assert.doesNotMatch(rust,/MenuItem::with_id\(app, "test"/)
 assert.doesNotMatch(rust,/MenuItem::with_id\(app, "remote_test"/)
})

test('global shortcut is configurable, persistent, and defaults to Ctrl+Alt+T',()=>{
 const rust=read('src-tauri/src/main.rs')
 const ui=read('ui/index.html')
 const cargo=read('src-tauri/Cargo.toml')
 const settings=JSON.parse(read('src-tauri/capabilities/settings.json'))
 assert.match(rust,/DEFAULT_SHORTCUT: &str = "Ctrl\+Alt\+T"/)
 assert.match(rust,/fn normalize_shortcut/)
 assert.match(rust,/fn configure_shortcut/)
 assert.match(rust,/ShortcutState::Pressed/)
 assert.match(rust,/global_shortcut\(\)\.register/)
 assert.match(rust,/#\[serde\(rename_all = "camelCase", default\)\]/)
 assert.match(ui,/录制快捷键/)
 assert.match(ui,/恢复默认/)
 assert.match(ui,/configure_shortcut/)
 assert.match(cargo,/tauri-plugin-global-shortcut = "2"/)
 assert.ok(settings.permissions.includes('allow-configure-shortcut'))
})

test('desktop uses a packaged UI with a native quick mode and no remote homepage',()=>{
  const main=read('src-tauri/src/main.rs')
  assert.doesNotMatch(main,/WebviewUrl::External|1160\.0|720\.0, 500\.0/)
  assert.match(main,/\.decorations\(false\)/)
  assert.match(main,/\.disable_drag_drop_handler\(\)/)
  assert.match(main,/fn toggle_quick\(app: &AppHandle\)/)
  assert.match(main,/\.on_page_load/)
  const native=read('src-tauri/src/panel.rs')
  assert.match(native,/include_bytes!.*client\.html/)
  assert.match(native,/AddWebResourceRequestedFilter/)
  assert.match(native,/add_WebResourceRequested/)
  assert.match(native,/SetForegroundWindow/)
  assert.match(native,/work_area\(/)
  assert.match(native,/verify_panel/)
  const js=read('src-tauri/src/inject.js')
  assert.match(js,/pollNewMessages/)
  assert.match(js,/latestInitialized/)
})

test('only the global shortcut toggles; tray and second instance still open quick send',()=>{
  const main=read('src-tauri/src/main.rs')
  const handler=main.slice(main.indexOf('.with_handler('), main.indexOf('.invoke_handler('))
  assert.match(handler,/event\.state == ShortcutState::Pressed\s*\{[^{}]*toggle_quick\(app\)/)
  assert.doesNotMatch(handler,/ShortcutState::Released|open_quick\(app\)/)
  assert.match(main,/"quick" => \{ let _ = open_quick\(app\)/)
  assert.match(main,/arg == "--quick"\) \{\s*let _ = open_quick\(app\)/)
  assert.match(read('ui/index.html'),/再按一次收起/)
})

test('quick dismissal leaves geometry and content in place during the Windows fade', () => {
  const rust = read('src-tauri/src/panel.rs')
  const dismiss = rust.slice(rust.indexOf('pub fn dismiss('), rust.indexOf('pub fn reset('))
  assert.match(dismiss, /window\.hide\(\)/)
  assert.doesNotMatch(dismiss, /\b(?:switch|notify|set_position|set_size|set_min_size)\(/,
    'restoring the full panel during hide moves the fading quick window')
  assert.match(dismiss, /restore_foreground\(previous\)/)
  const present = rust.slice(rust.indexOf('pub fn present('), rust.indexOf('pub fn dismiss('))
  assert.match(present, /switch\(window, quick, previous\)[\s\S]*window\.show\(\)/)
})

test('remote bridge self-test helper stays out of the tray menu',()=>{
 const rust=read('src-tauri/src/main.rs')
 const js=read('src-tauri/src/inject.js')
 assert.doesNotMatch(rust,/测试消息接收链路/)
 assert.doesNotMatch(rust,/__transdotDesktopTest/)
 assert.match(js,/window\.__transdotDesktopTest\s*=/)
 assert.match(js,/桌面消息接收链路测试成功/)
})


test('remote WebView custom clipboard commands have real Tauri ACL grants',()=>{
 const build=read('src-tauri/build.rs')
 const remote=JSON.parse(read('src-tauri/capabilities/remote.json'))
 const local=JSON.parse(read('src-tauri/capabilities/settings.json'))
 const remoteCommands=['copy_text','copy_image_png','clipboard_enabled','receiver_diagnostic','panel_action',
   'lan_begin','lan_append','lan_finish','lan_abort','lan_open_folder','lan_received']
 const localCommands=['app_update','get_settings','configure_server','configure_shortcut','set_preference']
 assert.match(build,/AppManifest::new\(\)\.commands/)
 for(const command of [...remoteCommands,...localCommands]) {
   assert.ok(build.includes('"'+command+'"'), 'manifest must register '+command)
 }
 const kebab=command=>'allow-'+command.replaceAll('_','-')
 for(const command of remoteCommands) {
   assert.ok(remote.permissions.includes(kebab(command)),command+' must be allowed remotely')
   assert.ok(!local.permissions.includes(kebab(command)),command+' must not be allowed from settings')
 }
 for(const command of localCommands) {
   assert.ok(local.permissions.includes(kebab(command)),command+' must be allowed from local settings')
   assert.ok(!remote.permissions.includes(kebab(command)),command+' must not be allowed remotely')
 }
 assert.deepEqual(remote.windows,['remote'])
 assert.deepEqual(local.windows,['settings'])
})

test('automatic copy and startup switches stay inside the local settings window',()=>{
  const ui=read('ui/index.html')
  const rust=read('src-tauri/src/main.rs')
  assert.match(ui,/id="copyEnabled"/)
  assert.match(ui,/id="autoStart"/)
  assert.match(ui,/set_preference/)
  assert.match(rust,/fn set_preference[\s\S]*?window.label\(\) != "settings"/)
  assert.match(rust,/set_checked\(/)
  assert.doesNotMatch(read('client/Workspace.tsx'),/set_preference/)
})

test('client is offline packaged and playback does not depend on web views',()=>{
  const entry=read('client/main.tsx')
  assert.doesNotMatch(entry,/web\/src\/(App|main|styles|timeline)/)
  const shell=read('src-tauri/src/panel.rs')
  assert.match(shell,/COREWEBVIEW2_WEB_RESOURCE_CONTEXT_DOCUMENT/)
  assert.match(shell,/\.transdot\/panel/)
  const compile=read('scripts/build-client.mjs')
  assert.match(compile,/sha256/)
  assert.doesNotMatch(compile,/unsafe-eval/)
  assert.match(read('client/Desktop.tsx'),/桌面组件未就绪/)
})
