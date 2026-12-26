import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { assertActionAuthorizationExecutable, authorizeAction, claimActionAuthorizationExecutable, digestActionArguments, updateActionAuthorization } from "../authorization-ops.js";
import { readSystemMemory, SYSTEM_MEMORY_RETENTION_MS } from "../system-memory.js";
import { recordWorldObservation } from "../world-model-ops.js";

export const SYSTEM_MEMORY_TOOL_INFO = {
	name: "system_memory_status",
	label: "Read system memory",
	description: "Read current host memory metrics, sampling time, and source. Record World Model evidence for the sampled values.",
	promptSnippet: "Read current host memory measurements",
};

/** Read-only host capabilities use the same durable authorization boundary as other Pi tools. */
export function createSystemMemoryTools(cwd: string, mandateId: string | (() => string)): ToolDefinition[] {
	const resolveMandateId = typeof mandateId === "function" ? mandateId : () => mandateId;
	const parameters = Type.Object({});
	const memoryStatus: ToolDefinition<typeof parameters> = {
		...SYSTEM_MEMORY_TOOL_INFO,
		parameters,
		execute: async (_callId, _params, signal) => {
			signal?.throwIfAborted();
			const authorization = authorizeAction({ mandateId: resolveMandateId(), capability: "system.memory.read", action: "tool:system_memory_status", resource: realpathSync.native(cwd), argumentsDigest: digestActionArguments("{}") });
			if (!authorization.allowed) return { content: [{ type: "text", text: `System memory read denied: ${authorization.reason}` }], details: undefined, isError: true };
			try {
				updateActionAuthorization(authorization.authorizationId, "authorized", "System memory read grant accepted");
				claimActionAuthorizationExecutable(authorization.authorizationId);
				const snapshot = await readSystemMemory(signal);
				signal?.throwIfAborted();
				assertActionAuthorizationExecutable(authorization.authorizationId);
				const evidence = recordWorldObservation({
					source: "system-memory-tool", sourceRef: randomUUID(), sourceNamespace: "system_resource", sourceKey: "system_memory",
					entityType: "system_memory", displayName: snapshot.platform === "darwin" ? "macOS Memory" : "System Memory",
					attributes: { totalBytes: snapshot.totalBytes, freePercent: snapshot.freePercent, freePercentBucket: Math.floor(snapshot.freePercent / 5) * 5, sampleSource: snapshot.source },
					authorizationScope: "local_system:memory", observedAt: snapshot.observedAt,
					expiresAt: new Date(Date.parse(snapshot.observedAt) + SYSTEM_MEMORY_RETENTION_MS).toISOString(),
				});
				updateActionAuthorization(authorization.authorizationId, "succeeded", `Read system memory and recorded observation ${evidence.observationId}`);
				return { content: [{ type: "text", text: JSON.stringify({ ...snapshot, observationId: evidence.observationId }) }], details: undefined };
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				updateActionAuthorization(authorization.authorizationId, "failed", message);
				return { content: [{ type: "text", text: message }], details: undefined, isError: true };
			}
		},
	};
	return [memoryStatus];
}
