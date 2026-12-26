# AetherOS Agent OS 可行性方案 (Feasibility Plan)

> 输入：用户明确要求「打造一个个人 Agent 助理，并规划 Agent OS 的可行性」，并指出当前改造"还是原来的方向"。
> 关系：本文件是 `AETHER_PERSONAL_AGENT_OS_SPEC_v1.1.md`（架构规范）的**落地可行性 + 路线图**补充，不重复其分层定义。

---

## 0. 目标重述（把话说准）

| 项 | 是什么 | 不是什么 |
|---|---|---|
| 个人 Agent 助理 | 懂我、长记忆、**主动办事**、有自律边界的常驻代理 | 更聪明的聊天机器人 |
| Agent OS | 以**世界状态 / 任务 / 事件流**为主屏的操作系统式外壳，Chat 只是其中一种"下达指令的仪器" | 把 Chat 界面换皮 |

**验收判据（一句话）**：打开应用，第一眼看到的应该是「Agent 现在知道什么、在做什么、为什么、接下来要做什么」，而**不是**一段对话记录和一个输入框。

---

## 1. 差距诊断：为什么"改了但没完全改"

以实际截图（2026-10-11 21:09 版）为证据：

| 观察到的界面事实 | 它属于哪个范式 | 判定 |
|---|---|---|
| 主视口 = 消息气泡流（用户气泡右对齐 + 助手卡片 + 「展开完整回答」） | Chat | ❌ 主导了整个屏幕 |
| 底部常驻大输入框「有什么可以帮你的吗？」 | Chat | ❌ 暗示"这里是聊天窗口" |
| 左栏 = 「项目工程(5) / 最近会话」列表 | IDE / Chat | ❌ 不是 OS 的"应用/任务"组织方式 |
| 顶部 Agent 形象卡（orb + 状态 + 最近活动 + 冒泡） | Agent OS | ✅ 但只占 ~8% 面积，**不参与交互** |

**结论**：我做的是「在 Chat 上贴了一张 Agent 卡片」，而不是「把 Chat 降级为 Agent OS 的一个面板」。主屏的**信息主权**仍在对话历史上，所以观感依旧是"原来的方向"。

---

## 2. 技术可行性（后端）—— 已具备 vs 缺口

### 2.1 已经具备（可复用，无需重写）

| 能力 | 落点 | 状态 |
|---|---|---|
| 常驻守护进程（关窗也在跑、崩溃自拉起） | 原生 daemon + `daemon_client::spawn_supervisor` | ✅ |
| 事件总线 + 生产者（文件/Git/心跳/会话闲置） | `event_bus` / `event_producers` | ✅ |
| 主动决策（去抖 → 熔断门禁 → 决策矩阵 → 落库/广播） | `proactive_loop` / `decision` | ✅ |
| 行动卡片（稳定 ID、可 dismiss、可一键执行） | `action_cards` 表 + `list/dismiss_action_card` | ✅ |
| 统一执行网关（权限 + 预算预扣 + 超时 + 熔断） | `gateway` + `Dispatcher` 注入 | ✅ |
| 熔断器 / 分层预算 / 十大不变量看门狗 | `aether-safety` | ✅ |
| 7 维记忆 + 半衰期衰减 + 1500 token 切片 | `aether-memory` | ✅ |
| 长程目标状态机（7 态、进度、跨会话） | `aether-state::goal` | ✅ |
| 调度器（定时任务 → 运行记录 PID/exit/结果） | `aether-scheduler` + `snapshot.runs` | ✅ |
| 多 agent 实例 + 局域网遥控 + 云同步 | `supervisor` / `lan` / `cloud_sync` | ✅ |

**判定：Agent OS 的"内核"已经存在，缺口几乎全在"外壳（Shell）"和"状态收敛"。**

### 2.2 缺口（Agent OS 必需但目前没有）

