# wb-figma-bridge

让 WorkBuddy 免费读写本机 **Figma 桌面端**当前打开的设计文件：一个**按需启动、按需求保持**的本地 MCP 桥 + 一个 Figma 本地开发插件副本，不依赖 Figma 付费席位、不依赖 DSH 常驻。

**按需、轻量、随用随切，但一次需求内不抖动**：没有需要手动开启的后台服务。WorkBuddy 会话里的 MCP 进程平时完全静默（不监听端口、无定时器）；当智能体识别到需要操作 Figma（skill 命中或用户直接要求）并调用任意 `figma_*` 工具时，运行时才在当前进程内临时拉起本地桥、等待 Figma 插件自动重连。**同一次用户需求内的后续调用复用这一条连接**（每次调用续期保持窗口，默认 120 秒），不会在工具调用之间反复连接/断开；需求结束时由 `figma_disconnect` 主动释放，或保持窗口到期后自动关闭并释放端口。Figma 插件面板平时显示“待命”，需要时 ~1 秒内自动连上，需求结束自动回到待命。

```text
静默时（绝大多数时间）
  WorkBuddy MCP stdio 进程：待命，不监听端口、无定时器、无后台任务
  Figma 插件面板：待命，只对本机回环做轻量重连探测

智能体需要读写 Figma 时（自动发生，用户无需先开启任何东西）
  WorkBuddy ──stdio MCP──▶ figma-local（按需桥：用时才监听 127.0.0.1:3765）
                                ▲ 插件自动重连一次（Bearer 令牌，仅本机回环）
                           Figma 开发插件「WorkBuddy to Figma · Local」（code.js 在 Figma 沙箱内跑 Plugin API）
                                ▼
                            当前打开的设计文件

同一需求内后续 figma_* 调用：复用同一连接（保持窗口 120s 滑动续期，不重连不闪断）
需求结束：
  · 智能体调用 figma_disconnect → 立即停桥、释放端口、插件回待命
  · 或最后一次调用后保持窗口到期 → 自动停桥、释放端口、插件回待命
  · 用户取消 / 进程退出 / 异常崩溃 → 中止挂起任务并释放连接，不留后台进程
```

- **免费依据**：Figma 桌面端本地开发插件（`Plugins → Development → Import plugin from manifest…`）走 Plugin API，不需要 Dev/Full 席位；只有官方远程 MCP 的「写设计稿」链路才要求 Professional 及以上套餐。
- **和 DSH-to-Figma 的关系**：插件的 `code.js` / `ui.html` 复用自 DSH to Figma companion v0.4.1（MIT，© 2026 Duoasa），替换了本机端口/令牌占位符、UI 文案与按需待命/重连逻辑；桥接服务（`src/`）为本仓库重写。DSH 桥（3055）与 WorkBuddy 桥（3765）各自独立、可同时使用、互不抢连接。

## 目录

