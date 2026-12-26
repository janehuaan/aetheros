import { describe, expect, it } from "vitest";
import { SPINNER_VERBS } from "./spinner-verbs";
import { awaitingFirstTokenLabel, awaitingFirstTokenMs, initialTurnProgress, isDuplicateTurnSettlement, reconcileStaleTurnStreak, reduceTurnProgress, shouldDismissInterruptedStreamError, terminalTurnNotice, toolLabel, type TurnProgress } from "./turn-progress";

/** Verbs rotate, so tests assert the pool a label came from, not an exact word. */
function fromPool(label: string | undefined, pool: readonly string[]): boolean {
	return pool.some((word) => (label ?? "").includes(word));
}

describe("turn progress", () => {
	it("keeps interrupted and failed turn reasons available after progress settles", () => {
		expect(terminalTurnNotice("interrupted", "本轮达到执行预算，已保留进度和阶段汇报"))
			.toBe("本轮已中断：本轮达到执行预算，已保留进度和阶段汇报");
		expect(terminalTurnNotice("failed", "provider unavailable")).toBe("本轮执行失败：provider unavailable");
		expect(terminalTurnNotice("succeeded", undefined)).toBeUndefined();
		expect(terminalTurnNotice("interrupted", "  ")).toBeUndefined();
	});

	it("dismisses only the matching global error after an interrupted turn", () => {
		expect(shouldDismissInterruptedStreamError("interrupted", "time budget reached", "time budget reached")).toBe(true);
		expect(shouldDismissInterruptedStreamError("interrupted", "time budget reached", "another operation failed")).toBe(false);
		expect(shouldDismissInterruptedStreamError("failed", "provider unavailable", "provider unavailable")).toBe(false);
	});

	it("deduplicates terminal signals while accepting the first signal as a fallback", () => {
		expect(isDuplicateTurnSettlement("turn-1", undefined)).toBe(false);
		expect(isDuplicateTurnSettlement("turn-1", "turn-1")).toBe(true);
		expect(isDuplicateTurnSettlement("turn-2", "turn-1")).toBe(false);
		expect(isDuplicateTurnSettlement(undefined, undefined)).toBe(false);
	});

	it("starts submitted and maps lifecycle", () => {
		let progress = initialTurnProgress("one", 10) as ReturnType<typeof initialTurnProgress> | undefined;
		progress = reduceTurnProgress(progress, { instanceId: "one", type: "agent_start" }, 20);
		expect(progress?.stage).toBe("starting");
		progress = reduceTurnProgress(progress, { instanceId: "one", type: "turn_start" }, 30);
		progress = reduceTurnProgress(
			progress,
			{
				instanceId: "one",
				type: "message_update",
				assistantMessageEvent: { type: "text_delta" },
			},
			40,
		);
		expect(progress?.stage).toBe("responding");
		expect(fromPool(progress?.label, SPINNER_VERBS.responding)).toBe(true);
	});

	it("shows when a long conversation is being compacted before the model starts", () => {
		const progress = reduceTurnProgress(initialTurnProgress("one"), {
			instanceId: "one",
			type: "compaction_started",
		});
		expect(progress?.stage).toBe("starting");
		expect(fromPool(progress?.label, SPINNER_VERBS.compacting)).toBe(true);
	});

	it("labels common tools and clears on settle", () => {
		const progress = reduceTurnProgress(initialTurnProgress("one"), {
			instanceId: "one",
			type: "tool_execution_start",
			toolName: "apply_patch",
		});
		expect(progress?.stage).toBe("tool");
		expect(fromPool(progress?.label, SPINNER_VERBS.tool)).toBe(true);
		expect(progress?.label).toContain("· apply_patch");
		expect(reduceTurnProgress(progress, { instanceId: "one", type: "agent_settled", status: "succeeded" })).toBeUndefined();
	});

	it("clears progress when either terminal signal arrives first", () => {
		for (const type of ["turn_end", "agent_settled"]) {
			const progress = initialTurnProgress("one");
			expect(reduceTurnProgress(progress, { instanceId: "one", type, status: "succeeded" })).toBeUndefined();
		}
	});

	it("does not settle on Pi's own statusless agent_settled — the statused settlement is authoritative", () => {
		// Pi 的 AgentSession 在 run 结束时先发 `{ type: "agent_settled", aborted }`（无 status），
		// 此时 journal 还没落盘、权威结算也还没到。把它当终态会提前弹「执行失败」通知，
		// 并让权威拉取与 journal 写入竞态，屏幕上留下空气泡。
		const progress = reduceTurnProgress(initialTurnProgress("one"), {
			instanceId: "one",
			type: "pi_turn_complete",
		});
		expect(reduceTurnProgress(progress, { instanceId: "one", type: "agent_settled" })).not.toBeUndefined();
		expect(reduceTurnProgress(progress, { instanceId: "one", type: "turn_end" })).not.toBeUndefined();
		// 权威结算（带 status）照常清空进度。
		expect(reduceTurnProgress(progress, { instanceId: "one", type: "agent_settled", status: "succeeded" })).toBeUndefined();
	});

	it("keeps a failed turn busy until its terminal settlement arrives", () => {
		const progress = reduceTurnProgress(initialTurnProgress("one"), {
			instanceId: "one",
			type: "stream_error",
			error: "The runtime requested additional permissions",
		});
		expect(progress?.stage).toBe("error");
		expect(progress?.label).toMatch(/^⚠️ /);
		expect(fromPool(progress?.label, SPINNER_VERBS.retry)).toBe(true);
		expect(reduceTurnProgress(progress, { instanceId: "one", type: "agent_settled", status: "failed" })).toBeUndefined();
	});

	it("treats a closed IPC stream as status recovery, not turn settlement", () => {
		const progress = reduceTurnProgress(initialTurnProgress("one"), {
			instanceId: "one",
			type: "stream_closed",
		});
		expect(progress?.stage).toBe("error");
		expect(progress?.label).toMatch(/^⚠️ reconnecting · /);
		expect(fromPool(progress?.label, SPINNER_VERBS.waiting)).toBe(true);
		expect(reduceTurnProgress(progress, { instanceId: "one", type: "turn_end", status: "interrupted" })).toBeUndefined();
	});

	it("ignores events from another instance", () => {
		const progress = initialTurnProgress("one");
		expect(reduceTurnProgress(progress, { instanceId: "two", type: "agent_start" })).toBe(progress);
	});

	it("has a readable fallback tool label", () => {
		expect(toolLabel("custom_tool")).toBe("使用 custom_tool");
	});

	it("explains namespaced MCP tools while preserving the server and operation", () => {
		expect(toolLabel("mcp__filesystem__read_file")).toBe("调用 MCP · filesystem / read_file");
		expect(toolLabel("MCP__browser__search__docs")).toBe("调用 MCP · browser / search__docs");
	});

	it("provides contextual progress labels across multi-step tool execution", () => {
		let progress: TurnProgress | undefined = initialTurnProgress("test", 100);
		progress = reduceTurnProgress(progress, { instanceId: "test", type: "turn_start" }, 110);
		expect(fromPool(progress?.label, SPINNER_VERBS.thinking)).toBe(true);

		// Tool 1 starts (bash)
		progress = reduceTurnProgress(progress, { instanceId: "test", type: "tool_execution_start", toolName: "bash" }, 120);
		expect(fromPool(progress?.label, SPINNER_VERBS.tool)).toBe(true);
		expect(progress?.label).toContain("· bash");

		// Tool 1 ends
		progress = reduceTurnProgress(progress, { instanceId: "test", type: "tool_execution_end" }, 130);
		expect(fromPool(progress?.label, SPINNER_VERBS.thinking)).toBe(true);

		// Model thinks about tool 1 results
		progress = reduceTurnProgress(progress, {
			instanceId: "test",
			type: "message_update",
			assistantMessageEvent: { type: "thinking_delta" },
		}, 140);
		expect(fromPool(progress?.label, SPINNER_VERBS.thinking)).toBe(true);

		// Prepares next tool
		progress = reduceTurnProgress(progress, {
			instanceId: "test",
			type: "message_update",
			assistantMessageEvent: { type: "toolcall_delta" },
		}, 150);
		expect(fromPool(progress?.label, SPINNER_VERBS.tool)).toBe(true);

		// Intermediate Pi turn_end closes one tool round, not the overall run.
		progress = reduceTurnProgress(progress, { instanceId: "test", type: "turn_end" }, 155);
		expect(progress).toBeDefined();

		// Next model step increments step count and preserves accumulated toolCount.
		progress = reduceTurnProgress(progress, { instanceId: "test", type: "turn_start" }, 160);
		expect(progress).toMatchObject({ stage: "thinking", step: 2, toolCount: 1 });
		expect(progress?.label).toMatch(/^Step 2 · /);
		expect(fromPool(progress?.label, SPINNER_VERBS.thinking)).toBe(true);

		// Post-LLM wrap-up and final settlement.
		progress = reduceTurnProgress(progress, { instanceId: "test", type: "agent_end" }, 170);
		expect(progress?.stage).toBe("responding");
		expect(fromPool(progress?.label, SPINNER_VERBS.finishing)).toBe(true);
		progress = reduceTurnProgress(progress, { instanceId: "test", type: "pi_turn_complete" }, 180);
		expect(progress?.stage).toBe("responding");
		expect(fromPool(progress?.label, SPINNER_VERBS.celebrating)).toBe(true);
		expect(reduceTurnProgress(progress, { instanceId: "test", type: "agent_settled", status: "succeeded" }, 190)).toBeUndefined();
	});

	it("marks pi_error as wrapping up until agent_settled arrives", () => {
		const progress = reduceTurnProgress(initialTurnProgress("one", 100), {
			instanceId: "one",
			type: "pi_error",
			message: "provider error",
		}, 200);
		expect(progress?.stage).toBe("error");
		expect(progress?.label).toMatch(/^⚠️ /);
		expect(fromPool(progress?.label, SPINNER_VERBS.retry)).toBe(true);
		expect(reduceTurnProgress(progress, { instanceId: "one", type: "agent_settled", status: "failed" }, 300)).toBeUndefined();
	});

	it("stamps the last-event time on every real event so idleness is visible", () => {
		let progress: TurnProgress | undefined = initialTurnProgress("one", 1_000);
		progress = reduceTurnProgress(progress, { instanceId: "one", type: "turn_start" }, 5_000);
		expect(progress?.lastEventAt).toBe(5_000);
		progress = reduceTurnProgress(progress, { instanceId: "one", type: "tool_execution_start", toolName: "bash" }, 9_000);
		expect(progress?.lastEventAt).toBe(9_000);
		// 事件属于别的实例时不能改动本地状态（也不该盖时间戳）。
		expect(reduceTurnProgress(progress, { instanceId: "two", type: "turn_start" }, 20_000)).toBe(progress);
	});

	it("tracks executor heartbeats without treating them as model progress", () => {
		let progress: TurnProgress | undefined = initialTurnProgress("one", 1_000);
		progress = reduceTurnProgress(progress, { instanceId: "one", type: "turn_start" }, 2_000);
		progress = reduceTurnProgress(progress, { instanceId: "one", type: "heartbeat" }, 12_000);
		expect(progress).toMatchObject({ lastHeartbeatAt: 12_000, lastEventAt: 2_000 });
	});

	it("does not count unrelated or unknown message events as agent progress", () => {
		let progress: TurnProgress | undefined = initialTurnProgress("one", 1_000);
		progress = reduceTurnProgress(progress, { instanceId: "one", type: "turn_start" }, 2_000);
		const afterMetadata = reduceTurnProgress(progress, { instanceId: "one", type: "session_metadata" }, 12_000);
		const afterUnknownMessage = reduceTurnProgress(progress, {
			instanceId: "one",
			type: "message_update",
			assistantMessageEvent: { type: "metadata_update" },
		}, 13_000);
		expect(afterMetadata).toBe(progress);
		expect(afterUnknownMessage).toBe(progress);
		expect(afterUnknownMessage?.lastEventAt).toBe(2_000);
	});

	it("keeps the tool-call count from the engine guard event", () => {
		let progress: TurnProgress | undefined = initialTurnProgress("one", 1_000);
		progress = reduceTurnProgress(
			progress,
			{ instanceId: "one", type: "turn_guard", level: "soft", toolCalls: 40, budget: 160, message: "本轮已执行 40 次工具调用，Agent 正在收敛" },
			2_000,
		);
		expect(progress?.toolCount).toBe(40);
		expect(progress?.guardMessage).toBe("本轮已执行 40 次工具调用，Agent 正在收敛");

		// 后续工具事件继续累加计数，且不会抹掉护栏提示。
		progress = reduceTurnProgress(progress, { instanceId: "one", type: "tool_execution_end" }, 3_000);
		expect(progress?.toolCount).toBe(41);
		expect(progress?.guardMessage).toBe("本轮已执行 40 次工具调用，Agent 正在收敛");
	});

	it("shows watchdog warnings and termination reasons in turn progress", () => {
		let progress: TurnProgress | undefined = initialTurnProgress("one", 1_000);
		progress = reduceTurnProgress(progress, { instanceId: "one", type: "tool_execution_start", toolName: "bash" }, 2_000);
		progress = reduceTurnProgress(progress, {
			instanceId: "one",
			type: "watchdog_intervention",
			level: "soft",
			message: "Worker 暂无新事件；Watchdog 正在观察。",
		}, 3_000);
		expect(progress).toMatchObject({ stage: "tool", guardMessage: "Worker 暂无新事件；Watchdog 正在观察。" });

		progress = reduceTurnProgress(progress, {
			instanceId: "one",
			type: "watchdog_intervention",
			level: "abort",
			message: "Worker 心跳超时，Watchdog 已请求终止当前执行。",
		}, 4_000);
		expect(progress).toMatchObject({
			stage: "error",
			label: "Watchdog 正在终止无响应操作并结算状态…",
			guardMessage: "Worker 心跳超时，Watchdog 已请求终止当前执行。",
		});
	});

	it("clears the progress (and its guard notice) once the turn settles", () => {
		let progress: TurnProgress | undefined = initialTurnProgress("one", 1_000);
		progress = reduceTurnProgress(progress, { instanceId: "one", type: "turn_guard", toolCalls: 160, message: "已达工具调用预算（160），正在生成最终汇报" }, 2_000);
		expect(progress?.guardMessage).toContain("最终汇报");
		expect(reduceTurnProgress(progress, { instanceId: "one", type: "agent_settled", status: "succeeded" }, 3_000)).toBeUndefined();
	});

	it("settles a marked instance only after two missing-run snapshots", () => {
		// A turn the daemon still runs resets the streak, so a first send is never settled early.
		expect(reconcileStaleTurnStreak(undefined, true)).toEqual({ misses: 0, settle: false });
		expect(reconcileStaleTurnStreak(3, true)).toEqual({ misses: 0, settle: false });
		// One snapshot without a run is not proof; the second settles the turn.
		expect(reconcileStaleTurnStreak(undefined, false)).toEqual({ misses: 1, settle: false });
		expect(reconcileStaleTurnStreak(1, false)).toEqual({ misses: 2, settle: true });
		expect(reconcileStaleTurnStreak(2, false)).toEqual({ misses: 3, settle: true });
	});
});

