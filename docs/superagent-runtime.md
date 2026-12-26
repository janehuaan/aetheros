# SuperAgent 中间层

桌面、配对手机、GitHub webhook 和本地事件都经过 Coordinator 授权，再把工单交给同一个持久化执行队列。手动委派无需额外配置。

## 委派和查看结果

桌面调用 `superagent_submit`，手机通过 LAN 桥发送 `lan_superagent_submit`。手机只提交已有 `sessionId` 和 `text`；工作目录由 daemon 的会话记录确定。

工单先落库再返回受理。调度器默认有三个正常 worker 槽位，并额外保留一个人类追问槽位；同一工单始终互斥。worker 在独立 Git worktree 执行，保留工作目录和报告供人工审查。不会自动 push 或 merge。

### Worker Profiles

SuperAgent 共用 Pi Agent Core 与同一执行队列，受理时把 profile id 持久化到 Assignment。桌面工作区可以选择 `coding`（读写与验证，受 Mandate、Capability Gateway 和安全审批约束）或 `review`（只读分析）。`review` 仅获得 workspace read/list/search 工具；这些读取与编码模式下的文件读取都要求 Mandate 内的 `workspace.read` Grant，并写入 Action Ledger。不启用 Pi coding tools、shell、项目扩展或自动验证命令，profile 上限为两轮。缺失 profile 的旧任务按 `coding` 恢复。外部触发默认仍走 `coding` profile。

两个内置 Profile 的显示名称和角色指令可在桌面 SuperAgent 控件的「配置角色名称与指令」中修改，保存在 `~/.aether/agent/worker-profiles.json`。配置只接受 `coding` / `review` 下的 `label` 和 `instruction` 字段，每个名称最多 80 字符、指令最多 4000 字符。宿主固定的执行模式、工具/扩展权限、审批门、迭代数、Token、工具调用及运行时长上限不会从该文件读取，用户指令也不能扩大这些能力。

### Mandate delegation

Nested Pi runs may pass `parentMandateId`; the daemon verifies that the parent is still active and that the child workspace stays under the parent's workspace. A coding child inherits only active grants, narrowed to the child workspace, with expiry bounded by the parent grant and mandate. A read-only child inherits only `workspace.read`, with no write or shell grant. Grant revocation and mandate closure propagate through descendants and cancel their registered runs. Root desktop and event-triggered tickets remain independent mandates; callers cannot select a parent through the desktop submission payload.

### Runtime command admission

`world_record_observation` enters the durable Runtime Inbox using its principal, command name, and idempotency key. A completed retry returns the stored result; reusing a key with a different payload is rejected. The daemon resumes accepted but unfinished world observation commands at startup. Its handler also deduplicates by observation source and reference, covering a crash after the World Model write but before the Inbox result is saved.

Runtime Outbox delivery is at least once. A failed consumer is deferred with capped exponential backoff, while later events in the claimed batch continue to dispatch; consumers must keep side effects idempotent.

### 继续已有任务

桌面工单卡片中的“继续此任务”把输入框文字送入该工单。`superagent_follow_up` 需要 `conversationId`、`ticketId`、`inputId`（UUID）和 `text`；同一 ID 与同一内容重试返回既有回执，不重复执行，复用 ID 更换内容会报错。一次工单最多保留八条待处理追问，单条上限 32000 字节；已停止工单拒绝续接。

追问先写入 `work_inputs`，dispatcher 优先处理可领取的追问。同一工单按入队顺序单次领取，原任务尚未结算时先等待。范围判断使用现有模型服务商的单次请求，不提供工具；判断结果与用量保存在 `superagent:assessment:<inputId>` 的 KV 记录中。模型判定超出原任务范围时标记 `handed_back`，需要另行委派；不明确时标记 `needs_clarification`；无效回答或请求失败标记 `failed`，不启动 worker。

范围内的追问沿用原 worktree、`superagent-worker-<ticketId>` 会话和 journal，并创建新的 Assignment 保存这次报告。新的显式任务把原始请求保存在 Mandate scope；旧工单仍使用原始 Trigger 正文参与判断，不把追问追加成新的授权。范围判断用于语义分流，不能替代宿主权限和执行沙箱。

桌面委派启动 worker 时继承所属会话当前的模型选择；追问判断使用 worker 记录的模型，未指定时才回退到引擎默认模型。

