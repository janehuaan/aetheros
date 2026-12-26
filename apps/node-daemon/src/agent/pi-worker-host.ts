import { classifyPiFailure, piFailureSummary } from "./failure-diagnostics.js";
import { setTimeout as delay } from "node:timers/promises";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { getAppSettings } from "../conversation-config.js";
import { tryAutomaticToolApproval } from "../approval-policy.js";
import { turnAuditEnabled, writeTurnAudit } from "./turn-audit.js";
import { assertActionAuthorizationExecutable, authorizeAction, beginExecutionMandate, claimActionAuthorizationExecutable, closeExecutionMandate, digestActionArguments, registerMandateRevocationHandler, takeMandateRevocationReason, updateActionAuthorization } from "../authorization-ops.js";
import { formatForegroundContext } from "../foreground-context.js";
import { buildRuntimeContextAsync } from "../context-builder.js";
import { finishMcpServerState, setMcpServerState } from "../mcp-config.js";
import { finishAutonomousAction, finishPiRunBudget, piWorkerCapacityError, recordPiRunBudgetUsage, registerKillSwitchHandler, reserveAutonomousAction, reservePiRunBudget, reservePiWorkerTree, type PiUsageCategory } from "../safety-ops.js";
import { requestCapabilityApproval, type JevApprovalHandler } from "./capability-gateway.js";
import { disposeMcpPool, loadMcpTools, resolveMcpTurnWaitMs } from "./mcp-tools.js";
import { loadAetherPiModelConfig } from "./model-config.js";
import { fingerprintAetherModelConfig } from "./pi-completion.js";
import { DEFAULT_PI_RUN_BUDGET, enforceHardRunLimits, INTERACTIVE_RUN_MS, INTERACTIVE_RUN_TOKENS, MAX_INTERACTIVE_TOOL_CALLS, WORKER_BASE_BUDGET, WORKER_RUN_MS, WORKER_RUN_TOOL_CALLS, WORKER_RUN_TOKENS, interactiveRunBudget, type PiRunBudget } from "./run-governance.js";
import { enforceProcessTreeCpuLimit, enforceProcessTreeRssLimit, signalProcessTree } from "./process-memory.js";
import { signPiWorkerMessage, verifyPiWorkerMessage, type PiWorkerMessage, type PiWorkerToolDescriptor } from "./pi-worker-protocol.js";
import type { PiSessionControl, PiTurnOptions } from "./pi.js";
import type { PiRunUsage } from "./run-governance.js";

type WorkerOptions = Omit<PiTurnOptions, "signal" | "tools" | "onSession" | "onSessionControl" | "onMandateReady" | "onEvent" | "onUsage" | "onMemorySample" | "maxMemoryMb" | "onCpuSample" | "maxCpuSeconds" | "onUiRequest" | "onCheckpointMessage" | "requestToolApproval"> & { tools: []; workerChild: true };
type WorkerCallbacks = Pick<PiTurnOptions, "signal" | "tools" | "onEvent" | "onUsage" | "onUiRequest" | "onCheckpointMessage" | "requestToolApproval" | "onMemorySample" | "onCpuSample">;
type TurnOutcome = { result: unknown; keptWarm: boolean; historyLength?: number; sessionReusable?: boolean };

function toJsonValue<T>(value: T): T {
	const serialized = JSON.stringify(value);
	return (serialized === undefined ? null : JSON.parse(serialized)) as T;
}

function signalWorkerGroup(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals): void {
	signalProcessTree(child, signal);
}

/** Opt-in RSS limit (0 = disabled by default; runaway turns are governed by JEV/timeouts). */
export const PI_WORKER_RSS_LIMIT_MIB = 0;

export function workerRssLimitBytes(_requestedLimitMb?: number): number {
	const configured = Number(process.env.AETHER_PI_WORKER_RSS_MIB);
	return Number.isFinite(configured) && configured > 0 ? configured * 1024 * 1024 : 0;
}

function workerHeapLimitMb(requestedRssLimitMb?: number): number | undefined {
	const bytes = workerRssLimitBytes(requestedRssLimitMb);
	if (bytes <= 0) return undefined;
	return Math.max(128, Math.min(4096, Math.floor(bytes / (1024 * 1024) * 0.65)));
}

function assistantTailDigest(messages: readonly unknown[] | undefined): string {
	if (!Array.isArray(messages) || messages.length === 0) return "";
	for (let i = messages.length - 1; i >= 0; i -= 1) {
		const msg = messages[i];
		if (!msg || typeof msg !== "object") continue;
		const rec = msg as { role?: unknown; content?: unknown };
		if (rec.role !== "assistant") continue;
		const text = typeof rec.content === "string"
			? rec.content
			: Array.isArray(rec.content)
				? rec.content
					.filter((part): part is { type: string; text: string } => Boolean(part && typeof part === "object" && (part as { type?: unknown }).type === "text" && typeof (part as { text?: unknown }).text === "string"))
					.map((part) => part.text)
					.join("")
				: "";
		return createHash("sha256").update(text).digest("hex").slice(0, 16);
	}
	return "";
}

function toolDescriptorsFingerprint(descriptors: readonly PiWorkerToolDescriptor[]): string {
	const normalized = descriptors
		.map((tool) => ({ name: tool.name, exposure: tool.exposure ?? "", namespace: tool.namespace?.name ?? "" }))
		.sort((left, right) => left.name.localeCompare(right.name));
	return createHash("sha256").update(JSON.stringify(normalized)).digest("hex").slice(0, 16);
}

function piSettingsFingerprint(settings: Record<string, unknown>): string {
	return createHash("sha256").update(JSON.stringify({
		cacheWarming: settings.cacheWarming ?? "idle",
		transport: settings.transport ?? settings.piTransport ?? "auto",
		notices: settings.notices ?? settings.piNotices ?? null,
		mcpToolSearchThreshold: settings.mcpToolSearchThreshold ?? null,
		piPermissionMode: settings.piPermissionMode ?? "bypass",
	})).digest("hex").slice(0, 16);
}

let idleSessionEventHandler: ((sessionId: string, event: unknown) => void) | undefined;

/** Register a daemon-level sink for background idle events emitted by warm Pi sessions (e.g. `cache_warm` notices). */
export function registerIdleSessionEventHandler(handler: ((sessionId: string, event: unknown) => void) | undefined): void {
	idleSessionEventHandler = handler;
}

class PiWorkerHost {
	private readonly child: ChildProcessWithoutNullStreams;
	private readonly secret = randomUUID() + randomUUID();
	private callbacks: WorkerCallbacks;
	private tools: Map<string, NonNullable<PiTurnOptions["tools"]>[number]>;
	private readonly sessionId?: string;
	private terminal!: Promise<TurnOutcome>;
	private resolveTerminal!: (value: TurnOutcome) => void;
	private rejectTerminal!: (error: Error) => void;
	private readonly pending = new Map<string, { resolve: (message: PiWorkerMessage) => void; reject: (error: Error) => void; onUpdate?: (value: unknown) => void }>();
	private stopMemoryMonitor: () => void = () => {};
	private stopCpuMonitor: () => void = () => {};
	private workerAbort = new AbortController();
	private workerSignal: AbortSignal;
	private unregisterKillSwitch: () => void = () => {};
	private unregisterMandateRevocation: (() => void) | undefined;
	private unregisterSignalAbort: () => void = () => {};
	private mandateId: string | undefined;
	private closed = false;
	private idle = false;
	private nextId = 0;
	private ready!: Promise<void>;
	private readonly uiIds = new Set<string>();
	private resolveReady!: () => void;
	private rejectReady!: (error: Error) => void;
	private onUnexpectedExit?: () => void;