```text
src/
  cli.mjs            入口：MCP stdio；不预启动桥，静默待命，按需唤醒；退出/信号/异常时清理
  runtime.mjs        按需桥运行时：惰性启停、请求级连接保持、主动释放、取消/异常清理、多会话复用、选择记忆
  bridge.mjs         HTTP 桥：/connect /heartbeat /poll /result /reference /disconnect /status /select /call
  bridge-client.mjs  客户端模式（复用其它会话已唤醒的桥；等待连接；支持取消）
  tools.mjs          9 个 MCP 工具与结果落盘（所有调用自动走按需连接）
  mcp.mjs            stdio JSON-RPC（initialize / tools/list / tools/call / notifications/cancelled）
  config.mjs         路径、端口、令牌、保持窗口/等待参数
plugin/              Figma 插件模板（令牌/端口为占位符，setup 时物化到 ~/.wb-figma/plugin）
scripts/
  setup.mjs          生成令牌、物化插件副本、写入 WorkBuddy mcp.json、安装 skill
  doctor.mjs         自检（静态检查；--live 按需拉起桥做一次往返后退出并校验端口已释放）
  mock-plugin.mjs    无 Figma 时模拟插件（待命 → 按需自动连接 → 释放后回待命）
skill/SKILL.md       WorkBuddy skill：按需自动连接 + 一次需求内连接保持 + 工具选择 + Token 预算纪律
test/                node:test 测试（26 项）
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
2. 打开目标设计文件，运行一次插件 **WorkBuddy to Figma · Local**。面板显示“待命：需要时由 WorkBuddy 自动连接”即可，不需要它保持“已连接”。

最后在 WorkBuddy：

3. 重启 WorkBuddy（或新建会话），在连接器页对 `figma-local` 点 **信任**。
4. 自检（会按需拉起桥、完成一次往返，然后主动退出并确认端口已释放）：

```bash
node scripts/doctor.mjs --live
```

> 可选参数：`--port <port>`（默认 3765，不能是 3055/3845）、`--home <dir>`、`--mcp-config <file>`、`--no-mcp`、`--no-skill`。
> 端口改动后需重新运行 setup 并重新导入插件（manifest 的 `devAllowedDomains` 会随之更新）。

## 按需连接的生命周期（无后台任务，一次需求一条连接）

1. **待命**：WorkBuddy 的 `figma-local` MCP 进程不监听端口、不跑定时器；Figma 插件面板显示“待命”，只对本机 `127.0.0.1:3765` 做约 1 秒一次的轻量重连探测（不访问外网、无服务端进程）。
2. **唤醒**：一次需求中第一次任意 `figma_*` 工具调用（或 `figma_status({connect:true})` / `{probe:true}`）时，运行时在当前 MCP 进程内启动 HTTP 桥；Figma 插件自动重连成功后派发任务。首次调用若桥是冷的，等待插件重连通常 ≤ 1 秒。
3. **保持（关键）**：连接建立后进入“保持窗口”（`WB_FIGMA_HOLD_MS`，默认 120000ms）。同一需求内每次 `figma_*` 调用结束都会重新计时；只要相邻调用间隔小于窗口，就复用同一桥、同一插件连接，**不会反复连接/断开**。错误（如单个脚本失败）不会中断保持。
4. **结束**：
   - **主动结束**：智能体在一次需求全部完成、最终答复前调用 `figma_disconnect` → 立即停桥、释放端口，插件回到“待命”；下一次新需求再调用 `figma_*` 时重新连接。
   - **窗口到期**：若未主动释放，最后一次调用后保持窗口到期自动停桥并释放端口，插件回到“待命”。
   - **异常结束**：用户取消请求（MCP `notifications/cancelled`）会中止进行中的调用并释放连接；`NO_CONNECTION` 失败不会留下长时间占用的桥；MCP 进程 stdin 关闭、SIGINT / SIGTERM / SIGHUP、未捕获异常 / 未处理拒绝、`process.exit` 兜底都会立即停桥或同步关闭监听，避免后台进程或端口残留。取消/失败时进行中的桥任务会以 `CANCELLED` 拒绝，已派发给插件的写入不会重放。
5. **多文件选择记忆**：`figma_select` 选中的文件在桥重启后按 `fileKey` / 文件名自动恢复，避免重连顺序不同导致操作到另一个文件。
6. **多会话复用**：同一时刻另一个 WorkBuddy 会话已保持桥时，本会话以 client 模式复用（`/call` 转发）；另一会话的调用同样会刷新桥上的活动时间，不会因持有方窗口到期被误断。对方释放/退出后，本会话下一次调用会自行建桥。

可调参数（写进 `~/.workbuddy/mcp.json` 的 `figma-local.env` 或环境变量）：

| 变量 | 默认 | 说明 |
|---|---|---|
| `WB_FIGMA_HOLD_MS` | `120000` | 一次需求内连接的保持窗口（每次工具调用后重新计时）；只有相邻调用间隔超过该值且未主动释放才会停桥。`0` = 每次调用结束立即退出（不推荐，会每次重连） |
| `WB_FIGMA_CONNECT_WAIT_MS` | `6000` | 桥启动后等待 Figma 插件自动重连的最长时间，超时返回 `NO_CONNECTION` |

> 旧变量 `WB_FIGMA_IDLE_MS` 仍兼容（等价于 `WB_FIGMA_HOLD_MS`），但语义已从“空闲即断开”改为“需求内保持窗口”，建议改用新名称。

`figma_status({})` 是只读诊断，不会唤醒桥；需要探测 Figma 是否可用时用 `figma_status({connect:true})`。

## MCP 工具

| 工具 | 作用 | 关键参数 |
|---|---|---|
| `figma_status` | 桥/连接状态、已连接文件、活动文件、保持窗口、当前页；默认只读不唤醒 | `connect?`（按需连接）、`probe?`（连接并读当前页） |
| `figma_disconnect` | 主动结束本次 Figma 连接：立即停桥释放端口，插件回待命；仅在需求全部完成时调用一次 | 无 |
| `figma_select` | 多文件连接时切换活动文件（并在桥重启后记住） | `connection`（id / fileKey / 文件名片段） |
| `figma_read` | 只读：`get_metadata`（默认）、`get_design_context`、`get_variable_defs`、`get_selection`、`get_component_context`、`get_libraries`、`search_design_system`、`list_fonts`、`get_motion_context`、`get_figjam`、`get_design_reference`、`get_capabilities`、`get_local_component_links` | `method?`、`args?`、`maxChars?` |
| `figma_use` | 在插件沙箱执行 `use_figma` 脚本（async 函数体，可访问 `figma`、`dsh`） | `code`、`trackCreated?`、`verify?`、`maxChars?` |
| `figma_edit` | 受控批量编辑 `batch_edit`：`set_text` / `set_fills` / `set_properties`，每节点每批一条，失败自动还原 | `ops`、`maxOps?` |
| `figma_screenshot` | 节点导出 PNG 存本地，返回路径与尺寸（不返回 base64） | `nodeId?`、`scale?`、`maxDimension?`、`quality?`、`path?` |
| `figma_rollback` | 回滚带 `trackCreated` 的 `use_figma` 写入 | `operationId` |
| `figma_call` | 透传其它方法：`compare`、`resolve_fonts`、`upload_assets`、`download_assets`、`export_video`、`import_scene`、`generate_diagram`、`create_variables` 等 | `method`、`args?` |

约定：

- 所有 `figma_*` 工具在调用时自动完成按需连接，不需要先手动调 `figma_status` 或启动任何服务；同一次用户需求内复用同一连接。
- 一次需求结束时推荐在最终答复前调用一次 `figma_disconnect`；模型漏调也不会常驻——保持窗口到期自动释放。
- 每个结果都带 `operationId`（即桥任务 id，插件内部记录回滚用的就是它）。
- 结果超过 `maxChars`（默认 60000）时完整内容写入 `~/.wb-figma/requests/<operationId>.result.json`，工具返回 `truncated: true` 与 `fullResultPath`。
- 截图默认存到 `<cwd>/.figma/shots/<name>-<id8>.png`，可用 `WB_FIGMA_SHOTS` 或 `path` 覆盖。
- 每次调用在 `~/.wb-figma/requests/<operationId>.json` 留审计记录（方法、耗时、结果字节数、错误摘要）。

### 示例

```text
figma_status({connect:true})
→ 按需拉起桥并等插件自动重连；确认 connections 非空、currentPage 正确

