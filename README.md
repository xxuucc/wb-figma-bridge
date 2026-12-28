# wb-figma-bridge

让 WorkBuddy 免费读写本机 **Figma 桌面端**当前打开的设计文件：一个本地 MCP 桥 + 一个 Figma 本地开发插件副本，不依赖 Figma 付费席位、不依赖 DSH 常驻。

```text
WorkBuddy ──stdio MCP──▶ figma-local（Node 单进程：MCP + HTTP 桥 127.0.0.1:3765）
                              ▲ HTTP 长轮询（Bearer 令牌，仅本机回环）
                         Figma 开发插件「WorkBuddy to Figma · Local」（code.js 在 Figma 沙箱内跑 Plugin API）
                              ▼
                         当前打开的设计文件
```

- **免费依据**：Figma 桌面端本地开发插件（`Plugins → Development → Import plugin from manifest…`）走 Plugin API，不需要 Dev/Full 席位；只有官方远程 MCP 的「写设计稿」链路才要求 Professional 及以上套餐。
- **和 DSH-to-Figma 的关系**：插件的 `code.js` / `ui.html` 复用自 DSH to Figma companion v0.4.1（MIT，© 2026 Duoasa），仅替换了本机端口/令牌占位符与 UI 文案；桥接服务（`src/`）为本仓库重写。DSH 桥（3055）与 WorkBuddy 桥（3765）各自独立、可同时使用、互不抢连接。

## 目录

```text
src/
  cli.mjs            入口：启动桥 + MCP stdio；端口被自己占用时自动降级为客户端复用
  bridge.mjs         HTTP 桥：/connect /heartbeat /poll /result /reference /disconnect /status /select /call
  bridge-client.mjs  客户端模式（多进程/多会话复用同一桥）
  tools.mjs          8 个 MCP 工具与结果落盘
  mcp.mjs            stdio JSON-RPC（initialize / tools/list / tools/call）
  config.mjs         路径、端口、令牌
plugin/              Figma 插件模板（令牌/端口为占位符，setup 时物化到 ~/.wb-figma/plugin）
scripts/
  setup.mjs          生成令牌、物化插件副本、写入 WorkBuddy mcp.json、安装 skill
  doctor.mjs         自检（静态检查；--live 做一次插件往返）
  mock-plugin.mjs    无 Figma 时模拟插件，用于联调
skill/SKILL.md       WorkBuddy skill：工具选择 + Token 预算纪律
test/                node:test 测试（12 项）
```

## 安装（每台 Mac 一次）

前置：macOS + Figma 桌面端 + Node.js ≥ 20 + WorkBuddy。

```bash
git clone git@github.com:xxuucc/wb-figma-bridge.git
cd wb-figma-bridge
node scripts/setup.mjs
```

`setup` 会：生成 `~/.wb-figma/bridge-token`（0600）→ 物化 `~/.wb-figma/plugin/`（注入端口与令牌）→ 合并写入 `~/.workbuddy/mcp.json` 的 `figma-local` 条目（旧文件先备份）→ 安装 skill 到 `~/.workbuddy/skills/figma-local/SKILL.md`。

然后在 Figma 桌面端：

1. `Plugins → Development → Import plugin from manifest…`，选择 `~/.wb-figma/plugin/manifest.json`。
2. 打开目标设计文件，运行插件 **WorkBuddy to Figma · Local**，保持面板打开（显示“已连接”）。

最后在 WorkBuddy：

3. 重启 WorkBuddy（或新建会话），在连接器页对 `figma-local` 点 **信任**。
4. 自检：

```bash
node scripts/doctor.mjs --live
```

> 可选参数：`--port <port>`（默认 3765，不能是 3055/3845）、`--home <dir>`、`--mcp-config <file>`、`--no-mcp`、`--no-skill`。
> 端口改动后需重新运行 setup 并重新导入插件（manifest 的 `devAllowedDomains` 会随之更新）。

## MCP 工具

| 工具 | 作用 | 关键参数 |
|---|---|---|
| `figma_status` | 桥状态、已连接文件、活动文件、当前页（`probe:true`） | `probe?` |
| `figma_select` | 多文件连接时切换活动文件 | `connection`（id / fileKey / 文件名片段） |
| `figma_read` | 只读：`get_metadata`（默认）、`get_design_context`、`get_variable_defs`、`get_selection`、`get_component_context`、`get_libraries`、`search_design_system`、`list_fonts`、`get_motion_context`、`get_figjam`、`get_design_reference`、`get_capabilities`、`get_local_component_links` | `method?`、`args?`、`maxChars?` |
| `figma_use` | 在插件沙箱执行 `use_figma` 脚本（async 函数体，可访问 `figma`、`dsh`） | `code`、`trackCreated?`、`verify?`、`maxChars?` |
| `figma_edit` | 受控批量编辑 `batch_edit`：`set_text` / `set_fills` / `set_properties`，每节点每批一条，失败自动还原 | `ops`、`maxOps?` |
| `figma_screenshot` | 节点导出 PNG 存本地，返回路径与尺寸（不返回 base64） | `nodeId?`、`scale?`、`maxDimension?`、`quality?`、`path?` |
| `figma_rollback` | 回滚带 `trackCreated` 的 `use_figma` 写入 | `operationId` |
| `figma_call` | 透传其它方法：`compare`、`resolve_fonts`、`upload_assets`、`download_assets`、`export_video`、`import_scene`、`generate_diagram`、`create_variables` 等 | `method`、`args?` |

