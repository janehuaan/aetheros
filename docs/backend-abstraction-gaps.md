# 三底座抽象缺口清单（Gap Audit）

> 2026-10-28 审计。范围：引擎 `backend` 模块（3134 行）+ `agent_loop` 的注入面。
> 配套设计稿：`docs/unified-abstraction-plan.md`。本文件只记录**已确认的缺口与证据**，
> 不做方案争论；每条都带代码位置，便于直接排期。

## 2026-11-05 现状复核

- **C2 进度/流事件主路径已归一**：Pi adapter 过滤底座自己的 turn 生命周期并转发
  `message_update` / `tool_execution_*`；Pi Durable worker 与 Codex adapter 也发相同事件形状；
  主窗口与灵动岛共用 `apps/desktop/web/lib/turn-progress.ts::reduceTurnProgress()`。
  所以 C2 不再是“每个底座各写一份 UI 进度映射”的待办。历史 event 的 journal schema
  仍按底座格式保存，见 C1/B3，不混作实时 UI 事件。
- **D1 能力查询已接通，health 仍缺**：trait 有 `capabilities()`，daemon status 报告
  `available` 与能力表；`Backend` trait 仍没有运行时 `health()`。
- **A5 的 Aether 托管工具目录已跨底座接通**（2026-11-05）：native、Pi、Pi Durable、Codex
  从同一个 `ToolRegistry` 暴露定义并经同一执行/授权/审计入口运行；Pi 与 Pi Durable 通过
  Jev loopback bridge 调用，Codex 注册 thread dynamic tools 并回调同一 bridge。只读沙箱会
  在定义阶段过滤写工具，执行阶段仍由 registry 再次约束。Codex 动态工具现在也发送统一的
  `tool_execution_start/end`，daemon 能持续显示真实工具阶段。底座自带工具仍保留各自的原生
  生命周期和能力边界；共享目录覆盖 Aether 托管工具，不把底座私有工具假装成通用能力。

## 结论一句话

抽象只做到了「数据能传进去」，没做到「行为对齐」。
三个底座真正共享的只有 `TurnRequest` + `TurnPolicy` + `BackendRun` + `prompt_for_backend()`
一个函数；其余注入面、输出面、生命周期面全是各写一套。

---

## A. 输入面：喂给模型的东西

### A1. persona 契约曾完全缺失 —— ✅ 已修 2026-10-28
- 证据：`TurnPolicy` 原无 persona 字段；`agent_loop:441` 只在 native 局部组装。
- 现状：`TurnPolicy.persona_directive` → `runtime_overlay()`（codex 走 `thread/inject_items`
  developer 通道）与 `prompt_for_backend()`（pi）双路注入。
- 备注：早期判断"codex 走 prompt 拼接"是错的——`runtime_overlay()` 已存在且走非用户通道。

### A2. 个人上下文（记忆库 / 项目上下文）外部底座收不到 —— ✅ 已修 2026-10-28
- 证据：`build_personal_context_directive()` 仅被 `agent_loop:446` 调用，进 native system_prompt。
- 影响：codex / pi 轮次拿不到记忆库检索结果与项目上下文，跨底座切换等于换了个"失忆"的助手。
- 修复：`TurnPolicy.personal_directive` + `runtime_overlay()` / `pi_system_prompt()` 双注入（pi 走 spawn-time `--append-system-prompt`，不进用户轮）。
- 钉住：`backend::tests::overlay_carries_runtime_facts_persona_personal_and_skills`。
- 运行时验证：临时 bin 调 `runtime_overlay()`，codex/pi 两个 kind 的 overlay 均含
  `Sakurana` 与 `[AetherOS Personal Memory Context]`，且不含用户原话。

### A3. journal 交接摘要：三套预算、三套通道、三套触发条件
- codex：`CODEX_DIGEST_BUDGET` + `thread/start` 的 `developerInstructions`（`codex:257-268`）
- pi：`PI_DIGEST_BUDGET` + `--append-system-prompt`（`pi:177-179`）
- native：`replay()` 全量回放
- 影响：同一会话换底座，前情详略程度不一致；预算是魔法数字散落两处。

### A4. 模型能力元数据消费不一致 —— ✅ 已修（codex/pi 全部落地，native 一条显式声明）
- 原症状：`req.spec` 的 `context_window` / `max_tokens` / `reasoning` 三底座各用各的。
  复核更正：native **并没有**用它做压缩阈值（`context_window` 只到桌面端上下文百分比表），
  它的历史窗口按「用户轮数 + 字节」算；pi 早就同时发 `contextWindow` + `maxTokens`；
  codex 是真的整轮不用。
- 现状：**唯一事实来源** `backend/mod::ModelCapabilities::for_kind/table()`
  （`ModelFieldSupport::Honoured(通道) | Dropped(原因)`，一格一句人话，和
  `BackendCapabilities` 同款表）：
  | 底座 | context_window | max_tokens | reasoning |
  |---|---|---|---|
  | native | **Dropped**（历史按轮/字节开窗，没有 token 窗口可挂） | `build_request_body` → chat `max_tokens` | `is_reasoning_model` → `high` 采样预设 |
  | pi | `set_model.contextWindow`（pi 自己的自动压缩阈值） | `set_model.maxTokens` | `set_thinking_level`（true→`high`，false→`off`） |
  | codex | `Config.model_context_window` | **Dropped**（本机 codex-core 没有 output-token cap 通道；`model_max_output_tokens` 不是它认识的键，Responses 请求也不设置 `max_output_tokens`） | `Config.model_reasoning_effort` / `ThreadSettingsOverrides.effort` |
- 不再沉默：`report_dropped_model_params()`（`run_turn_routed` 里真正服务这一轮的位置调用）
  → 每 (底座, 字段) 一条 `warn!` + `{"type":"model_params_reduced",...}` 事件。
  native 的 `context_window` 走这条路径（降级链耗尽、回合落到 native 时触发），**不刷屏**。
- 顺带修掉的两个洞：
  - codex 的 `provider_signature()` 现在包含这三项：spec 变了才会重启 app-server 重写 config.toml，
    否则跑着的进程一直吃旧的窗口/预算。
  - pi 的 `model_key` 起手为空：`--model/--provider` 只选模型，不带能力元数据，所以
    **第一轮也必须发一次 `set_model`**（原来第一轮完全依赖 `~/.pi` 的旧值）。
