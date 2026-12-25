# Android

## 下载与临时授权

1.7.0 支持在已授权的默认目录中检查同名文件，选择「打开已有文件」「另存一份」或「取消」。另存时自动编号。未选择默认目录时，系统会询问保存位置。应用会在权限允许时复查最近 64 个手动保存的附件记录，无法扫描未获授权的其他目录。

时间线和图片预览中的「取消下载」会中止传输、关闭输出并尝试移除本次新建的未完成文件。若存储服务拒绝删除，请按提示检查保存目录。不会清理其他同名文件。

扫码或输入备用码后，临时授权可选 1、2、3 小时，默认 1 小时。也可选择长期信任。新时长需要配套服务端支持。

## 文件上传

从 1.6.1 起，上传失败后可逐项「重试」或「移除」。移除只清除手机上的失败任务，不删除原文件，也不会撤回已发送的消息。批次中断时，尚未发送的文件可分别重试。

搭配新版服务端，HTML 文档会以具名文件上传。若出现 HTTP 403，请检查站点的上传策略；同一局域网内也可通过快传发送。

## 给临时电脑共享旧消息

长按单选或多选记录，点「共享给设备」，选择一台临时设备并确认。每次最多 500 条，重复选择不会重复发送。共享保留原时间和附件过期时间。需要配套的 1.8.0 服务端。

## 时间线操作

| 操作 | 效果 |
| --- | --- |
| 点文字气泡 | 复制整条文字，保留换行与首尾空格 |
| 长按文字、文件或图片 | 直接选中这一条，顶部显示数量，底部显示复制和删除 |
| 选中后点其他消息 | 加选或取消，取消最后一条即退出 |
| 选中后再长按另一条 | 从最近选中的位置到这条消息，包含两端，向上和向下均可 |
| 仅选中一条文字后点「编辑」 | 在底部直接修改，取消或保存后恢复原草稿 |
| 多选后点「复制」 | 按时间线顺序复制文字和附件文件名 |

消息操作的仪器测试使用独立调试包和内存测试消息，不登录服务器。连接单台可用的测试设备后，在 `android` 目录运行 `.\gradlew.bat connectedDebugAndroidTest`。

## 在线更新与发布

1.3.0 起支持在设置中检查 APP 更新，并在 APP 内下载和调用系统安装界面。未配对时也能从连接页底部检查更新；首次安装来源授权及系统安装确认仍需要用户操作。

正式 Release 需同时上传已签名 APK、SHA-256 文件和 `update.json`。使用 `scripts/create-update-manifest.mjs` 从已签名 APK 生成清单，具体命令与升级规则见 [v1.3.0 发布说明](../docs/releases/v1.3.0.md)。必须沿用既有签名，且递增 versionCode。

Kotlin、Jetpack Compose、Material 3 单 Activity 应用，使用 `compileSdk = 36`、`targetSdk = 36`。

## 本地配置

仓库不提交 `local.properties`。本机 SDK 路径为：

```properties
sdk.dir=E\:\\Android\\sdk
```

项目使用 Gradle Wrapper，不依赖全局 Gradle。Android Studio 内置 JDK 可用于构建。

## 构建调试 APK

```powershell
cd android
./gradlew.bat assembleDebug
```

调试包允许局域网 HTTP，便于 realme GT5 Pro 直接连接 Windows 主机的 `:5757`；Release 构建只允许 HTTPS。

## 构建正式 APK

默认 Release 仅包含 `arm64-v8a`，适合绝大多数现代安卓手机：

```powershell
cd android
./gradlew.bat assembleRelease
```

需要同时兼容 32 位 ARM、x86 和 x86_64 时，显式构建通用包：

```powershell
./gradlew.bat -PtransdotUniversalApk=true assembleRelease
```

正式发布前使用 `scripts/verify-apk-abis.ps1` 检查 APK 内实际包含的 ABI，并使用项目正式证书执行 zipalign、签名和 `apksigner verify`。

Master Token 使用 Android Keystore AES-256-GCM 加密后保存在应用私有存储，应用备份已禁用。

首次启动优先点击“扫码连接服务器”，扫描未初始化 Web 页面显示的 Bootstrap 二维码，核对地址和实例指纹后确认。APP 会自动保存服务器地址和 Master Token；手动地址与 `OWNER_SETUP_TOKEN` 仍作为应急入口。

## Windows 配对

Android Master 首页点击“添加浏览器”，可使用 CameraX + ZXing Core 扫描 Web 二维码，或输入 6 位备用码。扫码完全在设备本地完成，不依赖 Google Play 服务。新版服务器会新增浏览器授权而不影响其他浏览器；连接旧版服务器时仍保留原有替换确认流程。

## 完整时间线

应用前台通过 OkHttp WebSocket 接收 `message.created`、`message.deleted`、`file.expired` 和 `device.replaced`；进入前台及 WebSocket 重连后会通过 REST 重新同步。支持文字发送、游标分页、删除、FTS5 搜索及上下文定位。

图片使用系统 Photo Picker，最多 20 张，不申请整库照片权限；原图不压缩，客户端生成最长边 720px 的 JPEG 缩略图。普通文件通过系统文件选择器读取，并使用流式 `RequestBody` 上传。上传支持进度和失败项重试；下载可使用系统文档创建器逐次保存，也可在设置中通过 Storage Access Framework 授权默认目录。保存成功后可打开文件或查看保存位置。

相邻同批图片显示为宫格，点击进入可左右滑动的全屏 Viewer。初次进入及自己发送成功后会定位到底部；阅读历史时收到的新消息不会打断当前位置，可通过输入框上方的悬浮按钮查看最新内容。设置支持主题、默认保存目录、传输结果通知和多个服务器档案；旧版单服务器凭据会自动迁移为第一个档案。App 退到后台时主动关闭 WebSocket，不依赖后台常驻连接或推送基础设施。

## 局域网快传

时间线顶栏的“快传”打开独立 LAN 工作区。Android 使用已登录会话在现有 `/ws` 上发送信令，并作为 WebRTC Answerer 接受最新版 Chrome/Edge 创建的 Offer。PeerConnection 使用空 ICE Server 列表、Unified Plan、Host ICE 和有序 DataChannel，不创建音视频轨，也没有 REST 上传回退。

1.6.0 配合新版服务器可发现在线电脑。只有一台长期信任的电脑时自动连接，多台电脑或临时授权设备需要点选。临时授权电脑还需主动打开快传。点「切换电脑」可重新选择。连接中断时，未发出的文件需要确认目标后手动重试。

每批最多 20 个文件，单文件上限 2 GiB。传输使用 64 KiB 分块和 SHA-256 校验，不支持断点续传。可单独取消已排队的文件。

接收时优先使用设置中的自定义目录。未设置时 Android 10 及以上默认保存到系统下载目录下的 `TransDot` 文件夹，校验成功后才在下载目录中发布。Android 6 至 9 首次接收前需要选择目录。

只在文件实际传输期间启动 `dataSync` 前台服务，通知显示方向、文件名和进度并提供取消操作。配置变化由 ViewModel 保留连接和队列；离开 LAN 工作区或 Activity 真正结束时关闭 WSS、WebRTC、文件流和服务。Android 12+ 不允许后台启动前台服务时，本次传输会明确失败并清理，不会改走云端。

实机验收需要 Android 与浏览器处在同一个非隔离局域网。若 8 秒超时，请检查访客 Wi-Fi/AP 隔离、VPN 和电脑防火墙；页面可重新连接。Release 仍要求 HTTPS，LAN 功能不新增 Android 权限以外的服务器端口。