	constructor(
		child: ChildProcessWithoutNullStreams,
		callbacks: WorkerCallbacks,
		tools: Map<string, NonNullable<PiTurnOptions["tools"]>[number]>,
		sessionId?: string,
		maxMemoryMb?: number,
		maxCpuSeconds?: number,
	) {
		this.child = child;
		this.callbacks = callbacks;
		this.tools = tools;
		this.sessionId = sessionId;
		this.workerSignal = callbacks.signal ? AbortSignal.any([callbacks.signal, this.workerAbort.signal]) : this.workerAbort.signal;
		this.resetTurnPromises();
		this.startResourceMonitors(maxMemoryMb, maxCpuSeconds);

		const lines = createInterface({ input: child.stdout });
		lines.on("line", (line) => {
			if (line.length > 64 * 1024 * 1024) { this.terminate(new Error("Pi worker IPC frame exceeded 64 MiB")); return; }
			let raw: unknown;
			try { raw = JSON.parse(line); } catch { this.terminate(new Error("Pi worker wrote a non-JSON frame to stdout")); return; }
			const message = verifyPiWorkerMessage(this.secret, raw);
			if (!message) { this.terminate(new Error("Pi worker sent an invalid or unauthenticated IPC message")); return; }
			void this.handle(message);
		});
		child.stderr.on("data", (chunk: Buffer) => process.stderr.write(`[pi-worker:${child.pid ?? "unknown"}] ${chunk.toString("utf8").slice(0, 2000)}`));
		child.stdin.on("error", (error) => this.terminate(new Error(`Pi worker IPC write failed: ${error.message}`)));
		child.on("error", (error) => this.terminate(error));
		child.on("exit", (code, signal) => {
			// A crashed worker may have left bash tools' descendants behind in its process group.
			signalWorkerGroup(child, "SIGKILL");
			this.onUnexpectedExit?.();
			if (this.closed) return;
			this.stopResourceMonitors();
			this.unregisterTurnListeners();
			this.closeLeakedMandate();
			this.closed = true;
			if (this.idle) return;
			const error = new Error(`Pi worker exited before completing (${signal ?? code ?? "unknown"})`);
			this.rejectReady(error);
			this.failPending(error);
			this.rejectTerminal(error);
		});
	}

	private resetTurnPromises(): void {
		this.terminal = new Promise((resolve, reject) => { this.resolveTerminal = resolve; this.rejectTerminal = reject; });
		this.ready = new Promise((resolve, reject) => { this.resolveReady = resolve; this.rejectReady = reject; });
		// Prevent unhandled rejections if a failure occurs before callers await ready/terminal.
		this.ready.catch(() => {});
		this.terminal.catch(() => {});
	}

	private startResourceMonitors(maxMemoryMb?: number, maxCpuSeconds?: number): void {
		this.stopResourceMonitors();
		const rssLimitBytes = workerRssLimitBytes(maxMemoryMb);
		this.stopMemoryMonitor = this.child.pid && rssLimitBytes > 0 ? enforceProcessTreeRssLimit({
			pid: this.child.pid,
			limitBytes: rssLimitBytes,
			onSample: (rss) => this.callbacks.onMemorySample?.(rss),
			onLimit: (rss) => this.terminate(new Error(`Pi worker process tree exceeded the ${Math.round(rssLimitBytes / 1048576)} MiB RSS limit (${Math.ceil(rss / 1048576)} MiB)`)),
			onMonitorError: (error) => this.terminate(new Error(`Pi worker RSS monitoring failed closed: ${error.message}`)),
		}) : () => {};
		this.stopCpuMonitor = this.child.pid && Number.isFinite(maxCpuSeconds) && maxCpuSeconds! > 0 ? enforceProcessTreeCpuLimit({
			pid: this.child.pid,
			maxCpuSeconds: maxCpuSeconds!,
			onSample: (cpu) => this.callbacks.onCpuSample?.(cpu),
			onLimit: (cpu) => this.terminate(new Error(`Pi worker process tree exceeded its ${Math.floor(maxCpuSeconds!)} CPU-second budget (${Math.ceil(cpu)} seconds used)`)),
			onMonitorError: (error) => this.terminate(new Error(`Pi worker CPU monitoring failed closed: ${error.message}`)),
		}) : () => {};
	}

	private stopResourceMonitors(): void {
		this.stopMemoryMonitor();
		this.stopMemoryMonitor = () => {};
		this.stopCpuMonitor();
		this.stopCpuMonitor = () => {};
	}

	private unregisterTurnListeners(): void {
		this.unregisterKillSwitch();
		this.unregisterKillSwitch = () => {};
		this.unregisterMandateRevocation?.();
		this.unregisterMandateRevocation = undefined;
		this.unregisterSignalAbort();
		this.unregisterSignalAbort = () => {};
		if (this.sessionId) {
			const requests = uiResponders.get(this.sessionId);
			for (const id of this.uiIds) {
				requests?.delete(id);
				forgetWorkerUiRequest(this.sessionId, id);
			}
			this.uiIds.clear();
			if (requests && !requests.size) uiResponders.delete(this.sessionId);
		}
	}

	private bindTurnAbortListeners(): void {
		this.unregisterTurnListeners();
		this.unregisterKillSwitch = registerKillSwitchHandler(() => this.terminate(new Error("Global kill switch stopped the Pi worker")));
		const signal = this.callbacks.signal;
		if (signal) {
			if (signal.aborted) {
				// The abort may have fired during an earlier await that does not consume the signal;
				// the event will never fire again, so honour the already-aborted state now.
				this.terminate(signal.reason instanceof Error ? signal.reason : new Error("Pi worker cancelled"));
				return;
			}
			const onAbort = () => this.terminate(signal.reason instanceof Error ? signal.reason : new Error("Pi worker cancelled"));
			signal.addEventListener("abort", onAbort, { once: true });
			this.unregisterSignalAbort = () => signal.removeEventListener("abort", onAbort);
		}
	}