- 钉住：`backend::tests::model_capability_table_names_a_channel_or_a_reason` /
  `native_is_the_only_backend_that_drops_a_declared_capability` /
  `a_dropped_capability_is_announced_not_silent` /
  `backend::pi::tests::set_model_payload_carries_the_spec_budget_and_window` /
  `thinking_level_follows_the_declared_reasoning_flag` /
  `backend::codex::tests::generated_config_carries_the_specs_capability_metadata` /
  `provider_signature_tracks_the_capability_metadata`。
- 剩余（刻意留下）：`reasoning` 是布尔开关，不是等级，所以 codex 只能表达「high 或默认」，
  pi 只能表达「high 或 off」；要分级得先给 `ModelConfig` 加 `thinkingLevel`。
  native 的 `context_window` 要真消费，得让 `session_journal` 的开窗吃 token 预算（不在本轮范围）。

### A5. 内置工具集未统一 —— ✅ Aether 托管工具目录已统一（2026-11-05）
- `TurnRequest.tool_registry` 是工具定义和执行事实来源；四种执行方式（native / Pi / Pi Durable / Codex）都暴露共享定义，并把调用送回 registry 执行。
- Pi / Pi Durable 通过有 token 的 Jev bridge；Codex 通过 `DynamicToolSpec` 注册和 `DynamicToolCallRequest` 回调。所有调用复用 StopDecider、Jev 审核、工具预算、只读 gating、执行审计和结果注入策略。
- 回归：host-tool registry 执行与预算单测、Pi extension callback 测试、Pi Durable faux-model worker 测试、Codex 动态工具事件形状测试；`yarn check:targets` 通过。真实 Codex 动态工具调用仍需具备可用 Codex 模型权限时做在线 smoke。
- 范围：各底座原生自带工具不强制伪装成同一组；需要跨底座的 Aether 工具必须通过 registry 暴露，能力声明仍由 `BackendCapabilities` 决定。

---

## B. 结构性问题：重复写 + 竞争写

### B1. codex developer 通道：单写者 + 固定顺序（已修，2026-10-29）

原来有两个写者：
- `config.toml` 的 `developer_instructions`（`provider_config_toml()`）
- `thread/start` 的 `developerInstructions`（整体**替换**前者）

现在不再依赖“记得两边一起改”，而是把不变式写进代码：

- `codex::thread_developer_instructions(digest: Option<&str>)` 是 thread 级 developer
  载荷的**唯一**构造点，`start_thread()` **无条件**写 `developerInstructions`：
  - `None`（新开会话，没有可接力历史）→ 只有 `OPERATING_RULES`；
  - `Some(digest)`（中途切成 codex）→ `OPERATING_RULES` + `\n\n` + digest；
  - 空 digest 也回落到只有守则，永远不会产出“没有守则”的载荷。
  → `OPERATING_RULES` 没有能漏掉的分支：两条路径共用同一段代码。
- 每轮都变的 runtime facts / persona / skills **不进**这个函数，仍走
  `thread/inject_items`（`role: developer`），并且必须在 `turn/start` **之前**被接收；
  顺序是 `thread/start` → `thread/inject_items` → `turn/start`，`run_turn()` 里有
  “ORDER IS LOAD-BEARING” 注释说明为什么不能挪。
- `config.toml` 里那份守则**保留**，它服务另一条路径：`thread/resume` 成功时不发
  `developerInstructions`，此时 codex 自己的配置就是写者。于是每条路径都只有一个写者。

钉住它的测试：
- 单元 `backend::codex::tests::thread_developer_instructions_always_carry_the_operating_rules`
  —— 三种输入（`None` / 有 digest / 空 digest）都必须含守则，digest 只能出现在守则之后。
- 集成 `codex_backend_speaks_websocket_and_honours_policy_planes` 的
  “B1: one developer channel, written in a fixed order” 段 —— 对 fake app-server 的
  RPC 日志断言一条新会话的线上顺序**恰好**是
  `thread/start` → `thread/inject_items` → `turn/start`；并断言**没有 digest** 的
  `thread/start.developerInstructions` 仍含 `OPERATING_RULES`、不含 persona
  （persona 只允许出现在 inject_items 里），且 `turn/start` 的文本就是用户原话。

仍然存在的风险（刻意留下）：
- 顺序由**测试**钉住，运行期没有互斥：若将来并发地向同一 thread 发 inject + turn，
  codex 侧仍假设请求按发送顺序被接受。测试会红的是“代码把它写错”，不是“运行时乱序”。
- `OPERATING_RULES` 现在有**两份文本渲染**：`config.toml`（TOML 转义，只有单元测试校验
  转义正确）与 `thread/start`（运行时字符串）。内容同源（同一个常量），但若给守则加
  反斜杠/三引号，必须同步改 TOML 那一侧。
- `thread/inject_items` 失败的降级路径（拼回用户消息 + `warn!`）不变：用户会看到一条
  带机器文本的消息。它只在协议不兼容时出现，且优于静默丢事实；本轮没有改动它。

### B2. native 的 5 条原则硬编码 → ✅ 已闭环 2026-10-29
- `agent_loop` 的 `format!` 内联文本，与 `backend/mod:221` 的 `OPERATING_RULES` 内容重叠但不共享。
- 后果：改一处不影响另一处，文案漂移无人发现。
- **修法（已落地）**：拼装点搬到 `backend::native_system_prompt(cwd, facts, ctx_label, beta, persona,
  skills, personal)`，它以 `OPERATING_RULES` 开头，native 独有内容放在
  `NATIVE_ONLY_ADDENDUM` 常量里作为**独立块**追加。守则从此只有一个常量来源，
  codex 的 `thread/start.developerInstructions`（B1）与 native 的系统提示读的是同一段文本。
- 钉住它的测试：`backend::tests::native_system_prompt_is_built_from_the_shared_operating_rules`
  —— `OPERATING_RULES` 里那句特征句（"Answer the question that was asked, first."）必须
  **恰好出现一次**，且 prompt 结尾就是 addendum；改文案时漏接守则会红。

### A3. journal 交接摘要：三套预算、三套通道、三套触发条件 → ✅ 预算部分闭环 2026-10-29
- 原状态：`DEFAULT_DIGEST_BUDGET` 之外散着裸字面量（400 / 800 / 1200 一类），
  改一处不知道会影响哪一层。
- **修法（已落地）**：`DIGEST_TURNS` / `DIGEST_USER_CHARS` / `DIGEST_ANSWER_CHARS` /
  `DIGEST_OPENING_CHARS` 具名常量 + 每个都写清"大小换的是每请求 token 还是可回看轮数"；
  公开名 `DEFAULT_DIGEST_BUDGET` 保持可用。
- 钉住它的测试：`backend::tests::digest_respects_the_default_budget`
  （超长历史必须被裁到默认预算内，不是"大概"）。
