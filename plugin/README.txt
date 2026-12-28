WorkBuddy to Figma · Local
==========================

本地 Figma 开发插件副本，由 `wb-figma-bridge` 的 setup 脚本生成并注入本机端口与配对令牌。
本目录位于 `~/.wb-figma/plugin/`，含本机凭证，请勿提交到仓库或分享给他人。

在 Figma 桌面端导入：
  Plugins → Development → Import plugin from manifest…
  选择本目录下的 manifest.json

打开目标设计文件后运行插件「WorkBuddy to Figma · Local」，保持插件面板打开。
插件只连接本机回环地址（http://localhost:<port>），不访问外网。

若端口不是默认值，请重新运行 `node scripts/setup.mjs --port <port>` 生成副本。
