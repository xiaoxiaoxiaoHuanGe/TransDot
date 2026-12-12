# TransDot Desktop 2.2

Windows 10/11 x64 客户端。常用功能放在一个窄窗口中。全局快捷键在同一窗口内切换到快发模式，保留草稿、登录和实时连接。

## 开始使用

1. 从 [Windows 正式版](https://github.com/xiaoxiaoxiaoHuanGe/TransDot/releases/tag/v2.2.1) 下载安装包。升级前先在托盘完全退出旧版。
2. 输入自己的 HTTPS 服务器地址，例如 `https://example.com:9004`。不需要填写路径。已配对的电脑会复用仍然有效的登录资料。
3. 在 Android「添加浏览器」中扫描桌面二维码，或输入六位码。公用设备默认临时授权一小时，自己的电脑可以选择长期信任。授权策略和历史权限由服务端管理。

适配 TransDot 1.4.0 服务端。关闭窗口会收起到托盘，右键托盘菜单可完全退出。

## 发送和查找

| 操作 | 结果 |
| --- | --- |
| Ctrl + Alt + T（可更改） | 按一次打开快发窗并聚焦输入框，再按一次收起并保留草稿。未授权时打开配对页 |
| Enter / Shift + Enter | 发送文字 / 换行。快发成功且没有新草稿时收起 |
| Esc | 先关闭菜单、搜索或多选，再收起面板。快发窗尝试还原此前的前台窗口 |
| 空输入框按 ↓、记录上按 ↑ / ↓ | 选择记录。回到第一条再按 ↑ 可返回输入框 |
| 记录上按 Enter / Ctrl + C | 复制文字、图片或文件名 |
| Ctrl + F 或 Ctrl + K | 在主窗口搜索。输入关键词后按 Ctrl + Enter 复制首条匹配结果 |
| 单击记录 / 右键 | 查看全文或图片 / 访问编辑、删除等操作 |
| 拖放、粘贴或点击附件按钮 | 发送图片与文件。局域网直传使用独立入口 |

主窗口右上角可以置顶。底栏打开桌面设置，可管理快发快捷键、自动复制、开机启动和服务器地址。「更多操作」中可改设备名、切换主题、批量复制与下载。退出局域网快传会断开直连。

自动复制限于手机和可信设备发来的新文字和支持的图片，不自动复制自己的消息与临时来源。图片自动复制上限为 12 MiB、1200 万像素和 16 MiB PNG Base64。超限请下载原图。旧服务器不返回授权模式时沿用原兼容行为。

## 桌面架构

- `client/` 包含 Windows 界面。构建时将组件、图标、样式和接收器打进一个受 CSP 哈希保护的本地文档。只复用仓库内的传输协议、主题和文件工具，不加载 Web 首页或其布局。
- `src-tauri/src/panel.rs` 在 WebView2 中只为配置站点下的精确路径 `/.transdot/panel` 提供内置文档。无需在服务器添加路由。API 和 WebSocket 直接连接原站点，沿用 HttpOnly Cookie。桌面端不读取凭据。
- `src-tauri/src/inject.js` 同时为记录和剪贴板提供一个实时订阅，REST 负责补齐更新。切换模式不会另建连接。局域网传输使用自己的信令通道。
- `ui/index.html` 是独立本地设置窗口。只有此窗口可改服务器、开机启动、自动复制和快捷键。远端来源、窗口标签和入口地址由原生端核对。
- 配置保存在当前用户的 `desktop-v2.json` 中。沿用 2.1 的 WebView2 配置目录。从 2.0.5 升级仅迁移本次 Windows 登录会话，不恢复已注销的身份。

## 构建与验收

使用完整仓库、Node.js 22.12+、Rust stable、Visual Studio C++ Build Tools 和 Windows SDK。在 `desktop-v2` 运行以下命令。

```powershell
npm ci
npm test
npm run icons
npm run client
cargo test --manifest-path src-tauri/Cargo.toml
npm run build
```

安装包位于 `src-tauri/target/release/bundle/nsis/`。支持简体中文和英语，沿用未签名的 NSIS 格式。缺少 WebView2 的机器首次安装可能需要联网。

发布工作流使用一次性的 Windows 运行器和回环测试服务。该服务只提供 API，不提供网站首页。启动测试覆盖内置面板、IPC、Cookie、实时订阅和二次唤起，不用线上账户。系统级焦点切换、实际输入法和托盘仍需在 Windows 上验证。