	private async handle(message: PiWorkerMessage): Promise<void> {
		switch (message.type) {
			case "ready": this.resolveReady(); return;
			case "mandate":
				this.mandateId = message.mandateId;
				this.unregisterMandateRevocation?.();
				this.unregisterMandateRevocation = registerMandateRevocationHandler(message.mandateId, () => {
					const reason = takeMandateRevocationReason(message.mandateId) ?? "Execution mandate was revoked";
					if (reason === "turn settled" || reason === "turn finished") {
						// The turn already settled; closing the mandate afterwards must not
						// surface an error that overwrites the real outcome.
						this.close(); return;
					}
					this.terminate(new Error(reason === "daemon restarted"
						? "Execution mandate revoked because the daemon restarted"
						: `Execution mandate revoked (${reason})`));
				});
				return;
			case "tool_call": {
				const tool = this.tools.get(message.toolName);
				if (!tool) { this.send({ id: this.id(), type: "tool_result", requestId: message.requestId, error: `Tool is not available in the parent capability set: ${message.toolName}` }); return; }
				try {
					const result = await tool.execute(message.toolCallId, message.params, this.workerSignal, (update) => this.send({ id: this.id(), type: "tool_update", requestId: message.requestId, update }), undefined as never);
					this.send({ id: this.id(), type: "tool_result", requestId: message.requestId, result: toJsonValue(result) });
				} catch (error) {
					console.warn("[pi-worker] tool failed", { sessionId: this.sessionId, tool: message.toolName, message: piFailureSummary(error) });
					this.send({ id: this.id(), type: "tool_result", requestId: message.requestId, error: error instanceof Error ? error.message : String(error) });
				}
				return;
			}
			case "approval_request": {
				try {
					const approved = await this.callbacks.requestToolApproval?.(message.request as Parameters<NonNullable<PiTurnOptions["requestToolApproval"]>>[0]) ?? false;
					this.send({ id: this.id(), type: "approval_result", requestId: message.requestId, approved });
				} catch { this.send({ id: this.id(), type: "approval_result", requestId: message.requestId, approved: false }); }
				return;
			}
			case "ui_request": {
				const event = message.event as Record<string, unknown>;
				const uiId = typeof event?.id === "string" ? event.id : message.requestId;
				this.uiIds.add(uiId);
				this.registerUiResponse(uiId, message.requestId);
				rememberWorkerUiRequest(this.sessionId ?? "", uiId, event);
				this.callbacks.onUiRequest?.(event);
				return;
			}
			case "tool_result":
			case "checkpoint_result":
			case "session_control_result": {
				const pending = this.pending.get(message.requestId);
				if (pending) { this.pending.delete(message.requestId); if ("error" in message && message.error) pending.reject(new Error(message.error)); else pending.resolve(message); }
				return;
			}
			case "tool_update": this.pending.get(message.requestId)?.onUpdate?.(message.update); return;
			case "event": this.callbacks.onEvent?.(message.event as Parameters<NonNullable<PiTurnOptions["onEvent"]>>[0]); return;
			case "idle_event":
				if (this.sessionId) idleSessionEventHandler?.(this.sessionId, message.event);
				return;
			case "checkpoint": {
				try { await this.callbacks.onCheckpointMessage?.(message.message as Parameters<NonNullable<PiTurnOptions["onCheckpointMessage"]>>[0]); this.send({ id: this.id(), type: "checkpoint_result", requestId: message.id }); }
				catch (error) {
					console.error("[pi-worker] checkpoint failed", { sessionId: this.sessionId, message: piFailureSummary(error) });
					this.send({ id: this.id(), type: "checkpoint_result", requestId: message.id, error: error instanceof Error ? error.message : String(error) });
				}
				return;
			}
			case "usage": this.callbacks.onUsage?.(message.usage as Parameters<NonNullable<PiTurnOptions["onUsage"]>>[0]); return;
			case "mcp_state": {
				const state = message.state as import("../mcp-config.js").McpServerState;
				setMcpServerState(message.scope, message.digest, message.connectionId, state);
				if (state.status === "disconnected") finishMcpServerState(message.scope, message.digest, message.connectionId);
				return;
			}
			case "turn_completed": {
				this.mandateId = undefined;
				this.idle = true;
				this.stopResourceMonitors();
				this.unregisterTurnListeners();
				this.tools = new Map();
				this.child.unref();
				this.resolveTerminal({
					result: message.result,
					keptWarm: true,
					historyLength: message.historyLength,
					// A child that dropped its session (isolated extensions) keeps the process but
					// needs the full history and tool descriptors on the next turn to rebuild it.
					sessionReusable: message.sessionReusable !== false,
				});
				return;
			}
			case "completed":
				this.mandateId = undefined;
				this.resolveTerminal({ result: message.result, keptWarm: false });
				this.close();
				signalWorkerGroup(this.child, "SIGTERM");
				return;
			case "failed": {
				const error = new Error(message.error);
				this.close();
				this.closeLeakedMandate();
				this.rejectReady(error);
				this.rejectTerminal(error);
				signalWorkerGroup(this.child, "SIGTERM");
				return;
			}
			default: return;
		}
	}

	private registerUiResponse(uiId: string, requestId: string): void {
		if (!this.sessionId) return;
		registerPiWorkerUiResponder(this.sessionId, uiId, (response) => {
			this.send({ id: this.id(), type: "ui_result", requestId, value: response.cancelled === true ? undefined : response.value ?? response.confirmed });
		});
	}

	isAliveForReuse(): boolean {
		return !this.closed && this.idle && this.child.exitCode === null && !this.child.killed && this.child.stdin.writable;
	}

	setUnexpectedExitHandler(handler: (() => void) | undefined): void {
		this.onUnexpectedExit = handler;
	}

	start(options: WorkerOptions, tools: PiWorkerToolDescriptor[], keepWarm = false): void {
		this.idle = false;
		this.bindTurnAbortListeners();
		this.send({ id: this.id(), type: "start", secret: this.secret, options: toJsonValue(options) as Record<string, unknown>, tools, ...(keepWarm ? { keepWarm: true } : {}) });
	}

	startNextTurn(
		callbacks: WorkerCallbacks,
		tools: Map<string, NonNullable<PiTurnOptions["tools"]>[number]>,
		options: WorkerOptions,
		descriptors: PiWorkerToolDescriptor[],
		reuseSession: boolean,
		maxMemoryMb?: number,
		maxCpuSeconds?: number,
	): void {
		if (!this.isAliveForReuse()) throw new Error("Warm Pi worker is no longer reusable");
		this.idle = false;
		this.child.ref();
		this.callbacks = callbacks;
		this.tools = tools;
		this.workerAbort = new AbortController();
		this.workerSignal = callbacks.signal ? AbortSignal.any([callbacks.signal, this.workerAbort.signal]) : this.workerAbort.signal;
		this.resetTurnPromises();
		this.startResourceMonitors(maxMemoryMb, maxCpuSeconds);
		this.bindTurnAbortListeners();
		// A warm worker already holds the conversation and the tool proxies, so a follow-up turn
		// skips the history/schema round trip it would never read. A child that dropped its session
		// (isolated extensions) needs both back to rebuild the Pi session in the same process.
		this.send({
			id: this.id(),
			type: "next_turn",
			options: toJsonValue(reuseSession ? { ...options, history: [] } : options) as Record<string, unknown>,
			tools: reuseSession ? [] : descriptors,
		});
	}

	disposeGracefully(): void {
		if (this.closed) return;
		this.idle = false;
		this.send({ id: this.id(), type: "dispose" });
		this.close();
		const child = this.child;
		const timer = setTimeout(() => {
			if (child.exitCode === null && child.signalCode === null) {
				signalWorkerGroup(child, "SIGTERM");
			}
		}, 1500);
		timer.unref();
	}

