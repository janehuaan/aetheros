import { readdir, readFile, rename, stat, writeFile, mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { dataDir } from "./paths.js";
import { withDeadline } from "./bounded-io.js";

const COOLDOWN_MS = 600_000;
const MAX_FILE_BYTES = 1_500_000;
const MAX_SESSIONS = 12;
const GRID_STEPS = 80;
const PARALLELISM = 4;

type Failure = "ok" | "repairable" | "hard";
export type DreamContext = "quick_fix" | "refactor" | "exploration" | "general";
type Node = { id: string; parent: string | null; branch: number; step: number; cmd: string; score: number; failure: Failure; churn: number };
type Tree = { root: string; nodes: Map<string, Node>; context: DreamContext };
type Metrics = { discovery_quality: number; total_probes: number; decision_rounds: number; parallelism_efficiency: number; total_churn: number; counterfactual_speedup: number; pareto_reward: number };
type DreamInsights = { highFailureTools: Array<{ tool: string; failureRate: number; failures: number; total: number }>; recommendedStance: "exploit_fast" | "balanced" | "explore_broad" };
type State = { version: number; optimalBeta: number; contextualBetas: Record<string, number>; lastMetrics: Metrics | null; lastDreamTimeMs: number | null; insights?: DreamInsights | null };

let autoSchedulerEnabled = false;
let lastAutoCheckMs: number | null = null;
const DEFAULT_IDLE_INTERVAL_MS = 15 * 60_000;

function number(value: unknown, fallback = 0): number {
	return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

async function readJson(path: string): Promise<Record<string, unknown>> {
	try { const value: unknown = JSON.parse(await readFile(path, "utf8")); return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}; }
	catch { return {}; }
}

async function loadState(): Promise<State> {
	const raw = await readJson(join(dataDir, "jev_dream_state.json"));
	const contextual = raw.contextualBetas ?? raw.contextual_betas;
	const metrics = raw.lastMetrics ?? raw.last_metrics;
	let legacyDream: Record<string, unknown> = {};
	if (raw.optimalBeta === undefined && raw.optimal_beta === undefined) {
		const telemetry = await readJson(join(dataDir, "jev_telemetry.json"));
		const dreams = telemetry.recentDreams ?? telemetry.recent_dreams;
		if (Array.isArray(dreams) && dreams[0] && typeof dreams[0] === "object") legacyDream = dreams[0] as Record<string, unknown>;
	}
	const fallbackMetrics = Object.keys(legacyDream).length ? {
		discovery_quality: number(legacyDream.discoveryQuality ?? legacyDream.discovery_quality),
		total_probes: number(legacyDream.totalNodes ?? legacyDream.total_nodes),
		decision_rounds: number(legacyDream.decisionRounds ?? legacyDream.decision_rounds),
		parallelism_efficiency: number(legacyDream.parallelismEfficiency ?? legacyDream.parallelism_efficiency),
		total_churn: number(legacyDream.totalChurn ?? legacyDream.total_churn),
		counterfactual_speedup: number(legacyDream.counterfactualSpeedup ?? legacyDream.counterfactual_speedup, 1),
		pareto_reward: number(legacyDream.paretoReward ?? legacyDream.pareto_reward),
	} : null;
	return {
		version: 1,
		optimalBeta: Math.max(0, Math.min(1, number(raw.optimalBeta ?? raw.optimal_beta ?? legacyDream.optimalBeta ?? legacyDream.optimal_beta, 0.2))),
		contextualBetas: contextual && typeof contextual === "object" && !Array.isArray(contextual) ? contextual as Record<string, number> : (legacyDream.contextualBetas as Record<string, number> | undefined) ?? {},
		lastMetrics: metrics && typeof metrics === "object" ? metrics as Metrics : fallbackMetrics,
		lastDreamTimeMs: typeof (raw.lastDreamTimeMs ?? raw.last_dream_time_ms ?? legacyDream.timestamp) === "number" ? number(raw.lastDreamTimeMs ?? raw.last_dream_time_ms ?? legacyDream.timestamp) : null,
		insights: raw.insights && typeof raw.insights === "object" && !Array.isArray(raw.insights) ? raw.insights as DreamInsights : null,
	};
}

export function loopBreakerThresholdForBeta(beta: number): number {
	return beta <= 0.3 ? 2 : beta >= 0.7 ? 4 : 3;
}

export async function getJevDreamerStatus(): Promise<Record<string, unknown>> {
	const state = await loadState();
	return {
		enabled: true,
		optimal_beta: state.optimalBeta,
		contextual_betas: state.contextualBetas,
		loop_breaker_threshold: loopBreakerThresholdForBeta(state.optimalBeta),
		last_metrics: state.lastMetrics,
		last_dream_time_ms: state.lastDreamTimeMs,
		insights: state.insights ?? null,
		auto_scheduler: {
			enabled: autoSchedulerEnabled,
			idle_interval_ms: DEFAULT_IDLE_INTERVAL_MS,
			last_auto_check_ms: lastAutoCheckMs,
		},
		search_method: "deterministic_grid",
		search_candidates: GRID_STEPS + 1,
		search_resolution: 1 / GRID_STEPS,
	};
}

async function walk(directory: string, out: string[]): Promise<void> {
	let entries;
	try { entries = await readdir(directory, { withFileTypes: true }); } catch { return; }
	for (const entry of entries) {
		const path = join(directory, entry.name);
		if (entry.isDirectory()) await walk(path, out);
		else if (entry.isFile() && entry.name.endsWith(".jsonl")) out.push(path);
	}
}

function contentText(value: unknown): string {
	if (typeof value === "string") return value;
	if (!Array.isArray(value)) return "";
	return value.flatMap((item) => item && typeof item === "object" && typeof (item as Record<string, unknown>).text === "string" ? [(item as Record<string, string>).text] : []).join("\n");
}

function classify(output: string, isError: boolean): Failure {
	if (!isError) return "ok";
	if (/(Segmentation fault|core dumped|fatal: not a git repository|command not found|Permission denied|panic: )/i.test(output)) return "hard";
	return "repairable";
}

function score(output: string, isError: boolean): number {
	if (isError) return classify(output, true) === "hard" ? 0 : 0.2;
	const warning = /(warning:|\bWARN\b|\bWARNING\b)/i.test(output) ? 0.05 : 0;
	if (/(test result:\s*ok|\b\d+\s+passed\b|all checks passed|BUILD SUCCESS|\bPASS\b)/i.test(output)) return Math.max(1 - warning, 0.85);
	if (/(Finished `?(dev|release|test)`? profile|✓ built in|webpack compiled successfully|Build succeeded|TSC completed with 0 errors)/i.test(output)) return Math.max(0.85 - warning, 0.7);
	if (/(\[\S+\s+[a-f0-9]{7,}\]|nothing to commit, working tree clean|\d+ files? changed,\s*\d+ insertions?)/i.test(output)) return Math.max(0.8 - warning, 0.65);
	return output.trim() ? Math.max(0.6 - warning, 0.4) : 0.4;
}

function churn(cmd: string, output: string): number {
	const match = /(\d+)\s+insertions?\(\+\)(?:,\s*(\d+)\s+deletions?\(-\))?/i.exec(output);
	if (match) return Number(match[1]) + Number(match[2] ?? 0);
	if (/write|edit/i.test(cmd)) return Math.max(5, Math.min(500, output.split(/\r?\n/).length));
	const patches = output.split(/\r?\n/).slice(0, 200).filter((line) => (/^[+-]/.test(line) && !/^(\+\+\+|---)/.test(line))).length;
	return patches;
}

export function inferDreamContext(prompt: string): DreamContext {
	if (/(refactor|重构|迁移|rewrite|migrate|architecture|重新设计)/i.test(prompt)) return "refactor";
	if (/(fix|bug|报错|修复|异常|error|crash|fail|patch|排查)/i.test(prompt)) return "quick_fix";
	if (/(search|explore|find|read|调研|查看|分析|benchmark|对比)/i.test(prompt)) return "exploration";
	return "general";
}

function inferContext(prompts: string[]): DreamContext {
	return inferDreamContext(prompts.join(" "));
}

async function parseTree(path: string): Promise<Tree | null> {
	const root = path.split(/[\\/]/).at(-1)!.replace(/\.jsonl$/, "") || "session_root";
	const nodes = new Map<string, Node>();
	nodes.set(root, { id: root, parent: null, branch: 0, step: 0, cmd: "root:init", score: 0, failure: "ok", churn: 0 });
	let step = 0; let branch = 0; let stableParent = root;
	const prompts: string[] = [];
	let source: string;
	try { source = await readFile(path, "utf8"); } catch { return null; }
	for (const line of source.split(/\r?\n/)) {
		if (!line.trim()) continue;
		let entry: Record<string, unknown>;
		try { entry = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
		if (entry.type !== "message" || !entry.message || typeof entry.message !== "object") continue;
		const message = entry.message as Record<string, unknown>;
		if (message.role === "user") {
			const prompt = contentText(message.content);
			if (prompt) prompts.push(prompt);
			stableParent = root; branch += 1; continue;
		}
		if (message.role !== "toolResult") continue;
		step += 1;
		const output = contentText(message.content);
		const bounded = output.length > 65_536 ? `${output.slice(0, 32_768)}\n... [Output truncated for replay analysis] ...\n${output.slice(-32_768)}` : output;
		const tool = typeof message.toolName === "string" ? message.toolName : "tool";
		const fail = classify(bounded, message.isError === true);
		const id = `${root}_step_${step}`;
		nodes.set(id, { id, parent: stableParent, branch, step, cmd: `tool:${tool}`, score: score(bounded, message.isError === true), failure: fail, churn: churn(`tool:${tool}`, bounded) });
		if (fail === "ok" && score(bounded, false) >= 0.4) stableParent = id;
		else branch += 1;
	}
	return { root, nodes, context: inferContext(prompts) };
}

function children(tree: Tree, parent: string): Node[] {
	return [...tree.nodes.values()].filter((node) => node.parent === parent).sort((a, b) => a.step - b.step);
}

function evaluate(tree: Tree, beta: number): Metrics {
	const revealed = new Set([tree.root]);
	const recent: number[] = [];
	let rounds = 0; let probes = 0;
	for (let guard = 0; guard < tree.nodes.size + 1 && revealed.size < tree.nodes.size; guard += 1) {
		const observed = [...revealed].map((id) => tree.nodes.get(id)!).filter(Boolean);
		const frontiers = observed.filter((node) => children(tree, node.id).some((child) => !revealed.has(child.id)));
		const roots = children(tree, tree.root).filter((node) => !revealed.has(node.id));
		const best = Math.max(0, ...observed.map((node) => node.score));
		recent.push(best); if (recent.length > 3) recent.shift();
		const patience = beta > 0.7 ? 5 : beta < 0.3 ? 2 : 3;
		if (recent.length >= patience && Math.abs(recent.at(-1)! - recent[0]!) < 1e-6 && best > 0 && beta < 0.8) break;
		const exploitation = frontiers.filter((node) => node.failure === "ok").sort((a, b) => b.score - a.score);
		const recovery = frontiers.find((node) => node.failure === "repairable");
		const batch: Node[] = []; const usedBranches = new Set<number>();
		if (recovery) { batch.push(recovery); usedBranches.add(recovery.branch); }
		const maxExploit = beta > 0.5 ? Math.ceil(PARALLELISM / 2) : PARALLELISM - batch.length;
		for (const node of exploitation) if (batch.length < PARALLELISM && batch.length < maxExploit && !usedBranches.has(node.branch)) { batch.push(node); usedBranches.add(node.branch); }
		for (const node of roots) if (batch.length < PARALLELISM && !batch.some((item) => item.id === node.id)) batch.push(node);
		for (const node of exploitation) if (batch.length < PARALLELISM && !batch.some((item) => item.id === node.id)) batch.push(node);
		if (!batch.length) break;
		rounds += 1;
		for (const parent of batch) {
			const next = children(tree, parent.id).find((child) => !revealed.has(child.id));
			if (next) { revealed.add(next.id); probes += 1; }
		}
	}
	const shown = [...revealed].map((id) => tree.nodes.get(id)!).filter(Boolean);
	const quality = Math.max(0, ...shown.map((node) => node.score));
	const totalChurn = shown.reduce((sum, node) => sum + node.churn, 0);
	const efficiency = rounds ? probes / rounds : 0;
	let sequential = 0; let counterfactual = 0; let streak = 0;
	for (const node of shown) {
		sequential += 1;
		if (/(read|grep|find|cat|ls|head|tail|stat)/i.test(node.cmd)) { streak += 1; if (streak === 1 || streak > PARALLELISM) { counterfactual += 1; streak = 1; } }
		else { counterfactual += 1; streak = 0; }
	}
	const speedup = counterfactual ? sequential / counterfactual : 1;
	return { discovery_quality: quality, total_probes: probes, decision_rounds: rounds, parallelism_efficiency: efficiency, total_churn: totalChurn, counterfactual_speedup: speedup, pareto_reward: quality - 0.005 * probes + 0.05 * efficiency - (totalChurn > 0 ? 0.015 * Math.log(1 + totalChurn) : 0) };
}

function optimize(trees: Tree[]): { beta: number; metrics: Metrics } {
	let bestBeta = 0.5;
	let bestMetrics: Metrics | null = null;
	for (let index = 0; index <= GRID_STEPS; index += 1) {
		const beta = index / GRID_STEPS;
		const results = trees.map((tree) => evaluate(tree, beta));
		const n = results.length || 1;
		const metrics: Metrics = {
			discovery_quality: results.reduce((sum, item) => sum + item.discovery_quality, 0) / n,
			total_probes: results.reduce((sum, item) => sum + item.total_probes, 0),
			decision_rounds: results.reduce((sum, item) => sum + item.decision_rounds, 0),
			parallelism_efficiency: results.reduce((sum, item) => sum + item.total_probes, 0) / Math.max(1, results.reduce((sum, item) => sum + item.decision_rounds, 0)),
			total_churn: results.reduce((sum, item) => sum + item.total_churn, 0),
			counterfactual_speedup: results.reduce((sum, item) => sum + item.counterfactual_speedup, 0) / n,
			pareto_reward: results.reduce((sum, item) => sum + item.pareto_reward, 0) / n,
		};
		if (!bestMetrics || metrics.pareto_reward > bestMetrics.pareto_reward) { bestBeta = beta; bestMetrics = metrics; }
	}
	return { beta: bestBeta, metrics: bestMetrics ?? { discovery_quality: 0, total_probes: 0, decision_rounds: 0, parallelism_efficiency: 0, total_churn: 0, counterfactual_speedup: 1, pareto_reward: 0 } };
}

async function atomicJson(path: string, value: unknown): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	const temp = `${path}.${process.pid}.tmp`;
	await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
	await rename(temp, path);
}

export async function triggerJevDreaming(): Promise<Record<string, unknown>> {
	const state = await loadState(); const now = Date.now();
	if (state.lastDreamTimeMs !== null && now - state.lastDreamTimeMs < COOLDOWN_MS) return { status: "skipped", reason: "cooldown_active", cooldown_remaining_secs: Math.ceil((COOLDOWN_MS - (now - state.lastDreamTimeMs)) / 1000), optimal_beta: state.optimalBeta };
	const paths: string[] = [];
	await walk(join(dataDir, "sessions"), paths);
	await walk(join(dataDir, "agent", "sessions"), paths);
	const usable: Array<{ path: string; modified: number; size: number }> = [];
	for (const path of paths) {
		try { const info = await stat(path); if (info.size < MAX_FILE_BYTES) usable.push({ path, modified: info.mtimeMs, size: info.size }); } catch { /* session removed during scan */ }
	}
	usable.sort((a, b) => b.modified - a.modified);
	const selected = usable.slice(0, MAX_SESSIONS);
	if (!selected.length) return { status: "skipped", reason: "no_sessions", message: "No session jsonl files found in directory", sessions_evaluated: 0, optimal_beta: state.optimalBeta };
	const parsed = (await Promise.all(selected.map((item) => parseTree(item.path)))).filter((tree): tree is Tree => tree !== null && tree.nodes.size > 1);
	const totalNodes = parsed.reduce((sum, tree) => sum + tree.nodes.size - 1, 0);
	const totalProbes = parsed.reduce((sum, tree) => sum + [...tree.nodes.values()].filter((node) => node.step > 0).length, 0);
	if (!parsed.length || !totalProbes) return { status: "skipped", reason: "no_usable_probes", message: "Found session files, but none contained usable exploration probes", sessions_evaluated: 0, files_considered: selected.length, optimal_beta: state.optimalBeta };
	if (totalProbes < 3) return { status: "skipped", reason: "insufficient_data", message: "At least three historical exploration probes are required before adapting policy", sessions_evaluated: parsed.length, total_nodes_replayed: totalProbes, minimum_probes: 3, optimal_beta: state.optimalBeta };
	const best = optimize(parsed);
	const groups = new Map<DreamContext, Tree[]>();
	for (const tree of parsed) groups.set(tree.context, [...(groups.get(tree.context) ?? []), tree]);
	const contextual: Record<string, number> = {};
	for (const [context, trees] of groups) contextual[context] = optimize(trees).beta;
	const toolCounts = new Map<string, { failures: number; total: number }>();
	for (const tree of parsed) {
		for (const node of tree.nodes.values()) {
			if (node.step <= 0) continue;
			const tool = node.cmd.replace(/^tool:/, "") || "tool";
			const current = toolCounts.get(tool) ?? { failures: 0, total: 0 };
			current.total += 1;
			if (node.failure !== "ok") current.failures += 1;
			toolCounts.set(tool, current);
		}
	}
	const highFailureTools = [...toolCounts.entries()]
		.filter(([, stats]) => stats.total >= 2 && stats.failures / stats.total >= 0.35)
		.map(([tool, stats]) => ({ tool, failureRate: Math.round((stats.failures / stats.total) * 100) / 100, failures: stats.failures, total: stats.total }))
		.sort((a, b) => b.failureRate - a.failureRate || b.failures - a.failures)
		.slice(0, 5);
	const insights: DreamInsights = {
		highFailureTools,
		recommendedStance: best.beta <= 0.3 ? "exploit_fast" : best.beta >= 0.7 ? "explore_broad" : "balanced",
	};
	const next: State = { version: 1, optimalBeta: best.beta, contextualBetas: contextual, lastMetrics: best.metrics, lastDreamTimeMs: now, insights };
	await atomicJson(join(dataDir, "jev_dream_state.json"), { version: 1, optimalBeta: next.optimalBeta, contextualBetas: next.contextualBetas, lastMetrics: next.lastMetrics, lastDreamTimeMs: now, insights });
	const telemetryPath = join(dataDir, "jev_telemetry.json");
	const telemetry = await readJson(telemetryPath);
	const history = Array.isArray(telemetry.recentDreams ?? telemetry.recent_dreams) ? (telemetry.recentDreams ?? telemetry.recent_dreams) as Array<Record<string, unknown>> : [];
	const record = { timestamp: now, sessionsEvaluated: parsed.length, totalNodes, optimalBeta: best.beta, paretoReward: best.metrics.pareto_reward, decisionRounds: best.metrics.decision_rounds, parallelismEfficiency: best.metrics.parallelism_efficiency, discoveryQuality: best.metrics.discovery_quality, totalChurn: best.metrics.total_churn, counterfactualSpeedup: best.metrics.counterfactual_speedup, contextualBetas: contextual, insights };
	await atomicJson(telemetryPath, { ...telemetry, recentDreams: [record, ...history].slice(0, 50) });
	return { status: "success", sessions_evaluated: parsed.length, cache_hits: 0, cache_misses: parsed.length, total_nodes_replayed: totalNodes, optimal_beta: best.beta, tested_beta_candidates: GRID_STEPS + 1, search_resolution: 1 / GRID_STEPS, reward_aggregation: "equal_mean_per_session", search_method: "deterministic_grid", minimum_probes: 3, max_sessions: MAX_SESSIONS, max_session_file_bytes: MAX_FILE_BYTES, contextual_betas: contextual, insights, latest_metrics: best.metrics };
}

export async function resolveDreamPolicy(prompt?: string): Promise<{
	context: DreamContext;
	beta: number;
	source: "contextual" | "global";
	loopBreakerThreshold: number;
	insights: DreamInsights | null;
}> {
	const state = await loadState();
	const context = prompt?.trim() ? inferDreamContext(prompt) : "general";
	const contextualBeta = state.contextualBetas[context];
	const hasContextual = typeof contextualBeta === "number" && Number.isFinite(contextualBeta);
	const beta = Math.max(0, Math.min(1, hasContextual ? contextualBeta : state.optimalBeta));
	return {
		context,
		beta,
		source: hasContextual ? "contextual" : "global",
		loopBreakerThreshold: loopBreakerThresholdForBeta(beta),
		insights: state.insights ?? null,
	};
}

export function startJevDreamScheduler(options: {
	isIdle: () => boolean;
	isBlocked?: () => boolean;
	intervalMs?: number;
}): () => void {
	const intervalMs = Math.max(100, options.intervalMs ?? DEFAULT_IDLE_INTERVAL_MS);
	autoSchedulerEnabled = true;
	let running = false;
	const tick = async () => {
		lastAutoCheckMs = Date.now();
		if (running || options.isBlocked?.() || !options.isIdle()) return;
		running = true;
		try {
			await withDeadline(triggerJevDreaming(), 5 * 60_000, "JEV dream");
		} catch (error) {
			console.error(`[jev-dreamer] background dream failed: ${error instanceof Error ? error.message : String(error)}`);
		} finally {
			running = false;
		}
	};
	const timer = setInterval(() => { void tick(); }, intervalMs);
	timer.unref();
	return () => {
		autoSchedulerEnabled = false;
		clearInterval(timer);
	};
}
