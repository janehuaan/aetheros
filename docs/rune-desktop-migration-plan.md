# 桌面端 Rune 原生重写计划（方案 B）

决策：桌面 UI 用 Rune 原生重写（方案 B），富内容 HTML 面板经 `El::native_view` 保留 `WKWebView`。
不采用的方案 A（只把 Swift 壳换成 Rune、UI 仍是 React）：收益只剩"少一个进程"，而 WKWebView 白送的 IME / 文本选择 / 无障碍 / HTML 预览都要自己接回来，收益与风险倒挂。

## 体量基线（当前工作树）

| 部分 | 路径 | 规模 | 处置 |
| --- | --- | --- | --- |
| Swift 壳 | `apps/swift-shell/Sources/SwiftShell` | 3,248 行 / 15 文件 | Phase 1 由 Rune 壳替换 |
| React UI | `apps/desktop/web` | 75,795 行（tsx 52,618；141 tsx / 135 css） | Phase 2–3 逐面翻译 |
| Node 内核 | `apps/node-daemon` | — | **不动**。Rune 壳只消费同一个 Unix socket 契约 |

内核边界不变：`PROTOCOL_VERSION`（`apps/node-daemon/src/protocol.ts:12`）与桌面侧两处 `KERNEL_PROTOCOL_VERSION`（`apps/desktop/electron/kernel-runtime.ts:11`、`apps/desktop/scripts/kernel-staging.mjs`）的三处同步规则，在 Rune 壳上照旧成立。内核热更 / 回滚（`~/.aether/runtime/current`）逻辑迁到 `rune-unix` + `rune-json` 实现，语义保持一致。

## 面的分级

### 原生 Rune（壳 + 高频面）

| 面 | React 规模 | Rune 对应能力 |
| --- | --- | --- |
| 主窗口 / 标题栏拖拽 / 多窗口 | `App.swift:31-93`、`BridgeJS.swift:52` | `rune-window` 自研窗口层；`App::shared_window` 共享 `S` |
| pet 独立面板 | `PetCompanion.swift:44`、`desktop-pet.tsx` 1,725 行 | 非激活 overlay（`NSPanel` / `WS_EX_NOACTIVATE` / `wlr-layer-shell`） |
| notch / island | `components/IslandApp.tsx` 1,034 行 | 同上；`rune-motion` 弹簧 + `Live`/`LiveText` 免重建流 |
| today | `components/surfaces/today/styles/today-os-dashboard.css` 1,542 行 + `workspace/today-briefing-hero.tsx` | **已有原型** `rune/examples/today-proto`（205 行） |
| now | `components/surfaces/now` 2,421 行 | 列表 + 弹簧；`rune-kit` timeline |
| sidebar | `components/surfaces/sidebar` 412 行 | `rune-kit` tree / shell |
| design | `components/surfaces/design` 411 行 | `rune-fx` / `rune-light` |
| inspector | `components/surfaces/inspector` 374 行 | `rune-kit` tree + 虚拟列表 |
| dialogs | `components/surfaces/dialogs` 2,599 行 | `rune-kit` overlays |
| settings / panels | `components/surfaces/panels` 6,547 行 | `rune-kit` controls / number_pad / wheel_picker |
| 系统集成 | `Notifications.swift`、`OAuthLoopback.swift`、`SystemTools.swift`、`DaemonSupervisor.swift` | `rune-notify`、`rune-shell`（单实例 / URL scheme / OAuth 回环）、`rune-http`、`rune-task` |

### Rune 原生富内容（`rune-kit` 已覆盖）

markdown、`code_editor`（gutter / 语法高亮 / 多行缩进 / auto-close pairs）、`rune-highlights` 80 语言、`rune-mermaid` 17 种图、chart、diff、tree、timeline、media_viewer、ansi_log、math、image_zoom、search、virtual_list / virtual_grid、SortableList、markdown `link_help` / `diagram_frame`。

### 必须保留 WKWebView（白名单，收敛到 3 处）

| 位置 | 原因 |
| --- | --- |
| `components/surfaces/chat/message-widgets.tsx:887` | 聊天消息里的 HTML 小组件（`iframe` + `postMessage`） |
| `components/surfaces/workspace/live-preview-panel.tsx:974` | 真实网页预览 + 元素检查 + 截图 + `postMessage` 桥 |
| `components/surfaces/workspace/workspace-preview.tsx` 4,341 行中的 HTML 沙箱路径 | HTML/CSS/JS 渲染 |

实现：`El::native_view`（`crates/rune/src/native_view/mod.rs`）宿主 app 自有 `NSView`，webview 与 JS 桥由我们自带。已知限制：**无 Linux 后端**（rune#412）；本阶段桌面只面向 macOS，Linux 上这几个面板降级为"用系统浏览器打开"。

### 留在内核侧，不进桌面

- docx / pdf 文本抽取：`DocumentText.swift` 72 行 + `workers/read_document.py` + mammoth → 统一由 daemon RPC 返回纯文本。
- Pi SDK / superagent / agent loop / 审批：完全在 `apps/node-daemon`。