	waitReady(): Promise<void> { return this.ready; }
	wait(): Promise<TurnOutcome> { return this.terminal; }
	control(): PiSessionControl {
		return {
			setModel: (providerId, modelId) => this.controlValue("set_model", `${providerId}/${modelId}`),
			setThinkingLevel: (level) => this.controlValue("set_thinking_level", level),
			steer: (prompt, images) => this.controlInput("steer", prompt, images),
			followUp: (prompt, images) => this.controlInput("follow_up", prompt, images),
			getPendingFollowUps: async () => {
				const result = await this.request((id) => ({ id, type: "session_control", action: "get_follow_up_count" }));
				return result.type === "session_control_result" ? result.pendingFollowUps : undefined;
			},
		};
	}
	private async controlValue(action: "set_model" | "set_thinking_level", value: string): Promise<void> {
		await this.request((id) => ({ id, type: "session_control", action, value }));
	}
	private async controlInput(action: "steer" | "follow_up", prompt: string, images?: import("@earendil-works/pi-ai").ImageContent[]): Promise<"handled" | "queued"> {
		const response = await this.request((id) => ({ id, type: "session_control", action, prompt, ...(images ? { images: toJsonValue(images) as unknown[] } : {}) }));
		if (response.type !== "session_control_result" || !response.disposition) throw new Error("Pi worker did not return a session control disposition");
		return response.disposition as "handled" | "queued";
	}
	private request(makeMessage: (id: string) => PiWorkerMessage): Promise<PiWorkerMessage> {
		const id = this.id();
		if (this.closed || !this.child.stdin.writable) return Promise.reject(new Error("Pi worker is closed"));
		return new Promise((resolve, reject) => {
			this.pending.set(id, { resolve, reject });
			this.send(makeMessage(id));
		});
	}
	private id(): string { return String(++this.nextId); }
	private send(message: PiWorkerMessage): void {
		if (this.closed || !this.child.stdin.writable) return;
		try { this.child.stdin.write(`${JSON.stringify(signPiWorkerMessage(this.secret, message))}\n`); }
		catch (error) { this.terminate(error instanceof Error ? error : new Error(String(error))); }
	}
	private failPending(error: Error): void { for (const request of this.pending.values()) request.reject(error); this.pending.clear(); }
	private close(): void {
		if (this.closed) return;
		this.closed = true;
		this.failPending(new Error("Pi worker closed"));
		this.idle = false;
		this.stopResourceMonitors();
		this.unregisterTurnListeners();
	}
	private closeLeakedMandate(): void {
		if (!this.mandateId) return;
		const id = this.mandateId;
		this.mandateId = undefined;
		try { closeExecutionMandate(id, this.callbacks.signal?.aborted ? "cancelled" : "failed"); }
		catch { /* best-effort durable closure; child may already have closed it */ }
	}
	private terminate(error: Error): void {
		if (this.closed) return;
		this.workerAbort.abort(error);
		this.closeLeakedMandate();
		this.close();
		this.rejectReady(error);
		this.failPending(error);
		this.rejectTerminal(error);
		signalWorkerGroup(this.child, "SIGKILL");
	}
}

const uiResponders = new Map<string, Map<string, (response: Record<string, unknown>) => void>>();
export function registerPiWorkerUiResponder(sessionId: string, requestId: string, respond: (response: Record<string, unknown>) => void): void {
	const requests = uiResponders.get(sessionId) ?? new Map(); requests.set(requestId, respond); uiResponders.set(sessionId, requests);
}
export function respondToPiWorkerUi(sessionId: string, response: Record<string, unknown>): boolean {
	const requests = uiResponders.get(sessionId); const id = typeof response.id === "string" ? response.id : ""; const respond = requests?.get(id);
	if (!respond) return false; requests!.delete(id); if (!requests!.size) uiResponders.delete(sessionId);
	forgetWorkerUiRequest(sessionId, id);
	respond(response);
	return true;
}

/**
 * Blocking UI requests (`ask_user`, extension dialogs) are pushed as events, but an event
 * can be missed while a window reloads or a stream reconnects. Keeping the open requests
 * queryable lets the renderer poll them back instead of leaving the tool waiting invisible.
 */
const pendingWorkerUiRequests = new Map<string, Map<string, Record<string, unknown>>>();
function rememberWorkerUiRequest(sessionId: string, id: string, event: Record<string, unknown>): void {
	if (!sessionId) return;
	const requests = pendingWorkerUiRequests.get(sessionId) ?? new Map<string, Record<string, unknown>>();
	requests.set(id, event);
	pendingWorkerUiRequests.set(sessionId, requests);
}
function forgetWorkerUiRequest(sessionId: string, id: string): void {
	const requests = pendingWorkerUiRequests.get(sessionId);
	if (!requests) return;
	requests.delete(id);
	if (!requests.size) pendingWorkerUiRequests.delete(sessionId);
}
export function listPendingPiWorkerUiRequests(sessionId?: string): Array<{ sessionId: string; event: Record<string, unknown> }> {
	const rows: Array<{ sessionId: string; event: Record<string, unknown> }> = [];
	for (const [owner, requests] of pendingWorkerUiRequests) {
		if (sessionId && owner !== sessionId) continue;
		for (const event of requests.values()) rows.push({ sessionId: owner, event });
	}
	return rows;
}

/* -------------------------------------------------------------------------- */
/* Persistent Warm Interactive Pi Sessions (LRU, 30-min Idle TTL)             */
/*                                                                            */
/* Keeps up to 2 idle interactive AgentSession workers alive between user     */
/* turns so Pi v1.5–1.6.1 idle prompt cache warming, Anthropic message        */
/* threads, OpenAI WebSocket reuse, and tool_search discoveries persist       */
/* across turns while still rotating mandates, budgets, and revocation gates. */
/* -------------------------------------------------------------------------- */
const MAX_WARM_INTERACTIVE_WORKERS = Math.max(0, Math.min(4, Number(process.env.AETHER_PI_WARM_SESSION_MAX ?? 3) || 0));
const WARM_INTERACTIVE_IDLE_TTL_MS = 30 * 60_000;

type WarmInteractiveEntry = {
	sessionId: string;
	host: PiWorkerHost;
	compatibilityKey: string;
	expectedHistoryLength: number;
	lastAssistantDigest: string;
	/** False when the child dropped its Pi session (isolated extensions) but kept the process. */
	sessionReusable: boolean;
	lastUsedAt: number;
	idleTimer: NodeJS.Timeout;
};

const warmInteractiveWorkers = new Map<string, WarmInteractiveEntry>();

function shouldUseWarmInteractiveSession(options: PiTurnOptions, executionSource: string, minimalContext: boolean): boolean {
	if (MAX_WARM_INTERACTIVE_WORKERS <= 0) return false;
	if (!standbyPoolEnabled && process.env.AETHER_PI_WARM_SESSIONS !== "1") return false;
	if (executionSource !== "interactive_session") return false;
	if (!options.uiSessionId || minimalContext || options.continueFromCheckpoint) return false;
	return true;
}

