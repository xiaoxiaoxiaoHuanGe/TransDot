<h1 align="center">TransDot</h1>

<p align="center">在 Android、Windows 和网页之间同步文字、图片和文件，同一局域网内可直接快传。</p>

<p align="center">
  <a href="https://github.com/xiaoxiaoxiaoHuanGe/TransDot/releases/latest"><img alt="Release" src="https://img.shields.io/github/v/release/xiaoxiaoxiaoHuanGe/TransDot?style=flat-square"></a>
  <img alt="Android 6.0+" src="https://img.shields.io/badge/Android-6.0%2B-526273?style=flat-square">
  <img alt="Docker Compose" src="https://img.shields.io/badge/Docker-Compose-526273?style=flat-square">
</p>

<p align="center">
  <a href="https://github.com/xiaoxiaoxiaoHuanGe/TransDot/releases/latest">下载 Android 版</a> ·
  <a href="https://github.com/xiaoxiaoxiaoHuanGe/TransDot/releases/tag/v2.4.1">下载 Windows 版</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#局域网快传">局域网快传</a> ·
  <a href="docs/USAGE.md">部署与使用</a> ·
  <a href="https://github.com/xiaoxiaoxiaoHuanGe/TransDot/issues">反馈问题</a>
</p>

---

TransDot 是自托管的**三端文字同步与文件传输工具**。在任一端主动发送文字，其他已连接设备同步显示。手机和网页可点一下复制，Windows 还可自动复制手机和可信网页发送的新文字。

Windows 使用[独立单栏面板](desktop-v2/README.md)管理最近记录。按默认快捷键 `Ctrl + Alt + T` 打开快发窗，输入或粘贴文字后按 `Enter` 发送。快发窗复制后保持打开，发送成功且没有新草稿时自动收起。快发窗和主面板都可用同一快捷键直接收起。快发窗默认可见三条记录，可滚动查看更早的内容，右键可复制或查看全文。未发送的草稿会保留。右键托盘图标，选择「快捷键设置」即可更换按键组合。

**复制图片**　点击快发窗记录旁的复制图标，或点击图片预览右下角的「复制」。复制后面板保持打开。手动写入优先于同时到达的自动复制。若切换应用导致窗口失焦，客户端会尝试通过 Windows 原生接口完成复制。

设备通过二维码配对，无需注册第三方账号。共享时间线中的消息、上传文件和 SQLite 数据库保存在你的服务器上。

### 只给临时电脑看选定的旧消息

在 Android 主手机长按一条消息，按需继续点选或长按另一条选中整段。点「共享给设备」，选择仍在授权期内的临时电脑，再点「确认共享」。电脑会在原时间位置看到所选记录，可以复制和下载仍有效的附件，无需重新发送。其他设备不会收到副本。共享不会放开其余历史，也不会延长授权。

请更新服务端和 Android 至 1.8.0、Windows 至 2.4.0 或更高版本，网页刷新后使用。授权到期或撤销后无法再从服务器访问，已经复制或下载的内容仍可能留在电脑上。

## 可以做什么