| 缺口 | 说明 | 难度 |
|---|---|---|
| **统一状态树（单一真源）** | `useAgentOS()` 的 Now/Activity 数据现由共享外部 store 持有并去重 daemon 刷新；daemon `instances/tasks/runs/health`、按工作区缓存的 Git 状态，以及 App 从既有会话事件流发布的当前会话/工具状态均在同一 store。App 仍拥有 IPC 订阅和会话控制；Now 按选中的会话 ID 消费实时投影 | 中 |
| **世界状态视图** | Now 已呈现活跃目标/行动建议、当前工作区观察事实，以及各工作区最近两次传感器观测的字段级变化；workspace sensor 只把 daemon 实时标记为运行/派发中的会话计为活跃，并以可撤销、带来源的 World Relation 记录工作区到活动会话的关联，Now 以脱敏关系计数呈现该语义边。更广泛的跨项目语义知识脉络与因果解释仍缺 | 中 |
| **任务板（Task Board）** | 已有目标关联、阶段 DAG、运行与步骤历史、PID/资源用量、暂停/取消/失败重跑/中断恢复；完整生命周期仍需实机验收 | 中 |
| **能力/权限模型（per-agent capability）** | `coding` / `review` Profile 已映射到稳定安全主体 ID，Mandate、Grant、审计及安全页展示按主体区分；名称沿用持久化 Worker Profile 配置 | 中 |
| **资源配额可视化** | Task Run 的 Token、工具调用、时长、累计 CPU 时间和 512 MiB worker 进程树内存峰值现已持久化并呈现；交互与自主 Pi worker 共用最多 3 个并发槽位，安全页显示最多 1.5 GiB 的 RSS 预留上限。daemon 自身 RSS 与 OS 原生 CPU 使用率限流仍未实现 | 中 |
| **统一可观测性** | 全局 Activity 现合并 runtime outbox、Task Run trace、交互 Pi 生命周期 trace 与安全 Action Ledger 状态审计；仍需补充完整决策链关联和跨平台实机验收 | 中 |
| **扩展运行时** | 扩展管理页与隔离 Pi 扩展宿主已接入；安装/启停/权限等完整生命周期及跨平台实机验证仍需按验收清单复核 | 高 |

---

## 3. 产品可行性（交互范式）

### 3.1 Agent OS 主屏应当是什么

```
┌──────────────────────────────────────────────────────────────────────────┐
│  ⬤ AetherOS   ● 在线 24/7        ⌘K 搜索        🔔 3      [Jane]            │  ← 系统顶栏
├──────────┬───────────────────────────────────────────────────────────────┤
│ ◉ Now    │  NOW · 世界状态                                                │
│ ▤ Tasks  │  ┌─────────────────────────────────────────────────────────┐  │
│ ≡ Activity│  │ 我知道：aetheros 有 73 个文件未提交                  │  │
│ ◈ Memory │  │ 我在做：审查未提交变更（Run #4821 · 运行中 12s）        │  │
│ ▣ Projects│ │ 我建议：先审查 3 个高风险文件再提交                     │  │
│ ⌘ Chat   │  │                          [执行] [忽略] [看详情]        │  │
├──────────┤  └─────────────────────────────────────────────────────────┘  │
│ 后台进程  │  ▤ 任务板（目标 → 任务 → 运行）                                │
│ ● 3 运行  │  ┌───────────────┬──────────┬────────┬────────────────────┐  │
│ ◐ 1 待确认│  │ AetherOS 架构改造│ 72%      │ 运行中 │ ⏸ 中止  ↻ 重跑     │  │
│ ○ 0 受阻  │  │ macosvir 重构  │ 41%      │ 待确认 │ ✓ 批准             │  │
├──────────┤  └───────────────┴──────────┴────────┴────────────────────┘  │
│ 事件流    │  ≡ 事件流（真实数据，非演示）                                  │
│ 21:09 ⚡  │  21:09 感知 · 检测到 73 个文件未提交 → 决策 SUGGEST           │
│ 21:06 ✓   │  21:06 行动 · 运行 engine测试 → 148 通过                      │
└──────────┴───────────────────────────────────────────────────────────────┘
```

**关键差异**：Chat 从"主屏"变成左栏的一个应用（`⌘ Chat`），点开是**浮层/抽屉**（或右栏），不再是主视口的默认内容。

### 3.2 为什么这个范式可行

