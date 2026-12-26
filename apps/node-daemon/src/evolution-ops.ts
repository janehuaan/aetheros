import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dataDir } from "./paths.js";

/**
 * Self-evolution signal layer (see docs/self-evolution-adr.md).
 *
 * Two halves that must never be coupled:
 * - `appendEvolutionTurnSample` runs inside every pi turn (main process and worker children). It is
 *   file-only, allocation-free beyond one JSON line, and must never touch SQLite: the worker must
 *   not become a second SQLite writer.
 * - `runEvolutionScan` runs only in the daemon main process on a timer. It reads the metric file,
 *   applies threshold rules, and turns systemic anomalies into `evolution_proposal` action cards.
 *   The proposal is the only product of a signal: signals can never directly produce a change.
 */

export type EvolutionTurnSample = {
	at: string;
	sessionId: string | null;
	worker: boolean;
	outcome: string;
	setupMs: number | null;
	totalMs: number;
	toolCalls: number;
	/** Sum of provider call durations within the turn. */
	modelMs: number | null;
	/** Cumulative non-provider time since the first model call (journal, tools, dispatch). */
	preCallMs: number | null;
	/** Model that produced the turn's calls; absent on samples written before this was recorded. */
	model?: string | null;
};

const METRICS_DIR = () => join(dataDir, "traces");
const metricsPath = () => join(METRICS_DIR(), "turn-metrics.jsonl");
const METRICS_MAX_BYTES = 4 * 1024 * 1024;

export function appendEvolutionTurnSample(entry: EvolutionTurnSample): void {
	try {
		const dir = METRICS_DIR();
		if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
		const path = metricsPath();
		try {
			if (statSync(path).size > METRICS_MAX_BYTES) renameSync(path, `${path}.old`);
		} catch { /* rotation is best-effort */ }
		appendFileSync(path, `${JSON.stringify(entry)}\n`, { encoding: "utf8", mode: 0o600 });
	} catch { /* sampling must never affect a turn */ }
}

export function readRecentEvolutionSamples(maxLines = 400): EvolutionTurnSample[] {
	try {
		const path = metricsPath();
		if (!existsSync(path)) return [];
		const lines = readFileSync(path, "utf8").split("\n").filter((line) => line.trim() !== "");
		const tail = lines.slice(-maxLines);
		const samples: EvolutionTurnSample[] = [];
		for (const line of tail) {
			try {
				const parsed = JSON.parse(line) as EvolutionTurnSample;
				if (typeof parsed.totalMs !== "number") continue;
				samples.push(parsed);
			} catch { /* skip malformed lines */ }
		}
		return samples;
	} catch {
		return [];
	}
}

export type EvolutionMetricKey = "model_median" | "overhead_median" | "setup_median";

/**
 * Pre-registered acceptance metric per rule (ADR §2/§6): each proposal carries the metric it must
 * improve, the observation window, and the baseline captured when the proposal was raised. A merge
 * only counts as a win if this metric gets better — regression detection compares against it.
 */
const RULE_METRICS: Record<string, { key: EvolutionMetricKey; windowMs: number }> = {
	provider_stall: { key: "model_median", windowMs: 6 * 60 * 60 * 1000 },
	turn_overhead: { key: "overhead_median", windowMs: 6 * 60 * 60 * 1000 },
	setup_regression: { key: "setup_median", windowMs: 6 * 60 * 60 * 1000 },
};

export type EvolutionProposal = {
	id: string;
	title: string;
	summary: string;
	source: "telemetry";
	rule: string;
	evidence: Record<string, unknown>[];
	hypothesis: string;
	expectedEffect: string;
	suggestedFiles: string[];
	verification: string;
	riskClass: "observation" | "narrow_lane" | "code_change";
	metric?: EvolutionMetric;
};

export type EvolutionMetric = {
	key: EvolutionMetricKey;
	/** Observation window for post-merge comparison, ms. */
	windowMs: number;
	/** Median of the metric when the proposal was raised (ms) — the "before" reference. */
	baselineMs: number;
};

const nonModelMs = (sample: EvolutionTurnSample): number => Math.max(0, sample.totalMs - (sample.modelMs ?? 0));

function median(values: number[]): number {
	if (values.length === 0) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)]!;
}

/**
 * Threshold rules over the recent sample window. Each rule fires at most once per day (the card id
 * carries the UTC date) and each rule requires a minimum sample count so a single slow turn never
 * raises a proposal on its own.
 */
