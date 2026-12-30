<h1 align="center">TransDot</h1>

<p align="center">自托管的跨设备时间线。在手机、Windows 和网页之间传文字、图片和文件。</p>

<p align="center">
  <a href="https://github.com/xiaoxiaoxiaoHuanGe/TransDot/releases/tag/v1.9.4"><img alt="Android 1.9.4" src="https://img.shields.io/badge/Android-1.9.4-1858D0?style=flat-square"></a>
  <a href="https://github.com/xiaoxiaoxiaoHuanGe/TransDot/releases/tag/v2.5.5"><img alt="Windows 2.5.5" src="https://img.shields.io/badge/Windows-2.5.5-1858D0?style=flat-square"></a>
  <img alt="Android 6.0+" src="https://img.shields.io/badge/Android-6.0%2B-526273?style=flat-square">
  <img alt="Docker Compose" src="https://img.shields.io/badge/Docker-Compose-526273?style=flat-square">
</p>

<p align="center">
  <a href="#下载与升级">下载与升级</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#日常使用">日常使用</a> ·
  <a href="#局域网快传">局域网快传</a> ·
  <a href="docs/USAGE.md">部署与使用</a> ·
  <a href="https://github.com/xiaoxiaoxiaoHuanGe/TransDot/issues">反馈问题</a>
</p>

在手机上发一段文字，可信的 Windows 电脑可以自动复制，切回工作窗口直接粘贴。临时借用电脑时，可以只分享选中的几条记录。消息与附件存放在自己的服务器上，局域网快传的文件在设备间直传。

## 下载与升级