1. **数据都已有**：上图的每一行都能由现有 IPC 组装（`snapshot.runs` / `list_action_cards` / `listPersonalGoals` / `gitStatus` / 事件订阅）。
2. **后端不用动**：属于纯前端信息架构重构 + 一个状态树收敛层。
3. **可增量落地**：P0 只改主屏与左栏，不动 Chat 组件本身（保留为面板）。

---

## 4. 架构提案：Agent OS Shell

```text
Layer 5  Shell（OS 外壳）
         顶栏(状态/搜索/通知/账号) · 左 Rail(应用) · 主视口 · 右 Inspector · 指令浮层(⌘K/Chat)
Layer 4  Surfaces（应用）
         Now(世界状态) · Tasks(任务板) · Activity(事件流) · Memory · Projects · Chat(降级)
Layer 3  OS State Tree（单一真源）
         useAgentOS() ← 订阅 daemon 事件 + 合并 snapshot/goals/runs/cards，输出一棵树
Layer 2  能力层：现有 daemon IPC（subscribe_events / list_* / execute_through_gateway / …）
Layer 1  Execution Core（aether-engine / aether-tools）—— 冻结，零修改
```

**铁律不变**：Layer 1 继续冻结；个人智能层对底层的调用仍只走 Execution Gateway。

---

## 5. 分阶段路线图

### P0 · 主屏范式切换（1 周）
- 新增 `NowSurface`（世界状态）：我知道 / 我在做 / 我建议 三段式 + 行动按钮。
- `Chat` 降级：默认不占主视口，改为右栏或 `⌘K` 浮层（保留全部现有能力）。
- 左 Rail 从「项目/会话」改为 OS 应用：`Now / Tasks / Activity / Memory / Projects / Chat`；项目与会话下沉到 Projects 应用内。
- 引入 `useAgentOS()` 状态树，先把 `snapshot/goals/runs/cards` 收敛，消除各面板自行拼装。
- **验收**：冷启动第一屏是 Now，不是对话记录。

### P1 · 任务板与事件流（2 周）
- `TasksSurface`：目标 → 任务 → 运行（PID/时长/结果），支持 暂停 / 中止 / 重跑 / 批准。
- `ActivitySurface` 换真实数据：**删除 `DEFAULT_CAUSAL_EVENTS` 演示常量**，改为订阅事件总线 + `runs`。
- 运行详情：stdout/stderr 与运行事件时间线统一入口。

### P2 · 能力与资源治理（2–3 周）
- per-agent capability 模型（授予/撤销/审计），落到不变量 2。
- per-task 累计 CPU 时间配额可视化（超限可解释）；Token、工具调用、时长、worker 进程树峰值 RSS/512 MiB 限额已实现。交互与自主 Pi worker 共用 3 个槽位并预留最多 1.5 GiB worker RSS。daemon 自身内存上限和 OS 原生 CPU 使用率限流仍需平台级机制。
- 扩展运行时生命周期与跨平台验收（扩展页和隔离 Pi 宿主已实现；仍需逐项核对安装、启停、权限、崩溃恢复和打包环境行为）。

### P3 · 编排与终端（探索）
- 多 agent 编排（swarm）可视化。
- 手机 / LAN 作为 Agent OS 的"远程终端"（已有 LAN 基础）。

---

## 6. 风险与边界

| 风险 | 缓解 |
|---|---|
| OS 化是产品级重构，易半途 | P0 只碰外壳与状态树，不动 Execution Core，可随时回退 |
| 自主执行失控 | 已有熔断 + 预算 + 十大不变量；P2 补 capability 模型 |
| 常驻 LLM 成本 | 已有事件去抖 + 1500 token 切片 + 分层预算 |
| 信息过载 | Now 只放"我知道/我在做/我建议"三段，其余进 Tasks/Activity |

---

## 7. 待拍板决策点

1. **Chat 的归宿**：右栏常驻 / `⌘K` 浮层 / 保留一个 Chat 应用页？（推荐：右栏可折叠 + ⌘K 浮层）
2. **P0 范围**：是否接受"第一屏换成 Now、Chat 退居次位"这一次性切换？
3. **左栏语义**：应用（Now/Tasks/…）与项目/会话如何并存？（推荐：应用为主，Projects 内再分项目/会话）
4. **执行权限默认值**：Now 上的「执行」按钮默认走网关只读，还是允许写入？
---