## 分阶段

### Phase 0 — 追平原型（验证人力系数，2–3 个面）

1. `today` 接真实数据：`rune-unix` 连 `~/.aether/aether-node.sock`，跑 `get_snapshot` / `list_personal_goals` / `list_tasks`（`apps/node-daemon/src/index.ts` 只读 op），保留 `--snap` 回归。
2. `notch/island` + 一个 overlay 面板（pet 或 pet 占位）：验证非激活 `NSPanel` 对位、多 `Runtime`。
3. 做一个 `El::native_view` + `objc2-web-kit` 的最小 WebView demo，确认白名单三条路的退路成立。
4. **验收**：三个面 `--snap` 出图与 Swift 壳同尺寸/同主题逐像素比对（`rune-preview` 有 per-viewport diff engine 可复用）；内存/帧率用 `procwatch` 对 Swift 壳基线出对比表。

> 产出物是**真实人力系数**（每千行 tsx/css → Rust 行数、工时），后续排期以它为准。

### Phase 1 — 壳层接管（与 Swift 壳并存、可灰度）

- 窗口生命周期、托盘/菜单/快捷键、单实例、深链、通知、OAuth 回环、daemon supervisor + 内核热更/回滚。
- `DaemonClient` 的 RPC 重连与 `withDaemonRecovery`（`BridgeRouter.swift:61`）语义必须等价：daemon 重启后自动恢复订阅、状态上报一致。
- 打包：`rune bundle`（macOS 自包含 + adhoc 签名），与 `apps/swift-shell/scripts/package-app.sh` 产物并行安装，按偏好开关切壳。

### Phase 2 — 低风险面原生化

`now` → `sidebar` → `design` → `inspector` → `dialogs` → `panels/settings`。
每面一把验收关：headless `--snap` 像素比对 + 交互脚本（`--script`）覆盖关键路径 + a11y 树快照（`--tree` / `accessibility_json`，替代现有 Playwright 断言）。

### Phase 3 — 富内容面（混合）

`chat`（3,608 行）+ `workspace`（10,787 行）：
- markdown / 代码 / diff / mermaid / chart / 图表走 `rune-kit`；
- 上面白名单三条路走 `native_view` + WKWebView；
- 流式渲染走 `Highlighter::highlight_streaming` + `Live`/`LiveText`（60–120Hz 流不重建 `view`）。

### Phase 4 — 收尾

- 删除 WebView 之外的 React 依赖（tailwind / radix / cmdk）。
- 崩溃上报接入（Rune 无内置 native crash reporter，需自行接 `crash-handler` 或 Sentry）。
- 自动更新：`rune-update`（Rune 已有该 crate），替换现有内核热更外的壳更新路径。

## 设计系统迁移

- 135 个 CSS 文件 + tailwind → Rune tokens。`today-proto` 已用 `tok::theme(cx.system_dark())`，方向正确。
- 先把 `today-os-dashboard.css` 的色板 / 间距 / 圆角收敛成一份 token 表，作为其余面的基准；亮暗两套一次到位。
- radix（popover / select）/ cmdk（命令面板）→ `rune-kit` overlays / `rune-kit` search + 虚拟列表。

## 风险与对策

| 风险 | 影响面 | 对策 |
| --- | --- | --- |
| **中文 IME**（Swift 壳现在白拿 WKWebView 的输入法） | chat / settings 所有输入框 | Phase 0 就专门验 `rune-edit` 的 `NSTextInputClient`：拼音候选、内联预编辑、Shift 切换、长按选词；不达标就阻断进入 Phase 2 |
| `native_view` 无 Linux 后端 | WebView 白名单三处 | 桌面仅 macOS；Linux 侧降级到系统浏览器 |
| 富文本选择 / 复制粘贴 / 无障碍 | chat / markdown | `rune-edit` + `rune-a11y` 覆盖；每面加 a11y 树快照回归 |
| Rune 按 `dev` rev pin、API 会变 | 全部 | 固定 rev + 定期跟 rev；出 changelog 后集中 bump，不在迁移中途追新 |
| Rune 上游不收 PR（若 Rune 非自有） | 全部 | 需要改动先开 issue；能绕则在 app 层绕 |
| 45k+ 行 tsx/css 的翻译工期 | 全部 | Phase 0 产出系数后再排期，禁止无系数承诺 |
| 视觉回归 | 全部 | 每面 `--snap` + `rune-preview` diff，阈值化后进 CI |

## 不做的事

- 不重写 `apps/node-daemon`、`packages/superagent`、Pi SDK。
- 不把 `~/.openpi` 的任何东西当现状（封存数据，见仓库 AGENTS.md）。
- 不恢复已删除的 Electron 桌面实现作为运行或构建依赖（Electron 壳只作历史参考）。
- 不再为 Electron 壳重打包；Phase 1 之前 Swift 壳仍是唯一维护桌面。