describe("waiting for the provider first token", () => {
	it("counts from the last turn boundary, not from the submit", () => {
		const submitted = initialTurnProgress("one", 1_000);
		expect(awaitingFirstTokenMs(submitted, 4_500)).toBe(3_500);
		let progress = reduceTurnProgress(submitted, { instanceId: "one", type: "turn_start" }, 4_000);
		expect(awaitingFirstTokenMs(progress, 5_000)).toBe(1_000);
		progress = reduceTurnProgress(progress, { instanceId: "one", type: "message_update", assistantMessageEvent: { type: "text_delta" } }, 5_200);
		expect(awaitingFirstTokenMs(progress, 5_400)).toBeUndefined();
	});

	it("says nothing while a tool owns the wall clock", () => {
		const progress = reduceTurnProgress(initialTurnProgress("one", 0), { instanceId: "one", type: "tool_execution_start", toolName: "bash" }, 10);
		expect(awaitingFirstTokenMs(progress, 20_000)).toBeUndefined();
	});

	it("stays quiet for normal latency and names the wait once it is long", () => {
		expect(awaitingFirstTokenLabel(undefined)).toBe("");
		expect(awaitingFirstTokenLabel(1_999)).toBe("");
		expect(awaitingFirstTokenLabel(2_000)).toBe("已等待 2s，等待模型响应");
		expect(awaitingFirstTokenLabel(12_400)).toBe("已等待 12s，等待模型响应");
		expect(awaitingFirstTokenLabel(16_000)).toBe("已等待 16s，模型仍未开始输出（请求已发出，可能是模型服务排队）");
	});
});