## 8. P0 落地状态（2026-10-11 实施）

**已实施**（主屏范式切换，后端零改动）：

| 交付 | 落点 | 状态 |
|---|---|---|
| Layer 3 状态树 `useAgentOS()` | `apps/desktop/web/lib/agent-os.ts`（新） | ✅ |
| 事件流合并 `buildAgentActivity()`（单一真源） | 同上 | ✅ |
| Agent OS 主屏 `NowSurface`（我知道 / 我在做 / 我建议 / 最近活动 + 指令条） | `components/surfaces/now/now-surface.tsx`（新） | ✅ |
| `view === "today"` → Now（冷启动首屏即世界状态） | `App.tsx` | ✅ |
| Chat 降级：打开会话/项目/新建会话一律进 `chat` 面板 | `App.tsx`（4 处 `setView`） | ✅ |
| 左栏语义拆分：`今日`（Now）/ `对话`（Chat） | `workspace-preview.tsx` | ✅ |
| 首屏不渲染 Context Inspector，主屏全宽 | `workspace-preview.tsx` | ✅ |
| **修掉 `{goals}` / `{memories}` 被当裸数组解析的缺陷** | `goals-surface.tsx` / `today-os-dashboard.tsx` / `workspace-preview.tsx` | ✅ |
| **修掉行动卡片刷屏**（去重身份改为「情境」而非含数字的整个 payload） | `proactive_loop::card_identity` | ✅ |
| **修掉「忽略等于没点」**（upsert 不再覆盖 status，被 dismiss 的卡片不复活） | `storage::upsert_action_card` | ✅ |
| **冷启动第一屏恒为 Now**（hash 路径也不恢复 `chat`） | `lib/view-route.ts::initialView` | ✅ |
| **执行后归档卡片**（避免同一条建议反复催）+ 落地页滚动归零 | `lib/agent-os.ts` / `now-surface.tsx` | ✅ |
| **修掉分支名被解析成 `No`**（无提交仓库的 `No commits yet on X`） | `git_ops::parse_branch_line` | ✅ |

**仍待拍板（第 7 节的 4 个决策点）**：
1. Chat 归宿：当前实现为「左栏 `对话` 一级入口 + Now 底部指令条」，**尚未**做 `⌘K` 浮层 / 右栏可折叠。
2. P0 范围：本次已执行「第一屏换成 Now、Chat 退居次位」。
3. 左栏语义：应用为主（今日/对话/目标/项目/记忆/活动/智能体），项目与会话下沉到侧栏滚动区。
4. Now 上「一键执行」当前走 `executeThroughGateway(..., isReadOnly: true)`（只读），写入需显式升级。

**P1 待办（已确认的缺口）**：
- （历史状态，2026-10-11）`ActivitySurface` 的演示数据、任务板和 `TodayOsDashboard` 死代码需要重新核对；见文末 2026-11-21 当前审计。

## 9. 当前实现审计（2026-11-21）