- 仍未闭环的部分（通道/触发条件的三套）见下：那份是三底座各自的 spawn 时机差异，
  不是预算数字问题，留给 C2/D2 一起做。

### B3. journal 三个写者，一个 schema，无校验 → ✅ 已闭环 2026-10-29
- codex：`journal_turn_items()`（`codex:517`）
- pi：`journal_pi_assistant()`（`mod:504`）
- native：会话循环内另一条路径
- 无 schema 校验：写歪了只能靠 `replay()` 时才发现。
- **修法（已落地）**：三个写者最终都走 `append_entry` → `append_entry_as(writer, entry)`，
  校验就放在那里，而不是抄三份。`validate_entry` 的规则是从**读者**反推的
  （`entry_to_message` / `image_block_to_data_url` / `last_entry_id_tail` / `replay()` 里
  `unwrap_or(0)` 的用量读取 / daemon 的 `timestamp` 解析），不是自己发明一套 schema：
  错 `type`、缺 `role`、block 没有 `type`、assistant 没有文本、`timestamp` 不是字符串、
  image 块缺 `data` —— 一律在**写之前**拒绝，`error!` 里点名写者/会话/哪个字段，并返回
  真 `Err`（不把 `Result` 悄悄变 `Ok`）。
- 为什么必须拒写而不是修好再写：坏行是**永久**的，它会污染该会话之后每一次 replay。
- 老 journal 不受影响：读取路径没变，历史里的怪行照旧被跳过（有测试）。

### B4. 拼装方式靠隐式顺序
- `prompt_for_backend()` 是字符串顺序拼接 + `if kind != Codex` 分支。
- 每加一个注入面，要在三处分别想「这个底座要不要、放哪、谁覆盖谁」。
- 前科：skills 漏过一次，persona 漏过一次。

---

## C. 输出面：拿回来的东西

### C1. `TurnReport` 只带 text + aborted
- 定义：`mod:336`。
- 丢失：token 用量、工具调用次数、缓存命中率、模型实际 id、耗时。
- codex 的 `pump_turn` 内部统计了 `tool_calls`（仅用于预算判断），不外报。
- 影响：用量/成本面板对三个底座的口径不可比。
- **2026-10-29 实测新证据（比上面更刺眼）**：`turn_usage` 事件只在
  `agent_loop:596` 那条「路由到外部底座」的 `BackendRun::Completed` 分支里发；native 在
  `backend/mod:688` 是 `BackendRun::Unavailable`，它的轮次根本不进那条分支，**所以 native 从不发
  `turn_usage`** —— 而 native 是默认底座。用量并非没有：native 每步都写进 journal
  （`append_assistant_message(..., in_tok, out_tok, cache_read, ...)`，`agent_loop:842`），
  只是没往事件通道上抬。证据是 `scripts/smoke-images.sh` 的隔离探针：一轮带图对话收齐了
  `rpc_ready / message_start / message_update / message_end / turn_end / agent_settled`，
  唯独没有 `turn_usage`（codex 冒烟能收到，因为 codex 走的是外部分支）。
  → 修法：native 侧按步累加后在收尾处发同一形状的 `turn_usage`，与外部底座共用一处构造。
- **✅ 已闭环 2026-10-29**：`backend::turn_usage_event(kind, &TurnUsage)` 是唯一构造点，
  外部路由分支与 native 都只经过它。native 侧用 `NativeUsageGuard`（`agent_loop`）
  在 `Drop` 里发一次事件 —— 之所以不是"循环末尾 send 一下"，是因为 native 有十来个出口
  （取消、工具/时间预算、空转中止、评审失败、上游报错），末尾 send 会漏掉每一条。
  守卫让"一轮 native 恰好一条 `turn_usage`"成为类型的性质。终稿合成那次 completion 也算
  （它是真花钱、真进 journal 的）。
  钉住它的测试：`agent_loop::tests::native_usage_guard_emits_exactly_one_turn_usage_event`、
  `backend::tests::turn_usage_event_has_one_shape_for_every_backend`。

### C2. 进度/流事件词汇 → ✅ 主路径已归一（2026-11-05）
- Native、Pi、Pi Durable、Codex 的实时流都采用 `message_update` +
  `assistantMessageEvent`，工具生命周期采用 `tool_execution_*`；Pi adapter 不转发底座自己的
  turn 生命周期，避免重复结算。
- `App.tsx` 与 `IslandApp.tsx` 都调用 `lib/turn-progress.ts::reduceTurnProgress()`，进度状态
  与文案由同一个 reducer 推导。
- 仍有底座专属事件用于内部控制/审计，实时进度主路径不再为每个底座重复写 reducer。

---

## D. 生命周期面

### D1. `Backend` trait 只有 3 个方法
- `kind()` / `run_turn()` / `abort()`（`mod:353`）。
- 缺：`health()`、`shutdown()`、`capabilities()`。
- 后果：降级链只能靠 `Unavailable(String)` 一个自由文本猜原因；UI 无法声明式禁用不支持的输入（如图片）。
- **现状（2026-10-28 已闭环）**：`capabilities()` 有了生产消费方 —— 引擎侧唯一事实来源
  `BackendCapabilities::for_kind/table()`（trait impl 全部委托它）→ daemon `agent_backend_status.capabilities`
  （`agent_backend::status_for`）→ 前端 `lib/backend-capabilities.ts` → ①设置卡的能力 chip 与「当前生效底座不支持 X」提示
  ②composer 的图片闸门（`chat-surface.tsx::addImages` 与 `workspace-preview.tsx::addFiles` 共用
  `imageAttachmentGate`：底座不支持 → 一道闸；`models.json` 未声明 `input: image` 的模型 → 另一道闸，
  因为 D1b 之后图片真会作为 `image_url` 发给上游）。`health()` 仍缺。

### D1b. `images` 在 daemon 层被静默丢弃 → **已闭环（2026-10-29）**
- 原症状：前端 → 桌面壳会把图片塞进命令（原桌面壳 IPC 处理：
  `{"type":"prompt","message":msg,"images":images}`），但 daemon 的 `"prompt"` 分支只读 `message`，
  **全仓没有任何代码消费 `images`** —— 任何底座下附加的图片都到不了模型。