describe("HUD elapsed clock", () => {
	it("keeps a stable start when the turn is cleared but work continues", async () => {
		const { progressStartedAt } = await import("./turn-progress");
		// The regression: without a latched start this returned `now` on every render, so the
		// row showed "Reasoning... 0s" forever.
		expect(progressStartedAt(undefined, 1_000, 5_000)).toBe(1_000);
		expect(progressStartedAt(undefined, 1_000, 60_000)).toBe(1_000);
		// A live turn's own start wins over the latch.
		expect(progressStartedAt({ instanceId: "x", stage: "thinking", label: "", startedAt: 900 }, 1_000, 5_000)).toBe(900);
		// Nothing known yet: the current time is still the only option.
		expect(progressStartedAt(undefined, undefined, 5_000)).toBe(5_000);
	});
});

describe("rotating HUD verb", () => {
	it("advances every few seconds and stays in the stage's pool", async () => {
		const { turnVerb, turnVerbState, TURN_VERB_INTERVAL_SECONDS } = await import("./turn-progress");
		const { SPINNER_VERBS } = await import("./spinner-verbs");
		const progress: TurnProgress = { instanceId: "s", stage: "thinking", label: "", startedAt: 0 };
		const pool = SPINNER_VERBS[turnVerbState(progress)];
		const seen = new Set<string>();
		for (let seconds = 0; seconds < pool.length * TURN_VERB_INTERVAL_SECONDS; seconds += TURN_VERB_INTERVAL_SECONDS) {
			const verb = turnVerb(progress, seconds);
			expect(pool).toContain(verb);
			seen.add(verb);
		}
		expect(seen.size).toBe(pool.length);
		// Same input, same word: the ticker is deterministic.
		expect(turnVerb(progress, 7)).toBe(turnVerb(progress, 7));
	});

	it("maps stages to their pools and offsets different turns", async () => {
		const { turnVerb, turnVerbState } = await import("./turn-progress");
		expect(turnVerbState(undefined)).toBe("thinking");
		expect(turnVerbState({ instanceId: "s", stage: "tool", label: "", startedAt: 0, toolName: "grep" })).toBe("search");
		expect(turnVerbState({ instanceId: "s", stage: "tool", label: "", startedAt: 0, toolName: "bash" })).toBe("tool");
		expect(turnVerbState({ instanceId: "s", stage: "responding", label: "", startedAt: 0 })).toBe("responding");
		expect(turnVerbState({ instanceId: "s", stage: "error", label: "", startedAt: 0 })).toBe("retry");
		const a = turnVerb({ instanceId: "a", stage: "thinking", label: "", startedAt: 0 }, 0);
		const b = turnVerb({ instanceId: "b", stage: "thinking", label: "", startedAt: 1 }, 0);
		expect(a).not.toBe(b);
	});
});