function disposeWarmEntry(entry: WarmInteractiveEntry): void {
	clearTimeout(entry.idleTimer);
	if (warmInteractiveWorkers.get(entry.sessionId) === entry) {
		warmInteractiveWorkers.delete(entry.sessionId);
	}
	entry.host.setUnexpectedExitHandler(undefined);
	entry.host.disposeGracefully();
}

function parkWarmInteractiveWorker(
	sessionId: string,
	host: PiWorkerHost,
	compatibilityKey: string,
	expectedHistoryLength: number,
	lastAssistantDigest: string,
	sessionReusable: boolean,
): void {
	const existing = warmInteractiveWorkers.get(sessionId);
	if (existing && existing.host !== host) {
		disposeWarmEntry(existing);
	}
	// Evict least-recently-used idle session when exceeding the bounded LRU cap.
	while (warmInteractiveWorkers.size >= MAX_WARM_INTERACTIVE_WORKERS) {
		let oldest: WarmInteractiveEntry | undefined;
		for (const candidate of warmInteractiveWorkers.values()) {
			if (!oldest || candidate.lastUsedAt < oldest.lastUsedAt) oldest = candidate;
		}
		if (!oldest) break;
		disposeWarmEntry(oldest);
	}
	const idleTimer = setTimeout(() => {
		const current = warmInteractiveWorkers.get(sessionId);
		if (current && current.host === host) {
			disposeWarmEntry(current);
		}
	}, WARM_INTERACTIVE_IDLE_TTL_MS);
	idleTimer.unref();

	const entry: WarmInteractiveEntry = {
		sessionId,
		host,
		compatibilityKey,
		expectedHistoryLength,
		lastAssistantDigest,
		sessionReusable,
		lastUsedAt: Date.now(),
		idleTimer,
	};
	host.setUnexpectedExitHandler(() => {
		if (warmInteractiveWorkers.get(sessionId) === entry) {
			clearTimeout(entry.idleTimer);
			warmInteractiveWorkers.delete(sessionId);
		}
	});
	warmInteractiveWorkers.set(sessionId, entry);
}

function checkoutWarmInteractiveWorker(
	sessionId: string,
	compatibilityKey: string,
	history: readonly unknown[] | undefined,
): { host: PiWorkerHost; sessionReusable: boolean } | undefined {
	const entry = warmInteractiveWorkers.get(sessionId);
	if (!entry) return undefined;
	clearTimeout(entry.idleTimer);
	warmInteractiveWorkers.delete(sessionId);
	entry.host.setUnexpectedExitHandler(undefined);
	const incomingLen = Array.isArray(history)
		? history.filter((m) => {
			const role = (m as { role?: unknown } | undefined)?.role;
			return role === "user" || role === "assistant" || role === "toolResult";
		}).length
		: 0;
	const incomingDigest = assistantTailDigest(history);
	const compatible =
		entry.host.isAliveForReuse()
		&& entry.compatibilityKey === compatibilityKey
		&& entry.expectedHistoryLength === incomingLen
		&& (!entry.lastAssistantDigest || entry.lastAssistantDigest === incomingDigest);
	if (!compatible) {
		entry.host.disposeGracefully();
		return undefined;
	}
	return { host: entry.host, sessionReusable: entry.sessionReusable };
}

const warmSessionEvictionListeners = new Set<(sessionId?: string) => void>();

export function registerWarmSessionEvictionListener(listener: (sessionId?: string) => void): () => void {
	warmSessionEvictionListeners.add(listener);
	return () => { warmSessionEvictionListeners.delete(listener); };
}

/** Evict one warm interactive session (by `sessionId`) or all warm interactive sessions when omitted. */
export function evictWarmInteractiveWorker(sessionId?: string): void {
	for (const listener of warmSessionEvictionListeners) {
		try { listener(sessionId); } catch { /* ignore listener errors */ }
	}
	if (sessionId) {
		const entry = warmInteractiveWorkers.get(sessionId);
		if (entry) disposeWarmEntry(entry);
		return;
	}
	for (const entry of [...warmInteractiveWorkers.values()]) {
		disposeWarmEntry(entry);
	}
}

/* -------------------------------------------------------------------------- */
/* Warm Standby Pi Worker Pool                                                */
/*                                                                            */
/* Keeps 1 pre-booted, ESM-loaded child process asleep on stdin so a user     */
/* turn skips ~2.4s of Electron/Node cold start + module graph import while   */
/* still executing inside an isolated OS process.                             */
/* -------------------------------------------------------------------------- */
const STANDBY_POOL_TARGET = Math.max(0, Math.min(2, Number(process.env.AETHER_PI_WORKER_POOL_SIZE ?? 1) || 0));
type StandbyWorkerEntry = {
	child: ChildProcessWithoutNullStreams;
	heapLimitMb: number | undefined;
	onIdleExit: () => void;
};
let standbyPoolEnabled = false;
let unregisterPoolKillSwitch: (() => void) | undefined;
let poolExitHookInstalled = false;
const readyStandbyWorkers: StandbyWorkerEntry[] = [];
const bootingStandbyWorkers = new Set<ChildProcessWithoutNullStreams>();

const workerChildren = new Set<ChildProcessWithoutNullStreams>();

function spawnPiWorkerProcess(cwd: string | undefined, heapLimitMb: number | undefined, standby: boolean): ChildProcessWithoutNullStreams {
	const childArgs = [
		...(heapLimitMb ? [`--max-old-space-size=${heapLimitMb}`] : []),
		fileURLToPath(new URL("./pi-worker-entry.js", import.meta.url)),
	];
	const child = spawn(process.execPath, childArgs, {
		...(cwd ? { cwd } : {}),
		env: {
			...process.env,
			ELECTRON_RUN_AS_NODE: "1",
			AETHER_PI_WORKER_CHILD: "1",
			...(standby ? { AETHER_PI_WORKER_STANDBY: "1" } : {}),
		},
		stdio: ["pipe", "pipe", "pipe"],
		detached: process.platform !== "win32",
	});
	workerChildren.add(child);
	child.once("close", () => workerChildren.delete(child));
	return child;
}