figma_read({method:"get_metadata", args:{nodeId:"123:456", depth:1, profile:"summary"}})
→ 拿子节点 id / 名称 / 类型（桥为冷启动时自动完成连接；后续调用复用连接）

figma_use({code:"const n = await figma.getNodeByIdAsync('123:456'); n.characters = '新文案'; return {id:n.id, changed:['characters']};", trackCreated:true})
→ 返回 operationId；失败可 figma_rollback({operationId})

figma_screenshot({nodeId:"123:456"})
→ {images:[{path:"/…/.figma/shots/Frame-ab12cd34.png", bytes:…}]}

figma_disconnect({})
→ 需求结束，立即停桥释放端口，插件回待命
```

## Token 预算纪律（skill 已内置）

1. 先钉 `fileKey + nodeId`，只读目标节点，不整页扫描。
2. 优先 `profile:"summary"`、`depth:1–2`、`maxBytes`；只收聚合结果与少量异常样本。
3. 闭环：浅层定位 → 聚合读 → 一次批量写 → 一次校验 → 0–2 张截图。
4. 超限结果读 `fullResultPath`，不要重放同一次大调用。
5. 写失败先查画布状态再决定是否重试；不盲目重放写入。
6. 一次需求内连接会自动保持复用，无需为“保活”反复调用工具；需求结束调用一次 `figma_disconnect` 即可。

## 安全与边界

- 桥只监听 `127.0.0.1`，且只在有需求使用 Figma 时临时存在；待命时不占用端口、不监听。
- 所有接口校验 `Authorization: Bearer <bridge-token>`（32 字节随机，文件权限 0600）。
- 插件 `manifest` 只放行 `http://localhost:<port>` 开发域，`allowedDomains: ["none"]`，不访问外网。
- `~/.wb-figma/` 含本机令牌，**不要提交到仓库或分享**；仓库里的 `plugin/` 只有占位符。
- 插件面板关掉即断连；同一时间桥只派发一个任务（其余排队）；默认超时 60s，`use_figma` 180s、`export_video` 300s。
- 用户取消的调用会中止等待并释放连接；已派发给插件的写入无法撤回，也不会自动重放。
- Figma 插件 API 限制：沙箱内无网络；`documentAccess: dynamic-page` 跨页需脚本内 `await figma.loadAllPagesAsync()`。
- 多文件同时连插件时默认用第一个连接，用 `figma_select` 切换（选择会被记住）。
- 待命时没有后台服务；桥进程随发起调用的 MCP 进程存活，MCP 退出/异常终止时必停。

