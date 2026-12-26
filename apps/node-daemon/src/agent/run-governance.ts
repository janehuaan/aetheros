import { createHash } from "node:crypto";

export type PiRunBudget = {
	maxDurationMs?: number;
	maxToolCalls?: number;
	maxTotalTokens?: number;
	maxRepeatedToolCalls?: number;
	maxOscillationCycles?: number;
};

/** Hard guardrails for any Pi run that has not selected a narrower profile. */
export const DEFAULT_PI_RUN_BUDGET: Readonly<Required<PiRunBudget>> = Object.freeze({
	maxDurationMs: 10 * 60 * 1000,
	maxToolCalls: 15,
	maxTotalTokens: 30_000,
	maxRepeatedToolCalls: 3,
	maxOscillationCycles: 3,
});
/**
 * Worker lanes (Auto-Pilot / evolution) run multi-step, file-heavy turns. The
 * DEFAULT guard (15 tool calls / 30k tokens / 10 min) is for short interactive
 * bursts; a review pass over this repo read 16 tool calls and burned 37.7k in one
 * turn before being killed (two observed evolution-dispatch failures). The
 * task-level budget still bounds the total, so these only raise the per-turn
 * ceiling for worker lanes.
 */
export const WORKER_RUN_TOKENS = 120_000;

export const WORKER_RUN_TOOL_CALLS = 240;
export const WORKER_RUN_MS = 30 * 60_000;
/** Base budget for worker lanes: the DEFAULT interactive caps (15 tool calls) are
 *  for short bursts; file-heavy review passes need far more. The task-level
 *  budget still bounds the total. */
export const WORKER_BASE_BUDGET: Readonly<Required<PiRunBudget>> = Object.freeze({
	maxToolCalls: WORKER_RUN_TOOL_CALLS,
	maxTotalTokens: WORKER_RUN_TOKENS,
	maxDurationMs: WORKER_RUN_MS,
	maxRepeatedToolCalls: 3,
	maxOscillationCycles: 3,
});
export const MAX_INTERACTIVE_TOOL_CALLS = 1000;
/** Ceiling for one interactive turn: long agent work is normal, an eight-hour hang is not. */
export const INTERACTIVE_RUN_MS = 6 * 60 * 60_000;
/**
 * Token envelope for one interactive (personal) run.
 *
 * There is none. A turn is bounded by the operator's own daily ledger and by the tool/time budget,
 * not by a token number: Aether's system prompt alone is ~50k tokens and a real agent turn crosses
 * millions once tools keep feeding results back. `undefined` = no per-turn ceiling; autonomous
 * background runs keep DEFAULT_PI_RUN_BUDGET so a runaway loop still terminates.
 */
export const INTERACTIVE_RUN_TOKENS: number | undefined = undefined;

/** The hard platform envelope applies after caller/task-specific budgets are merged. */
export function enforceHardRunLimits(budget: PiRunBudget, maxToolCalls = DEFAULT_PI_RUN_BUDGET.maxToolCalls, maxTokens = DEFAULT_PI_RUN_BUDGET.maxTotalTokens, maxDurationMs = DEFAULT_PI_RUN_BUDGET.maxDurationMs): PiRunBudget {
	const toolCap = Math.max(1, Math.min(MAX_INTERACTIVE_TOOL_CALLS, Math.trunc(maxToolCalls)));
	const requestedTools = typeof budget.maxToolCalls === "number" && Number.isFinite(budget.maxToolCalls) && budget.maxToolCalls > 0 ? Math.trunc(budget.maxToolCalls) : toolCap;
	const requestedMs = typeof budget.maxDurationMs === "number" && Number.isFinite(budget.maxDurationMs) && budget.maxDurationMs > 0 ? budget.maxDurationMs : DEFAULT_PI_RUN_BUDGET.maxDurationMs;
	const requestedTokens = typeof budget.maxTotalTokens === "number" && Number.isFinite(budget.maxTotalTokens) && budget.maxTotalTokens > 0 ? Math.trunc(budget.maxTotalTokens) : undefined;
	return { ...budget, maxToolCalls: Math.min(toolCap, requestedTools), maxDurationMs: Math.min(maxDurationMs, requestedMs), ...(requestedTokens === undefined ? {} : { maxTotalTokens: Math.min(maxTokens, requestedTokens) }) };
}

