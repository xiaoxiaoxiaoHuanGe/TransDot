# TransDot 更新通道

Android 和 Windows 分别读取官方站点的 `/updates/android/stable.json` 和 `/updates/windows/stable.json`。网络或签名异常时，客户端改读官方 GitHub 仓库 `update-feed` 分支中的同名平台目录。安装包先读同站点的版本目录，再回退到 GitHub Release。旧 Android 仍需要最新版 Android Release 中的 `update.json`。Windows 发布继续保留 `--latest=false`。

## 首次部署

1. 备份站点配置。将 `site.conf.example` 的 location 仅放入官方站点的 server 块，创建对应的静态目录。容器内 `/www/sites/tdot.eyyy.top/updates/{android,windows}` 对应宿主机 `/opt/1panel/www/sites/tdot.eyyy.top/updates/{android,windows}`。目录只允许发布账号写入。检查配置后平滑重载。确认未发布清单返回 404，其他业务路径保持原状。
2. 在发布机使用 PowerShell 7。签名材料位于当前用户的 `%LOCALAPPDATA%/TransDot-Release/feed-key.dpapi`。需要原 Windows 用户的 DPAPI 环境。单独复制加密文件无法保证在新机器恢复。密钥丢失时必须通过原应用签名和人工安装路径分发新公钥。不要把私钥、解密结果或凭据加入仓库或服务器。
3. Windows 构建需 Go 1.26。用 `npm run icons` 一并测试和生成随安装包分发的更新助手。更新助手无常驻服务，只通过本地设置和定时检查按需启动。

## 每次发布

先在干净的正式版提交上完成构建、CI、签名及 GitHub Release。Android 目录需有两份签名 APK、对应 .sha256 与 update.json，Windows 目录需有 x64 安装包和 .sha256。脚本读取对应版本的发布说明。默认只生成本机清单。

```powershell
./updates/Publish-Channel.ps1 -Platform android -Version 1.9.2 -Directory D:/TransDot/artifacts/feed-check/android
./updates/Publish-Channel.ps1 -Platform windows -Version 2.5.4 -Directory D:/TransDot/artifacts/feed-check/windows
```

上面是离线样本。正式同步时换成目标版本和目录，并在已授权发布的前提下添加 `-Publish`。脚本验证身份、标签和远程资产摘要，上传安装包并通过公网读回校验，更新备用分支，再原子替换主清单。主站读回异常时恢复旧主清单。两个源没有跨站事务，若 GitHub 已成功而主清单未切换，应核对两个源后重跑同一版本。禁止覆盖已发布的不同内容。发布后检查 GitHub raw 缓存刷新、主站文件、应用内手动检查及完整升级。已安装旧 Windows 版需要手动安装一次带更新入口的正式版。