## 排障

| 现象 | 处理 |
|---|---|
| `NO_CONNECTION` / `connections: []` | 在 Figma 桌面端打开目标文件并运行一次插件「WorkBuddy to Figma · Local」（面板显示“待命”即可）；再调任意 `figma_*` 工具会自动连接 |
| 插件面板显示“待命：需要时由 WorkBuddy 自动连接” | 正常现象：未使用时没有后台任务。直接让 WorkBuddy 读/改 Figma，约 1 秒内自动连上 |
| 一次需求里工具调用之间连接不再闪断 | 预期行为：连接保持窗口随每次调用续期（默认 120s），同一需求复用一条连接 |
| 需求结束后插件还显示“已连接” | 智能体未调用 `figma_disconnect` 的兜底：保持窗口到期后自动回到待命；可把 `WB_FIGMA_HOLD_MS` 调小，或让智能体按 skill 在最终答复前主动调用 `figma_disconnect` |
| 首次调用比后续慢约 1 秒 | 冷启动时插件需要完成一次自动重连；同一次需求内后续调用复用连接，不再等待 |
| 插件“配对已失效” | 重新运行 `node scripts/setup.mjs`，在 Figma 里重新运行插件（必要时删除旧开发插件后重新导入 manifest） |
| 端口 3765 被其它程序占用 | `PORT_TAKEN`：换端口 `node scripts/setup.mjs --port 3766`，重新导入插件 |
| WorkBuddy 看不到 `figma-local` 工具 | 确认 `~/.workbuddy/mcp.json` 有该条目；重启 WorkBuddy/新建会话；连接器页点“信任” |
| `doctor --live` 失败 | 按输出逐项处理：令牌/插件副本/mcp.json/插件是否在 Figma 中运行 |
| 想确认“空闲时没有后台任务” | 需求结束/超出保持窗口后 `lsof -nP -iTCP:3765 -sTCP:LISTEN` 应无输出；`node src/cli.mjs --status` 显示 standby |

## 更新 / 卸载

```bash
git pull && node scripts/setup.mjs   # 保留原令牌，刷新插件副本与 mcp.json
```

卸载：从 `~/.workbuddy/mcp.json` 删除 `figma-local` 条目，删除 `~/.wb-figma/`、`~/.workbuddy/skills/figma-local/`，并在 Figma 里移除该开发插件。

## 开发

```bash
node --test test/*.test.mjs     # 26 项：鉴权/CORS、长轮询、超时、队列、多连接、按需启停、需求内保持复用/主动释放/取消/异常退出清理/选择记忆/多会话保活、工具、客户端模式、MCP 取消
node scripts/mock-plugin.mjs    # 无 Figma 时模拟插件（平时待命，figma_* 调用时自动连接）
node src/cli.mjs --status       # 查看桥是否正被某个会话保持（待命时输出 standby）
```

## 许可

MIT（见 `LICENSE`）。`plugin/code.js`、`plugin/ui.html` 源自 DSH to Figma companion v0.4.1（MIT，© 2026 Duoasa；见 `plugin/LICENSE`、`plugin/FEATHER-LICENSE`），已替换端点/令牌占位符、UI 文案与按需待命/重连逻辑，未包含原始配对凭证。