/** Interactive settings may lower these limits; zero restores the interactive ceiling. */
export function interactiveRunBudget(settings: { turnToolBudget?: unknown; turnTimeBudgetSecs?: unknown }): PiRunBudget {
	const configuredTools = typeof settings.turnToolBudget === "number" && Number.isFinite(settings.turnToolBudget) && settings.turnToolBudget >= 0 ? Math.trunc(settings.turnToolBudget) : MAX_INTERACTIVE_TOOL_CALLS;
	const tools = configuredTools === 0 ? MAX_INTERACTIVE_TOOL_CALLS : Math.min(configuredTools, MAX_INTERACTIVE_TOOL_CALLS);
	const configuredSeconds = typeof settings.turnTimeBudgetSecs === "number" && Number.isFinite(settings.turnTimeBudgetSecs) && settings.turnTimeBudgetSecs >= 0 ? settings.turnTimeBudgetSecs : 0;
	const ceilingSeconds = INTERACTIVE_RUN_MS / 1000;
	const seconds = configuredSeconds === 0 ? ceilingSeconds : Math.min(configuredSeconds, ceilingSeconds);
	return {
		maxToolCalls: tools,
		maxDurationMs: seconds * 1000,
		maxRepeatedToolCalls: DEFAULT_PI_RUN_BUDGET.maxRepeatedToolCalls,
		maxOscillationCycles: DEFAULT_PI_RUN_BUDGET.maxOscillationCycles,
	};
}

export type PiRunUsage = { toolCalls: number; totalTokens: number; elapsedMs: number };

/** Deterministic counters shared by the Pi event loop and managed task runtime. */
export function createRunGovernance(budget: PiRunBudget = {}, startedAt = Date.now()) {
	for (const [name, value] of Object.entries({ maxDurationMs: budget.maxDurationMs, maxToolCalls: budget.maxToolCalls, maxTotalTokens: budget.maxTotalTokens, maxRepeatedToolCalls: budget.maxRepeatedToolCalls, maxOscillationCycles: budget.maxOscillationCycles })) {
		if (value !== undefined && (!Number.isFinite(value) || value <= 0)) throw new Error(`${name} must be a positive finite number`);
	}
	let toolCalls = 0;
	let totalTokens = 0;
	let lastToolSignature = "";
	let repeatedToolCalls = 0;
	const recentToolSignatures: string[] = [];
	const pendingCalls = new Map<string, string>();
	/** Tool calls whose arguments never parsed. Their `args` reach us as `{}`,
	 *  so counting them as "the same call again" would be a lie: the model asked
	 *  for something different each time and the provider corrupted the JSON. */
	const unparseableCallIds = new Set<string>();
	let malformedToolCalls = 0;
	let lastMalformedTool = "";
	let violation: string | undefined;
	/**
	 * Time a run spends blocked on a human (`ask_user`, approval cards) is not agent work.
	 * Charge it to nobody: the budget clock keeps counting the model and the tools only.
	 */
	let blockDepth = 0;
	let blockedSince = 0;
	let blockedMs = 0;
	const beginBlock = (now = Date.now()): void => { if (blockDepth++ === 0) blockedSince = now; };
	const endBlock = (now = Date.now()): void => {
		if (blockDepth === 0) return;
		if (--blockDepth === 0) { blockedMs += Math.max(0, now - blockedSince); blockedSince = 0; }
	};
	const elapsedMs = (now = Date.now()): number => Math.max(0, now - startedAt - blockedMs - (blockDepth > 0 ? Math.max(0, now - blockedSince) : 0));
	const repeatLimit = Math.max(2, Math.min(20, Math.trunc(budget.maxRepeatedToolCalls ?? 3)));
	const oscillationCycles = Math.max(2, Math.min(6, Math.trunc(budget.maxOscillationCycles ?? 3)));
	const expire = (reason: string): void => { violation ??= reason; };
	const stableJson = (value: unknown): string => {
		if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
		if (value && typeof value === "object") {
			return `{${Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(",")}}`;
		}
		return JSON.stringify(value) ?? "undefined";
	};
	const oscillationPeriod = (): number | undefined => {
		for (const period of [2, 3, 4]) {
			const length = period * oscillationCycles;
			if (recentToolSignatures.length < length) continue;
			const sample = recentToolSignatures.slice(-length);
			const pattern = sample.slice(0, period);
			if (new Set(pattern).size !== period) continue;
			if (sample.every((signature, index) => signature === pattern[index % period])) return period;
		}
		return undefined;
	};

	const observe = (raw: unknown): string | undefined => {
		if (violation || !raw || typeof raw !== "object") return violation;
		const event = raw as Record<string, unknown>;
		if (event.type === "tool_execution_start") {
			toolCalls += 1;
			const name = typeof event.toolName === "string" ? event.toolName : "unknown";
			if (budget.maxToolCalls !== undefined && toolCalls > budget.maxToolCalls) {
				violation = `Pi run exceeded the ${budget.maxToolCalls}-tool-call budget`;
			} else if (unparseableCallIds.has(String(event.toolCallId))) {
				// The provider handed over tool arguments that never parsed, so the
				// runtime received `{}`. The model is not repeating one action — it is
				// retrying a call that keeps arriving broken. Say so, and keep these
				// out of the repeat/oscillation counters.
				malformedToolCalls += 1;
				lastMalformedTool = name;
				if (malformedToolCalls >= repeatLimit) {
					violation = `Pi run issued ${malformedToolCalls} ${lastMalformedTool} tool calls whose arguments could not be parsed; the provider is returning corrupted tool-call JSON, not a repeated action`;
				}
			} else {
				malformedToolCalls = 0;
				let args = "";
				try { args = stableJson(event.args ?? {}); } catch { args = "[unserializable]"; }
				const signature = createHash("sha256").update(`${name}\0${args}`).digest("hex");
				pendingCalls.set(String(event.toolCallId), signature);
			}
		} else if (event.type === "tool_execution_end") {
			const id = String(event.toolCallId);
			const signature = pendingCalls.get(id);
			pendingCalls.delete(id);
			// A repeated invocation is not evidence of a loop: reads, polling and
			// retries may all be useful. Only identical failed outcomes count.
			if (!event.isError || !signature) {
				lastToolSignature = "";
				repeatedToolCalls = 0;
				recentToolSignatures.length = 0;
			} else {
				let result: string;
				try { result = stableJson(event.result); } catch { result = "[unserializable]"; }
				const outcome = createHash("sha256").update(signature + "\0" + result).digest("hex");
				if (outcome === lastToolSignature) repeatedToolCalls += 1;
				else { lastToolSignature = outcome; repeatedToolCalls = 1; }
				recentToolSignatures.push(outcome);
				if (recentToolSignatures.length > 24) recentToolSignatures.shift();
				if (repeatedToolCalls >= repeatLimit) violation = `Pi run received the same tool error ${repeatedToolCalls} times without progress`;
				else {
					const period = oscillationPeriod();
					if (period) violation = `Pi run entered a period-${period} failed-tool oscillation for ${oscillationCycles} cycles without progress`;
				}
			}
		} else if (event.type === "message_end") {
			const message = event.message as { role?: unknown; content?: unknown; usage?: { totalTokens?: unknown } } | undefined;
			if (message?.role === "assistant") {
				if (Array.isArray(message.content)) {
					for (const block of message.content) {
						const call = block as Record<string, unknown>;
						if ((call.type === "toolCall" || call.type === "tool_use")
							&& typeof call.id === "string" && call.id
							&& call.argumentsError) {
							unparseableCallIds.add(call.id);
						}
					}
				}
				if (typeof message.usage?.totalTokens === "number" && Number.isFinite(message.usage.totalTokens)) {
					totalTokens += Math.max(0, Math.trunc(message.usage.totalTokens));
					if (budget.maxTotalTokens !== undefined && totalTokens > budget.maxTotalTokens) violation = `Pi run exceeded the ${budget.maxTotalTokens}-token budget`;
				}
			}
		}
		if (!violation && budget.maxDurationMs !== undefined && elapsedMs() > budget.maxDurationMs) violation = `Pi run exceeded the ${budget.maxDurationMs}ms time budget`;
		return violation;
	};

	return {
		observe,
		expire,
		beginBlock,
		endBlock,
		isBlocked: () => blockDepth > 0,
		elapsedMs,
		get violation() { return violation; },
		usage(now = Date.now()): PiRunUsage { return { toolCalls, totalTokens, elapsedMs: elapsedMs(now) }; },
	};
}