- 现状（链路已通）：
  - daemon 的新 `prompt_images` 模块：`parse_images()` 纯函数解析
    `{type:"image",data,mimeType}` / agent-SDK 的 `source:{media_type,data}` / `{dataBase64,mediaType}`
    三种形状，剥掉 `data:` 前缀并以其 mime 为准；跳过 document、非 `image/*`、空载荷、超大（>8MB）
    与超出 8 张的部分（丢弃单张而不是整轮，文字仍要送达）。8 条单测钉住容错规则。
  - `supervisor` 的 `"prompt"` 与 `"steer"` 都解析 `images` → `Engine::prompt_with_images`。
  - 引擎契约：`TurnRequest` 增加 `images: Vec<TurnImage>`（`prompt` 仍是文本通道，pi/codex 的
    适配器、digest、journal 一行都不用改）；`TurnImage::data_url()` 产出 `data:<mime>;base64,…`。
  - native 真实消费：`agent_loop` 用 `ChatMessage::user_with_image_urls()` 把图片展开成
    `image_url` part 排在文本之前（文本留在最后，`mark_cache_breakpoint` 才能挂在文本上）；
    纯文本轮次序列化与改动前逐字节一致（`protocol::tests` 钉住）。
  - pi/codex 不再沉默：`backend::run_turn_routed` 在**真正被服务的那一步**发现
    `has_images() && !capabilities().image_attachments` 就调 `report_dropped_images()` ——
    `warn!` + 事件 `{"type":"images_dropped","backend","count","capability","message"}`。
    （`Err` 分支也报：回合起来了但图片确实没发出去。）
- 仍然剩的半条（**新的 D1c**）：图片**没有进 journal**。`append_user_message` 只写 text 块，
  所以桌面重启后 replay 出来的是纯文本历史，模型和 UI 都看不到当时的图片。
  图片本身在会话里是有价值的（用户会回头问"我那张截图里第二行是什么"），要修得先给 journal
  加 blob/引用列（`session_journal` 正在重写，本轮没碰）。
- **✅ D1c 已闭环 2026-10-29**：`SessionJournal::append_user_message_with_images(text, &[TurnImage])`
  把图片写进同一条 entry 的 `content` 数组（`{type:"image", mimeType, data}` 块，图在前、文本在最后，
  与实时请求同序）；`entry_to_message` 反向重建 `image_url` part，所以 `replay()` **和**
  `load_history_messages()`（历史窗口那条路径）都保住了图片。纯文本轮次的 entry 形状一字未变
  （有测试对比两个入口）。有界且诚实：单图 2 MiB base64 / 单轮 4 张 / 单轮 4 MiB，超限的那张
  **整张丢弃 + 每条一个 `warn!`**，绝不截断（半个 base64 解码等于没有）。迁移是纯增量：
  老 journal 里没有 image 块，replay 与以前完全一致，不需要跑任何迁移。
  端到端证据（**重启**才是这个缺口的现场）：`scripts/smoke-images.sh` 现在会
  图轮 → 纯文本轮 → 杀掉 daemon → 用同一个 DB/socket 重启 → 再追问一次，
  然后断言**重启后**模型收到的请求体里 `image_url` 在、base64 逐字节相同、只回放一次、
  且 user 消息形状是 `['image_url','text']`。实测 `REPLAY SMOKE PASS`。
- 顺带发现（**D4**）：daemon 根本没有 `"follow_up"` 分支 —— `supervisor` 的兜底是
  `_ => Ok(true)`，所以 桌面壳 的 `follow_up_conversation`（原桌面壳 IPC 处理）
  每次都被"成功"应答却什么也不做。和 D1b 同族（`Ok(true)` 掩盖了没实现），
  但修它需要一个真正的排队语义（当前轮结束后再跑），不是透传级别的改动。

### D4. daemon 缺 `"follow_up"` 分支（假成功）→ **已闭环（2026-10-29）**

原症状：桌面壳 每发一次 `{"type":"follow_up","message":…,"images":…}`，daemon 的
`send_rpc` 没有对应分支，落到 `_ => Ok(json!(true))` —— **回包说成功，追问被丢了**。
这是 D1b 同族的"沉默失败"：一个 `true` 顶替了没实现的语义。

追踪一次 `follow_up` 的完整生命周期（现状）：

- **入队即解析**：`"follow_up"` 分支在**收到帧的那一刻**调
  `prompt_images::parse_images`，把 `QueuedTurn { message, images }` 存进队列。
  坏图片由既有解析器当场丢一次（单张），排队后跑的那一轮就是用户当时发的东西 ——
  客户端那时早已断开，回头再读帧是不可能的。
- **决策（纯函数）**：`follow_up_queue::plan_follow_up(running, pending)` 有三种结果：
  空闲且队列空 → `Start`（与 `"prompt"` 分支复用同一个 `start_turn`：会话取名 +
  `prompt_with_images`，所以两者不会漂移）；有正在跑的一轮 → `Queue { position }`；
  队列已满 → `QueueFull`。**队列非空时空闲也走排队**，避免后来者插队。
- **有界 FIFO**：`follow_up_queue::FollowUpQueue`，上限
  `MAX_PENDING_FOLLOW_UPS = 8`（每会话）。满时 RPC **报错**
  （`follow-up queue for session … is full (8 pending)…`），不静默丢弃、不假装成功。
- **诚实的回包**：`{"type":"follow_up","status":"started","images":N}` vs
  `{"type":"follow_up","status":"queued","position":N}`。`position` 取**队列实际分配**的
  那个（不是规划器的估算值，两者之间可能被并发帧插队）。
- **排空点 = `agent_settled`**（`supervisor::run_follow_up_drain_loop`）：
  `Supervisor::new()` 起一个后台任务订阅 `event_tx`，收到 `turn_end` / `agent_settled`
  就尝试排空该会话。选它的理由：`session_manager::prompt_with` 对**三个底座**都在
  同一个地方补发权威的 `turn_end`/`agent_settled`，且这两条是在**持有 active-session 槽位
  锁时发出、槽位在释放锁之前清除** —— 所以排空时读 `engine.is_running()` 会在锁上等，
  醒来必然看到已清空的槽位（不存在"settle 了但还 running"的竞态）。每次 settle 只起
  **一条**，下一条由下一轮 settle 带出，FIFO 顺序不需要额外排序逻辑。
- **排空失败不吞**：`follow_up_failed` 事件 + `warn!`（RPC 已经说过 "queued"，
  失败必须有第二处可见）；若排空时发现又有新的一轮在跑，把它 `push_front` 放回队首
  （丢帧才是这个队列要消灭的 bug）。
- **停止即清空**：`stop_session` / `shutdown_all` 会清掉队列并 `warn!` + 发
  `follow_up_dropped {count}` —— 用户按了停止就不该偷偷把排队轮跑完，但这些轮已经被
  应答成 "queued"，所以要说清死了几条。