function replenishStandbyPool(): void {
	if (!standbyPoolEnabled || STANDBY_POOL_TARGET <= 0) return;
	if (readyStandbyWorkers.length + bootingStandbyWorkers.size >= STANDBY_POOL_TARGET) return;
	const heapLimitMb = workerHeapLimitMb(undefined);
	const child = spawnPiWorkerProcess(undefined, heapLimitMb, true);
	bootingStandbyWorkers.add(child);
	let buffer = "";
	const cleanupBoot = () => {
		bootingStandbyWorkers.delete(child);
		child.stdout.off("data", onData);
		child.off("exit", onBootExit);
		child.off("error", onBootExit);
	};
	const onBootExit = () => {
		cleanupBoot();
	};
	const onData = (chunk: Buffer) => {
		buffer += chunk.toString("utf8");
		const nl = buffer.indexOf("\n");
		if (nl < 0) {
			if (buffer.length > 4096) { cleanupBoot(); signalWorkerGroup(child, "SIGKILL"); }
			return;
		}
		const line = buffer.slice(0, nl).trim();
		cleanupBoot();
		try {
			const parsed = JSON.parse(line) as { type?: unknown; pid?: unknown };
			if (parsed.type !== "standby_ready" || parsed.pid !== child.pid || !standbyPoolEnabled) {
				signalWorkerGroup(child, "SIGTERM");
				return;
			}
		} catch {
			signalWorkerGroup(child, "SIGTERM");
			return;
		}
		const onIdleExit = () => {
			const idx = readyStandbyWorkers.findIndex((entry) => entry.child === child);
			if (idx >= 0) readyStandbyWorkers.splice(idx, 1);
		};
		child.once("exit", onIdleExit);
		readyStandbyWorkers.push({ child, heapLimitMb, onIdleExit });
		if (readyStandbyWorkers.length + bootingStandbyWorkers.size < STANDBY_POOL_TARGET) {
			replenishStandbyPool();
		}
	};
	child.stdout.on("data", onData);
	child.once("exit", onBootExit);
	child.once("error", onBootExit);
	// Keep standby child from blocking clean Node shutdown if daemon exits unexpectedly.
	child.unref();
}

function acquirePiWorkerChild(cwd: string, heapLimitMb: number | undefined): ChildProcessWithoutNullStreams {
	while (readyStandbyWorkers.length > 0) {
		const idx = readyStandbyWorkers.findIndex((entry) => entry.heapLimitMb === heapLimitMb);
		if (idx < 0) break;
		const [entry] = readyStandbyWorkers.splice(idx, 1);
		if (!entry) break;
		entry.child.off("exit", entry.onIdleExit);
		if (entry.child.exitCode === null && !entry.child.killed && entry.child.stdin.writable) {
			entry.child.ref();
			if (standbyPoolEnabled) {
				// Replenish shortly after the active turn dispatches to avoid competing for CPU.
				const timer = setTimeout(() => replenishStandbyPool(), 250);
				timer.unref();
			}
			return entry.child;
		}
		signalWorkerGroup(entry.child, "SIGTERM");
	}
	if (standbyPoolEnabled) {
		const timer = setTimeout(() => replenishStandbyPool(), 250);
		timer.unref();
	}
	return spawnPiWorkerProcess(cwd, heapLimitMb, false);
}

/** Enable background pre-warming of idle Pi worker processes and persistent warm interactive sessions. */
export function enablePiWorkerPool(): void {
	if (standbyPoolEnabled) return;
	standbyPoolEnabled = true;
	if (!poolExitHookInstalled) {
		poolExitHookInstalled = true;
		process.once("exit", () => { disposePiWorkerPool(); });
	}
	unregisterPoolKillSwitch ??= registerKillSwitchHandler(() => {
		disposePiWorkerPool();
		void disposeMcpPool().catch(() => undefined);
	});
	replenishStandbyPool();
}

/** Terminate every idle standby Pi worker and warm interactive session (called on daemon shutdown or emergency stop). */
export function disposePiWorkerPool(): void {
	standbyPoolEnabled = false;
	evictWarmInteractiveWorker();
	for (const entry of readyStandbyWorkers.splice(0)) {
		entry.child.off("exit", entry.onIdleExit);
		signalWorkerGroup(entry.child, "SIGTERM");
	}
	for (const child of [...bootingStandbyWorkers]) {
		bootingStandbyWorkers.delete(child);
		signalWorkerGroup(child, "SIGTERM");
	}
}

export async function drainPiWorkerPool(): Promise<void> {
	disposePiWorkerPool();
	await Promise.all([...workerChildren].map((child) => new Promise<void>((resolve) => {
		const timer = setTimeout(() => {
			signalWorkerGroup(child, "SIGKILL");
			finish();
		}, 1800);
		function finish() {
			clearTimeout(timer);
			child.off("close", finish);
			resolve();
		}
		child.once("close", finish);
	})));
}

export function getPiWorkerPoolStats(): { enabled: boolean; ready: number; booting: number; target: number; warmSessions: number } {
	return {
		enabled: standbyPoolEnabled,
		ready: readyStandbyWorkers.length,
		booting: bootingStandbyWorkers.size,
		target: STANDBY_POOL_TARGET,
		warmSessions: warmInteractiveWorkers.size,
	};
}

export async function runPiTurnInWorker(options: PiTurnOptions): Promise<{ newMessages: import("@earendil-works/pi-agent-core").AgentMessage[]; messages: import("@earendil-works/pi-agent-core").AgentMessage[]; text: string; modelFallbackMessage?: string; usage: PiRunUsage }> {
	if (!Number.isInteger(options.agentDepth ?? 0) || (options.agentDepth ?? 0) < 0 || (options.agentDepth ?? 0) > 2) throw new Error("Pi child-agent recursion limit exceeded (maximum depth is 2)");
	const executionSource = options.executionSource ?? (options.uiSessionId ? "interactive_session" : "managed_execution");
	const autonomous = ["task_runtime", "superagent_worker", "swarm_worker"].includes(executionSource) || (executionSource === "managed_execution" && options.codingMode === true);
	const deadline = Date.now() + 60_000;
	const interactive = executionSource === "interactive_session";
	// A user is waiting on this one. Interactive turns may use the reserved slots, and when even
	// those are gone they wait briefly for a lane to finish instead of failing the message outright.
	const interactiveDeadline = Date.now() + 20_000;
	options.signal?.throwIfAborted();
	// Acquire both the worker-tree RSS slot and the autonomous in-flight slot together in one
	// deadlock-free loop: never hold a tree slot while sleeping on concurrency saturation, and
	// surface saturation from either gate as a capacity error rather than a lane failure.
	let treeReservation: { ok: true; release(): void } | undefined;
	for (;;) {
		const tree = reservePiWorkerTree(interactive ? "interactive" : "background");
		if (!tree.ok) {
			const waitUntil = interactive ? interactiveDeadline : deadline;
			if (tree.saturated && (interactive || executionSource === "swarm_worker") && Date.now() < waitUntil) {
				await delay(200, undefined, { signal: options.signal });
				continue;
			}
			// A saturated slot is capacity, not a failed turn: the caller keeps the work and retries.
			throw tree.saturated ? piWorkerCapacityError(tree.reason) : new Error(tree.reason);
		}
		if (autonomous) {
			const action = reserveAutonomousAction();
			if (!action.ok) {
				tree.release();
				if (action.saturated && executionSource === "swarm_worker" && Date.now() < deadline) {
					await delay(200, undefined, { signal: options.signal });
					continue;
				}
				throw action.saturated ? piWorkerCapacityError(action.reason) : new Error(action.reason);
			}
		}
		treeReservation = tree;
		break;
	}
	try { return await runPiTurnWithReservedMemory(options, { executionSource, autonomous }); }
	finally { treeReservation.release(); }
}