export function scanEvolutionAnomalies(samples: EvolutionTurnSample[], now = new Date()): EvolutionProposal[] {
	const proposals: EvolutionProposal[] = [];
	const day = now.toISOString().slice(0, 10);
	const recent = samples.filter((sample) => sample.outcome === "completed" && sample.totalMs >= 3_000);

	// Rule 1: provider stalls — model time dominates recent turns.
	const providerWindow = recent.slice(-8);
	if (providerWindow.length >= 4) {
		const modelMedian = median(providerWindow.map((sample) => sample.modelMs ?? 0));
		const modelMax = Math.max(...providerWindow.map((sample) => sample.modelMs ?? 0));
		if (modelMedian >= 60_000 && modelMax >= 90_000) {
			proposals.push({
				id: `card-evo-provider-stall-${day}`,
				title: "自我修复：模型调用持续停滞",
				summary: `最近 ${providerWindow.length} 轮模型段中位数 ${Math.round(modelMedian / 1000)}s、峰值 ${Math.round(modelMax / 1000)}s，上游通道疑似拥塞或缓存未命中。建议核查网关通道并评估 prompt 缓存命中路径。`,
				source: "telemetry",
				rule: "provider_stall",
				evidence: [
					{ window: providerWindow.length, modelMedianMs: Math.round(modelMedian), modelMaxMs: Math.round(modelMax) },
					...providerWindow.slice(-3).map((sample) => ({ at: sample.at, modelMs: sample.modelMs, totalMs: sample.totalMs, preCallMs: sample.preCallMs })),
				],
				hypothesis: "上游网关通道排队/重试，或大 prompt 反复全量 prefill（缓存未命中）",
				expectedEffect: "模型段中位数回落到 <15s；TTFT 恢复亚秒级",
				suggestedFiles: ["apps/node-daemon/src/agent/turn-audit.ts"],
				verification: "对比修复前后 24h 内 modelMedian（traces/turn-metrics.jsonl）",
				riskClass: "observation",
				metric: { key: "model_median", windowMs: RULE_METRICS.provider_stall.windowMs, baselineMs: Math.round(modelMedian) },
			});
		}
	}

	// Rule 1b: repeated turn failures — the same tool/provider path keeps dying.
	const failureWindow = samples.slice(-20);
	if (failureWindow.length >= 5) {
		const failures = failureWindow.filter((sample) => sample.outcome === "failed").length;
		if (failures >= 3 && failures / failureWindow.length >= 0.3) {
			proposals.push({
				id: `card-evo-turn-failure-${day}`,
				title: "自我修复：轮次失败率偏高",
				summary: `最近 ${failureWindow.length} 轮中有 ${failures} 轮未正常完成（失败/取消），建议检查高频失败工具、超时与预算设置。`,
				source: "telemetry",
				rule: "turn_failure",
				evidence: [
					{ window: failureWindow.length, failures, failureRate: Math.round((failures / failureWindow.length) * 100) / 100 },
					...failureWindow.filter((sample) => sample.outcome === "failed").slice(-3).map((sample) => ({ at: sample.at, outcome: sample.outcome, totalMs: sample.totalMs, toolCalls: sample.toolCalls })),
				],
				hypothesis: "某个工具通道或预算门禁反复失败，而不是单次偶发",
				expectedEffect: "失败率回落到 <10%",
				suggestedFiles: ["apps/node-daemon/src/agent/pi.ts", "apps/node-daemon/src/agent/run-governance.ts"],
				verification: "对比修复前后 24h 内 failureRate（traces/turn-metrics.jsonl）",
				riskClass: "observation",
				metric: { key: "overhead_median", windowMs: RULE_METRICS.turn_overhead.windowMs, baselineMs: 0 },
			});
		}
	}

	// Rule 2: turn overhead — non-provider time (tools, journal, dispatch) dominates.
	const overheadWindow = recent.slice(-8);
	if (overheadWindow.length >= 4) {
		const overheadMedian = median(overheadWindow.map(nonModelMs));
		const overheadMax = Math.max(...overheadWindow.map(nonModelMs));
		if (overheadMedian >= 45_000 && overheadMax >= 120_000) {
			proposals.push({
				id: `card-evo-turn-overhead-${day}`,
				title: "自我修复：轮内非模型开销持续偏高",
				summary: `最近 ${overheadWindow.length} 轮非模型段（工具执行 + journal + 调度）中位数 ${Math.round(overheadMedian / 1000)}s、峰值 ${Math.round(overheadMax / 1000)}s。建议为慢工具通道增加分段打点并复核超时预算。`,
				source: "telemetry",
				rule: "turn_overhead",
				evidence: [
					{ window: overheadWindow.length, overheadMedianMs: Math.round(overheadMedian), overheadMaxMs: Math.round(overheadMax) },
					...overheadWindow.slice(-3).map((sample) => ({ at: sample.at, toolCalls: sample.toolCalls, nonModelMs: Math.round(nonModelMs(sample)) })),
				],
				hypothesis: "个别工具（网络扫描/浏览器自动化）无预算约束地占据轮内时间",
				expectedEffect: "非模型段中位数回落到 <20s；慢工具可解释、可预算",
				suggestedFiles: ["apps/node-daemon/src/agent/turn-audit.ts", "apps/node-daemon/src/agent/activity.ts"],
				verification: "对比修复前后 24h 内 overheadMedian（traces/turn-metrics.jsonl）",
				riskClass: "narrow_lane",
				metric: { key: "overhead_median", windowMs: RULE_METRICS.turn_overhead.windowMs, baselineMs: Math.round(overheadMedian) },
			});
		}
	}

	// Rule 3: setup regression — sessions take too long to reach the first token.
	const setupWindow = recent.filter((sample) => sample.setupMs !== null).slice(-10);
	if (setupWindow.length >= 5) {
		const setupMedian = median(setupWindow.map((sample) => sample.setupMs ?? 0));
		if (setupMedian >= 8_000) {
			proposals.push({
				id: `card-evo-setup-regression-${day}`,
				title: "自我修复：会话就绪耗时回归",
				summary: `最近 ${setupWindow.length} 轮 turn 启动到首次模型调用的间隔中位数 ${Math.round(setupMedian / 1000)}s。建议核查 worker 池命中与 MCP 冷启动等待。`,
				source: "telemetry",
				rule: "setup_regression",
				evidence: [
					{ window: setupWindow.length, setupMedianMs: Math.round(setupMedian) },
					...setupWindow.slice(-3).map((sample) => ({ at: sample.at, setupMs: sample.setupMs, worker: sample.worker })),
				],
				hypothesis: "worker 池未命中或 MCP 冷启动占据就绪路径",
				expectedEffect: "就绪间隔中位数回落到 <3s",
				suggestedFiles: ["apps/node-daemon/src/agent/pi-worker-host.ts", "apps/node-daemon/src/agent/mcp-tools.ts"],
				verification: "对比修复前后 24h 内 setupMedian（traces/turn-metrics.jsonl）",
				riskClass: "observation",
				metric: { key: "setup_median", windowMs: RULE_METRICS.setup_regression.windowMs, baselineMs: Math.round(setupMedian) },
			});
		}
	}

	return proposals;
}