| 平台 | 安装包 | 适用设备 |
| --- | --- | --- |
| Android 1.9.4 | [ARM64 APK](https://github.com/xiaoxiaoxiaoHuanGe/TransDot/releases/download/v1.9.4/TransDot-v1.9.4-arm64-v8a.apk) · [通用 APK](https://github.com/xiaoxiaoxiaoHuanGe/TransDot/releases/download/v1.9.4/TransDot-v1.9.4-universal.apk) | Android 6.0 及以上。现代 ARM64 手机优先选 ARM64，不确定时用通用包 |
| Windows 2.5.5 | [x64 安装程序](https://github.com/xiaoxiaoxiaoHuanGe/TransDot/releases/download/v2.5.5/TransDot_2.5.5_x64-setup.exe) | Windows 10 / 11 x64，需要 WebView2 运行时 |
| Web 与 Go | [部署说明](docs/USAGE.md) | 用 Docker Compose 部署，浏览器直接访问自己的 HTTPS 地址 |

### 检查更新

- **Android** 在设置或未配对的连接页点「检查更新」。选择下载后可以继续使用，校验完成再点「立即安装」，按系统提示确认。旧版仍可通过 GitHub 的 update.json 升级。
- **Windows** 从 2.5.4 及更早版本升级时，请保存草稿、完成传输，从托盘完全退出后将上方安装程序安装到原目录。自 2.5.5 起，可在托盘或桌面设置中检查更新、暂停或继续下载，再选择「退出并安装」。
- **Web** 在页面空闲且没有未发送的草稿时提示刷新。只有点击「刷新」才会重新加载。

Android 和 Windows 通常每 24 小时自动检查一次，失败后逐步延长重试间隔，手动检查不受间隔限制。可以稍后提醒（72 小时）或跳过本次版本。更新使用独立于配对服务器的官方站点和 GitHub 备用源。两端分别验证签名清单和安装包摘要，Android 还核对包名、版本和应用签名。

自行部署时，先备份并更新服务端，再刷新网页或升级客户端。沿用原服务器和用户资料可保留有效的配对和设置。维护者可查看[双源发布与恢复步骤](updates/OPERATIONS.md)。

[Android 发行说明与 SHA-256](https://github.com/xiaoxiaoxiaoHuanGe/TransDot/releases/tag/v1.9.4) · [Windows 发行说明与 SHA-256](https://github.com/xiaoxiaoxiaoHuanGe/TransDot/releases/tag/v2.5.5)

> [!IMPORTANT]
> 常规升级使用 `sh docker/update.sh`，先确认宿主机上的改动已妥善保存。请勿运行 `docker compose down -v` 或 `sh docker/reset.sh RESET`，这些命令会删除数据卷。详见[备份与恢复](docker/README.md)。

## 快速开始

### 1. 部署服务

准备一台安装了 Docker 和 Docker Compose 的 Linux 服务器。在服务器上克隆仓库，复制环境配置模板。

```sh
git clone https://github.com/xiaoxiaoxiaoHuanGe/TransDot.git transdot
cd transdot
cp .env.example .env
```

编辑 `.env`，将示例域名替换为自己的 HTTPS 入口。

```env
HOST_BIND=127.0.0.1
HOST_PORT=5757
PUBLIC_URL=https://transdot.example.com
OWNER_SETUP_TOKEN=
```

`PUBLIC_URL` 只填 HTTPS 来源，可带端口，不能带路径、查询参数或片段。首次扫码可留空 `OWNER_SETUP_TOKEN`。如需手动初始化，请设置至少 32 个随机字符。需要 Go 下载代理时，可设置 `GOPROXY=https://goproxy.cn,direct`。

```sh
docker compose -p transdot up -d --build
curl --fail http://127.0.0.1:5757/healthz
```

健康检查应返回 `{"status":"ok"}`。将 1Panel 或其他反向代理指向 `http://127.0.0.1:5757`，配置受信任的 HTTPS 证书和 WebSocket。公开地址应与 `PUBLIC_URL` 一致。[非标准端口与部署示例](docs/USAGE.md)

### 2. 连接手机和电脑

1. 浏览器打开新部署的服务地址。首次使用时，网页会显示一次性绑定码。
2. 在 Android 上点「扫码连接服务器」，核对地址和实例指纹后确认。手机成为管理设备授权的主手机，网页进入时间线。正式 APK 只连接 HTTPS。
3. 在另一台电脑上打开网页，或在 Windows 客户端填写同一个服务器地址。在主手机点「添加浏览器」，扫描电脑上的二维码或输入 6 位码。
4. 公用电脑可选临时授权 1、2、3 小时，默认 1 小时，从电脑领取授权时计时。临时设备默认只能看到授权后的新内容。自己的电脑可选「长期信任」查看全部历史。

默认最多授权 10 个浏览器。配对码默认 120 秒内有效，仅可使用一次。授权失效后在电脑点「重新连接」，再用手机确认。手机重装时，可在已授权网页中选择「重新绑定手机」，按[重绑步骤](docs/USAGE.md#app-重装后重新绑定)恢复并轮换凭据。

<details>
<summary>查看 Android 连接、传输与授权界面</summary>

<p align="center">
  <img width="30%" alt="扫码或手动连接服务器" src="android/app/src/screenshotTestDebug/reference/com/transdot/transferassistant/ui/OnboardingScreenshotTestKt/SetupLightPreview_Setup%20light_244db5ff_0.png">
  <img width="30%" alt="深色时间线中的消息、附件和传输进度" src="android/app/src/screenshotTestDebug/reference/com/transdot/transferassistant/ui/TimelineUiScreenshotTestKt/TimelineMessagesDarkPreview_Timeline%20messages%20dark_d3e49fab_0.png">
  <img width="30%" alt="管理已授权的电脑，区分长期信任与临时授权" src="android/app/src/screenshotTestDebug/reference/com/transdot/transferassistant/ui/TimelineUiScreenshotTestKt/BrowserDevicesLightPreview_Browser%20devices%20light_6713742e_0.png">
</p>

以上为项目的 Compose 截图测试预览，使用示例数据。

</details>

## 日常使用

**Windows 快发。** 按 `Ctrl + Alt + T` 打开[快发窗](desktop-v2/README.md)，输入或粘贴后按 `Enter` 发送，`Shift + Enter` 换行。快发窗默认显示三条记录，滚动查看更多，右键可复制或查看全文。再按快捷键可收起面板并保留草稿。发送成功且没有新草稿时自动收起。要修改快捷键，请右键托盘图标，选择「快捷键设置」。

**复制文字和图片。** 手机与网页点文字即可复制。Windows 可自动复制手机和可信设备发来的新内容，临时设备发来的文字需手动复制。点击快发窗的复制图标或图片预览中的「复制」后，面板保持打开。手动操作优先，窗口失焦时会尝试 Windows 原生剪贴板接口。

遇到剪贴板短暂占用等明确的写入失败时，Windows 会有限重试。Windows 手动复制图片时，标题栏显示下载进度。10 秒未收到响应头或连续 12 秒没有新数据时，客户端最多重试一次。有可校验的文件标识且服务支持断点续传时，从中断处继续，否则重新下载。下载总预算为 3 分钟，下载完成后转换和写入另有 20 秒保护。预览和复制可复用内存中已下载的原图，最多两张，共 12 MiB。下载完成后最多保留 90 秒。

遇到异常后，可在主窗口打开任意图片，展开「本次运行的图片复制诊断」，查看最近 32 条事件，包括下载失败时的 HTTP 状态（如有）、接收字节数和耗时。记录仅保存在内存中，不包含图片、文件名、网址或剪贴板内容。

**搜索和编辑。** 在网页上按 `Ctrl + K` 搜索文字或文件名，点结果定位上下文，再点「回到最新消息」。Android 长按消息进入选择模式，可编辑支持修改的文字。重连时会保留较新的编辑内容。网页首次加载失败时，点「重试」可保留当前草稿。

**分享指定的旧消息。** 在 Android 主手机上长按第一条消息，再点选其他消息或长按另一条选中整段。点「共享给设备」，选择仍在授权期内的临时电脑，点「确认共享」。所选记录按原时间显示，可复制或下载仍有效的附件。其他历史仍受限，授权期限不变。已复制或下载的内容可能留在电脑上。

### 附件与图片

| 操作 | 处理方式 |
| --- | --- |
| 批量发送 | 网页支持选择、拖放和粘贴文件。Android 可一次选择多个文件 |
| Android 上传失败 | 「重试」只重发该项。「移除」清除本地任务，手机原文件和已发送消息保留 |
| Android 下载 | 可设置默认目录。遇到同名文件可打开已有文件、另存一份或取消，另存时自动编号 |
| Android 图片命名 | 下载或通过局域网接收 `image.png`、`image (1).jpg` 等通用名图片时，自动改用 `TransDot_日期_时间_短编号` 并保留扩展名。聊天图片按发送时间，局域网图片按接收时间，均使用 UTC。其他原名和已保存的文件保持不变 |
| Android 取消下载 | 文件和原图均支持取消。应用尝试移除本次未完成的文件，清理失败时会提示检查保存目录 |
| 三端图片缩略图 | 长截图、宽图中间留白时，预览会尽量显示有内容的区域。内容分散在两端时，会优先显示全图。点开可查看大图 |
| Web 图片预览 | 「查看原图」按 100% 显示，点「适应窗口」或按 `Esc` 还原。可按原文件名下载，确认删除会同步移除原件 |

新客户端为透明图片生成缩略图时会加灰底，让黑色和白色图案都能看清。原图保留透明背景。历史缩略图也会调整取景，但已经与底色融为一体的图案无法从旧缩略图恢复。原图仍可用时，可以打开查看或重新发送。

未设默认下载目录时，Android 由系统询问保存位置，应用会复查最近保存且仍有访问权限的同一附件。时间线中的附件按服务器设置到期，原图过期后只能查看仍可用的缩略图。

[Android 1.6.1](docs/releases/v1.6.1.md) 起，配合支持的服务端，手机和网页可将 HTML 文档作为具名附件上传，保留文件名和内容。旧客户端仍可使用原上传接口。如果站点策略拒绝此类文件，可检查上传日志或使用局域网快传。

## 局域网快传

**电脑留在托盘，手机就能发文件。** 给自己的 Windows 电脑「长期信任」授权后，保持客户端运行即可。收到的文件默认保存在系统「下载」，重名自动编号。

两端需登录同一个 TransDot 服务，并连接到能互相访问的局域网。自动发现和后台接收需要新版服务端、[Android 1.6.0](docs/releases/v1.6.0.md) 或更高版本。电脑端可用 [Windows 2.3.0](https://github.com/xiaoxiaoxiaoHuanGe/TransDot/releases/tag/v2.3.0) 或更高版本，也可在 Chrome 或 Edge 中保持网页版打开。

1. 在手机时间线顶部点 **「快传」**。只有一台可信电脑在线时会自动连接。出现多台时，点目标电脑旁的「连接」。临时电脑须先打开快传页，再由手机点选。
2. 手机上点 **「选择文件」** 即可发送。要发回手机，在电脑快传页选择或拖入文件。两端都能查看进度和速度，发送方可重试失败或已取消的任务。
3. 要换设备，先完成或取消队列中的任务，再在手机点 **「切换电脑」**。断线后，未发完的文件不会自动转发到另一台电脑。

| 接收端 | 默认保存位置 | 可选操作 |
| --- | --- | --- |
| Windows | 系统「下载」 | 点文件夹图标打开下载位置，也可更改或恢复默认目录 |
| Chrome / Edge | 浏览器设置的下载位置 | 若自动下载受限，点文件旁的「手动保存」 |
| Android 10 及以上 | `Download/TransDot` | 已选过目录的手机继续使用原目录 |
| Android 6–9 | 用户指定的目录 | 首次接收前点「选择接收文件夹」 |

> [!TIP]
> 电脑升级后默认使用系统或浏览器的下载位置。若想沿用旧版要求选择的文件夹，在快传页重新选择一次即可。

快传采用分批读写和预读来减少大文件传输时的等待。服务器只负责交换连接信息，文件直接在设备间传输，不进入共享时间线。
每批最多 **20 个文件**，单个最大 **2 GiB**。接收端校验文件大小和 SHA-256，取消或校验失败时清理未完成文件。断线后需重新发送，不会自动改走云端。

快传使用 WebRTC 主机候选地址，不使用 STUN 或 TURN。能发现电脑却连不上时，请检查访客网络、AP 隔离、VPN 和防火墙。模拟器或虚拟网络可能无法解析浏览器公布的 mDNS 地址。确认两端可互访后再点「重新连接」。更多说明见[局域网快传使用指南](docs/USAGE.md#局域网快传)。

## 数据与开发

- 服务端使用 `transfer-assistant-data` 数据卷，对应容器 `/app/data`。请分别备份数据卷和 `.env`，避免公开设备凭据、消息、附件或备份中的令牌摘要。
- 服务端默认限制为单文件 300 MiB、每批 500 MiB 且最多 20 个文件，文件池 1 GiB。图片和附件默认保留 30 天。
- 使用 Nginx 或 OpenResty 时，在 TransDot 专属的 `server` 块中设置 `client_max_body_size 300m;`，检查配置后平滑重载。若小于 300 MiB 的文件也返回 HTTP 413，请检查反向代理和上游网关的请求体限制。
- 上传进度到达 100% 后，客户端会等待服务器确认。若回执超时，请先查看记录，确认文件尚未送达再重试。Windows 和 Web 在连续 90 秒没有传输进度时中止上传，等待回执最多 120 秒。Android 分别对写入和读取设置 90 秒、120 秒的空闲超时。
- Android 在后台会关闭时间线连接，回到前台时重新同步。应用关闭期间无法保证实时接收。

<details>
<summary>本地部署与检查命令</summary>

本地可使用 Docker Desktop 或 Engine。复制 `.env.example` 后，未设置 `PUBLIC_URL` 时用请求地址作为开发入口。浏览器访问 `http://localhost:5757`。手机使用电脑的局域网 IP，HTTP 仅限 Debug APK。

```powershell
docker compose -p transdot up -d --build
Invoke-RestMethod http://localhost:5757/healthz
```

从仓库根目录分别进入下列目录执行检查。Windows 客户端构建时会引用同一仓库的 `web/src`，请保留完整项目。

| 目录 | 命令 |
| --- | --- |
| `server` | `go test ./...`，`go vet ./...`。在支持的环境中可运行 `go test -race ./...` |
| `web` | `npm ci`、`npm test`、`npm run build` |
| `desktop-v2` | `npm ci`、`npm run icons`、`npm test`、`npm run client`、`cargo test --manifest-path src-tauri/Cargo.toml` |
| `android` | `.\gradlew.bat --no-daemon testDebugUnitTest assembleDebug`，截图回归用 `.\gradlew.bat --no-daemon validateDebugScreenshotTest` |

[Android 构建与签名](android/README.md) · [Windows 构建与验收](desktop-v2/README.md#构建与验收)。调试 APK 默认位于 `android/app/build/outputs/apk/debug/app-debug.apk`。

</details>

<details>
<summary>旧版本兼容说明</summary>

- [Android 1.7.0](docs/releases/v1.7.0.md) 起配合新版服务端可选择临时授权时长。旧服务端保留原有授权选项，升级不改变已有授权的期限。
- [共享指定历史](docs/releases/v1.8.0.md) 需要配套的服务端、Android 1.8.0 和 Windows 2.4.0 或更高版本。共享的旧消息只读，重复共享不会生成副本。

</details>

## 文档与许可

[部署与使用](docs/USAGE.md) 包含反向代理、浏览器授权、参数、更新日志和备份恢复步骤。[维护脚本说明](docker/README.md) 列出了 Linux 宿主机上的维护命令。

项目由 [xiaoxiaoxiaoHuanGe](https://github.com/xiaoxiaoxiaoHuanGe) 维护，第三方依赖遵循各自许可证。当前仓库未提供源码许可证，公开可读不等于已授予任意使用、修改或分发的许可。