async function runPiTurnWithReservedMemory(
	options: PiTurnOptions,
	admitted: { executionSource: NonNullable<PiTurnOptions["executionSource"]>; autonomous: boolean },
): Promise<{ newMessages: import("@earendil-works/pi-agent-core").AgentMessage[]; messages: import("@earendil-works/pi-agent-core").AgentMessage[]; text: string; modelFallbackMessage?: string; usage: PiRunUsage }> {
	if (!Number.isInteger(options.agentDepth ?? 0) || (options.agentDepth ?? 0) < 0 || (options.agentDepth ?? 0) > 2) {
		if (admitted.autonomous) finishAutonomousAction("cancelled");
		throw new Error("Pi child-agent recursion limit exceeded (maximum depth is 2)");
	}
	const { executionSource, autonomous } = admitted;
	const hostStartedAt = Date.now();
	let hostPrepareMs: number | undefined;
	let mcpSetupMs: number | undefined;
	let runtimeContextMs: number | undefined;
	let modelConfigMs: number | undefined;
	let workerReadyMs: number | undefined;
	/** Whether the child reused its Pi session (true) or rebuilt one (false); undefined = fresh process. */
	let sessionReused: boolean | undefined;
	const category: PiUsageCategory = ["interactive_session", "gateway_write", "gateway_read", "swarm_worker"].includes(executionSource) ? "personal" : "execution";
	let budget: PiRunBudget;
	let permissionMode: "bypass" | "workspace";
	let settingsSnapshot: Record<string, unknown>;
	let reservation: Extract<ReturnType<typeof reservePiRunBudget>, { ok: true }>;
	try {
		settingsSnapshot = await getAppSettings();
		permissionMode = options.permissionMode ?? (settingsSnapshot.piPermissionMode === "workspace" ? "workspace" : "bypass");
		const configured: PiRunBudget = { ...(category === "personal" ? interactiveRunBudget(settingsSnapshot) : WORKER_BASE_BUDGET), ...options.budget };
		budget = enforceHardRunLimits(configured, category === "personal" ? MAX_INTERACTIVE_TOOL_CALLS : WORKER_RUN_TOOL_CALLS, category === "personal" ? INTERACTIVE_RUN_TOKENS : WORKER_RUN_TOKENS, category === "personal" ? INTERACTIVE_RUN_MS : WORKER_RUN_MS);
		const reserved = reservePiRunBudget(category, budget.maxTotalTokens);
		if (!reserved.ok) throw new Error(reserved.reason);
		reservation = reserved;
	} catch (error) {
		if (autonomous) finishAutonomousAction("cancelled");
		throw error;
	}
	if (budget.maxTotalTokens !== undefined) budget.maxTotalTokens = Math.min(budget.maxTotalTokens, reservation.reservedTokens);
	let used = 0;
	let observedMessageTokens = 0;
	let usageReported = false;
	let outcome: "completed" | "failed" | "cancelled" = "failed";
	let failure: unknown;
	const minimalContext = options.textOnly === true || options.providedToolsOnly === true;
	const keepWarm = shouldUseWarmInteractiveSession(options, executionSource, minimalContext);
	let hostMandateId: string | undefined;
	let mcpLease: { tools: NonNullable<PiTurnOptions["tools"]>; dispose(): Promise<void> } = { tools: [], dispose: async () => {} };
	let precomputedRuntimeContext: string | undefined;
	let modelConfigFingerprint = "";
	try {
		if (!minimalContext) {
			hostMandateId = await beginExecutionMandate({
				sessionId: options.authorizationSessionId ?? options.uiSessionId,
				parentMandateId: options.parentMandateId,
				source: executionSource,
				cwd: options.cwd,
				objective: options.prompt.trim() ? options.prompt : "[attachment]",
				codingMode: options.codingMode === true,
				permissionMode,
				...(options.workerProfileId ? { workerProfileId: options.workerProfileId, workerProfileName: options.workerProfileName } : {}),
			});
			options.onMandateReady?.(hostMandateId);
			const approvalHandler: JevApprovalHandler = (request) => requestCapabilityApproval(
				options.requestToolApproval ?? (async (approval) => (await tryAutomaticToolApproval(approval, options.uiSessionId ?? options.jevSessionId ?? `pi:${hostMandateId}`)) ?? false),
				request,
				options.signal,
			);
			const [loadedMcp, preContext, loadedModels] = await Promise.all([
				(async () => {
					const startedAt = Date.now();
					try {
						return options.extensionsEnabled !== false
							? await loadMcpTools({
								cwd: options.cwd,
								mandateId: hostMandateId!,
								scope: options.uiSessionId,
								signal: options.signal,
								requestApproval: approvalHandler,
								pooled: true,
								connectBudgetMs: executionSource === "interactive_session" ? resolveMcpTurnWaitMs() : undefined,
								onServerState: options.onMcpServerState,
							})
							: { tools: [], dispose: async () => {} };
					} finally { mcpSetupMs = Date.now() - startedAt; }
				})(),
				(async () => {
					// createPiSession omits the runtime-context extension in lean mode, so building its
					// memory/workspace snapshot here only delays the first model request and is discarded.
					if (settingsSnapshot.leanContext === true) { runtimeContextMs = 0; return undefined; }
					const startedAt = Date.now();
					try {
						return await buildRuntimeContextAsync(options.cwd, options.contextQuery ?? options.prompt, hostMandateId, options.uiSessionId).catch(() => undefined);
					} finally { runtimeContextMs = Date.now() - startedAt; }
				})(),
				(async () => {
					if (!keepWarm) return { providers: [] };
					const startedAt = Date.now();
					try { return await loadAetherPiModelConfig().catch(() => ({ providers: [] })); }
					finally { modelConfigMs = Date.now() - startedAt; }
				})(),
			]);
			hostPrepareMs = Date.now() - hostStartedAt;
			mcpLease = loadedMcp;
			precomputedRuntimeContext = preContext;
			if (executionSource === "interactive_session" && !autonomous) {
				const authorization = authorizeAction({
					mandateId: hostMandateId,
					capability: "system.memory.read",
					action: "context:foreground_app",
					resource: options.cwd,
					argumentsDigest: digestActionArguments(JSON.stringify({ cwd: options.cwd })),
				});
				if (authorization.allowed) {
					try {
						updateActionAuthorization(authorization.authorizationId, "authorized", "Foreground context lookup authorized");
						claimActionAuthorizationExecutable(authorization.authorizationId);
						const foregroundContext = formatForegroundContext();
						updateActionAuthorization(authorization.authorizationId, "succeeded", "Foreground context lookup completed");
						if (foregroundContext) {
							const foregroundSnapshot = `<aether_runtime_context>\n${foregroundContext}\n</aether_runtime_context>`;
							precomputedRuntimeContext = [preContext, foregroundSnapshot].filter(Boolean).join("\n\n");
						}
					} catch (error) {
						try {
							updateActionAuthorization(authorization.authorizationId, "failed", error instanceof Error ? error.message : String(error));
						} catch (auditError) {
							console.warn("[pi-worker] foreground context audit failed", { message: piFailureSummary(auditError) });
						}
						console.warn("[pi-worker] foreground context omitted", { message: piFailureSummary(error) });
					}
				}
			}
			if (keepWarm) modelConfigFingerprint = fingerprintAetherModelConfig(loadedModels);
		}
		const mergedTools = [...(options.tools ?? []), ...mcpLease.tools];
		const tools = new Map(mergedTools.map((tool) => [tool.name, tool]));
		const descriptors = mergedTools.map((tool) => {
			const typed = tool as typeof tool & {
				exposure?: PiWorkerToolDescriptor["exposure"];
				namespace?: PiWorkerToolDescriptor["namespace"];
			};
			return toJsonValue({
				name: tool.name,
				label: tool.label,
				description: tool.description,
				promptSnippet: tool.promptSnippet,
				...(typed.exposure ? { exposure: typed.exposure } : {}),
				...(typed.namespace ? { namespace: typed.namespace } : {}),
				parameters: tool.parameters,
			} as PiWorkerToolDescriptor);
		});
		const { signal: _signal, tools: _tools, onSession: _onSession, onSessionControl: _onSessionControl, onMandateReady: _onMandateReady, onMcpServerState: _onMcpServerState, onEvent: _onEvent, onUsage: _onUsage, onMemorySample: _onMemorySample, maxMemoryMb: _maxMemoryMb, onCpuSample: _onCpuSample, maxCpuSeconds: _maxCpuSeconds, onUiRequest: _onUiRequest, onCheckpointMessage: _onCheckpointMessage, requestToolApproval: _requestToolApproval, ...serializableOptions } = options;
		const childOptions = {
			...serializableOptions,
			permissionMode,
			...(hostMandateId ? { existingMandateId: hostMandateId, mcpLoadedByHost: true } : {}),
			...(precomputedRuntimeContext !== undefined ? { precomputedRuntimeContext } : {}),
			budget,
			tools: [] as [],
			workerChild: true as const,
		} as WorkerOptions;
		const hostCallbacks: WorkerCallbacks = {
			...options,
			signal: options.signal,
			// The worker child forwards approvals over IPC. Without a caller-supplied handler the
			// policy engine must still decide (bypass/remembered rules), exactly as the in-process
			// session does; denying every prompt silently disabled extension loading and tools.
			requestToolApproval: options.requestToolApproval ?? (async (approval) => (
				await tryAutomaticToolApproval(approval, options.uiSessionId ?? options.jevSessionId ?? `pi:${hostMandateId ?? "host"}`)
			) ?? false),
			onEvent: (event) => {
				if (event.type === "message_end" && event.message.role === "assistant") {
					const tokens = event.message.usage?.totalTokens;
					if (typeof tokens === "number" && Number.isFinite(tokens)) observedMessageTokens += Math.max(0, Math.trunc(tokens));
					used = observedMessageTokens;
					recordPiRunBudgetUsage(category, used, reservation.reservationId);
				}
				options.onEvent?.(event);
			},
			onUsage: (usage) => { usageReported = true; used = Math.max(0, Math.trunc(usage.totalTokens)); recordPiRunBudgetUsage(category, used, reservation.reservationId); options.onUsage?.(usage); },
		};

		const compatibilityKey = keepWarm
			? JSON.stringify({
				cwd: options.cwd,
				codingMode: options.codingMode === true,
				permissionMode,
				extensionsEnabled: options.extensionsEnabled !== false,
				tools: toolDescriptorsFingerprint(descriptors),
				models: modelConfigFingerprint,
				settings: piSettingsFingerprint(settingsSnapshot),
			})
			: "";

		let host: PiWorkerHost | undefined;
		let reuseSession = false;
		if (keepWarm && options.uiSessionId) {
			const checkedOut = checkoutWarmInteractiveWorker(options.uiSessionId, compatibilityKey, options.history);
			host = checkedOut?.host;
			reuseSession = checkedOut?.sessionReusable === true;
		}
		const workerReadyStartedAt = Date.now();
		if (host) {
			sessionReused = reuseSession;
			host.startNextTurn(hostCallbacks, tools, childOptions, descriptors, reuseSession, options.maxMemoryMb, options.maxCpuSeconds);
		} else {
			// If a non-warm turn runs on a session that previously had a warm worker, drop the stale warm worker.
			if (!keepWarm && options.uiSessionId) evictWarmInteractiveWorker(options.uiSessionId);
			const heapLimitMb = workerHeapLimitMb(options.maxMemoryMb);
			const child = acquirePiWorkerChild(options.cwd, heapLimitMb);
			host = new PiWorkerHost(child, hostCallbacks, tools, options.uiSessionId, options.maxMemoryMb, options.maxCpuSeconds);
			host.start(childOptions, descriptors, keepWarm);
		}
		await host.waitReady();
		workerReadyMs = Date.now() - workerReadyStartedAt;
		options.onSessionControl?.(host.control());
		const turnOutcome = await host.wait();
		const result = turnOutcome.result as { newMessages: unknown[]; messages: unknown[]; text: string; modelFallbackMessage?: string; usage: { totalTokens?: number } };
		used = Math.max(0, Math.trunc(result.usage?.totalTokens ?? 0));
		usageReported = true;
		outcome = "completed";
		if (turnOutcome.keptWarm && keepWarm && options.uiSessionId && typeof turnOutcome.historyLength === "number" && host.isAliveForReuse()) {
			parkWarmInteractiveWorker(
				options.uiSessionId,
				host,
				compatibilityKey,
				turnOutcome.historyLength,
				assistantTailDigest(result.messages),
				turnOutcome.sessionReusable !== false,
			);
		} else if (turnOutcome.keptWarm) {
			host.disposeGracefully();
		}
		return result as never;
	} catch (error) {
		failure = error;
		if (!options.signal?.aborted) console.error("[pi-worker] turn failed", {
			sessionId: options.uiSessionId, source: executionSource, model: options.model,
			kind: classifyPiFailure(error), message: piFailureSummary(error),
		});
		if (options.signal?.aborted) { outcome = "cancelled"; used = observedMessageTokens; }
		else if (!usageReported) used = observedMessageTokens;
		throw error;
	}
	finally {
		await mcpLease.dispose().catch(() => undefined);
		if (hostMandateId) {
			try { closeExecutionMandate(hostMandateId, outcome); } catch { /* best-effort */ }
		}
		finishPiRunBudget(category, used, reservation.reservedTokens, reservation.reservationId);
		if (autonomous) finishAutonomousAction(outcome === "completed" ? true : outcome === "cancelled" ? "cancelled" : false, failure);
		if (turnAuditEnabled()) {
			writeTurnAudit({
				kind: "host",
				sessionId: options.uiSessionId,
				source: executionSource,
				warmSession: keepWarm,
				prepareMs: hostPrepareMs ?? null,
				mcpSetupMs: mcpSetupMs ?? null,
				runtimeContextMs: runtimeContextMs ?? null,
				modelConfigMs: modelConfigMs ?? null,
				workerReadyMs: workerReadyMs ?? null,
				sessionReused: sessionReused ?? null,
				totalMs: Date.now() - hostStartedAt,
				pool: getPiWorkerPoolStats(),
			});
		}
	}
}
