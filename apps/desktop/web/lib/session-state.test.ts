import { describe, expect, it } from "vitest";

import type { JevConfirmationRequest } from "../components/jev-confirmation-card";
import {
	initialSessionState,
	sessionReducer,
	selectRunningTools,
	selectSettledTools,
	selectVisibleTools,
	type SessionAction,
	type SessionState,
} from "./session-state";

function apply(state: SessionState, ...actions: SessionAction[]): SessionState {
	return actions.reduce(sessionReducer, state);
}

const approval = (requestId: string): JevConfirmationRequest => ({
	requestId,
	sessionId: "session",
	toolName: "bash",
	prompt: "run",
	arguments: {},
}) as JevConfirmationRequest;

describe("session state", () => {
	it("tracks a tool from start to settled with a duration", () => {
		let state = apply(
			initialSessionState("s"),
			{ type: "tool-start", toolCallId: "t1", toolName: "bash", args: { command: "ls" }, now: 100 },
			{ type: "tool-update", toolCallId: "t1", toolName: "bash", partialResult: "partial", now: 150 },
		);
		expect(selectRunningTools(state)).toHaveLength(1);
		expect(selectRunningTools(state)[0]).toMatchObject({ status: "updating", startedAt: 100, partialResult: "partial" });

		state = apply(state, { type: "tool-end", toolCallId: "t1", now: 400 });
		expect(selectRunningTools(state)).toHaveLength(0);
		expect(selectSettledTools(state)[0]).toMatchObject({ status: "completed", settledAt: 400 });
		expect(state.toolDurations.t1).toBe(300);
		// The settled card bridges until its result message, so it is still visible.
		expect(selectVisibleTools(state)).toHaveLength(1);
	});

	it("expires settled cards after the TTL and drops them when the result lands", () => {
		let state = apply(
			initialSessionState("s"),
			{ type: "tool-start", toolCallId: "t1", toolName: "read", now: 0 },
			{ type: "tool-end", toolCallId: "t1", now: 10 },
		);
		expect(apply(state, { type: "settle-expired", now: 10 + 100 }).settled.t1).toBeDefined();
		expect(apply(state, { type: "settle-expired", now: 10 + 2_500 }).settled.t1).toBeUndefined();

		state = apply(initialSessionState("s"),
			{ type: "tool-start", toolCallId: "t2", toolName: "read", now: 0 },
			{ type: "tool-end", toolCallId: "t2", now: 10 });
		expect(apply(state, { type: "settled-drop", toolCallId: "t2" }).settledOrder).toHaveLength(0);
	});

	it("resumes tools from a snapshot and clears running tools without touching settled", () => {
		const state = apply(
			initialSessionState("s"),
			{ type: "tool-start", toolCallId: "a", toolName: "bash", now: 1 },
			{ type: "tool-end", toolCallId: "a", now: 2 },
			{ type: "tools-resumed", tools: [{ toolCallId: "b", toolName: "read", status: "running", startedAt: 5, updatedAt: 5 }] },
		);
		expect(state.settledOrder).toHaveLength(0);       // resume starts a fresh view
		expect(selectRunningTools(state).map((tool) => tool.toolCallId)).toEqual(["b"]);
		expect(apply(state, { type: "tools-clear" }).toolOrder).toHaveLength(0);
	});

	it("upserts, merges and resolves approvals", () => {
		let state = apply(initialSessionState("s"), { type: "approval-upsert", request: approval("r1") });
		state = apply(state, { type: "approval-upsert", request: { ...approval("r1"), prompt: "updated" } });
		expect(state.approvals).toHaveLength(1);
		expect(state.approvals[0].prompt).toBe("updated");
		state = apply(state, { type: "approval-merge", requests: [approval("r2"), approval("r1")] });
		expect(state.approvals.map((item) => item.requestId).sort()).toEqual(["r1", "r2"]);
		state = apply(state, { type: "approval-resolve", requestId: "r1" });
		expect(state.approvals.map((item) => item.requestId)).toEqual(["r2"]);
	});

	it("keeps at most three notices, newest first, updating by id in place", () => {
		let state = initialSessionState("s");
		for (const id of ["a", "b", "c", "d"]) {
			state = apply(state, { type: "notice-add", notice: { id, message: id, type: "info" } });
		}
		expect(state.notices.map((notice) => notice.id)).toEqual(["d", "c", "b"]);
		state = apply(state, { type: "notice-add", notice: { id: "c", message: "changed", type: "warning" } });
		// An updated notice keeps its content but moves to the front (newest first).
		expect(state.notices.map((notice) => notice.id)).toEqual(["c", "d", "b"]);
		expect(state.notices[0]).toMatchObject({ id: "c", message: "changed", type: "warning" });
	});

	it("stores retry, turn, meta and the single visible notice", () => {
		let state = apply(initialSessionState("s"),
			{ type: "provider-retry", retry: { instanceId: "s", message: "429", status: 429, attempt: 2 } },
			{ type: "turn-set", turn: { instanceId: "s", stage: "thinking", label: "Pondering…", startedAt: 1 } },
			{ type: "turn-meta", meta: { instanceId: "s", message: "tps 12" } },
			{ type: "notice-set", notice: { id: "n", message: "warn", type: "warning" } });
		expect(state.providerRetry?.attempt).toBe(2);
		expect(state.turn?.label).toBe("Pondering…");
		expect(state.turnMeta?.message).toBe("tps 12");
		expect(state.extensionNotice?.id).toBe("n");
		state = apply(state,
			{ type: "provider-retry-clear", instanceId: "s" },
			{ type: "turn-set", turn: undefined },
			{ type: "notice-set", notice: undefined });
		expect(state.providerRetry).toBeUndefined();
		expect(state.turn).toBeUndefined();
		expect(state.extensionNotice).toBeUndefined();
	});
});