- **未知命令不再彻底沉默**：兜底从 `_ =>` 改成 `other =>` + `warn!`（仍返回 `Ok` 保持兼容），
  下一个"接口有了、daemon 没接"的分支至少会出现在日志里。

单测（`follow_up_queue::tests`，不依赖 daemon/网络）：`idle_session_starts_the_follow_up_immediately`、
`running_turn_queues_and_drains_in_fifo_order`、`a_queued_turn_is_not_overtaken_by_an_idle_session`、
`full_queue_is_rejected_explicitly`、`requeued_turn_keeps_its_place_at_the_head`、
`queued_turn_keeps_images_parsed_at_enqueue_time`。

仍然剩下的（**新的 D4b**，本轮没碰，要改 apps/desktop）：

1. 桌面壳 侧 `follow_up_conversation`（原桌面壳 IPC 处理）把 daemon 的回包**丢掉**并硬编码
   `Ok(json!(true))`，所以 `status`/`position` 到不了前端。daemon 现在不再撒谎，
   但"队列里排第几"用户还看不见；满队列的显式错误**会**变成 桌面壳 的 `Err`（`client.request`
   一路 `?` 上来），这条已经能报给用户。
2. 排空只由 settle 事件驱动：若某个底座的回合在**发出 settle 之前**就死掉（进程崩溃、
   事件通道 `Lagged`），队列可能停到下一次 settle。已有兜底（`Lagged` 时全量 sweep），
   但没有周期心跳扫描 —— 加心跳只需在 `drain_all_pending_follow_ups` 外面套个 interval。
3. `abort` 与"排空刚取走一条"之间有一个极窄的窗口（取队首 → `prompt_with_images` 之间），
   理论上停止之后那条仍可能起飞。两次 `is_running` 复查把它压到一次 await 的长度，
   要彻底消除得给队列加 generation/epoch（本轮判断不值得）。
4. 排队中的追问**不在 journal 里**（和 D1c 同源）：桌面重启后队列消失，UI 若照着
   `status:"queued"` 显示了"排队中"，重启后需要自己收敛。

**D4b ✅ 已闭环 2026-10-29**（第 1 条）：
- `ipc_handlers::follow_up_conversation` 不再 `Ok(json!(true))`，改为把 daemon 回包原样返回
  （`status` / `position` / `images` 都到前端），满队列的错误仍经 `?` 变成真 `Err`。
- `web/lib/follow-up-queue.ts` 一个解析器认三种形状（`started` / `queued` / 老版裸 `true`
  → `unconfirmed`），UI 不会凭空编一个没有被告知的排队位；`queued` 时 composer 出
  `排队中 #N`（`QueuedFollowUpNotice`），并在 `agent_start` / `follow_up_failed` /
  `follow_up_dropped` / abort / 切换会话时自动收敛。
- 测试：`queued-follow-up-notice.test.ts`、`follow-up-queue.test.ts`，外加一条源码级守卫
  ——`Ok(json!(true))` 若回到那个分支就红。

**D4c = 第 4 条**（排队中的追问不落盘，重启即丢）单列成缺口，见下节。

### D4c. 排队的追问只在内存里：重启就丢，而 RPC 已经答过 "queued"（2026-10-29 新发现）

`follow_up` 在忙的时候进的是 `HashMap<String, FollowUpQueue>`（每会话上限 8），
没有任何持久化。所以一次 daemon 重启（部署、崩溃、`install-daemon.sh`）落在这个窗口里，
用户刚敲的追问就消失了 —— 而 RPC **已经**回过 `{"status":"queued","position":N}`。
这是 D4 修掉的同一种谎，只是下沉了一层：daemon 不再假装成功，但重启会静默吞掉一条
用户已经"发送"了的消息。

要做的（次序即语义）：
1. 入队即落盘（数据目录 sidecar，跟随 `AETHER_DIR`/`AETHER_DB_PATH` 隔离，别碰
   `~/.aether` 以外的实例）；
2. **交给引擎时**才删条目 —— 不能等轮次结束再删，否则半途崩溃会重跑一条引擎可能已经开始的轮次；
3. 启动时按原顺序 drain，真的把它跑起来，而不是只在日志里说一声"曾有 N 条"；
4. 文件损坏/版本不符不许拦住启动（`error!` + 隔离或丢弃，绝不 panic）；
5. 有界：文件不能无限长，图片载荷超出可持久化上限时**整条降级为纯文本并 `warn!`**，
   不许截断 base64（半个 base64 解码等于没有）。

**✅ 已闭环 2026-10-29**（daemon 的 `follow_up_store` 模块）：
- sidecar 是数据库旁边的 `follow-ups.json`，解析顺序与 daemon 其它状态一致
  （`AETHER_DB_PATH` 优先，否则 `AETHER_DIR`/`~/.aether`），所以隔离冒烟各写各的；
  入队即写（临时文件 + rename），只有启动时读。
- 删除时机在**交给引擎前一步**（`drain_follow_up` 里 `start_turn` 之前），理由是半途崩溃
  不能重跑一条引擎可能已经开始的轮次；起不来（没进引擎）的会**重新排回队首并写回磁盘**；
  `abort` 会把该会话的镜像整份丢掉 —— 用户按了停止就不该在重启后偷偷把它跑完。
- 启动时 `Supervisor::new` 拉起 `recover_parked_follow_ups()`：按入队顺序恢复、`warn!` 条数、
  然后**真的把轮次跑起来**。实测在真 daemon 上：seeded sidecar → 日志出现
  `Recovered 1 parked follow-up(s)`，交接时条目被删。
- 永不像个地雷：坏 JSON / 未知 `version` → `error!` + 改名成
  `follow-ups.json.corrupt-<uuid>`（改名失败则丢弃），daemon 照常启动。增长有界
  （64 条 / 8 MiB，超了淘汰最旧 + `warn!`），图片太大就那条降级成纯文本，base64 绝不截断。
- 测试：同目录重建 supervisor 后两条按序回来并真的开跑、交接后重启不重跑、坏文件不挡启动、
  两个数据目录互不可见、超大图片降级 —— 5 个单测。

**D4 residual #2（只由 settle 驱动）✅ 已闭环 2026-10-29**：
- `run_follow_up_sweep` 每 `FOLLOW_UP_SWEEP_INTERVAL`（30s）扫一遍：会话有排队、且没有在跑的
  轮次，就调**现成的** `drain_follow_up` —— 顺序、每会话只起一轮的复查、落盘交接都只有一处。
- 空闲无声：空队列只花一次锁 + 一次早退；真晚了才记一条。卡住的会话只报一次（5 分钟后
  `warn!` 带 pending 数、已等时长、上次错误），失败重排走 10 分钟退避，不会每 30s 刷屏。