约定：

- 每个结果都带 `operationId`（即桥任务 id，插件内部记录回滚用的就是它）。
- 结果超过 `maxChars`（默认 60000）时完整内容写入 `~/.wb-figma/requests/<operationId>.result.json`，工具返回 `truncated: true` 与 `fullResultPath`。
- 截图默认存到 `<cwd>/.figma/shots/<name>-<id8>.png`，可用 `WB_FIGMA_SHOTS` 或 `path` 覆盖。
- 每次调用在 `~/.wb-figma/requests/<operationId>.json` 留审计记录（方法、耗时、结果字节数、错误摘要）。

### 示例

```text
figma_status({probe:true})
→ 确认 connections 非空、currentPage 正确

figma_read({method:"get_metadata", args:{nodeId:"123:456", depth:1, profile:"summary"}})
→ 拿子节点 id / 名称 / 类型

figma_use({code:"const n = await figma.getNodeByIdAsync('123:456'); n.characters = '新文案'; return {id:n.id, changed:['characters']};", trackCreated:true})
→ 返回 operationId；失败可 figma_rollback({operationId})

figma_screenshot({nodeId:"123:456"})
→ {images:[{path:"/…/.figma/shots/Frame-ab12cd34.png", bytes:…}]}
```

## Token 预算纪律（skill 已内置）

1. 先钉 `fileKey + nodeId`，只读目标节点，不整页扫描。
2. 优先 `profile:"summary"`、`depth:1–2`、`maxBytes`；只收聚合结果与少量异常样本。
3. 闭环：浅层定位 → 聚合读 → 一次批量写 → 一次校验 → 0–2 张截图。
4. 超限结果读 `fullResultPath`，不要重放同一次大调用。
5. 写失败先查画布状态再决定是否重试；不盲目重放写入。

## 安全与边界

- 桥只监听 `127.0.0.1`，所有接口校验 `Authorization: Bearer <bridge-token>`（32 字节随机，文件权限 0600）。
- 插件 `manifest` 只放行 `http://localhost:<port>` 开发域，`allowedDomains: ["none"]`，不访问外网。
- `~/.wb-figma/` 含本机令牌，**不要提交到仓库或分享**；仓库里的 `plugin/` 只有占位符。
- 插件面板关掉即断连；同一时间桥只派发一个任务（其余排队）；默认超时 60s，`use_figma` 180s、`export_video` 300s。
- Figma 插件 API 限制：沙箱内无网络；`documentAccess: dynamic-page` 跨页需脚本内 `await figma.loadAllPagesAsync()`。
- 多文件同时连插件时默认用第一个连接，用 `figma_select` 切换。

## 排障

| 现象 | 处理 |
|---|---|
| `NO_CONNECTION` / `connections: []` | 在 Figma 桌面端打开文件并运行插件，面板保持打开；再 `figma_status` |
| 插件一直“等待 WorkBuddy 桥启动” | 在 WorkBuddy 新会话里调一次 `figma_status` 拉起桥，或手动 `node src/cli.mjs` |
| 插件“配对已失效” | 重新运行 `node scripts/setup.mjs`，在 Figma 里重新运行插件（必要时删除旧开发插件后重新导入 manifest） |
| 端口 3765 被占 | 换端口：`node scripts/setup.mjs --port 3766`，重新导入插件 |
| WorkBuddy 看不到 `figma-local` 工具 | 确认 `~/.workbuddy/mcp.json` 有该条目；重启 WorkBuddy/新建会话；连接器页点“信任” |
| `doctor --live` 失败 | 按输出逐项处理：令牌/插件副本/mcp.json/插件连接 |

## 更新 / 卸载

```bash
git pull && node scripts/setup.mjs   # 保留原令牌，刷新插件副本与 mcp.json
```

卸载：从 `~/.workbuddy/mcp.json` 删除 `figma-local` 条目，删除 `~/.wb-figma/`、`~/.workbuddy/skills/figma-local/`，并在 Figma 里移除该开发插件。

## 开发

```bash
node --test test/*.test.mjs     # 12 项：鉴权/CORS、长轮询、超时、队列、多连接、工具、客户端模式、MCP
node scripts/mock-plugin.mjs    # 无 Figma 时模拟插件（另开终端跑 node src/cli.mjs --status 查看）
```

## 许可

MIT（见 `LICENSE`）。`plugin/code.js`、`plugin/ui.html` 源自 DSH to Figma companion v0.4.1（MIT，© 2026 Duoasa；见 `plugin/LICENSE`、`plugin/FEATHER-LICENSE`），已替换端点/令牌占位符与 UI 文案，未包含原始配对凭证。
