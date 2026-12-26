import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { Type, type TSchema } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
	createWarmInteractivePiSession,
	runPiTurnInProcess,
	respondToPiUi,
	type PiTurnOptions,
	type WarmInteractivePiSessionHandle,
} from "./pi.js";
import { signPiWorkerMessage, verifyPiWorkerMessage, type PiWorkerMessage, type PiWorkerToolDescriptor } from "./pi-worker-protocol.js";
import { disposeIsolatedPiExtensionHosts } from "./extension-host.js";
import { installProviderStreamTrace } from "../provider-stream-trace.js";
import { disposeSemanticEncoder, wasSemanticEncoderLoaded } from "../semantic-memory.js";
import "./browser-tools.js";

// Model fetches happen in the isolated worker process, not in the daemon host.
// Install the opt-in recorder here so real Pi provider calls produce the same
// diagnostics as daemon-side provider probes when tracing is enabled.
installProviderStreamTrace();

const lines = createInterface({ input: process.stdin });
let secret = "";
let sessionId = "";
let nextId = 0;
let currentSession: import("@earendil-works/pi-coding-agent").AgentSession | undefined;
let warmSession: WarmInteractivePiSessionHandle | undefined;
let controller: AbortController | undefined;
const pending = new Map<string, { resolve: (message: PiWorkerMessage) => void; reject: (error: Error) => void; onUpdate?: (update: unknown) => void }>();
const uiRequests = new Map<string, string>();

async function cleanupWarmAndExit(code = 0): Promise<void> {
	const handle = warmSession;
	warmSession = undefined;
	currentSession = undefined;
	if (handle) {
		await handle.dispose().catch(() => undefined);
	}
	disposeIsolatedPiExtensionHosts();
	if (process.platform === "darwin" && wasSemanticEncoderLoaded()) {
		await disposeSemanticEncoder().catch(() => undefined);
		process.removeAllListeners("SIGTERM");
		process.kill(process.pid, "SIGTERM");
		return;
	}
	process.exit(code);
}

lines.on("close", () => {
	controller?.abort(new Error("Pi worker parent process exited"));
	const handle = warmSession;
	warmSession = undefined;
	if (handle) {
		void handle.dispose().catch(() => undefined);
	}
	void disposeIsolatedPiExtensionHosts();
	if (process.platform === "darwin" && wasSemanticEncoderLoaded()) {
		void disposeSemanticEncoder().finally(() => {
			process.removeAllListeners("SIGTERM");
			process.kill(process.pid, "SIGTERM");
		});
	}
});

function send(message: PiWorkerMessage): void {
	if (!secret || !process.stdout.writable) return;
	try { process.stdout.write(`${JSON.stringify(signPiWorkerMessage(secret, message))}\n`); }
	catch (error) { process.stderr.write(`[pi-worker] IPC send failed: ${error instanceof Error ? error.message : String(error)}\n`); }
}

function request(make: (id: string) => PiWorkerMessage, onUpdate?: (update: unknown) => void): Promise<PiWorkerMessage> {
	const id = `worker-${++nextId}-${randomUUID()}`;
	return new Promise((resolve, reject) => { pending.set(id, { resolve, reject, onUpdate }); send(make(id)); });
}

function settleRequest(requestId: string, message: PiWorkerMessage): void {
	const req = pending.get(requestId);
	if (!req) return;
	if (message.type === "tool_update") { req.onUpdate?.(message.update); return; }
	pending.delete(requestId);
	if ((message.type === "tool_result" || message.type === "checkpoint_result" || message.type === "session_control_result") && message.error) req.reject(new Error(message.error));
	else if (message.type === "tool_result" && message.error) req.reject(new Error(message.error));
	else req.resolve(message);
}

function buildProxyTools(descriptors: PiWorkerToolDescriptor[]): ToolDefinition[] {
	return descriptors.map((descriptor) => ({
		...descriptor,
		...(descriptor.exposure ? { exposure: descriptor.exposure } : {}),
		...(descriptor.namespace ? { namespace: descriptor.namespace } : {}),
		parameters: Type.Unsafe(descriptor.parameters as TSchema),
		execute: async (toolCallId: string, params: unknown, _signal?: AbortSignal, onUpdate?: (update: unknown) => void) => {
			const response = await request((requestId) => ({ id: requestId, type: "tool_call", requestId, toolName: descriptor.name, toolCallId, params }), onUpdate);
			if (response.type !== "tool_result") throw new Error("Invalid Pi worker tool result");
			return response.result as Awaited<ReturnType<ToolDefinition["execute"]>>;
		},
	} as ToolDefinition));
}