/**
 * A run's wall-clock budget that stops charging while the run waits on a human.
 *
 * `beginWait`/`endWait` are reference-counted: nested dialogs extend one block instead of
 * releasing it early, and every release re-arms the deadline from the time actually used.
 */
export function createBudgetClock(
	governance: Pick<ReturnType<typeof createRunGovernance>, "expire" | "elapsedMs" | "beginBlock" | "endBlock">,
	maxDurationMs: number | undefined,
	onExpire: () => void,
): { beginWait(): void; endWait(): void; dispose(): void } {
	let timer: NodeJS.Timeout | undefined;
	let depth = 0;
	const arm = (): void => {
		if (timer) { clearTimeout(timer); timer = undefined; }
		if (maxDurationMs === undefined) return;
		const remaining = maxDurationMs - governance.elapsedMs();
		if (remaining <= 0) { governance.expire(`Pi run exceeded the ${maxDurationMs}ms time budget`); onExpire(); return; }
		timer = setTimeout(() => { governance.expire(`Pi run exceeded the ${maxDurationMs}ms time budget`); onExpire(); }, remaining);
		timer.unref?.();
	};
	arm();
	return {
		beginWait: () => {
			if (depth++ > 0) return;
			governance.beginBlock();
			if (timer) { clearTimeout(timer); timer = undefined; }
		},
		endWait: () => {
			if (depth === 0) return;
			if (--depth > 0) return;
			governance.endBlock();
			arm();
		},
		dispose: () => { if (timer) clearTimeout(timer); timer = undefined; },
	};
}
