import { describe, expect, it } from "vitest";
import { shouldRetryIpcCall } from "./ipc-retry-policy";

describe("IPC retry policy", () => {
	it("retries an ambiguous send timeout only when it carries a stable submission ID", () => {
		expect(shouldRetryIpcCall(
			"send_message",
			{ submissionId: "submission-1" },
			"Request to daemon timed out",
		)).toBe(true);
		expect(shouldRetryIpcCall("send_message", {}, "Request to daemon timed out")).toBe(false);
	});

	it("retries daemon transport failures that occur before or during response delivery", () => {
		const keyed = { submissionId: "submission-1" };
		expect(shouldRetryIpcCall("send_message", keyed, "Daemon write stream unavailable")).toBe(true);
		expect(shouldRetryIpcCall("send_message", keyed, "Response channel canceled")).toBe(true);
		expect(shouldRetryIpcCall("send_message", keyed, "Socket write error: broken pipe")).toBe(true);
		expect(shouldRetryIpcCall("send_message", keyed, 'Failed to connect to daemon at "/tmp/aether.sock"')).toBe(true);
	});

	it("does not retry logical errors or unkeyed side effects", () => {
		expect(shouldRetryIpcCall("send_message", { submissionId: "submission-1" }, "Jev denied this request")).toBe(false);
		expect(shouldRetryIpcCall("delete_conversation", {}, "Daemon disconnected")).toBe(false);
		expect(shouldRetryIpcCall("steer_conversation", {}, "Daemon disconnected")).toBe(false);
		for (const channel of ["fork_conversation", "compact_conversation", "conversation_dispatch", "respond_conversation_ui", "superagent_submit"]) {
			expect(shouldRetryIpcCall(channel, {}, "Daemon disconnected"), channel).toBe(false);
		}
	});

	it("retries retry_last_turn on transport failures only when carrying a non-empty submissionId", () => {
		expect(shouldRetryIpcCall(
			"retry_last_turn",
			{ instanceId: "s1", submissionId: "retry-1" },
			"Request to daemon timed out",
		)).toBe(true);
		expect(shouldRetryIpcCall(
			"retry_last_turn",
			{ instanceId: "s1", submissionId: "retry-1" },
			"Daemon disconnected",
		)).toBe(true);
		expect(shouldRetryIpcCall("retry_last_turn", { instanceId: "s1" }, "Request to daemon timed out")).toBe(false);
		expect(shouldRetryIpcCall("retry_last_turn", { instanceId: "s1", submissionId: "   " }, "Daemon disconnected")).toBe(false);
		expect(shouldRetryIpcCall("retry_last_turn", { instanceId: "s1", submissionId: "retry-1" }, "Active turn already running")).toBe(false);
	});
});
