---
name: figma-local
description: "通过按需本地桥接（wb-figma-bridge）读写 Figma 桌面端当前打开的文件：读结构/变量/截图、执行 use_figma 脚本、批量改文字颜色、导出 PNG。按需自动连接，同一需求内保持复用连接，无需用户手动启动任何后台服务。Use when: 按 Figma 做/改页面、设计评审、读设计稿、改设计稿、导出设计图、核对 token、Figma 节点读写。Triggers: Figma, 设计稿, 设计评审, 改设计稿, 读设计稿, figma 节点, figma 变量, 导出设计图, figma-local。"
---

# figma-local

通过 `figma-local` MCP 连接器操作 Figma 桌面端**当前打开的文档**（Figma Plugin API，本地开发插件，免费，不需要 Figma Dev/Full 席位）。依赖连接器 `figma-local` 的 9 个工具：`figma_status`、`figma_disconnect`、`figma_select`、`figma_read`、`figma_use`、`figma_edit`、`figma_screenshot`、`figma_rollback`、`figma_call`。

## 按需连接与连接保持（一次需求只连一次）

- 直接调用 `figma_*` 工具即可：首次调用自动拉起本地按需桥并等待 Figma 插件自动重连（冷启动约 1 秒），**没有任何常驻后台服务**。不要让用户“先启动桥/保持已连接”。
- 一次用户需求内，首次连接成功后连接会**保持复用**：每次工具调用都会续期保持窗口（`WB_FIGMA_HOLD_MS`，默认 120 秒），相邻调用间隔小于窗口就不会断开重连。同一需求内连续多次读写不需要重新探测或重连。
- 需求全部完成、确定不再操作 Figma 时，可在最终答复前调用一次 `figma_disconnect`，让插件立刻回到“待命”并释放端口；不调用也会在最后一次调用后的保持窗口到期后自动释放。**不要在需求中途调用 `figma_disconnect`**，否则后续调用需要重新连接。
- 用户中断取消或进程异常退出时，运行时会自动中止进行中的调用并释放连接，无需手动清理。
- 需要先探测 Figma 是否可用时用 `figma_status({connect:true})`（或 `{probe:true}`）；`figma_status({})` 只读不唤醒。
- 仅当工具返回 `NO_CONNECTION` 时：请用户在 Figma 桌面端打开目标文件并运行**一次**插件「Plugins → Development → WorkBuddy to Figma · Local」（面板显示“待命”即可），然后直接重试；不要反复刷调用。
- 多文件同时打开时用 `figma_select`（connectionId / fileKey / 文件名片段）选定目标文件；选择会被记住，桥重启后自动恢复。

## 何时用

- 读 Figma 节点/变量/组件，做设计评审或设计稿对照。
- 按 Figma 修改设计稿（文字、颜色、简单几何、结构性脚本），或导出节点截图做证据。
- 不用于产品范围裁决；不替代项目自己的 UI 规范。

## Token 预算纪律（强制）

1. **先钉坐标**：记录 `fileKey + nodeId`；只读目标节点，不整页加载、不 `findAll` 全页扫描；有歧义先问。
2. **先聚合再读**：优先 `profile:"summary"`、`depth:1–2`、`maxBytes`；模型只收聚合结果与少量异常样本（id ≤ 20 条，只带 `id/name/reason`）。
3. **固定闭环**：浅层定位 → 聚合读 → 一次批量写 → 一次聚合校验 → 0–2 张目标截图。不要每步重扫或逐屏重拍。
4. **大结果落盘**：工具返回 `truncated: true` 与 `fullResultPath` 时，用 Read 读取落盘文件，不要重复大调用；截图只返回本地路径，按需查看。
5. **失败不重放**：超时或失败先 `figma_status` 确认连接与画布状态，再决定是否重试写入；写入前用 `figma_use` 的 `trackCreated:true` 拿到 `operationId`，失败可用 `figma_rollback`。

## 工具选择

| 目的 | 工具 | 要点 |
|---|---|---|
| 连接探测/状态 | `figma_status` | 默认只读不唤醒；`connect:true` 按需连接，`probe:true` 顺带取当前页名 |
| 主动结束连接 | `figma_disconnect` | 仅在整个需求完成、不再操作 Figma 时调用一次，立即释放连接；需求中途勿用 |
| 多文件切换 | `figma_select` | 唯一匹配才生效；选择会被记住 |
| 只读结构/变量/组件/字体 | `figma_read` | 自动按需连接；`method` 默认 `get_metadata`；参数透传 `{nodeId, depth, profile, maxBytes}` |
| 脚本读写（复杂改动） | `figma_use` | `code` 是 async 函数体，可访问 `figma` 与 `dsh`；只返回需要的字段 |
| 批量改文字/颜色/简单属性 | `figma_edit` | `ops`: `set_text` / `set_fills` / `set_properties`，每节点每批一条 |
| 截图存本地 | `figma_screenshot` | 传 `nodeId`（或先选中单个节点）；返回路径与尺寸 |
| 回滚 | `figma_rollback` | 传 `figma_use` 返回的 `operationId` |
| 其它方法透传 | `figma_call` | compare / resolve_fonts / upload_assets / export_video 等，参数不确定先读结构 |

## 写操作要求

1. 先读后写：用 `figma_read` 或 `figma_use`（只读脚本）确认节点 ID、属性与当前值。
2. 一次批量完成，写完立刻聚合校验（节点数/属性/文字内容），必要时 `figma_screenshot` 留证。
3. 脚本里不要返回整棵节点树或全量 `fills/strokes/boundVariables`；只返回 `{id, name, changed, ...}` 摘要。
4. 不修改用户未要求的页面/节点；范围默认按原话，需要连带修改先确认。
5. 项目若自带 UI 规范/设计规范（如 `HRQLink/UI规范.md`、`Design/figma规范.md`），取值与结果确认按项目规范执行。

## 停止

- 插件未连接、节点/版本缺失、Figma 与项目规范冲突、token/组件缺失 → 先问/裁决，不猜。
- 同一元素连续 2 轮未获认可 → 停下确认差异维度。
- 需要用户确认结果时，先提交确认，不自行宣告通过。
