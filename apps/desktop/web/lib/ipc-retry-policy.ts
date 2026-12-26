const NON_RETRYABLE_CHANNELS = new Set([
	"steer_conversation",
	"follow_up_conversation",
	"delete_conversation",
	"delete_task",
	"create_conversation",
	"run_task",
	"create_task",
	"set_task_paused",
	"cancel_run",
	"execute_action_card",
	"execute_through_gateway",
	"spawn_subagent",
	"save_media",
	"harness_evolve_readonly",
	"harness_benchmark_run",
	"harness_official_run",
	"harness_accept",
	// These have no idempotency key: a retry after an ambiguous transport failure
	// can fork twice, compact twice, dispatch the same prompt twice, answer the same
	// UI request twice, or create two SuperAgent tickets.
	"fork_conversation",
	"compact_conversation",
	"conversation_dispatch",
	"respond_conversation_ui",
	"superagent_submit",
]);

/** Only retry ambiguous transport failures for calls with an idempotency key. */
export function shouldRetryIpcCall(channel: string, args: unknown, errorMessage: string): boolean {
	const isTransportFailure =
		/failed to connect to daemon|daemon (connection closed|disconnected|unavailable|connection error|write stream unavailable)|response channel canceled|not connected|timed out connecting|request to daemon timed out|socket write error/i.test(errorMessage);
	if (!isTransportFailure) return false;
	if (channel === "send_message" || channel === "retry_last_turn") {
		return Boolean(
			args &&
			typeof args === "object" &&
			"submissionId" in args &&
			typeof (args as { submissionId?: unknown }).submissionId === "string" &&
			(args as { submissionId: string }).submissionId.trim(),
		);
	}
	return !NON_RETRYABLE_CHANNELS.has(channel);
}