| 功能 | 使用方式 |
| --- | --- |
| 💬 共享时间线 | 收发文字、图片和文件，全文搜索并定位上下文 |
| Android 消息操作 | 点文字复制，长按选中并编辑，点其他消息多选，再长按另一条选中整段 |
| 📂 批量传输 | Web 支持选择、拖放和粘贴文件，Android 支持多文件及默认保存目录 |
| Android 下载 | 在默认目录发现同名文件时，可打开已有文件、另存一份或取消。下载中点「取消下载」会停止传输并清理本次未完成的文件 |
| Android 上传失败 | 点「重试」只重发这一项，点「移除」清除本地任务，保留手机原文件和已发送的消息 |
| Web 图片预览 | 右上角可删除当前图片、查看原图或按原文件名下载。删除前需要确认 |
| 🔗 设备配对 | 首次扫码初始化，授权多个浏览器，查看及撤销设备权限 |
| 📱 重绑手机 | 已授权 Web 生成重绑二维码，APP 重装后恢复连接并轮换旧凭据 |
| ⚡ [局域网快传](#局域网快传) | 手机自动发现在线电脑，Windows 在后台接收，文件直接存入系统「下载」 |
| 💾 备份恢复 | Linux 宿主机脚本创建一致性备份，恢复前验证并保留安全备份 |

### 附件与图片

在 Android 设置中选好默认保存目录后，下载前会检查同名文件。「另存一份」会在扩展名前自动加编号。未设默认目录时，由系统选择保存位置，应用会检查本设备最近保存且仍获授权访问的同一附件。文件和原图下载都支持取消，清理失败时会提示检查保存目录。

在 Web 预览中点「查看原图」切到 100% 大小，滚动查看细节。点「适应窗口」或按 `Esc` 可还原。确认删除会同步到其他设备并删除附件原件。原图过期后只保留可用的缩略图。

[Android 1.6.1](docs/releases/v1.6.1.md) 和新版 Web 在服务端支持时将 HTML 文档作为具名文件上传，保留原始文件名和内容。下载时浏览器会将 HTML 保存为附件。建议先更新服务端，再更新手机。旧客户端仍可使用原上传接口。若站点的安全策略仍拒绝文件，请检查对应的上传日志，或在同一局域网内使用快传。

## 快速开始

### 1. 部署服务

Linux 服务器需要 Docker 和 Docker Compose。克隆后编辑 `.env`：

```sh
git clone https://github.com/xiaoxiaoxiaoHuanGe/TransDot.git transdot
cd transdot
cp .env.example .env
```

为反向代理设置以下内容，将域名替换为自己的 HTTPS 入口：

```env
HOST_BIND=127.0.0.1
HOST_PORT=5757
PUBLIC_URL=https://transdot.example.com
OWNER_SETUP_TOKEN=
```

`PUBLIC_URL` 只填 HTTPS Origin，不带业务路径、查询参数或片段。
`OWNER_SETUP_TOKEN` 可留空，首次扫码不需要它；如设置手动恢复密钥，需至少 32 个随机字符。
需要 Go 下载代理时，可设置 `GOPROXY=https://goproxy.cn,direct`。

```sh
docker compose -p transdot up -d --build
curl --fail http://127.0.0.1:5757/healthz
```

健康检查应返回 `{"status":"ok"}`。将 1Panel 或其他反向代理指向 `http://127.0.0.1:5757`，
配置可信 HTTPS 证书和 WebSocket；公开地址需与 `PUBLIC_URL` 一致。
详细配置及非标准端口示例见 [部署与使用](docs/USAGE.md)。

### 2. 安装并配对

从 [Releases](https://github.com/xiaoxiaoxiaoHuanGe/TransDot/releases/latest) 下载 APK，系统要求 **Android 6.0+**。
`arm64-v8a` 包适合现代 ARM64 手机；不确定架构时选择 `universal` 包。正式 APK 要求 HTTPS。

1. 浏览器打开服务地址，在未初始化页面查看一次性二维码。
2. APP 点击“扫码连接服务器”，核对地址和实例指纹后确认。
3. APP 保存 Android Master 凭据，Web 进入时间线。
4. 添加其他浏览器或 Windows 客户端时，在 APP 选择“添加浏览器”，扫码或输入电脑显示的 6 位备用码。
5. 在手机上选择临时 1、2、3 小时或「长期信任」。默认临时 1 小时，从电脑领取授权时开始计时。临时设备默认只能查看授权后的新内容，发来的文字需手动复制。长期信任允许查看全部历史。

[Android 1.7.0](docs/releases/v1.7.0.md) 配合新版服务端可选择临时时长。旧版配对服务仍按原有能力显示授权选项，升级不会改变已有授权的期限。

默认最多同时授权 10 个浏览器，二维码默认有效期 120 秒，仅可使用一次。授权失效时，在电脑上点“重新连接”，用手机扫描新码确认。
APP 重装后，可从已授权 Web 点击“重新绑定手机”，详见 [重绑步骤](docs/USAGE.md#app-重装后重新绑定)。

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

如果能发现电脑却连不上，请检查访客网络、AP 隔离、VPN 或防火墙是否阻止了设备互访，再点「重新连接」。更多说明见[局域网快传使用指南](docs/USAGE.md#局域网快传)。

## 存储与使用边界

> [!IMPORTANT]
> 普通更新使用 `sh docker/update.sh`。`docker compose down -v` 和 `sh docker/reset.sh RESET` 会删除数据卷，不能作为升级步骤。

- 数据卷为 `transfer-assistant-data`，对应容器 `/app/data`；更新保留数据与设备授权。
- 云端默认单文件 300 MiB、单批 500 MiB / 20 个文件，文件池 1 GiB；图片和附件默认保留 30 天。
- 局域网快传通过 WebRTC 直连，仅使用 Host ICE，不使用 STUN/TURN。
- Android 在后台关闭时间线 WebSocket，回到前台重新同步；不承诺 APP 关闭时实时接收消息。
- `.env`、设备凭据和备份含私有信息，不应上传公开仓库。备份包含消息、文件及部分 Token 哈希，需妥善保管。

<details>
<summary>本地 Docker 与开发检查</summary>

本地可使用 Docker Desktop / Engine。复制 `.env.example` 后，未设置 `PUBLIC_URL` 时用请求地址作为开发入口。
浏览器访问 `http://localhost:5757`；手机填写电脑的局域网 IP，HTTP 仅限 Debug APK。

```powershell
docker compose -p transdot up -d --build
Invoke-RestMethod http://localhost:5757/healthz
```

从仓库根目录分别进入以下目录执行：

| 组件 | 检查 |
| --- | --- |
| Go 服务端 | `cd server`，`go test ./...` |
| Web | `cd web`，`npm ci`，`npm test`，`npm run build` |
| Android | `cd android`，`.\gradlew.bat --no-daemon testDebugUnitTest assembleDebug` |

Android 构建与签名见 [开发说明](android/README.md)，Debug APK 输出到 `android/app/build/outputs/apk/debug/app-debug.apk`。

</details>

## 文档与许可

完整的云部署、本地部署、浏览器授权、局域网快传、参数、更新日志查看、备份与恢复命令见 [部署与使用](docs/USAGE.md)。
维护脚本说明见 [docker/README.md](docker/README.md)。

项目由 [xiaoxiaoxiaoHuanGe](https://github.com/xiaoxiaoxiaoHuanGe) 维护，第三方依赖遵循各自许可证。
当前仓库未提供源码许可证，公开可读不等于已授予任意使用、修改或分发的许可。