/** Scan once, write proposal cards. Returns how many new/refreshed cards were raised. */
export async function runEvolutionScan(): Promise<number> {
	const { closeSupersededEvolutionCards, upsertProactiveActionCard } = await import("./storage.js");
	// Daily ids otherwise leave one near-identical card per rule forever; keep the
	// newest decision per rule and dismiss older open duplicates.
	closeSupersededEvolutionCards();
	const proposals = scanEvolutionAnomalies(readRecentEvolutionSamples());
	if (proposals.length === 0) return 0;
	let raised = 0;
	for (const proposal of proposals) {
		const payload = {
			kind: "evolution_proposal" as const,
			proposal,
		};
		const ok = upsertProactiveActionCard({
			id: proposal.id,
			title: proposal.title,
			summary: proposal.summary,
			actionType: "evolution_proposal",
			payload,
			cooldownMs: 24 * 60 * 60 * 1000,
		});
		if (ok) raised += 1;
	}
	return raised;
}

// --- Post-merge regression tracking (stage 2b, ADR §6) --------------------------------------

export type EvolutionDispatchRecord = {
	taskId: string;
	cardId: string;
	rule: string;
	metricKey: EvolutionMetricKey;
	baselineMs: number;
	dispatchedAt: string;
};

const statePath = () => join(dataDir, "evolution", "state.json");

function writeStateAtomic(records: EvolutionDispatchRecord[]): void {
	const path = statePath();
	mkdirSync(join(dataDir, "evolution"), { recursive: true, mode: 0o700 });
	const tmp = `${path}.tmp`;
	writeFileSync(tmp, `${JSON.stringify(records, null, "\t")}\n`, { encoding: "utf8", mode: 0o600 });
	renameSync(tmp, path);
}

export function recordEvolutionDispatch(entry: EvolutionDispatchRecord): void {
	const records = readEvolutionDispatches().filter((record) => record.taskId !== entry.taskId);
	records.push(entry);
	writeStateAtomic(records);
}

export function readEvolutionDispatches(): EvolutionDispatchRecord[] {
	try {
		const parsed = JSON.parse(readFileSync(statePath(), "utf8")) as unknown;
		if (!Array.isArray(parsed)) return [];
		return parsed.filter((item): item is EvolutionDispatchRecord => {
			const record = item as Partial<EvolutionDispatchRecord>;
			return typeof record.taskId === "string" && typeof record.cardId === "string"
				&& typeof record.metricKey === "string" && typeof record.baselineMs === "number";
		});
	} catch {
		return [];
	}
}

