WorkBuddy to Figma · Local
==========================

本地 Figma 开发插件副本，由 `wb-figma-bridge` 的 setup 脚本生成并注入本机端口与配对令牌。
本目录位于 `~/.wb-figma/plugin/`，含本机凭证，请勿提交到仓库或分享给他人。

在 Figma 桌面端导入：
  Plugins → Development → Import plugin from manifest…
  选择本目录下的 manifest.json

打开目标设计文件后运行一次插件「WorkBuddy to Figma · Local」，面板显示“待命”即可。
WorkBuddy 调用 figma_* 工具时会自动拉起按需桥并连接，同一次需求的多次调用会复用同一连接；
需求结束（AI 主动调用 figma_disconnect 或保持窗口到期）后自动回到待命并释放端口，无需保持任何后台服务。
插件只连接本机回环地址（http://localhost:<port>），不访问外网。

若端口不是默认值，请重新运行 `node scripts/setup.mjs --port <port>` 生成副本。