function buildTurnCallbacks(activeSignal: AbortSignal) {
	return {
		signal: activeSignal,
		onMandateReady: (mandateId: string) => send({ id: String(++nextId), type: "mandate", mandateId }),
		requestToolApproval: async (approval: Parameters<NonNullable<PiTurnOptions["requestToolApproval"]>>[0]) => {
			const response = await request((requestId) => ({ id: requestId, type: "approval_request", requestId, request: approval as unknown as Record<string, unknown> }));
			return response.type === "approval_result" && response.approved;
		},
		onSession: (session: import("@earendil-works/pi-coding-agent").AgentSession) => {
			currentSession = session;
			send({ id: String(++nextId), type: "ready", pid: process.pid });
		},
		onEvent: (event: unknown) => send({ id: String(++nextId), type: "event", event }),
		onUsage: (usage: unknown) => send({ id: String(++nextId), type: "usage", usage }),
		onMcpServerState: (state: { scope: string; digest: string; connectionId: string; state: { name: string; status: string; toolCount: number; toolNames: string[]; error?: string } }) =>
			send({ id: String(++nextId), type: "mcp_state", ...state }),
		onUiRequest: (event: unknown) => {
			const eventId = event && typeof event === "object" && typeof (event as Record<string, unknown>).id === "string"
				? String((event as Record<string, unknown>).id)
				: randomUUID();
			const requestId = `ui-${eventId}`;
			uiRequests.set(requestId, eventId);
			send({ id: requestId, type: "ui_request", requestId, event });
		},
		onCheckpointMessage: async (msg: unknown) => {
			const response = await request((id) => ({ id, type: "checkpoint", message: msg }));
			if (response.type !== "checkpoint_result") throw new Error("Invalid Pi worker checkpoint acknowledgement");
		},
	};
}

function clearTurnPendingRequests(): void {
	for (const [, req] of pending) req.reject(new Error("Pi worker turn ended"));
	pending.clear();
	uiRequests.clear();
}

async function start(message: Extract<PiWorkerMessage, { type: "start" }>): Promise<void> {
	secret = message.secret;
	const options = message.options as unknown as PiTurnOptions;
	if (typeof options.cwd === "string" && options.cwd) {
		try { process.chdir(options.cwd); } catch { /* standby worker keeps default cwd if target does not exist */ }
	}
	sessionId = options.uiSessionId ?? randomUUID();
	controller = new AbortController();
	const tools = buildProxyTools(message.tools);
	const callbacks = buildTurnCallbacks(controller.signal);

	if (message.keepWarm) {
		try {
			await runWarmTurn(options, tools, false);
		} catch (error) {
			const handle = warmSession;
			warmSession = undefined;
			currentSession = undefined;
			await handle?.dispose().catch(() => undefined);
			send({ id: String(++nextId), type: "failed", error: error instanceof Error ? error.message : String(error) });
		} finally {
			clearTurnPendingRequests();
		}
		return;
	}

	try {
		const result = await runPiTurnInProcess({
			...options,
			tools,
			workerChild: true,
			...callbacks,
		});
		send({ id: String(++nextId), type: "completed", result });
	} catch (error) {
		send({ id: String(++nextId), type: "failed", error: error instanceof Error ? error.message : String(error) });
	} finally {
		clearTurnPendingRequests();
	}
}

async function runNextTurn(message: Extract<PiWorkerMessage, { type: "next_turn" }>): Promise<void> {
	const options = message.options as unknown as PiTurnOptions;
	if (typeof options.cwd === "string" && options.cwd && !warmSession) {
		try { process.chdir(options.cwd); } catch { /* keep the current cwd when the target is gone */ }
	}
	if (!sessionId) sessionId = options.uiSessionId ?? randomUUID();
	controller = new AbortController();
	const tools = buildProxyTools(message.tools);
	try {
		// A session with isolated extensions is disposed at the end of its turn, but the worker
		// process (and its initialized extension hosts) stays alive, so the next turn rebuilds
		// only the Pi session instead of every extension process.
		await runWarmTurn(options, tools, warmSession !== undefined);
	} catch (error) {
		const handle = warmSession;
		warmSession = undefined;
		currentSession = undefined;
		await handle?.dispose().catch(() => undefined);
		send({ id: String(++nextId), type: "failed", error: error instanceof Error ? error.message : String(error) });
	} finally {
		clearTurnPendingRequests();
	}
}