/** Median of one pre-registered metric over its window. Returns null when the window is too thin. */
export function sampleMetricValue(samples: EvolutionTurnSample[], key: EvolutionMetricKey, windowMs: number, now = Date.now()): { valueMs: number; sampleCount: number } | null {
	const values: number[] = [];
	for (const sample of samples) {
		if (sample.outcome !== "completed") continue;
		const at = Date.parse(sample.at);
		if (!Number.isFinite(at) || now - at > windowMs) continue;
		if (key === "setup_median") {
			if (sample.setupMs !== null) values.push(sample.setupMs);
		} else if (key === "model_median") {
			if (sample.modelMs !== null) values.push(sample.modelMs);
		} else {
			values.push(nonModelMs(sample));
		}
	}
	if (values.length < 6) return null;
	return { valueMs: Math.round(median(values)), sampleCount: values.length };
}

/**
 * Compare every dispatched-and-merged proposal against its pre-registered baseline. A 50%+
 * degradation with a sufficiently populated window raises a regression card carrying the branch
 * name and the revert hint. Merged code reaches the runtime only after `kernel:update`, so the
 * card text points at both the merge and the deployed-release rollback.
 */
export function evaluateEvolutionRegressions(
	samples: EvolutionTurnSample[],
	dispatches: EvolutionDispatchRecord[],
	mergedTaskIds: string[],
	now = new Date(),
): EvolutionProposal[] {
	const merged = new Set(mergedTaskIds);
	const proposals: EvolutionProposal[] = [];
	const day = now.toISOString().slice(0, 10);
	for (const record of dispatches) {
		if (!merged.has(record.taskId)) continue;
		const metric = RULE_METRICS[record.rule];
		if (!metric || metric.key !== record.metricKey) continue;
		const current = sampleMetricValue(samples, record.metricKey, metric.windowMs, now.getTime());
		if (!current) continue;
		if (current.valueMs <= record.baselineMs * 1.5) continue;
		proposals.push({
			id: `card-evo-regression-${record.taskId.slice(0, 8)}-${day}`,
			title: "自我修复回退警告：合并后的改动让指标劣化",
			summary: `提案 ${record.cardId}（规则 ${record.rule}）合并后，指标 ${record.metricKey} 从基线 ${Math.round(record.baselineMs / 1000)}s 劣化到 ${Math.round(current.valueMs / 1000)}s（${current.sampleCount} 个样本）。建议：git revert 该分支的合并提交（分支 aether-autopilot/${record.taskId}），必要时用 kernel:rollback 回退已部署内核。`,
			source: "telemetry",
			rule: "evolution_regression",
			evidence: [
				{ taskId: record.taskId, cardId: record.cardId, metric: record.metricKey, baselineMs: record.baselineMs, currentMs: current.valueMs, sampleCount: current.sampleCount },
			],
			hypothesis: "合并的改动未带来预期收益，或引入了新的开销",
			expectedEffect: "回退后指标回到基线水平",
			suggestedFiles: [],
			verification: `回退后 24h 内 ${record.metricKey} 中位数回到 ≤ ${Math.round(record.baselineMs * 1.2 / 1000)}s`,
			riskClass: "observation",
		});
	}
	return proposals;
}

/** Scan merged evolution dispatches for regressions; main process only. */
export async function runEvolutionRegressionScan(): Promise<number> {
	const dispatches = readEvolutionDispatches();
	if (dispatches.length === 0) return 0;
	const { DatabaseSync } = await import("node:sqlite");
	const { listSuperagentWorkerRuns } = await import("@aether/superagent");
	const { databasePath } = await import("./paths.js");
	const db = new DatabaseSync(databasePath, { readOnly: true });
	let mergedTaskIds: string[];
	try {
		mergedTaskIds = listSuperagentWorkerRuns(db, ["merged"]).map((run) => run.taskId);
	} finally {
		db.close();
	}
	if (mergedTaskIds.length === 0) return 0;
	const proposals = evaluateEvolutionRegressions(readRecentEvolutionSamples(), dispatches, mergedTaskIds);
	if (proposals.length === 0) return 0;
	const { upsertProactiveActionCard } = await import("./storage.js");
	let raised = 0;
	for (const proposal of proposals) {
		const ok = upsertProactiveActionCard({
			id: proposal.id,
			title: proposal.title,
			summary: proposal.summary,
			actionType: "evolution_proposal",
			payload: { kind: "evolution_proposal", proposal },
			cooldownMs: 24 * 60 * 60 * 1000,
		});
		if (ok) raised += 1;
	}
	return raised;
}