- 干净收尾：任务由 `CancellationToken` 取消并在 `shutdown_all` 里 await（最多 5s），引擎先别走。
- `drain_follow_up` 改回 `DrainOutcome`：settle 驱动的调用者照旧每次失败都喊，sweep 故意不喊。

**D4 residual #3 ✅ 已闭环（2026-11-03）**：每会话的 `FollowUpControl` 用 admission mutex
串行化追问入队、取队首到 engine 受理的交接，以及 prompt/steer/continue 与 stop。drain 必须先拿锁
再取队首，generation 检查配合队列重查，避免停止已推进 generation 但尚未清空 sidecar 时，drain
捕获新 generation 并偷走旧票据。停止先拿锁时会清空内存和 sidecar；交接先拿锁时，停止等 engine
接收、清理票据并发出 started 事件后再中断。停止反馈把 sidecar 中已出队的票据也计入 dropped 数。
回归测试覆盖两种锁顺序、已排队 RPC 与 stop 同时等待，以及 model 是否实际启动。


### D5. 装 daemon 时实测到：**两个 daemon 同时活着，一个守着已死的 socket**（2026-10-29）

装这一轮新二进制之前，`ps` 里有两个 `aether-daemon`（一个是 app 在 1h21m 前
spawn 的 658，另一个是 40 分钟后由别的东西带显式 `AETHER_SOCKET_PATH` 起的 9391），
**两个都在自己的 fd 表里持有 `~/.aether/aether.sock`**，而 `health` 只回答 9391。
`kill 658` 之后它连着的 `pi --mode rpc` 子进程也随之消失 —— 说明它当时还攥着一个
base 进程和一份 state。

观察到的行为（不是推断的部分）：新进程能绑上同一个 path，老进程不报错也不退出，
于是**谁在服务取决于谁最后 bind**，而老进程继续拿着旧代码、旧 DB 连接、旧子进程
跑一个没人连得上的端点。

> **机制更正（2026-10-29 复核）**：上面那句"新进程 bind 前 unlink 了旧 socket 文件"是**错的**，
> 别照着它改代码。transport 的 `local_security` 用例 `active_socket_refuses_second_bind`
> 证明 transport **拒绝**替换一个仍有 listener 的 socket（`AddrInUse`），只有"文件在、没人听"
> 的 stale 情况才会换掉（`stale_socket_is_replaced_and_socket_is0600`）。所以这不是抢 socket：
> 9391 能绑上、能答 health，说明 658 当时**已经不在听**那个 path 了（它的 fd 指向一个已被解绑的
> inode）。真正的成因是**app 侧起了第二个 daemon**，而当时没有任何一层会为此发声 ——
> 和 B2/D4 同族：失败不发声。

**✅ 已闭环（D5，两半都落地）**：
1. daemon 自己拒绝第二次启动：`single_instance::InstanceLock` 在**打开数据库之前、bind 之前**
   取一把 `flock`（fd 级，进程死了内核自动放，没有 stale-lock 清理逻辑可以写错；锁文件**永不
   unlink**，否则下一个进程会在同一个路径造出新 inode 各锁各的）。锁键是**数据库路径**，
   所以搬走 DB 的隔离实例（`env -i` 冒烟、LAN 自测的 DB 副本）照样能开。
   实测：拿装好的二进制、同一个 `~/.aether`、只换一个 socket 路径再起一次 →
   ```
   ERROR another aether-daemon (pid 44991) already holds /Users/huaan/.aether/daemon.lock
         — refusing to run as a second instance on this data directory
   DUPLICATE_EXIT=1
   ```
2. `scripts/install-daemon.sh` 不再只停"回答 health 的那个"：它扫一遍进程表里剩下的
   `aether-daemon`，用 fd 表判断归属（`ps -E` 在 Darwin 上根本不打印环境变量，所以"读不到环境"
   绝不能被当成"是我的"），只清同一个数据目录的那些，隔离实例不碰。
3. 测试：`tests/single_instance_test` 三个 —— 第二个实例带着持有者 pid 退出、不同数据目录
   两个都能服务、`kill -9` 之后锁不残留。

为什么算缺口：这和 B2/D4 是同一类 —— **失败不发声**。用户看到的是"app 好像有点慢/状态
不对"，日志里什么都没有。


- codex：app-server 常驻 + 断线重连
- pi：`sessions` 缓存复用 or 重新 spawn（`pi:80`）
- native：进程内
- 后果：内存/启动延迟/僵尸进程三种行为，无统一回收语义。

---

## E. 风险面

### E1. 预算语义同名字不同义
- native：`TurnGuard` 三层软着陆（160 次 + soft/firm/hard）
- 外部底座：`pump_turn` 裸计数，超限即断
- `budget_for_prompt()` 给外部 6 次/120s 的小硬顶。
- 这是**有意设计**（防外部模型代码考古），但实现散在两个 if 里，不是抽象出来的策略。

---

## 复核（2026-10-28 18:2x，逐条对代码实况）

> 本清单是 **17:36 的快照**，而 `backend` 的 mod / pi / codex 模块在 **18:03** 又被改过一轮。
> 结果是：**行号整体偏移 48–76 行**（继续照抄会点名到错的地方），且有 4 条「待办」在
> 那轮已经修掉了。下面按「已失效 / 证据错 / 仍然成立 / 清单漏了」四类重排。

### 已经失效（清单说待办，代码已修）

| 清单条目 | 实况 | 证据（当前行号） |
|---|---|---|
| **B2** native 5 条原则硬编码（P1 首推） | **已修**：native 的 system prompt 直接引用 `OPERATING_RULES` | `agent_loop:448-454`（`format!` 里 `OPERATING_RULES,`） |
| **C1** `TurnReport` 只有 text + aborted（P2） | **已修**：新增 `TurnUsage`，并已在运行链路里消费 | `mod:384-400`、`agent_loop:568-574`（input/output/cacheRead/cacheWrite/toolCalls/durationMs/model） |
| **D1** 缺 `capabilities()` | **已修（全）**：trait 默认方法 + `BackendCapabilities{image_attachments, inject_channel, native_resume, budget_enforced}`，且已有生产消费方（daemon → UI） | `mod` `BackendCapabilities::for_kind/table`、`agent_backend::status_for`、`lib/backend-capabilities.ts` |
| **A3** 「三套预算、散落两处魔法数字」 | **预算已统一**：`TurnPolicy.digest_budget_chars`（默认 `DEFAULT_DIGEST_BUDGET = 8000`），两个底座共用 | `mod:159/172/232`、`pi:173`、`codex:296` |

