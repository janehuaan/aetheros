import type { AgentMessage } from "@earendil-works/pi-agent-core";

import { getAppSettings } from "../conversation-config.js";
import { appendCompaction, appendCompactionTrim, readAgentHistory } from "../journal.js";
import { historyChars, messageChars, trimLaneHistory } from "./history-trim.js";
import { loadAetherPiModelConfig, parseModelReference, type AetherPiModelEntry } from "./model-config.js";
import { compactPiHistory } from "./pi.js";

/**
 * Compaction of long conversations, driven by the `autoCompact` setting.
 *
 * The switch has existed in Settings for a while but nothing read it, so histories only grew and
 * every turn shipped a bigger prompt — which is exactly what makes an upstream slow enough to look
 * dead. The budget combines model capacity with measured history characters and previous provider
 * input usage. Previous cached input is included when estimating hidden prompt overhead.
 *
 * Compaction is best-effort: a failure logs and lets the turn proceed with the history it had.
 */

/** Character fallback used when model context metadata is unavailable. */
export const DEFAULT_AUTO_COMPACT_CHARS = 150_000;
/**
 * Hard ceiling for the automatic context budget, independent of the model window.
 *
 * A 1M-token catalogue entry is a capability, not a target. Deriving the threshold from 80% of
 * the window let real sessions grow to hundreds of thousands of tokens and never compact (only
 * 4 of 165 local sessions had ever compacted), so every tool round tripped the whole transcript.
 * 160k characters is roughly 80k mixed-language tokens: still far beyond a typical multi-step
 * coding turn, while keeping prefill and cache costs bounded.
 */
export const MAX_AUTO_COMPACT_CHARS = 160_000;
/** Pi refuses to compact at four turns or fewer, and a short chat does not need a summary. */
const MIN_USER_TURNS = 5;
/**
 * After a failed summarization, do not pay for another attempt on every turn.
 *
 * With the budget capped, far more long sessions reach the compaction path. A provider outage
 * would otherwise add one failed model call (tens of seconds) to every single turn. During the
 * cooldown the mechanical trim still keeps the prompt bounded.
 */
const COMPACTION_FAILURE_COOLDOWN_MS = 10 * 60_000;
const compactionFailureCooldown = new Map<string, number>();

export type AutoCompactSession = { cwd: string; model?: string; thinkingLevel?: string };

export { messageChars, historyChars, trimLaneHistory } from "./history-trim.js";

export type ContextBudgetOptions = {
	thresholdChars?: number;
	contextWindow?: number;
	maxHistoryBytes?: number;
	reserveTokens?: number;
	prompt?: string;
	modelId?: string;
	providerId?: string;
};

/** Mixed-language estimate, including CJK text and tool JSON. */
function estimatedTokens(chars: number): number { return Math.ceil(chars / 2); }