- `useAgentOS()` 现基于模块级 `useSyncExternalStore` 快照；Now、Activity 等多个消费者订阅同一目标/记忆/行动卡片/事件/跨项目观察数据，daemon 刷新合并去重，工作区 World Model 与 Git 状态均按路径缓存，Git 刷新有路径内请求代次保护。App 将 daemon `instances/tasks/runs/health` 快照和当前会话/工具实时投影发布到共享 store；Now 依据当前选中会话 ID 读取实时投影，切换会话时不会串显旧流。App 仍持有既有 IPC 流订阅与会话控制，不重复建立第二套 daemon 消费者。
- `DEFAULT_CAUSAL_EVENTS` 已不存在。`ActivitySurface` 使用 `useAgentOS()` 获取持久化 runtime outbox 事件、行动卡片和全部 Task Runs；runtime event 在 Activity 打开时每 5 秒刷新，未记录的决策明确标为「未单独记录」。
- `TasksSurface` 已有运行历史、stdout/stderr、暂停、取消、失败重跑和中断恢复；运行详情展示 PID、运行时长、退出码和结果。Pi 任务在 Node daemon 内运行，因此 PID 表示承载该任务的 daemon 进程，只对运行中的记录暴露。
- Task Run 及交互会话的 Pi 生命周期、模型轮次、工具名/耗时/错误状态与重试元数据均写入 SQLite；全局 Activity 合并 runtime outbox、两类 Pi trace 与安全 Action Ledger 状态审计。trace 持久层只接受明确白名单字段，不记录用户/助手正文、工具参数或工具结果；Activity 保留 `kind: trace`，不会将其误报为等待投递的 outbox 事件。Action Ledger 现在能按安全审计记录显示授权状态变更，并关联授权 ID、能力和动作；决策矩阵到授权再到具体工具调用的端到端 ID 关联仍需继续审计与补全。
- Task Run 现按 70,000 Token、60 次工具调用、30 分钟、1,800 CPU 秒累计时间和 512 MiB worker 进程树 RSS 设限；Pi SDK 实际 usage、累计 CPU 时间、峰值 RSS 与超限原因持久化到 `task_runs`，任务详情展示各项用量/上限。CPU 计时每秒采样 OS 进程表，并保留已观测到的子进程计数；采样间隔内启动并退出的极短命子进程可能漏计，所以这是累计 CPU 时间预算，不是 OS 原生 CPU 百分比限流。交互聊天 Pi worker 现也受 512 MiB RSS 上限约束；所有交互/自主 Pi worker 共享最多 3 个活跃进程树槽位，按单树 512 MiB 预留，满载时拒绝新 worker，并在安全状态中报告活动槽位和最多 1.5 GiB 预留值。`AETHER_PI_WORKER_RSS_MIB` 及调用方参数只可收紧单树上限；长会话的上下文/内存压力仍需实机测量并优化，不能再通过放宽物理红线回避。
- personal goal 与普通 Task 已新增持久化关联：DB v15 在 `tasks.goal_id` 增加可空外键（删除目标时置空，保留任务）；创建任务可选进行中目标，Tasks 详情显示目标标题。目标与任务的创建/删除关系已加 daemon 覆盖。
- Goal → Task → Run 已有可操作链路：目标页显示关联任务及最近运行状态，可直接创建关联任务或打开任务详情；创建任务时也可手动选择进行中目标。目标生命周期现由 daemon 存储层校验七态及合法转移，支持归档/恢复、进度 0–1 校验；目标页普通进度步进最高到 99%，只有显式点击“确认验收并完成”才写入 100%/completed。成功标准以未验收清单展示，关联任务运行成功明确标为不等于目标验收。创建任务现在可按行定义有序阶段；每个阶段及末尾验收复核均携带任务总目标，复核步骤再引用关联目标的成功标准。阶段依赖现有 Task Runtime checkpoint 与恢复；Agent 复核输出本身不自动验收。
- 晨报 API 已接入主屏冷启动：Now 调用 `get_today_briefing`，展示按昵称和时段生成的问候与今日主线焦点；briefing 创建的目标行动卡片随后从同一 OS 状态树刷新，主动事件也刷新晨报内容。主动建议仍以当前规则生成，不调用额外模型。
- 执行网关熔断状态已按三次连续失败、30 秒冷却、恢复阶段串行探测两次调整；任一探针失败会重新打开熔断并重新冷却，恢复前 `autonomousActionAllowed` 保持关闭。
- 资源预算已在 daemon 内执行 Personal 30k / Execution 70k 两个隔离池，按 UTC 自然日持久化；单个 Pi turn 硬上限 30k，池内先原子预留、按 SDK usage 核销并释放未用额度，结算带 reservation ID 幂等。运行中累计 usage 会持续落盘；daemon 重启后，有上报 usage 的遗留预留按已知用量结算，完全没有 usage 证据才按预留全额计入，避免低估未知调用且不把已知小调用误算为整笔预算。总已用与预留达到 85% 后关闭自主写入，只保留只读观察。每日额度仅是 AetherOS 的运行时治理预算，不代表或控制上游服务商账号配额。
- 决策矩阵已从 IPC 分发器抽出为纯函数 `apps/node-daemon/src/decision-ops.ts`，覆盖规范列出的八种动作；有效评分必须是整数 0–3，越界、小数和非数值显式输入保守返回 ASK，不通过截断/夹值提升动作级别。缺省评分可用于低影响判定，但不完整评分向量不能触发 EXECUTE、PREPARE 或 RESUME；`has_permission` 仅显式 `true` 才授权，`resumable` 仍作为运行态事实。测试穷举七维评分的 16,384 种组合并交叉检查权限/恢复状态，并覆盖异常输入与不完整向量。
- 十大不变量复核发现普通对话的设置曾允许 0 工具调用预算与 0 超时代表“不限”，会绕过可终止路径。现改为 0 采用系统默认，并在 `runPiTurn` 合并所有调用方预算后再次强制系统上限：交互 turn 最多 160 次工具调用、托管执行最多 15 次，所有 turn 最长 10 分钟；自定义预算只能收紧。安全设置同步展示这一语义并限制输入到系统上限。对应测试覆盖 0、低值和调用方超限配置。
- 记忆归因与回滚层已实现：Node DB v16 为项目/个人记忆及历史修订加入版本号、归因类型、全局/项目/会话作用域、范围 ID 与证据 JSON；偏好显式编辑和项目记忆更新会生成带来源的历史记录。`restore_memory_revision` / `rollback_preference` 以内容版本做 CAS，在单一事务中先留存当前版本再恢复指定历史版本；偏好回滚拒绝非 preference 类记忆，恢复后 confidence 也回到历史值。治理面板显示修订编号、归因、范围和证据。旧数据由迁移标记为 legacy。
- Capability Grant 现在在安全页与来源 mandate 关联展示：每条权限均显示执行来源和工作区，并保留单条撤销入口。daemon 与 desktop IPC schema 同步扩充；授权仍由现有 mandate ID 做运行级隔离。SuperAgent 的 `coding` / `review` Worker Profile 支持通过 daemon IPC 持久化名称与角色指令；Profile ID 现在映射到稳定主体 `worker-profile:coding` / `worker-profile:review`，实际 Profile 名称同步写入安全主体，Pi Worker IPC 将 daemon 选定的 Profile 传入 Mandate，Grant 使用同一主体 ID，安全页显示主体名称和关联 mandate。Profile 的执行模式、授权、工具权限和硬预算仍由宿主固定；旧 `pi-worker` 主体与历史记录保留。
- Now 的项目概览现读取 OS State Tree 中的工作区 World Model 实体，只呈现经过类型校验的观察事实（路径可用性、Git/分支、变更文件数、活跃会话数）及最近感知时间；没有观察时明确显示空状态，不拿 UI 自己的 Git 推导冒充 World Model 记录。`workspace-sensor` 以 daemon 的运行时活动集合识别正在运行/派发的会话，在观测中写入工作区→活动会话的证据关系；会话停止后写入撤销断言，避免关系投影继续显示为当前活动。跨项目摘要对该关系只展示脱敏计数，不暴露会话 ID。跨项目状态区仍按工作区展示最近两次观测中可核验字段的变化，不推断因果；更广泛的跨项目语义脉络和因果解释仍未实现。
- `TodayOsDashboard` 组件已删除；Now 主屏由 `NowSurface` 提供。
- 熔断覆盖复审发现后台 Task Runtime、Swarm Worker、SuperAgent Worker 和托管编码 turn 会从 Pi 入口直接启动，原先只有 IPC `execute_through_gateway` 检查熔断。现将这些自主写执行接入同一熔断与三并发准入；degraded/open/recovery 期间禁止新自主 turn，恢复探测只由 Gateway 执行；运行失败反馈到同一熔断计数，取消只释放并发位。已经开始的并发任务不能在熔断降级后靠迟到的成功结果跳过冷却/恢复探测。`runPiTurn` 的真实入口测试验证 degraded 状态不会创建后台 turn；daemon 全量测试 58 文件/90 项通过，最终安全回归 6 项通过且 daemon 重建成功。
- 资源边界复核发现 Bash 捕获缓冲虽为 4 MiB，但原先仍把全部输出实时转发到 UI；shell 超时也可被设到 3600 秒。现将每次命令的捕获和实时输出共同硬截断到 4 MiB（带截断标记），工具超时封顶 60 秒；Gateway turn 也显式传入 60 秒、15 次工具调用及至多 15k Token 预算。Pi Agent Loop 与隔离扩展都运行在独立 Node 子进程，V8 heap 各自受限；RSS 监控现按 worker 及其后代进程合计，超过 512 MiB 时终止整个进程树（POSIX 进程组信号；Windows 使用 PowerShell 进程表采样和 `taskkill /T /F` 回收）。**剩余边界**：daemon 本身不受该 worker 限额约束；Windows 路径在当前 macOS 环境未做实机运行验证，且尚未采用 Windows Job Objects，因此不能宣称整个桌面应用在所有平台的总 RSS 被封顶。
- 全局 Kill Switch 从展示字段接入到执行面：桌面 Agent 安全约束面板可切换；daemon 持久化开关状态、拒绝 Gateway 和自主新任务，并中止已注册的 Pi turn；Pi worker 与官方评测器在 POSIX 上按进程组回收，Windows 使用 `taskkill /T /F` 回收子进程树。启动时在恢复任务/启动事件生产者之前读取锁存状态；关闭开关前先持久化关闭状态。Windows 回收实现尚未在 Windows 实机验证，也未使用 Job Objects。
- 第 7 条网关不变量补查发现行动卡片 IPC 曾直接启动 Pi read-only turn，绕过 Gateway 并发/熔断准入与执行账本（文件读取本身仍经过 mandate capability gate）。现将只读 Gateway turn 抽入 daemon 共用执行服务，普通 read-only Gateway 请求和行动卡片共用幂等 admission、执行账本、熔断计数及 mandate 关联；行动卡回归验证四层记录一致。daemon 65 文件/118 项、桌面 typecheck/build、桌面 80 文件/597 项均通过。完整入口审计仍待继续，不能据此宣称所有 Pi 入口已统一经 Gateway。
- Pi turn 现在强制检查 host 提供的 child-agent depth（0–2）；Aether swarm 当前为扁平 roster，所有成员都是 coordinator 的直接子级，成员新增 worker 仍进入同一 roster，不形成嵌套 swarm。安全状态报告最大深度 2。Task Runtime、交互 Pi worker 和扩展 worker 均按进程树执行 512 MiB RSS 上限；交互/自主 Pi worker 共享最多 3 个槽位，worker 进程树 RSS 预留最高 1.5 GiB，并呈现在安全页。Task Runtime 另有 1,800 CPU 秒累计 CPU 时间上限。Windows 使用 PowerShell/CIM 进程表采样并按树汇总，超限时用 `taskkill /T /F` 回收；此 Windows 路径尚未实机验证。OS 原生 CPU 使用率限流和 daemon 自身 RSS 硬限制仍未实现。
- Electron daemon supervisor 的重启退避现改为：启动失败或运行不足 60 秒即退出时按 250 ms 指数递增、最高 30 秒重试；只有稳定运行满 60 秒才清零退避计数。此前每次 daemon 一度健康就立即清零，快速崩溃会不断以最短间隔重启。该修复防止短时故障/资源退出形成高频重启，但不替代 daemon RSS 上限；当前桌面 daemon 本机样本约 184 MiB，仅是一次观测。
- runtime trigger 递归边界现对 workspace-sensor 生成的派生观察落 `triggerDepth=1`，评估器拒绝其再次创建自动动作；触发来源 assignment 结束后，sensor 持久化 `triggerDepth=0` 释放后续独立观察。直接 `runtime.trigger.*` 自触发仍被拒绝。回归覆盖活动任务、完成水位、释放及独立观察；**范围限制**：这证明已接入 runtime trigger 的事件链，不代表所有 domain event producer 都继承并传播因果深度，其他 producer 仍需继续审计。