/**
 * Run one turn on a warm session, creating the session when `reuse` is false.
 * Isolated extensions force a fresh session per turn (their hooks capture the turn's mandate),
 * so the session is dropped while the worker process — and its extension-host cache — persists.
 */
async function runWarmTurn(options: PiTurnOptions, tools: ToolDefinition[], reuse: boolean): Promise<void> {
	const callbacks = buildTurnCallbacks(controller!.signal);
	const existing = reuse ? warmSession : undefined;
	const handle = existing ?? await createWarmInteractivePiSession({
		...options,
		tools,
		workerChild: true,
		...callbacks,
		onIdleEvent: (event) => send({ id: String(++nextId), type: "idle_event", event }),
	});
	if (!existing) {
		warmSession = handle;
		currentSession = handle.session;
	}
	const result = await handle.runTurn({
		...options,
		tools: existing ? [] : tools,
		workerChild: true,
		...callbacks,
	});
	const sessionReusable = !handle.hasIsolatedExtensions;
	if (!sessionReusable) {
		warmSession = undefined;
		currentSession = undefined;
		await handle.dispose().catch(() => undefined);
	}
	send({ id: String(++nextId), type: "turn_completed", result, historyLength: result.historyLength, sessionReusable });
}

lines.on("line", async (line) => {
	let raw: unknown;
	try { raw = JSON.parse(line); } catch { return; }
	if (!secret) {
		const value = raw as { secret?: unknown };
		if (typeof value?.secret !== "string") return;
		secret = value.secret;
	}
	const message = verifyPiWorkerMessage(secret, raw);
	if (!message) return;
	if (message.type === "start") { void start(message); return; }
	if (message.type === "next_turn") { void runNextTurn(message); return; }
	if (message.type === "dispose") { void cleanupWarmAndExit(0); return; }
	if (message.type === "cancel") { controller?.abort(new Error("Pi worker cancelled by host")); return; }
	if (message.type === "tool_result" || message.type === "tool_update" || message.type === "approval_result" || message.type === "checkpoint_result") { settleRequest(message.requestId, message); return; }
	if (message.type === "ui_result") {
		const uiId = uiRequests.get(message.requestId);
		if (uiId) { uiRequests.delete(message.requestId); respondToPiUi(sessionId, { id: uiId, value: message.value, cancelled: message.value === undefined }); }
		return;
	}
	if (message.type === "session_control") {
		try {
			if (!currentSession) throw new Error("Pi session is not ready");
			if (message.action === "get_follow_up_count") {
				send({ id: String(++nextId), type: "session_control_result", requestId: message.id, pendingFollowUps: currentSession.getFollowUpMessages().length });
			} else if (message.action === "set_model") {
				const [providerId, ...modelParts] = message.value.split("/"); const modelId = modelParts.join("/");
				const model = providerId && modelId ? currentSession.modelRuntime.getModel(providerId, modelId) : undefined;
				if (!model) throw new Error(`Pi model not found: ${message.value}`);
				await currentSession.setModel(model);
				send({ id: String(++nextId), type: "session_control_result", requestId: message.id });
			} else if (message.action === "set_thinking_level") {
				currentSession.setThinkingLevel(message.value as Parameters<typeof currentSession.setThinkingLevel>[0]);
				send({ id: String(++nextId), type: "session_control_result", requestId: message.id });
			} else if ("prompt" in message) {
				const images = message.images as import("@earendil-works/pi-ai").ImageContent[] | undefined;
				const disposition = message.action === "steer"
					? await currentSession.steer(message.prompt, images)
					: await currentSession.followUp(message.prompt, images);
				send({ id: String(++nextId), type: "session_control_result", requestId: message.id, disposition });
			}
		} catch (error) { send({ id: String(++nextId), type: "session_control_result", requestId: message.id, error: error instanceof Error ? error.message : String(error) }); }
	}
});

// Signal the parent standby pool once all ESM imports are warm and ready for instant turn dispatch.
if (process.env.AETHER_PI_WORKER_STANDBY === "1" && process.stdout.writable) {
	process.stdout.write(`${JSON.stringify({ type: "standby_ready", pid: process.pid })}\n`);
}