export function autoCompactPlan(history: readonly unknown[], options: ContextBudgetOptions = {}) {
	const chars = historyChars(history);
	const userTurns = history.filter((message) => Boolean(message) && typeof message === "object" && (message as { role?: unknown }).role === "user").length;
	const toolResults = history.filter((message) => Boolean(message) && typeof message === "object" && (message as { role?: unknown }).role === "toolResult").length;
	const window = options.contextWindow;
	const windowTokens = window && Number.isFinite(window) && window > 0 ? window : undefined;
	let overheadTokens = 0;
	/** Samples clamped because they came from a call that already overflowed the window. */
	let overheadRejected = 0;
	let prefixChars = 0;
	for (const message of history) {
		const assistant = message as { role?: string; model?: string; provider?: string; usage?: { input?: number; cacheRead?: number; cacheWrite?: number } } | null;
		if (assistant?.role === "assistant" && assistant.usage
			&& (!options.modelId || assistant.model === options.modelId)
			&& (!options.providerId || assistant.provider === options.providerId)) {
			const usage = assistant.usage;
			const input = (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
			// A call that already overflowed the window reports an `input` far past it, so subtracting
			// the prefix yields an "overhead" the size of the whole conversation. Left unbounded it
			// drives the threshold to zero and trims the history down to two messages — the 2026-12-06
			// incident. It is still a lower hint though: discarding it outright makes a small window
			// look roomier than a large one, so keep it and cap it at what the window can hold.
			if (Number.isFinite(input) && input > 0) {
				const sample = input - estimatedTokens(prefixChars);
				if (windowTokens && input > windowTokens * 0.95) {
					overheadRejected += 1;
					overheadTokens = Math.max(overheadTokens, Math.min(sample, Math.floor(windowTokens * 0.6)));
				} else {
					overheadTokens = Math.max(overheadTokens, sample);
				}
			}
		}
		prefixChars += messageChars(message);
	}
	// The reported overhead stays honest for diagnostics; only the budget calculation caps it, so a
	// genuinely large system prompt or tool schema cannot drive the threshold to zero either.
	const effectiveOverhead = windowTokens ? Math.min(overheadTokens, Math.floor(windowTokens * 0.6)) : overheadTokens;
	const contextThreshold = windowTokens
		? Math.max(0, Math.floor((windowTokens * 0.8 - Math.max(effectiveOverhead, windowTokens * 0.1)
			- (options.reserveTokens ?? 8192) - estimatedTokens(options.prompt?.length ?? 0)) * 2))
		: DEFAULT_AUTO_COMPACT_CHARS;
	// A zero threshold means "trim down to the minimum", which is how one bad sample once cut a
	// 671k-char history down to two messages. Keep a small floor so compaction always has room.
	const floorChars = windowTokens ? Math.floor(windowTokens * 0.05 * 2) : 0;
	const threshold = Math.max(floorChars, Math.min(options.thresholdChars ?? contextThreshold, contextThreshold, MAX_AUTO_COMPACT_CHARS));
	const bytes = Buffer.byteLength(JSON.stringify(history, (_key, value) =>
		value && typeof value === "object" && value.type === "image" ? { type: "image" } : value), "utf8");
	const byteLimit = options.maxHistoryBytes;
	const bytePressure = byteLimit !== undefined && byteLimit > 0 && bytes + Buffer.byteLength(options.prompt ?? "", "utf8") > byteLimit;
	const overBudget = chars > threshold || bytePressure;
	return {
		chars, bytes, byteLimit, userTurns, toolResults, threshold, overheadTokens, overheadRejected,
		needed: overBudget && userTurns > MIN_USER_TURNS,
		trimNeeded: overBudget && userTurns <= MIN_USER_TURNS && toolResults > 0,
	};
}

/**
 * Compact when the conversation outgrew the budget, and hand back the history to run the turn with.
 * The caller must use the returned array: a successful compaction rewrites the journal.
 */
export async function autoCompactIfNeeded(
	sessionId: string,
	session: AutoCompactSession,
	history: AgentMessage[],
	options: ContextBudgetOptions & {
		appSettings?: Promise<Record<string, unknown>>;
		onEvent?: (event: Record<string, unknown>) => void;
	} = {},
): Promise<AgentMessage[]> {
	let enabled = true;
	let configuredThreshold = options.thresholdChars;
	try {
		const settings = options.appSettings ? await options.appSettings : await getAppSettings();
		if (settings.autoCompact === false) enabled = false;
		if (configuredThreshold === undefined && typeof settings.autoCompactChars === "number" && settings.autoCompactChars > 0) {
			configuredThreshold = settings.autoCompactChars;
		}
	} catch (error) {
		console.warn(`[auto-compact] could not read settings for ${sessionId}: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (!enabled) return history;

	const config = await loadAetherPiModelConfig().catch((error) => {
		console.warn(`[auto-compact] could not read model config for ${sessionId}: ${error instanceof Error ? error.message : String(error)}`);
		return undefined;
	});
	if (!config) return history;
	const candidates = config.providers.flatMap((provider) => provider.models
		.filter((model) => model.id === session.model)
		.map((model) => ({ providerId: provider.providerId, modelId: model.id })));
	const reference = session.model
		? parseModelReference(session.model, config.providers) ?? (candidates.length === 1 ? candidates[0] : undefined)
		: config.defaultModel;
	const provider = config.providers.find((entry) => entry.providerId === reference?.providerId);
	const model = provider?.models.find((entry) => entry.id === reference?.modelId);
	const plan = autoCompactPlan(history, {
		...options,
		contextWindow: model?.contextWindow,
		maxHistoryBytes: model?.maxHistoryBytes,
		reserveTokens: model?.maxTokens,
		modelId: model?.id,
		providerId: provider?.providerId,
		...(configuredThreshold !== undefined ? { thresholdChars: configuredThreshold } : {}),
	});
	if (!plan.needed && !plan.trimNeeded) return history;

	// A recent summarizer failure: keep the budget with the mechanical trim instead of retrying
	// the model call on every turn of this conversation.
	if (plan.needed && (compactionFailureCooldown.get(sessionId) ?? 0) > Date.now()) {
		const targetChars = Math.max(1_000, Math.round(Math.min(plan.threshold * 0.75, plan.byteLimit ? plan.byteLimit / 4 : Infinity)));
		const diet = trimLaneHistory(history, { maxChars: targetChars });
		if (diet.elided > 0 && diet.after < diet.before) {
			options.onEvent?.({ type: "compaction_finished", mode: "cooldown_trim", chars: diet.before, summaryChars: diet.after, elided: diet.elided, auto: true });
			try { await appendCompactionTrim(sessionId, targetChars); }
			catch (error) { console.warn(`[auto-compact] ${sessionId}: could not persist the cooldown trim budget: ${error instanceof Error ? error.message : String(error)}`); }
			return diet.history;
		}
		return history;
	}

	// Few user turns (<= 5) bloated by dozens of bulky tool outputs: Pi's branch summarizer
	// refuses to compact <= 4 user turns, so elide older tool payloads while preserving recent tail.
	if (plan.trimNeeded) {
		const targetChars = Math.max(1_000, Math.round(Math.min(plan.threshold * 0.75, plan.byteLimit ? plan.byteLimit / 4 : Infinity)));
		const diet = trimLaneHistory(history, { maxChars: targetChars });
		if (diet.elided > 0 && diet.after < diet.before) {
			options.onEvent?.({ type: "compaction_finished", mode: "tool_trim", chars: diet.before, summaryChars: diet.after, elided: diet.elided, auto: true });
			console.warn(`[auto-compact] ${sessionId}: tool-heavy session trimmed ${diet.before} → ${diet.after} chars (${diet.elided} elided, ${plan.userTurns} user turns, ${plan.toolResults} tool results)`);
			try { await appendCompactionTrim(sessionId, targetChars); }
			catch (error) { console.warn(`[auto-compact] ${sessionId}: could not persist the trim budget: ${error instanceof Error ? error.message : String(error)}`); }
			return diet.history;
		}
		return history;
	}

	options.onEvent?.({ type: "compaction_started", chars: plan.chars, bytes: plan.bytes, byteLimit: plan.byteLimit, threshold: plan.threshold, auto: true });
	try {
		const config = await loadAetherPiModelConfig();
		const model = session.model ? parseModelReference(session.model, config.providers) ?? session.model : undefined;
		const result = await compactPiHistory({
			cwd: session.cwd,
			history,
			// Compaction is a pure history summary: skip extension, MCP, browser, and skill loading
			// so this second model session does not add avoidable setup time before the actual turn.
			textOnly: true,
			...(model ? { model } : {}),
			...(session.thinkingLevel ? { thinkingLevel: session.thinkingLevel } : {}),
			customInstructions: "Summarize this long working session for a coding agent that must continue it: keep decisions, file paths, commands, unresolved problems and user preferences; drop pleasantries and restatements.",
		});
		if (result.status !== "compacted") return history;
		await appendCompaction(sessionId, result.summary, result.droppedUserTurns);
		const compacted = await readAgentHistory(sessionId);
		options.onEvent?.({ type: "compaction_finished", summaryChars: result.summaryChars, droppedUserTurns: result.droppedUserTurns, chars: plan.chars, auto: true });
		console.warn(`[auto-compact] ${sessionId}: ${plan.chars} chars → ${result.summaryChars} char summary, dropped ${result.droppedUserTurns} turns`);

		// Pi decides how many turns to drop, and its choice does not have to close the gap to the
		// budget. This session hit that repeatedly: 1.2M chars, Pi dropped 19 turns each time leaving
		// ~477k, the budget was ~167k — so every turn compacted again, each one an LLM call that froze
		// the UI for ~30s. Close the remaining gap mechanically: trim older tool payloads until the
		// result fits, keeping the recent tail intact. Summary (semantics) first, trim (arithmetic)
		// second, and the loop is guaranteed to converge.
		// `model` here may be the raw "provider/model" string; the plan needs the catalogue entry.
		const fullModel: AetherPiModelEntry | undefined =
			reference ? provider?.models.find((entry) => entry.id === reference.modelId) : undefined;
		const afterPlan = autoCompactPlan(compacted, {
			...options,
			contextWindow: fullModel?.contextWindow,
			maxHistoryBytes: fullModel?.maxHistoryBytes,
			reserveTokens: fullModel?.maxTokens,
			modelId: fullModel?.id,
			providerId: provider?.providerId,
			...(configuredThreshold !== undefined ? { thresholdChars: configuredThreshold } : {}),
		});
		compactionFailureCooldown.delete(sessionId);
		if (!afterPlan.needed && !afterPlan.trimNeeded) return compacted;
		const targetChars = Math.max(1_000, Math.round(Math.min(afterPlan.threshold * 0.75, afterPlan.byteLimit ? afterPlan.byteLimit / 4 : Infinity)));
		const diet = trimLaneHistory(compacted, { maxChars: targetChars });
		if (diet.elided > 0 && diet.after < diet.before) {
			console.warn(`[auto-compact] ${sessionId}: summary still over budget (${afterPlan.chars} chars), trimmed to ${diet.after}`);
			// Persist the budget, not the trimmed array: without it the next read handed the same
			// 600k chars back and every turn compacted again.
			await appendCompactionTrim(sessionId, targetChars);
			return diet.history;
		}
		return compacted;
	} catch (error) {
		// A failed compaction must not cost the user their turn: fall through with the old history.
		const message = error instanceof Error ? error.message : String(error);
		compactionFailureCooldown.set(sessionId, Date.now() + COMPACTION_FAILURE_COOLDOWN_MS);
		console.warn(`[auto-compact] ${sessionId}: compaction failed, continuing uncompacted: ${message}`);
		options.onEvent?.({ type: "compaction_failed", message, auto: true });
		return history;
	}
}