停止工单会同时停止待处理和已领取的追问，正在等待的判断请求会被取消。重启后未领取的追问继续排队，已经领取的追问标记失败待审查，避免重复副作用。界面可以从 `list_superagent_tickets` 的 `inputs` 恢复状态；实时通知是 `superagent_input_updated`。

停止意图先与追问状态一起提交，再中断 worker。worker 启动前在与停止操作共享的会话锁内检查持久化状态，避免“停止刚完成，等待启动的任务又跑起来”。桌面对同一工单的停止状态按终态处理，忽略迟到的运行或失败通知。

### 来源讨论、评估与人工收件箱

来源事件先按 Thread 订阅路由：授权人的消息交给该讨论的 owner 工单；context-only 订阅、机器人和系统事件只保存事实，不唤醒等待中的 worker。首次候选消息进入持久化评估队列，使用无工具模型请求判断意图。宿主重新核对来源、actor、模式、规则 ID、原文证据及实现方向；observe 只记录结果，不能发出授权。全部 owner 都 handback 后，该消息才重新进入新任务评估。

worker 报告支持 waiting、ready、blocked、completed、failed、dropped 和问题。宿主把模型宣称的 completed 降为待审查，结束由人确认。「任务收件箱」显示全部来源工单、问题、报告、追问记录及评估证据，可回答、继续、停止、重评、放下候选或审查后结束。恢复时要求先检查原 worktree、diff 和 journal。

Effects 与领域状态在同一 SQLite 事务产生，generation 防止旧尝试覆盖新任务。Outbox 保存本地通知和单调 sequence，投递后等待客户端明确 ACK，并退避重试。桌面取得持久快照后按 thread 确认通知，忽略旧序号；通知重试不会重新执行 worker。当前未启用外部消息投递。

本地 superagent_manage_input 可管理全部来源工单；LAN 不暴露这个全局管理接口。superagent_subscribe_thread 仅增加上下文订阅，不赋予新授权。

桌面通过 `list_superagent_tickets` 查询持久化状态，通过 `stop_superagent_ticket` 停止指定工单。手机发送 `lan_superagent_stop` 时须提供对应会话；重连后 `lan_watch` 会重放该会话最近十个工单。

## 接入 GitHub

配置文件是 `~/.aether/agent/superagent.json`。下面是针对本地 AetherOS 工作目录的配置示例；请将仓库名、bot 登录名和允许的 actor 改为实际 GitHub 配置，再重启 daemon。

```json
{
  "bind": "127.0.0.1:8766",
  "github": [{
    "id": "aether",
    "repository": "janehuaan/aetheros",
    "cwd": "/Users/huaan/aetheros",
    "botLogin": "aether",
    "secretEnv": "AETHER_SUPERAGENT_GITHUB_SECRET",
    "policyRevision": 1,
    "policy": {
      "source": "github:janehuaan/aetheros",
      "allowedActors": ["janehuaan"],
      "trustedBots": [],
      "acceptMode": "off",
      "rules": []
    }
  }],
  "events": []
}
```

把与 GitHub webhook 相同的 secret 放入 daemon 启动环境的 `AETHER_SUPERAGENT_GITHUB_SECRET`。配置只保存环境变量名。默认不启用 HTTP 入口；远程 GitHub 需要用户自己的 HTTPS 反向代理转发至本机端口。

入口是 `POST /superagent/github/aether`。支持 `issues.opened`、`issue_comment.created`、PR 的 `opened` / `reopened` / `synchronize` / `ready_for_review` / `closed`、`pull_request_review.submitted`，以及 `check_run.completed` 和 `workflow_run.completed`。GitHub App/Webhook 订阅需勾选 Issues、Issue comments、Pull requests、Pull request reviews、Check runs、Workflow runs。请求必须有 `X-Hub-Signature-256`、`X-GitHub-Delivery` 和 `X-GitHub-Event`。

PR 和 review 事件归到仓库内的 `owner/repo#<number>` 线程；CI 事件尽量关联到 PR，找不到 PR 时按提交 SHA 归档。CI 结果默认只是来源事实：将对应 bot 加到 `trustedBots` 并配置 `acceptMode: "observe"` 与规则后，匹配事件会被持久化为观察记录，不会启动 worker。若要让 CI 自动派生任务，bot 必须被允许且事件正文显式提及 bot；建议先维持 `observe`，避免一次失败的 CI 直接触发代码修改。

