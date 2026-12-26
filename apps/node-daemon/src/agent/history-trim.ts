import type { AgentMessage } from "@earendil-works/pi-agent-core";

/**
 * Mechanical history trimming, shared by the compaction planner and the journal reader.
 *
 * It lives on its own so `journal.ts` can re-apply a persisted trim without importing the whole
 * compaction pipeline (which imports the journal back).
 */

/**
 * Text pressure of one message. Images are skipped: their base64 payload is not prompt growth.
 *
 * History is measured at least twice per turn (planning and byte accounting) and the same final
 * message objects are reused between reads, so the per-message count is cached. Messages are
 * replaced rather than mutated when they change.
 */
const messageCharsCache = new WeakMap<object, number>();

export function messageChars(message: unknown): number {
	if (!message || typeof message !== "object") return 0;
	const cached = messageCharsCache.get(message);
	if (cached !== undefined) return cached;
	const value = message as Record<string, unknown>;
	let total = 0;
	if (typeof value.content === "string") total += value.content.length;
	else if (Array.isArray(value.content)) {
		for (const block of value.content) {
			if (!block || typeof block !== "object") continue;
			const part = block as Record<string, unknown>;
			if (part.type === "image") continue;
			if (typeof part.text === "string") total += part.text.length;
			if (typeof part.thinking === "string") total += part.thinking.length;
			if (typeof part.arguments === "string") total += part.arguments.length;
			else if (part.arguments && typeof part.arguments === "object") total += JSON.stringify(part.arguments).length;
		}
	}
	if (Array.isArray(value.toolCalls)) {
		for (const call of value.toolCalls) {
			const args = (call as { function?: { arguments?: unknown } } | null)?.function?.arguments;
			if (typeof args === "string") total += args.length;
		}
	}
	messageCharsCache.set(message, total);
	return total;
}

export function historyChars(history: readonly unknown[]): number {
	return history.reduce<number>((total, message) => total + messageChars(message), 0);
}

export const LANE_PROMPT_CHARS = 90_000;
/**
 * Messages at the end that are never touched: the turn it is in, not the history behind it.
 *
 * Kept tight on purpose. With the per-result cap at 12k characters a 24-message tail can still be
 * a quarter of a megabyte, which is exactly the size that makes a step slow.
 */
const LANE_KEEP_TAIL = 14;
/** Long assistant prose is the second-largest block after tool output. */
const LANE_TEXT_KEEP = 400;
/** Arguments above this are elided: a whole-file write is not worth re-sending on every wake. */
const LANE_ARGS_KEEP = 300;

export type LaneDiet = {
	history: AgentMessage[];
	before: number;
	after: number;
	/** content blocks whose payload was replaced with a marker */
	elided: number;
};

/**
 * A swarm lane has no user turns, so Pi's compaction (which needs a user-anchored branch) can
 * never shrink it: the journal grows one assistant/tool pair per tool call and every wake ships
 * the whole thing again. A 700KB lane meant ~40 tool calls, each resending a quarter of a million
 * characters — which is the real reason a swarm "takes forever".
 *
 * The diet keeps the tail intact — the current assignment is what matters — and replaces the
 * payload of older tool results with a one-line marker. Structure is preserved (toolCall ids still
 * pair with their results), nothing is deleted from disk, and the model can still re-run a command
 * if it needs the output again.
 *
 * Deterministic on purpose: the same history always yields the same diet, so a persisted budget
 * reproduces the same view on the next turn.
 */
export function trimLaneHistory(
	history: readonly AgentMessage[],
	options: { maxChars?: number; keepTail?: number } = {},
): LaneDiet {
	const maxChars = options.maxChars ?? LANE_PROMPT_CHARS;
	const keepTail = options.keepTail ?? LANE_KEEP_TAIL;
	const before = historyChars(history);
	const untouched: AgentMessage[] = [...history];
	if (before <= maxChars) return { history: untouched, before, after: before, elided: 0 };

	const cut = Math.max(0, history.length - keepTail);
	let elided = 0;
	const next = history.map((message, index) => {
		if (index >= cut || !message || typeof message !== "object") return message;
		const value = message as Record<string, unknown>;
		const role = value.role;

		if (role === "toolResult") {
			const chars = messageChars(message);
			if (chars <= 240) return message;
			elided += 1;
			return {
				...value,
				content: [{ type: "text", text: `[${String(value.toolName ?? "tool")} output elided: ${chars} chars]` }],
			} as unknown as AgentMessage;
		}

		if (role !== "assistant" || !Array.isArray(value.content)) return message;
		let changed = false;
		const blocks = (value.content as unknown[]).flatMap((block) => {
			if (!block || typeof block !== "object") return [block];
			const part = block as Record<string, unknown>;
			if (part.type === "text" && typeof part.text === "string" && part.text.length > LANE_TEXT_KEEP) {
				changed = true;
				elided += 1;
				return [{ ...part, text: `${part.text.slice(0, LANE_TEXT_KEEP)}…` }];
			}
			if (part.type === "toolCall") {
				const args = part.arguments;
				const size = args === undefined ? 0 : JSON.stringify(args).length;
				if (size > LANE_ARGS_KEEP) {
					changed = true;
					elided += 1;
					return [{ ...part, arguments: { elided: `${size} chars of arguments omitted` } }];
				}
			}
			return [block];
		});
		if (!changed) return message;
		return { ...value, content: blocks } as unknown as AgentMessage;
	});

	let after = 0;
	let start = next.length;
	while (start > 0) {
		const size = messageChars(next[start - 1]);
		if (after + size > maxChars) break;
		after += size;
		start -= 1;
	}
	// A suffix may start halfway through a tool exchange. Drop its orphan results.
	while (next[start]?.role === "toolResult") {
		after -= messageChars(next[start]);
		start += 1;
	}
	// Never hand the model an empty history: one oversized message is still better than none.
	if (start >= next.length && next.length > 0) start = next.length - 1;
	const retained = next.slice(start);
	return { history: retained, before, after: historyChars(retained), elided: elided + start };
}