**D1 的残留已解决**（2026-10-28）：上一轮 `capabilities()` 只有单测在调，现在接线到
`agent_backend_status.capabilities` → 设置卡 chip + 「当前生效底座不支持 X」+ composer 图片闸门。
过程中还发现清单没提的 **D1b**：`images` 在 daemon 层被静默丢弃（已闭环，见上；剩下的 D1c 是图片没进 journal）。

### 证据本身是错的（别照着改）

- **`CODEX_DIGEST_BUDGET` / `PI_DIGEST_BUDGET` 这两个常量不存在**（A3）。全文搜 `DIGEST`
  只有 `DEFAULT_DIGEST_BUDGET` 和 `session_journal` 里那套 `DIGEST_*`。
- **`codex:1128` 不是「测试硬编码」**（A4）：那一片是 `config.toml` 写入 + 权限 0600。
  codex 真正无视 spec 元数据是对的，但**证据应引 `codex:1191-1193`**（`context_window: 1_000_000` /
  `max_tokens: 8192` / `reasoning: true`，测试 fixture）。
- **A4 的 pi 半边也过期了**：现在 `pi:378-379` 同时发 `contextWindow` 和 `maxTokens`，
  不是「只用 max_tokens（pi:377）」。
- **E1 的数字只对一半**：`6 次 / 120s` 现在是**查询类问题专属**
  （`turn_guard:37-39`），其余走 `60 次 / 480s`（`turn_guard:33-35`）。语义分档本身
  是对的，但「外部底座 = 小硬顶」这句话会把维护者带偏。

### 仍然成立（原样保留）

- **B1** developer 通道两个写者（`config.toml` 的 `developer_instructions` vs `thread/start`
  的 `developerInstructions` 整体替换）—— 现状靠「覆盖时带 `OPERATING_RULES + digest`、
  persona 走 `inject_items`」缓解，顺序无保证。
- **B3** journal 三个写者、无 schema 校验：`codex:588 journal_turn_items`、
  `mod:618 journal_pi_assistant`（+ `pi:589`）、native `agent_loop:392` 起。
- **C2** 事件词汇表未归一：codex 发 `message_update` / `tool_execution_start`
  （`codex:445-478/561/645`），pi 一套自己的。
- **D2** pi 会话常驻语义：`pi:74-92` 缓存复用 / 失效重 spawn。
- **A5** 内置工具集不在抽象内（`TurnPolicy.mcp_servers` 只统一 MCP 一层）。
- **A4（codex 半边）**：codex 整轮不消费 `context_window/max_tokens/reasoning`。

### 清单漏掉的（本轮新增，建议并入）

1. **`prompt_for_backend()` 已成 pi 专用**：codex 上一轮改走 `inject_items`，
   所以 `mod:338` 的 `if kind != BackendKind::Codex` 现在**恒真**（仅有 pi 调用方，
   `pi:404`）。已加注释把它定位成「防未来 codex 调用方」的契约，但它确实是死分支。
2. **codex overlay 的降级路径**：`thread/inject_items` 失败时会把 overlay 拼回用户消息并
   `warn!` —— 这是「用户消息被污染」唯一残留的触发条件（协议变更 / 老版本 codex）。
   清单要求「用户消息干净」，却没记这条例外，排期时会误判成本。
3. **`inject_items` 与 `turn/start` 的耦合**：两者必须紧邻、一起落盘。若 inject 成功但
   `turn/start` 失败，items 留在内存里，下一轮会**重复注入**同一份 overlay（内容幂等性弱）。
   这条属于 B 类「结构性问题」，清单没收录。
4. **`sessions.json` 不存在是正常的**：session ↔ thread 绑定只有
   `~/.aether/backends/codex/threads.json`（`codex::bindings_path`）。曾按「文件缺失」排查过一轮。

### 复核时的验证

引擎侧单测 → **115 passed / 0 failed**（比上一轮 112 多 3 个，
即 A2 新增的 overlay / capabilities / usage 用例），说明 18:03 那轮改动没有破坏既有行为。

### 追补：C1 的 codex 半边当时是**空的**（19:40 已修）

上面把 C1 记为「已修」只对了一半。`TurnReport.usage` 字段确实有了，但 codex 侧填不进去：

- `pump_turn` 只在 `turn/completed` 上调 `usage.absorb(turn)`，而 **v2 的 `Turn` 结构体根本没有
  `usage` 字段**（`app-server-protocol/src/protocol/v2/thread_data:386`）；
- codex 的真实用量走**独立通知** `thread/tokenUsage/updated`
  （`thread:1940`，camelCase：`tokenUsage.last.{inputTokens,cachedInputTokens,cacheWriteInputTokens,outputTokens}`）；
- 而 `usage_counts()` 只认 pi 的 `input`/`cacheRead` 键 → 两条路都不通，**codex 每轮恒定 0 token**，
  且 `journal_turn_items` 还把 `0,0,0,0` 硬写进 journal，用量面板/成本统计对 codex 完全失效。

修法与证据：

| 改动 | 位置 |
|---|---|
| `TurnUsage::absorb_codex_token_usage()`（读 `tokenUsage.last`，`total` 仅兜底；camel/snake 双键） | `mod:430-451` |
| `pump_turn` 处理 `thread/tokenUsage/updated` | `codex:421-424` |
| journal 不再写死 0：turn 级用量挂在**收尾那条** assistant 消息上（多 `agentMessage` 不重复计费） | `codex:598-657` |
| 单测：`last` 优先于 `total`、未知形状不 panic | `mod:1065` |

验证：fake peer 测试断言 `(1200, 30, 200)` 且 journal 落地 `input = 1000`（1200 − 200 cached）；
**真 codex** 跑出 `input_tokens: 11482 / output: 552 / cache_read: 11044`（修前为 0）。

### 结论修正

「C1 已修」应读作「接口已修、codex 未接线」，现已接线。这条也说明本清单的价值：
**只对静态字段打勾会漏掉「字段有了但永远是 0」这种沉默失败**。

## 建议排期（按风险/收益）

> 复核后本表**部分失效**：B2 / C1（报告字段）/ A3（预算）/ D1（capabilities 接口 + 生产消费方）/
> D1b（images 透传到模型）/ B1（单写者 + 顺序测试）/ D4（`follow_up` 真语义）已完成，见上文各节。
> 按当前实况，收益最高的是 **D1c 图片进 journal**，其次是 **C1 的 native 半边**（native 从不发
> `turn_usage`，用量面板在默认底座上是瞎的 —— 这是实测出来的，不是推测），然后再 C2 / D2。