先验证原始请求体 HMAC，再核对配置的仓库和 actor。受理返回 202 与持久回执，新来源请求的 ticket 为 null，评估通过后才产生工单。重复 delivery 返回 duplicate: true，不会再次执行。不支持的事件返回 200 与 ignored: true。HTTP 体积上限 1 MiB、消息正文上限 32000 字节，签名错误 401，仓库不匹配 403，缺 secret 503。

`off` 仍允许白名单用户明确 @bot 的指令；规则推断不会执行。`observe` 只记录规则命中；`auto` 才允许白名单 actor 的规则命中生成工单。bot 还必须位于 `trustedBots` 且明确 @bot，防止 bot 互相触发。

## 接入已有本地事件

在 `events` 数组中添加条目，例如：

```json
{
  "eventType": "git_uncommitted",
  "cwd": "/Users/huaan/aetheros",
  "cooldownSecs": 300,
  "policyRevision": 1,
  "policy": {
    "source": "event:git_uncommitted",
    "allowedActors": ["git_poller"],
    "trustedBots": [],
    "acceptMode": "observe",
    "rules": [{
      "id": "review-local-changes",
      "enabled": true,
      "terms": ["git_uncommitted"],
      "scope": "审查当前项目变动，生成建议供用户审阅"
    }]
  }
}
```

actor 必须对应实际生产者的 `AgentEvent.source`。工作目录来自配置；事件 payload 不能更换工作目录。冷却时间至少 30 秒；同来源、同工作目录已有进行中或待审查工单时，不再重复创建工单。事件源也遵守已有自主执行熔断开关。

## 重启与中断

- 事件回执和授权工单在同一个数据库事务中提交。
- 未领取的 pending 工单在重启后继续排队。
- 已领取或运行中的工单在重启后标记为失败、等待人工处理，不自动重放可能产生副作用的任务。
- 停止状态不会被迟到的 worker 完成报告覆盖。
- get_superagent_config / set_superagent_config 使用乐观 revision。保存完整配置时带读取到的 revision；宿主递增版本并保存历史。首次从文件导入，经 IPC 保存后数据库为权威、文件为镜像。
- 来源策略和并发数动态生效；只有 HTTP bind 改变需要重启。评估期间策略改变会失效，启动及续接前重验当前策略和原授权；运行中的工单保留变更事实，规则范围变化不能静默扩大原 Mandate。
- GitHub 报告保存在本地工单中。当前没有自动向 GitHub 发评论的行为。

## 定向验证

```sh
cd apps/node-daemon && npx vitest run --pool=forks --maxWorkers=1 --testTimeout=15000 test/superagent-*.test.mjs
```

覆盖签名、仓库绑定、重复投递、真实 HTTP 体积限制、队列领取与重启恢复，以及 watch RPC 不重复产生 `rpc_ready` 的性能回归。

完整 daemon 链路使用本地假模型，无需 key：

```sh
cd apps/node-daemon && npx vitest run --pool=forks --maxWorkers=1 --testTimeout=15000 test/superagent-fake-e2e.test.mjs
```

用例在临时目录中启动本地假模型与真实 worker，验证提交、队列领取、独立 worktree 执行、持久化报告，以及停止后队列继续处理与重启后的状态恢复。

### 2026-11-04 上午已安装版本的验证记录

- 后端 SuperAgent 回归 8 项、存储追问回归 3 项、桌面组件回归 4 项通过；本机静态检查、桌面类型检查与构建通过。
- 最终 daemon 完整冒烟通过，含同工单的工作区 / 会话 / journal 续接、重复提交、超范围退回、停止范围判断后继续调度及重启恢复。证据：`/tmp/sa-smoke-o_234spf`、`/tmp/aether-sa-final-smoke.log`。
- 最终 daemon 的真实 Codex 两轮会话与 journal 用量检查通过：`/tmp/ocs.i9uitG`；普通追问队列冒烟通过：`/tmp/ocf.Ebkcy2`。
- 真实 Gemini 模型分别通过范围内和新任务两个固定样例，均未返回工具调用；脚本为 `/tmp/aether-scope-real-probe.py`。
- 已安装桌面与 daemon，构建 UUID 与验证产物一致；安装包签名与 ZIP 完整性检查通过。本轮没有触发远端 CI。

当前改造的验证与安装结果见 [完成清单](superagent-completion-plan.md)。与原型仍有产品范围区别：GitHub 使用签名 webhook，未实现通知轮询、CI/PR 自动观察与发布评论；飞书留给用户自己的 App，手机新界面需独立真机验收。这是本地中间层主链路，不应宣称逐项复制了整个原型的全部外部集成。
