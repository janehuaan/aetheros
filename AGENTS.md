# AetherOS 工作约定

- 桌面运行路径是 Electron + TypeScript Node daemon；Agent runtime 只使用官方 Pi SDK：`@earendil-works/pi-ai`、`@earendil-works/pi-agent-core`、`@earendil-works/pi-coding-agent`，版本保持一致，不 fork、不改 SDK。
- Pi 负责 Agent Loop、模型 Provider 和工具协议；AetherOS 负责 Electron/IPC、daemon、journal、任务恢复、授权审批与系统能力。
- 不新增第二套 Agent Runtime、路由或降级链。不要把已删除的桌面实现恢复成运行或构建依赖。
- 验证使用 `yarn typecheck`、`yarn build`、`yarn test`。不要在用户当前会话里注入测试提示词；隔离真实 daemon 测试数据与 socket。
- 命令输出默认截断到 4000 字节；路径已知时做针对性查询，不递归扫描 home 目录。
- **每次修改验证通过后立即提交 git**：完成一项独立修改并验证通过后，按改动范围精准 `git add` 并创建清晰 commit，不要把多轮修改堆积在未提交的工作区里；提交前核对 `git status`，严禁误提交构建产物、本地工具目录或无关文件（如 `.workbuddy-ai/`、`package-lock.json`、`apps/desktop/main.cjs`、`apps/desktop/index.html`、`index-*.css`）。
- 修改服务端事件或 journal 前确认 Node daemon 与桌面消费者的 IPC 契约一致。

## AetherOS 数据与配置目录

- **一切配置与数据认准 `~/.aether`**：daemon 配置在 `~/.aether/agent/`，数据库 `~/.aether/aether.db`，socket `~/.aether/aether-node.sock`；env 优先用 `AETHER_DIR` / `AETHER_DB_PATH` / `AETHER_SOCKET_PATH`。
- **`~/.openpi` 是封存的旧数据**（改名前，2026-10 停用）：只允许作为迁移/考古来源只读访问，禁止把它的任何配置、models.json、profile.json 当作现状事实，禁止向其写入。代码中仅 `paths.ts` 的 legacy 迁移 fallback 允许引用旧名。

## 桌面壳与内核热更新边界

- **Swift 壳（`apps/swift-shell`）是唯一维护的桌面端**：用户已决定此后只使用 Swift 版。Electron 壳（`apps/desktop` 中的 electron 部分）仅作历史参考，不再重打、不再安装；下面只涉及 electron-builder 打包的规则只在对该遗留实现做取证时参考。Swift 应用用 `apps/swift-shell/scripts/package-app.sh` 构建（自包含、adhoc 签名）。

- **只改内核严禁整包重打桌面端**：仅修改 `apps/node-daemon/**`、`packages/superagent/**`、`workers/bench/read_document.py` 且未变更桌面↔内核 IPC 契约时，不要运行 `./scripts/install-local.sh` 或 `electron-builder` 重打 `.app`；本地生效统一用 `yarn kernel:update`（回滚用 `yarn kernel:rollback`，独立内核包用 `yarn kernel:package` / `yarn kernel:package --light`）。
- **需要重打桌面壳的场景**：修改了 `apps/desktop/web/**`、`apps/desktop/electron/**`，或新增/修改了 Electron 主进程 IPC channel 时，才需要更新桌面端壳子。
- **解析与回滚红线**：`apps/desktop/electron/main.ts` 必须继续通过 `apps/desktop/electron/kernel-runtime.ts` 解析内核（优先级：`AETHER_DAEMON_RUNTIME_DIR`/`AETHER_KERNEL_DIR` → `~/.aether/runtime/current` → `.app` 内置兜底），并保留启动失败自动回滚逻辑；禁止把打包态入口重新写死为 `process.resourcesPath/node-daemon`。
- **协议版本三处同步**：若桌面↔内核 wire 协议发生不兼容变更，必须同步递增 `PROTOCOL_VERSION`（`apps/node-daemon/src/protocol.ts`）与两处 `KERNEL_PROTOCOL_VERSION`（`apps/desktop/electron/kernel-runtime.ts`、`apps/desktop/scripts/kernel-staging.mjs`），确保旧壳子拒绝加载不兼容热更内核。
- **依赖缓存隔离**：`~/.aether/runtime/deps/<depsHash>` 仅缓存第三方依赖；工作区包（如 `@aether/superagent`）必须每次新鲜写入 release 目录，禁止并入第三方共享缓存。

## 计数与判定口径

- **计数前先声明单位**：选择器条目 / 行首字节 / 规则块 / 物理行四者不可互换；声明后必须问一句「这份材料还有没有第二种可数对象」（HEAD 与工作区就是两份，混数必错）。
- **任何计数都要配一条「失效方式不同」的交叉口径**，并写明两者各漏什么。两条写法不同的正则不算交叉（同源失效）；正则 ∥ `git diff` 行数、静态扫描 ∥ 运行时拼接检查才算。（注意：若某口径的正确结果恒为 0，它在该状态下的输出无法证伪，必须换用不依赖当前状态的第二口径。）
- **判定死代码时判定单元是「完整选择器」**，不是行首第一个类名（`.a strong` 会被误判成 `.a`）；跨模块复用的状态词（`selected`/`active`/`warn`）必须剔除，但模板串拼出的类名（`` `md-h${level}` ``）处置相反——必须补入白名单。
