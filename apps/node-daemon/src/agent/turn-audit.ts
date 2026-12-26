import { existsSync } from "node:fs";
import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { dataDir } from "../paths.js";

/**
 * Opt-in per-turn timing audit.
 *
 * "The agent feels slow" is not actionable on its own: a turn is desktop submit → daemon setup
 * (context, mandate, MCP, session) → N model calls → N tool runs, and the wall clock hides which
 * one owns the seconds. This writes one JSON line per turn with those phases separated.
 *
 * Off by default. Enable with `touch <dataDir>/traces/TURN_AUDIT` (works for a Finder-launched app,
 * which does not inherit shell environment) or `AETHER_TURN_AUDIT=1`.
 */
const TRACE_DIR = () => join(dataDir, "traces");
const markerPath = () => join(TRACE_DIR(), "TURN_AUDIT");
const auditPath = () => join(TRACE_DIR(), "turn-audit.jsonl");

export function turnAuditEnabled(): boolean {
	if (process.env.AETHER_TURN_AUDIT === "1") return true;
	try { return existsSync(markerPath()); } catch { return false; }
}

/** Best-effort append; auditing must never change a turn's outcome or timing. */
export function writeTurnAudit(entry: Record<string, unknown>): void {
	if (!turnAuditEnabled()) return;
	const line = `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`;
	void mkdir(TRACE_DIR(), { recursive: true, mode: 0o700 })
		.then(() => appendFile(auditPath(), line, { encoding: "utf8", mode: 0o600 }))
		.catch(() => undefined);
}

export type TurnCallAudit = {
	/** Time from the agent turn starting to the provider's first streamed byte. */
	ttftMs: number | null;
	/** Provider-reported total for this call, which includes TTFT. */
	totalMs: number | null;
	/** Daemon-repaired gap after the previous call in this turn (journal write, mandate, tool dispatch). */
	preCallMs?: number;
	input?: number;
	cacheRead?: number;
	cacheWrite?: number;
	output?: number;
	reasoning?: number;
	stopReason?: string;
};

/**
 * Times the model calls of one turn.
 *
 * `turn_start` is emitted before the request goes out and `message_end` after the answer is fully
 * streamed, so the gap between them is the provider's own consumption, not daemon work. What the
 * provider cannot explain is the gap *before* a call: time between the previous answer ending and
 * the next request leaving. That is daemon-side work, and it is recorded as `preCallMs`.
 */
export function createTurnCallTimer(): {
	observe(event: Record<string, unknown>, observedAt?: number): void;
	calls(): TurnCallAudit[];
	flags(): Record<string, number>;
	/** Epoch ms of the first model call, or undefined if the turn never reached the provider. */
	firstCallAt(): number | undefined;
} {
	let currentStart: number | undefined;
	let firstByteAt: number | undefined;
	let firstCallAt: number | undefined;
	let lastCallEndAt: number | undefined;
	let preCallMs: number | undefined;
	const collected: TurnCallAudit[] = [];
	const flags: { retries: number; stalledEvents: number; preCallMs?: number } = { retries: 0, stalledEvents: 0 };
	return {
		observe(event, observedAt = Date.now()) {
			switch (event.type) {
				case "turn_start": {
					// The gap this process owns starts when the previous answer finished, not when the
					// turn started. Measuring from the turn's first call made every later call inherit the
					// whole turn's non-provider time, so one slow step poisoned the rest.
					const gap = lastCallEndAt === undefined ? undefined : observedAt - lastCallEndAt;
					currentStart = observedAt;
					firstCallAt ??= observedAt;
					if (gap !== undefined && gap > 0) {
						preCallMs = Math.round(gap);
						flags.preCallMs = preCallMs;
					}
					break;
				}
				case "message_update":
					// message_start is emitted locally before the provider streams anything;
					// only an update proves the first content actually arrived.
					if (currentStart !== undefined) firstByteAt ??= observedAt;
					break;
				case "auto_retry_start":
					flags.retries += 1;
					break;
				case "message_end": {
					const message = event.message as { role?: unknown; usage?: Record<string, number>; durationMs?: number; stopReason?: string } | undefined;
					if (message?.role !== "assistant" || currentStart === undefined) return;
					const usage = message.usage ?? {};
					const totalMs = typeof message.durationMs === "number" ? message.durationMs : observedAt - currentStart;
					const gapBeforeCall = preCallMs;
					collected.push({
						ttftMs: firstByteAt === undefined ? null : firstByteAt - currentStart,
						totalMs,
						...(gapBeforeCall === undefined ? {} : { preCallMs: gapBeforeCall }),
						...(typeof usage.input === "number" ? { input: usage.input } : {}),
						...(typeof usage.cacheRead === "number" ? { cacheRead: usage.cacheRead } : {}),
						...(typeof usage.cacheWrite === "number" ? { cacheWrite: usage.cacheWrite } : {}),
						...(typeof usage.output === "number" ? { output: usage.output } : {}),
						...(typeof usage.reasoning === "number" ? { reasoning: usage.reasoning } : {}),
						...(typeof message.stopReason === "string" ? { stopReason: message.stopReason } : {}),
					});
					lastCallEndAt = observedAt;
					currentStart = undefined;
					firstByteAt = undefined;
					break;
				}
			}
		},
		calls: () => collected,
		flags: () => ({ ...flags }),
		firstCallAt: () => firstCallAt,
	};
}
