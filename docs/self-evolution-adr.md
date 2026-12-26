# 自我进化引擎 ADR（Self-Evolution ADR）

> 目标：让 AetherOS 具备「发现 → 提案 → 验证 → 落地 → 回归」的闭环改进能力，且全程可审计、可回滚、不失控。
> 新闻/资讯只是信号源之一；本设计是**信号无关**的：进料口可插拔，管线只有一条。

## 1. 管线

```
信号源（可插拔适配器）
  外部: 新闻 / 技术文章 / 仓库动态 / 依赖发布
  内生: 遥测异常 / 用户纠偏 / 重复任务模式 / 成本漂移
        ↓
洞察提炼（注入防火墙；产出结构化提案，永不直接产出变更）
        ↓
提案池（action_cards；去重 / 冷却 / 合并）
        ↓
自治分级执行（见 §3）
        ↓
worktree 沙箱实现 → yarn typecheck / build / test 门禁
        ↓
kernel:update 热更 → 效果回归观测 → 劣化自动 kernel:rollback
```

## 2. 提案 Schema（v1）

```jsonc
{
  "id": "card-evo-<rule>-<yyyymmdd>",       // 幂等 ID，冷却期内不重发
  "source": "telemetry|correction|pattern|external",
  "rule": "provider_stall|turn_overhead|setup_regression|...",
  "evidence": [ /* 具体数字：耗时、占比、样本数 */ ],
  "hypothesis": "根因假设（一句话）",
  "expectedEffect": "预期改善（一句话）",
  "suggestedFiles": ["apps/node-daemon/src/..."],  // 注入防火墙白名单校验点
  "verification": "如何算改善：指标 + 阈值（预注册）",
  "riskClass": "observation | narrow_lane | code_change"
}
```

落盘形态：`action_cards` 表，`action_type = "evolution_proposal"`，payload 即上述 JSON。复用
`upsertProactiveActionCard` 的冷却与重开语义（24h 冷却）。

## 3. 自治分级（risk_class）

| 级别 | 含义 | 执行方式 |
|---|---|---|
| `observation` | 只读诊断 / 打点增强 | 批准后全自动跑，产出报告 |
| `narrow_lane` | docs / scripts / 测试夹具 / 注释 | 批准后全自动：worktree 实现 → 三件套 → commit 留 review |
| `code_change` | 任何动 `apps/`、`packages/`、`workers/` 的变更 | 批准后全自动实现，但**合入永远人审** |

远期：`narrow_lane` 成熟且回归验证稳定后可升级为免审自动合入；`code_change` 永不免审。

## 4. 永久禁区（自指保护）

进化引擎产出的任何变更**不得**触及以下文件；检测器在提案阶段即拒绝引用：

- `apps/node-daemon/src/safety-ops.ts`、`policy-engine.ts`、`approval-policy.ts`
- `apps/node-daemon/src/paths.ts`、`apps/node-daemon/src/protocol.ts`
- 桌面↔内核 IPC 契约（`PROTOCOL_VERSION` / `KERNEL_PROTOCOL_VERSION` 三处）
- 本文件（`docs/self-evolution-adr.md`）与 `AGENTS.md`

这是这类系统最经典的失败模式防线：**进化引擎永远不改自己的安全阀。**

## 5. 资源护栏

- 每提案 token 预算上限、每日自主迭代次数上限（复用现有分层预算/熔断器挂载点）
- 连续失败 N 次 → 熔断，课题降级回「卡片待批」
- 指标采集文件轮转（4MB），检测器只读近期窗口，避免无限增长

## 6. 阶段路线

- **阶段一（已落地）**：内生信号——常开轻量轮次指标（`traces/turn-metrics.jsonl`）→ 周期扫描
  （provider 停滞 / 轮内开销 / 就绪回归 三条规则）→ 提案卡。卡片执行仍是读-only 执行器。
- **阶段二（已落地）**：批准后的提案经 `executeEvolutionProposal` 派发进 **现有 Auto-Pilot
  worktree 管线**（不新增第二套 runtime）：禁区校验在派发前；`riskClass` 决定 profile
  （observation→review，其余→coding）与迭代上限（2/6）；三件套门禁后 `ready_for_review`，
  **合并永远人工**（`mergeAutoPilot`）。
  - 验收指标预注册：每条提案携带 `metric {key, windowMs, baselineMs}`，派发时写入
    `~/.aether/evolution/state.json`。
  - 回归监测：合并（`status=merged`）后，同窗口指标劣化 ≥50% 且样本 ≥6 → 回退警告卡
    （含分支名与 revert/kernel:rollback 提示）。自动 revert 留在阶段三。
  - 注意：合并的代码只在 `kernel:update` 后才影响运行时；回归卡同时指向合并与部署两个回退层。
- **阶段三**：外部信号源适配器（新闻/仓库动态），注入防火墙用代码强制（提案只能引用白名单路径）；
  窄车道免审自动合入 + 劣化自动 revert。

## 7. 与现有约定的一致性

- 不新增第二套 Agent Runtime；洞察/实现都走现有 superagent worker 体系
- 部署只走 `kernel:update`（回滚 `kernel:rollback`），不重打桌面壳
- 每次自主变更必须通过 `yarn typecheck` / `build` / `test` 三件套后才允许 commit