| 优先级 | 缺口 | 理由 | 改动面 |
|---|---|---|---|
| ~~P0~~ | ~~B1 codex developer 通道合并~~ | 已修：唯一构造点 `thread_developer_instructions()`，`OPERATING_RULES` 无条件；顺序由集成测试钉住 | — |
| ~~P1~~ | ~~A2 个人上下文进 TurnPolicy~~ | ✅ 2026-10-28 完成 | `mod` + `agent_loop` |
| ~~P1~~ | ~~B2 native 原则与 OPERATING_RULES 同源~~ | ✅ 2026-10-29 完成：`backend::native_system_prompt` 以 `OPERATING_RULES` 开头，native 独有内容独立成块 | `agent_loop` + `backend/mod` |
| ~~P2~~ | ~~C1 TurnReport 扩用量字段~~ | ✅ 2026-10-29 完成：`turn_usage_event()` 唯一构造；native 用 `NativeUsageGuard` 在 `Drop` 里发一次（覆盖十来个出口） | `agent_loop` + `backend/mod` |
| ~~P2~~ | ~~D5 重复 daemon 静默抢 socket~~ | ✅ 2026-10-29 完成：`single_instance` flock（键=DB 路径）+ install 脚本扫残留；实测第二个进程 `DUPLICATE_EXIT=1`。**机制推测已更正**：不是抢 socket | `main` + `single_instance` + `install-daemon.sh` |
| ~~P2~~ | ~~A3 digest 预算收敛~~ | ✅ 2026-10-29 完成（预算部分）：`DIGEST_*` 具名常量；通道/触发条件三套留给 C2/D2 | `backend/mod` |
| ~~P3~~ | ~~C2 实时进度/流事件归一~~ | ✅ 2026-11-05 复核：Pi/Pi Durable/Codex 与 Native 使用同形进度事件；主窗口/灵动岛共用 reducer | `backend/pi`、`backend/pi_durable`、`backend/codex_embed`、`lib/turn-progress.ts` |
| ~~P1~~ | ~~D1b `images` 透传（daemon 丢弃 images）~~ | ✅ 2026-10-29 完成：daemon 解析 + native 真有图片 part + pi/codex 显式上报丢弃 | `prompt_images` + `TurnRequest` + `agent_loop` |
| ~~P1~~ | ~~D1c 图片进 journal（replay 后图片丢失）~~ | ✅ 2026-10-29 完成：entry 存 image 块，`replay()`/`load_history_messages()` 都重建；`smoke:images` 加了「杀 daemon → 重启 → 追问」的回放断言 | `session_journal` + `agent_loop` |
| ~~P2~~ | ~~D4 daemon 缺 `follow_up` 分支（`_ => Ok(true)` 假成功）~~ | ✅ 2026-10-29 完成：空闲→立即起、忙→有界 FIFO(8) 排空于 `agent_settled`、回包 `started`/`queued(position)`、满队列显式报错 | `supervisor` + `follow_up_queue` |
| ~~P1~~ | ~~D4b 桌面壳 丢掉 `follow_up` 回包（`Ok(json!(true))`）~~ | ✅ 2026-10-29 完成：回包透传 + composer 出「排队中 #N」 | 原桌面壳 IPC 处理 + `apps/desktop/web/**` |
| ~~P1~~ | ~~D4c 排队的追问不落盘（重启即丢，而 RPC 已答过 queued）~~ | ✅ 2026-10-29 完成：`follow_up_store` sidecar（入队即写、交接即删、启动恢复并真跑、坏文件隔离、有界） | `follow_up_store` + `supervisor` |
| **P3** | D2 生命周期 | 架构级，需设计 | 新建 trait 方法 |
| ~~P4~~ | ~~A4 模型能力元数据三底座不一致~~ | ✅ 2026-10-29 完成：`max_tokens`/reasoning 真的进请求、`context_window` 参与压缩决策、做不到的字段显式告警 | `backend` 的 pi / codex / mod 模块 |
| ~~P2~~ | ~~B3 journal 三个写者无校验~~ | ✅ 2026-10-29 完成：`append_entry_as` 一处校验，规则从读者反推，坏行拒写而不是写进去 | `session_journal` |
| ~~P2~~ | ~~D4 residual #2 队列只由 settle 驱动~~ | ✅ 2026-10-29 完成：30s sweep 走同一条 drain，卡住只报一次、5s 内可停 | `supervisor` |
| **P4** | A5/E1 内置工具集与预算语义统一 | 依赖上层设计 | 大 |

## 验证纪律（针对本类缺口）

B1 这类「分支覆盖盲区」必须用**故障注入式测试**钉住：
构造"续接已有会话"的路径（存在 digest），断言 `developerInstructions` 同时包含
OPERATING_RULES 与 persona —— 而不是只测"新开会话"那条常见路径。

> **已落地（2026-10-28 20:00）**：`tests/codex_backend_ws_test` 末尾的 "B1 blind spot" 段
> 复制一份已有历史的 journal（含真实 user 轮 + assistant 轮）到新 session id，制造出
> 「用户中途切到 codex」这一唯一会走 `thread/start` 的路径，然后断言 fake peer 记下的
> `developerInstructions` 里 **同时** 有 OPERATING_RULES 与 digest（且 digest 带着上一条用户指令）。
> 注意：只复制 journal 不够——只有 assistant 消息时 `build_digest` 刻意返回 `None`，
> 测试必须像 daemon 那样先落一条 user 指令，否则这条路径根本没被覆盖。

### 三层验证，缺一层就会漏（codex 用量 = 0 就是这么漏的）

| 层 | 入口 | 能发现什么 |
|---|---|---|
| 单元 | 引擎侧单测 | 解析逻辑错（键名、`last`/`total` 选择） |
| 引擎集成 | `codex_backend_ws_test`（fake peer）/ `codex_real_handoff_test`（真 codex 子进程 + 真网关） | 协议接线错、事件漏监听 |
| **产品冒烟** | `scripts/smoke-codex-daemon.sh`（真 daemon 二进制 → IPC → codex → journal） | daemon 层没接、事件没转发、journal 写死值 |

第三层是最容易被跳过、也最容易长期骗过前两层的一层。冒烟脚本验收的是**非零真值**：
`turn_usage.inputTokens > 0`，且 journal 的 `input` 必须等于「事件 input − cacheRead」
（否则缓存命中率会被算成 >100%），另外还钉住「journal 里的 user 消息只有用户原话」。
provider 侧缓存是否命中**不作门槛**（可能整轮 miss），只打印 `CACHE_HIT` / `CACHE_COLD`。
