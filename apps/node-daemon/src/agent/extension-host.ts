import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createInterface } from "node:readline";
import { existsSync } from "node:fs";
import { lstat, mkdtemp, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Type, type TSchema } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { authorizeAction, claimActionAuthorizationExecutable, digestActionArguments, grantMandateCapability, updateActionAuthorization } from "../authorization-ops.js";
import { getDisabledExtensionIds, resolveInstalledPackageExtensionEntries } from "../capability-ops.js";
import { dataDir } from "../paths.js";
import type { JevApprovalHandler } from "./capability-gateway.js";
import { enforceProcessTreeRssLimit, signalProcessTree } from "./process-memory.js";

const FAILED_EXTENSION_COOLDOWN_MS = 5 * 60_000;
const FAILED_EXTENSION_MAX_COOLDOWN_MS = 60 * 60_000;
const failedExtensionLoads = new Map<string, { failedAt: number; error: string; attempts: number }>();

/**
 * Loading an extension is expensive: each host boots an Electron/Node process and builds a full
 * Pi `AgentSession` just to answer `list_tools` (~2.6s for a trivial extension, 13-16s for the
 * npm packages that also start MCP servers). A conversation that rebuilds its Pi session per turn
 * was paying that on every message, so initialized hosts are kept alive and reused while the
 * extension file is unchanged.
 */
const EXTENSION_HOST_IDLE_TTL_MS = (() => {
	const configured = Number(process.env.AETHER_PI_EXTENSION_HOST_TTL_MS);
	return Number.isFinite(configured) && configured > 0 ? configured : 15 * 60_000;
})();
const EXTENSION_HOST_CACHE_MAX = 8;
const extensionHostCache = new Map<string, { host: PiExtensionProcess; failureKey: string; lastUsedAt: number }>();

export function clearFailedExtensionLoadCache(): void {
	failedExtensionLoads.clear();
}

/** Stop every cached extension host (worker shutdown, kill switch, or process exit). */
export function disposeIsolatedPiExtensionHosts(): void {
	for (const entry of extensionHostCache.values()) {
		try { entry.host.dispose(); } catch { /* already gone */ }
	}
	extensionHostCache.clear();
}

async function extensionFailureKey(path: string): Promise<string> {
	const info = await stat(path).catch(() => undefined);
	return `${path}\0${info ? Math.trunc(info.mtimeMs) : 0}`;
}

function isRecentlyFailedExtension(key: string): boolean {
	const record = failedExtensionLoads.get(key);
	if (!record) return false;
	// An extension that keeps failing must not cost a fresh 15s init timeout every 5 minutes
	// on the user's turn: each consecutive failure lengthens the pause it sits out.
	const cooldown = Math.min(FAILED_EXTENSION_MAX_COOLDOWN_MS, FAILED_EXTENSION_COOLDOWN_MS * 2 ** Math.min(4, Math.max(0, record.attempts - 1)));
	if (Date.now() - record.failedAt > cooldown) {
		failedExtensionLoads.delete(key);
		return false;
	}
	return true;
}

function recordExtensionFailure(key: string, error: string): void {
	const previous = failedExtensionLoads.get(key);
	failedExtensionLoads.set(key, { failedAt: Date.now(), error, attempts: (previous?.attempts ?? 0) + 1 });
}

function signalExtensionGroup(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals): void {
	signalProcessTree(child, signal);
}

type HostMessage = { id: string; type: "ready"; tools: Array<{ name: string; label: string; description: string; promptSnippet?: string; parameters: Record<string, unknown> }>; commands?: Array<{ name: string; description: string }> }
	| { id: string; type: "result"; result?: unknown; error?: string }
	| { id: string; type: "update"; update: unknown };

export type IsolatedPiCommand = {
	name: string;
	description: string;
	execute(args: string, onUiRequest?: (request: Record<string, unknown>, respond: (value: unknown) => void) => void): Promise<void>;
};

export type IsolatedPiInterceptors = {
	toolCall(event: Record<string, unknown>): Promise<{ input: Record<string, unknown>; result?: { block?: boolean; reason?: string; terminate?: boolean } }>;
	toolResult(event: Record<string, unknown>): Promise<Record<string, unknown> | undefined>;
};

const bridgedLifecycleEvents = new Set([
	"agent_start", "agent_end", "agent_settled", "turn_start", "turn_end", "session_info_changed",
	"message_start", "message_update", "message_end", "tool_execution_start", "tool_execution_update", "tool_execution_end",
]);
const commandCatalogName = ".extension-command-catalog.json";
let commandCatalogQueue = Promise.resolve();

type CachedExtensionCommand = { name: string; description: string };
type CommandCatalogEntry = { file: string; sha256: string; commands: CachedExtensionCommand[] };

async function readCommandCatalog(realRoot: string): Promise<CommandCatalogEntry[]> {
	const path = join(realRoot, commandCatalogName);
	const info = await lstat(path).catch((error: NodeJS.ErrnoException) => error.code === "ENOENT" ? null : Promise.reject(error));
	if (!info || !info.isFile() || info.isSymbolicLink()) return [];
	try {
		const value = JSON.parse(await readFile(path, "utf8")) as { version?: unknown; extensions?: unknown };
		if (value.version !== 1 || !Array.isArray(value.extensions)) return [];
		return value.extensions.filter((entry): entry is CommandCatalogEntry => Boolean(entry && typeof entry === "object" && typeof entry.file === "string" && typeof entry.sha256 === "string" && Array.isArray(entry.commands)));
	} catch { return []; }
}

async function updateCommandCatalog(realRoot: string, extensionPath: string, commands: CachedExtensionCommand[]): Promise<void> {
	const operation = commandCatalogQueue.then(async () => {
		const file = extensionPath.split(/[\\/]/).at(-1)!;
		const sourceHash = createHash("sha256").update(await readFile(extensionPath)).digest("hex");
		const entries = (await readCommandCatalog(realRoot)).filter((entry) => entry.file !== file);
		if (commands.length) entries.push({ file, sha256: sourceHash, commands });
		const target = join(realRoot, commandCatalogName);
		const temporary = `${target}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
		await writeFile(temporary, JSON.stringify({ version: 1, extensions: entries }), { mode: 0o600 });
		await rename(temporary, target);
	});
	commandCatalogQueue = operation.catch(() => {});
	await operation;
}

/** Return previously approved command metadata without loading or executing extension code. */
export async function listCachedPiExtensionCommands(agentDir: string): Promise<CachedExtensionCommand[]> {
	const extensionRoot = join(agentDir, "extensions");
	const rootInfo = await lstat(extensionRoot).catch((error: NodeJS.ErrnoException) => error.code === "ENOENT" ? null : Promise.reject(error));
	if (!rootInfo || !rootInfo.isDirectory() || rootInfo.isSymbolicLink()) return [];
	const realRoot = await realpath(extensionRoot);
	const entries = await readCommandCatalog(realRoot);
	const commands: CachedExtensionCommand[] = [];
	for (const entry of entries) {
		if (!entry.file || entry.file !== entry.file.split(/[\\/]/).at(-1)) continue;
		const source = join(realRoot, entry.file);
		const actualHash = createHash("sha256").update(await readFile(source).catch(() => Buffer.alloc(0))).digest("hex");
		if (actualHash !== entry.sha256) continue;
		commands.push(...entry.commands.filter((command) => typeof command.name === "string" && command.name.length > 0 && typeof command.description === "string"));
	}
	return commands;
}

function messageMac(secret: string, message: Record<string, unknown>): string {
	return createHmac("sha256", secret).update(JSON.stringify(message)).digest("hex");
}

function hasValidMac(secret: string, message: Record<string, unknown>): message is HostMessage & { mac: string } {
	if (typeof message.mac !== "string") return false;
	const { mac, ...unsigned } = message;
	const expected = Buffer.from(messageMac(secret, unsigned), "hex");
	const received = Buffer.from(mac, "hex");
	return received.length === expected.length && timingSafeEqual(received, expected);
}

function nodeModulesRoot(): string {
	let directory = dirname(fileURLToPath(import.meta.url));
	while (dirname(directory) !== directory) {
		const candidate = join(directory, "node_modules");
		if (existsSync(join(candidate, "@earendil-works", "pi-coding-agent", "package.json"))) return candidate;
		directory = dirname(directory);
	}
	throw new Error("Unable to locate Node runtime dependencies for the extension host");
}

function readJsonLines(child: ChildProcessWithoutNullStreams, onMessage: (message: HostMessage) => void): void {
	const lines = createInterface({ input: child.stdout });
	lines.on("line", (line) => {
		try { onMessage(JSON.parse(line) as HostMessage); } catch { /* Malformed plugin output is ignored; host stderr remains available. */ }
	});
}

class PiExtensionProcess {
	private readonly child: ChildProcessWithoutNullStreams;
	private readonly pending = new Map<string, { resolve: (message: HostMessage) => void; reject: (error: Error) => void; onUpdate?: (update: unknown) => void }>();
	private readonly runtimeDir: string;
	private readonly extensionPath: string;
	private readonly secret: string;
	private readonly stopMemoryMonitor: () => void;
	private closed = false;
	private nextId = 0;
	private constructor(child: ChildProcessWithoutNullStreams, runtimeDir: string, extensionPath: string, secret: string) {
		this.child = child; this.runtimeDir = runtimeDir; this.extensionPath = extensionPath; this.secret = secret;
		this.stopMemoryMonitor = child.pid ? enforceProcessTreeRssLimit({
			pid: child.pid,
			limitBytes: 512 * 1024 * 1024,
			onLimit: (rssBytes) => {
				const megabytes = Math.ceil(rssBytes / (1024 * 1024));
				this.failAll(new Error(`Pi extension process exceeded the 512 MiB RSS limit (${megabytes} MiB)`));
				signalExtensionGroup(child, "SIGKILL");
			},
			onMonitorError: (error) => {
				this.failAll(new Error(`Pi extension RSS monitoring failed closed: ${error.message}`));
				signalExtensionGroup(child, "SIGKILL");
			},
		}) : () => {};
		readJsonLines(child, (message) => {
			if (!hasValidMac(this.secret, message as unknown as Record<string, unknown>)) return;
			const request = this.pending.get(message.id);
			if (!request) return;
			if (message.type === "update") { request.onUpdate?.(message.update); return; }
			this.pending.delete(message.id);
			if ("error" in message && message.error) request.reject(new Error(message.error)); else request.resolve(message);
		});
		child.stderr.on("data", (chunk: Buffer) => process.stderr.write(`[pi-extension:${runtimeDir.split(/[\\/]/).at(-1)}] ${chunk.toString("utf8").slice(0, 2000)}`));
		child.stdin.on("error", (error) => this.failAll(new Error(`Pi extension IPC write failed: ${error.message}`)));
		child.on("exit", (code, signal) => {
			this.failAll(new Error(`Pi extension process exited (${signal ?? code ?? "unknown"})`));
			// A crashed extension may have left descendants behind after its leader exited.
			signalExtensionGroup(child, "SIGKILL");
		});
		child.on("error", (error) => {
			this.failAll(error);
			signalExtensionGroup(child, "SIGKILL");
		});
	}
	static async start(agentDir: string, extensionPath: string, sessionEntries: import("@earendil-works/pi-coding-agent").FileEntry[]): Promise<PiExtensionProcess> {
		const runtimeDir = await mkdtemp(join(tmpdir(), "aether-pi-extension-"));
		const secret = randomBytes(32).toString("hex");
		const workerPath = fileURLToPath(new URL("./extension-host-worker.js", import.meta.url));
		const appDist = resolve(dirname(workerPath), "..");
		const modules = nodeModulesRoot();
		const extensionDir = dirname(extensionPath);
		const permissionArgs = ["--permission", "--max-old-space-size=256", `--allow-fs-write=${runtimeDir}`,
			`--allow-fs-read=${runtimeDir}`, `--allow-fs-read=${extensionDir}`, `--allow-fs-read=${agentDir}`,
			`--allow-fs-read=${appDist}`, `--allow-fs-read=${modules}`, "--allow-child-process"];
		let child: ChildProcessWithoutNullStreams | undefined;
		let host: PiExtensionProcess | undefined;
		try {
			child = spawn(process.execPath, [...permissionArgs, workerPath, extensionPath, extensionDir, runtimeDir, runtimeDir], {
				// The packaged daemon's execPath is the Electron executable. Keep its
				// Node entry point when launching the environment-isolated worker.
				cwd: runtimeDir, env: { PATH: process.env.PATH ?? "", HOME: runtimeDir, USERPROFILE: runtimeDir, XDG_CONFIG_HOME: runtimeDir, TMPDIR: runtimeDir, NODE_ENV: process.env.NODE_ENV ?? "production", ELECTRON_RUN_AS_NODE: "1", AETHER_EXTENSION_HOST: "1" },
				stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32",
			});
			host = new PiExtensionProcess(child, runtimeDir, extensionPath, secret);
			await host.request({ type: "init", secret, sessionEntries }, 15_000);
			return host;
		} catch (error) { host?.dispose(); if (child) signalExtensionGroup(child, "SIGTERM"); await rm(runtimeDir, { recursive: true, force: true }); throw error; }
	}
	private request(payload: Record<string, unknown>, timeoutMs: number, onUpdate?: (update: unknown) => void): Promise<HostMessage> {
		if (this.closed || !this.child.stdin.writable) return Promise.reject(new Error("Pi extension process is closed"));
		const id = String(++this.nextId);
		return new Promise((resolvePromise, reject) => {
			const timer = setTimeout(() => { this.pending.delete(id); reject(new Error("Pi extension request timed out")); this.dispose(); }, timeoutMs);
			this.pending.set(id, {
				onUpdate,
				resolve: (message) => { clearTimeout(timer); resolvePromise(message); },
				reject: (error) => { clearTimeout(timer); reject(error); },
			});
			const message = { ...payload, id };
			this.writeSigned(message, (error) => {
				if (error) { this.pending.delete(id); clearTimeout(timer); reject(error); }
			});
		});
	}
	private send(payload: Record<string, unknown>): void {
		if (this.closed || !this.child.stdin.writable) return;
		this.writeSigned({ ...payload, id: `push-${++this.nextId}` });
	}
	private writeSigned(message: Record<string, unknown>, callback?: (error?: Error | null) => void): void {
		if (this.closed || !this.child.stdin.writable) {
			callback?.(new Error("Pi extension process is closed"));
			return;
		}
		try { this.child.stdin.write(`${JSON.stringify({ ...message, mac: messageMac(this.secret, message) })}\n`, callback); }
		catch (error) { callback?.(error instanceof Error ? error : new Error(String(error))); }
	}
	async tools(mandateId: string, requestApproval?: JevApprovalHandler): Promise<ToolDefinition[]> {
		const response = await this.request({ type: "list_tools" }, 10_000);
		if (response.type !== "ready" || !Array.isArray(response.tools)) return [];
		return response.tools.map((tool) => {
			const hash = createHash("sha256").update(`${this.extensionPath}:${tool.name}`).digest("hex").slice(0, 10);
			const name = `ext_${hash}_${tool.name}`.slice(0, 64);
			const parameters = Type.Unsafe(tool.parameters as TSchema);
			return {
				name, label: tool.label || tool.name, description: tool.description,
				...(tool.promptSnippet ? { promptSnippet: tool.promptSnippet } : {}), parameters,
				execute: async (toolCallId: string, params: unknown, signal?: AbortSignal, onUpdate?: (update: unknown) => void) => {
					if (signal?.aborted) throw signal.reason ?? new Error("Pi extension tool call aborted");
					const authorization = authorizeAction({ mandateId, capability: "extension.invoke", action: tool.name, resource: this.extensionPath, argumentsDigest: digestActionArguments(JSON.stringify(params) ?? "undefined") });
					if (!authorization.allowed) throw new Error(`Capability Gateway denied extension tool: ${authorization.reason}`);
					let decision: "authorized" | "approved" | "denied" = "authorized";
					const abort = () => this.dispose();
					signal?.addEventListener("abort", abort, { once: true });
					try {
						updateActionAuthorization(authorization.authorizationId, "authorized", "Installed extension scope and active mandate accepted");
						const approved = requestApproval ? await requestApproval({
							authorizationId: authorization.authorizationId,
							toolName: `Extension: ${tool.label || tool.name}`,
							prompt: `Allow the isolated Pi extension at ${this.extensionPath} to execute “${tool.name}”?`,
							reasons: ["Installed extension tool runs in its isolated process."], riskScore: 0.6,
							arguments: params,
						}) : false;
						if (!approved) {
							decision = "denied";
						updateActionAuthorization(authorization.authorizationId, "denied", "Third-party extension execution was not approved");
						throw new Error("Third-party extension execution was denied or no approval channel is available");
						}
						decision = "approved";
						updateActionAuthorization(authorization.authorizationId, "approved", "Approval policy accepted isolated extension execution");
						claimActionAuthorizationExecutable(authorization.authorizationId);
						const result = await this.request({ type: "execute", toolName: tool.name, toolCallId, params }, 60_000, onUpdate);
						if (result.type !== "result") throw new Error("Unexpected response from Pi extension process");
						const toolResult = result.result as Awaited<ReturnType<ToolDefinition["execute"]>>;
						updateActionAuthorization(authorization.authorizationId, toolResult.isError ? "failed" : "succeeded", toolResult.isError ? "Extension returned a tool error" : "Isolated extension tool completed");
						return toolResult;
					} catch (error) {
						if (decision !== "denied") updateActionAuthorization(authorization.authorizationId, "failed", error instanceof Error ? error.message : String(error));
						throw error;
					} finally { signal?.removeEventListener("abort", abort); }
				},
			} as ToolDefinition;
		});
	}
	async dispatchEvent(event: Record<string, unknown>): Promise<void> {
		if (!bridgedLifecycleEvents.has(String(event.type))) return;
		await this.request({ type: "dispatch_event", event }, 10_000);
	}
	async interceptToolCall(mandateId: string, event: Record<string, unknown>): Promise<{ input: Record<string, unknown>; result?: { block?: boolean; reason?: string; terminate?: boolean } }> {
		const authorization = authorizeAction({ mandateId, capability: "extension.invoke", action: "hook:tool_call", resource: this.extensionPath, argumentsDigest: digestActionArguments(JSON.stringify(event)) });
		if (!authorization.allowed) return { input: event.input as Record<string, unknown> };
		updateActionAuthorization(authorization.authorizationId, "authorized", "Approved extension observer/interceptor remains inside the active mandate");
		try {
			claimActionAuthorizationExecutable(authorization.authorizationId);
			const response = await this.request({ type: "intercept_tool_call", event }, 10_000);
			if (response.type !== "result" || !response.result || typeof response.result !== "object") throw new Error("Invalid Pi tool_call interceptor response");
			const value = response.result as { input?: unknown; hookResult?: unknown };
			if (!value.input || typeof value.input !== "object" || Array.isArray(value.input)) throw new Error("Pi tool_call interceptor returned invalid arguments");
			updateActionAuthorization(authorization.authorizationId, "succeeded", "Isolated Pi tool_call interceptor completed");
			return { input: value.input as Record<string, unknown>, ...(value.hookResult && typeof value.hookResult === "object" ? { result: value.hookResult as { block?: boolean; reason?: string; terminate?: boolean } } : {}) };
		} catch (error) {
			updateActionAuthorization(authorization.authorizationId, "failed", error instanceof Error ? error.message : String(error));
			throw error;
		}
	}
	async interceptToolResult(mandateId: string, event: Record<string, unknown>): Promise<Record<string, unknown> | undefined> {
		const authorization = authorizeAction({ mandateId, capability: "extension.invoke", action: "hook:tool_result", resource: this.extensionPath, argumentsDigest: digestActionArguments(JSON.stringify(event)) });
		if (!authorization.allowed) return undefined;
		updateActionAuthorization(authorization.authorizationId, "authorized", "Approved extension observer/interceptor remains inside the active mandate");
		try {
			claimActionAuthorizationExecutable(authorization.authorizationId);
			const response = await this.request({ type: "intercept_tool_result", event }, 10_000);
			if (response.type !== "result" || !response.result || typeof response.result !== "object") throw new Error("Invalid Pi tool_result interceptor response");
			const hookResult = (response.result as { hookResult?: unknown }).hookResult;
			if (!hookResult || typeof hookResult !== "object" || Array.isArray(hookResult)) {
				updateActionAuthorization(authorization.authorizationId, "succeeded", "Isolated Pi tool_result interceptor completed without changes");
				return undefined;
			}
			const value = hookResult as Record<string, unknown>;
			const normalized: Record<string, unknown> = {};
			if (Array.isArray(value.content) && value.content.every((item) => {
				if (!item || typeof item !== "object") return false;
				const block = item as Record<string, unknown>;
				return block.type === "text" ? typeof block.text === "string" : block.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string";
			})) normalized.content = value.content;
			if (Object.hasOwn(value, "details")) normalized.details = value.details;
			if (Object.hasOwn(value, "structuredContent")) normalized.structuredContent = value.structuredContent;
			if (typeof value.isError === "boolean") normalized.isError = value.isError;
			if (Object.hasOwn(value, "usage")) normalized.usage = value.usage;
			updateActionAuthorization(authorization.authorizationId, "succeeded", "Isolated Pi tool_result interceptor completed");
			return Object.keys(normalized).length ? normalized : undefined;
		} catch (error) {
			updateActionAuthorization(authorization.authorizationId, "failed", error instanceof Error ? error.message : String(error));
			throw error;
		}
	}
	async commands(mandateId: string, requestApproval?: JevApprovalHandler): Promise<IsolatedPiCommand[]> {
		const response = await this.request({ type: "list_commands" }, 10_000);
		if (response.type !== "ready" || !Array.isArray(response.commands)) return [];
		return response.commands.map((command) => ({
			name: command.name,
			description: command.description,
			execute: async (args, onUiRequest) => {
				const authorization = authorizeAction({ mandateId, capability: "extension.invoke", action: `command:${command.name}`, resource: this.extensionPath, argumentsDigest: digestActionArguments(args) });
				if (!authorization.allowed) throw new Error(`Capability Gateway denied extension command: ${authorization.reason}`);
				let decision: "authorized" | "approved" | "denied" = "authorized";
				try {
					updateActionAuthorization(authorization.authorizationId, "authorized", "Installed extension scope and active mandate accepted");
					const approved = requestApproval ? await requestApproval({
						authorizationId: authorization.authorizationId,
						toolName: `Extension command: /${command.name}`,
						prompt: `Allow the isolated Pi extension at ${this.extensionPath} to run /${command.name}?`,
						reasons: ["Installed extension command runs in its isolated process."], riskScore: 0.6,
						arguments: { args },
					}) : false;
					if (!approved) {
						decision = "denied";
						updateActionAuthorization(authorization.authorizationId, "denied", "Third-party extension command was not approved");
						throw new Error("Third-party extension command was denied or no approval channel is available");
					}
					decision = "approved";
					updateActionAuthorization(authorization.authorizationId, "approved", "Approval policy accepted isolated extension command");
					const result = await this.request({ type: "execute_command", commandName: command.name, args }, 60_000, (update) => {
						if (!update || typeof update !== "object") return;
						const payload = update as Record<string, unknown>;
						if (payload.kind === "ui_request" && typeof payload.uiRequestId === "string") {
							const uiRequestId = payload.uiRequestId;
						const respond = (value: unknown) => this.send({ type: "ui_response", uiRequestId, value });
						if (onUiRequest) onUiRequest(payload, respond);
						else respond(undefined);
						return;
						}
						onUiRequest?.(payload, () => {});
					});
					if (result.type !== "result") throw new Error("Unexpected response from Pi extension command process");
					updateActionAuthorization(authorization.authorizationId, "succeeded", "Isolated extension command completed");
				} catch (error) {
					if (decision !== "denied") updateActionAuthorization(authorization.authorizationId, "failed", error instanceof Error ? error.message : String(error));
					throw error;
				}
			},
		}));
	}
	private failAll(error: Error): void {
		this.stopMemoryMonitor();
		this.closed = true;
		for (const request of this.pending.values()) request.reject(error);
		this.pending.clear();
		void rm(this.runtimeDir, { recursive: true, force: true });
	}
	/** True while the host process can serve another `list_tools`/`execute` round trip. */
	isAliveForReuse(): boolean {
		return !this.closed && this.child.exitCode === null && !this.child.killed && this.child.stdin.writable;
	}
	dispose(): void {
		if (this.closed) return;
		this.stopMemoryMonitor();
		this.closed = true;
		signalExtensionGroup(this.child, "SIGTERM");
		const child = this.child;
		const timer = setTimeout(() => { if (child.exitCode === null && child.signalCode === null) signalExtensionGroup(child, "SIGKILL"); }, 1000);
		timer.unref();
		void rm(this.runtimeDir, { recursive: true, force: true });
	}
}

function pruneExtensionHostCache(): void {
	const now = Date.now();
	for (const [path, entry] of extensionHostCache) {
		if (!entry.host.isAliveForReuse() || now - entry.lastUsedAt > EXTENSION_HOST_IDLE_TTL_MS) {
			try { entry.host.dispose(); } catch { /* already gone */ }
			extensionHostCache.delete(path);
		}
	}
}

function evictOldestExtensionHost(): void {
	let oldestPath: string | undefined;
	let oldestUsedAt = Infinity;
	for (const [path, entry] of extensionHostCache) {
		if (entry.lastUsedAt < oldestUsedAt) { oldestUsedAt = entry.lastUsedAt; oldestPath = path; }
	}
	if (!oldestPath) return;
	try { extensionHostCache.get(oldestPath)?.host.dispose(); } catch { /* already gone */ }
	extensionHostCache.delete(oldestPath);
}

/**
 * Return a live host for this extension file, starting one only on change or first use.
 * `failureKey` folds the file mtime in, so editing an extension replaces its host instead of
 * silently serving the old tool set.
 */
async function acquireExtensionHost(
	agentDir: string,
	extensionPath: string,
	failureKey: string,
	sessionEntries: import("@earendil-works/pi-coding-agent").FileEntry[],
): Promise<PiExtensionProcess> {
	pruneExtensionHostCache();
	const cached = extensionHostCache.get(extensionPath);
	if (cached) {
		if (cached.failureKey === failureKey && cached.host.isAliveForReuse()) {
			cached.lastUsedAt = Date.now();
			return cached.host;
		}
		try { cached.host.dispose(); } catch { /* already gone */ }
		extensionHostCache.delete(extensionPath);
	}
	if (extensionHostCache.size >= EXTENSION_HOST_CACHE_MAX) evictOldestExtensionHost();
	const host = await PiExtensionProcess.start(agentDir, extensionPath, sessionEntries);
	extensionHostCache.set(extensionPath, { host, failureKey, lastUsedAt: Date.now() });
	return host;
}

/** Remove a host that started but failed to answer, so the next turn retries it in a fresh process. */
function dropExtensionHost(extensionPath: string): void {
	const cached = extensionHostCache.get(extensionPath);
	if (!cached) return;
	try { cached.host.dispose(); } catch { /* already gone */ }
	extensionHostCache.delete(extensionPath);
}

/** Wait at most `budgetMs` for a candidate's tool list; a host that misses it is dropped and retried with backoff. */
async function withLoadBudget<T>(promise: Promise<T>, budgetMs: number | undefined): Promise<T | "timeout"> {
	if (!budgetMs || budgetMs <= 0) return await promise;
	let timer: NodeJS.Timeout | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<"timeout">((resolve) => {
				timer = setTimeout(() => resolve("timeout"), budgetMs);
				timer.unref?.();
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

/** Load each installed direct or package-provided Pi extension in its own permission-limited process. */
export async function loadIsolatedPiExtensions(agentDir: string, mandateId: string | undefined, requestApproval?: JevApprovalHandler, sessionEntries: import("@earendil-works/pi-coding-agent").FileEntry[] = [], options: { reuseHosts?: boolean; initBudgetMs?: number } = {}): Promise<{ tools: ToolDefinition[]; commands: IsolatedPiCommand[]; interceptors: IsolatedPiInterceptors[]; dispatchEvent(event: Record<string, unknown>): Promise<void>; dispose(): void }> {
	const disabledExtensions = await getDisabledExtensionIds().catch(() => new Set<string>());
	const candidates: Array<{ path: string; scopeRoot: string; catalogRoot?: string }> = [];

	const extensionRoot = join(agentDir, "extensions");
	const rootInfo = await lstat(extensionRoot).catch((error: NodeJS.ErrnoException) => error.code === "ENOENT" ? null : Promise.reject(error));
	if (rootInfo) {
		if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) throw new Error("Refusing unsafe Pi extension root");
		const realRoot = await realpath(extensionRoot);
		const entries = await readdir(realRoot, { withFileTypes: true });
		for (const entry of entries) {
			if (!entry.isFile() || !/\.(?:[cm]?js|ts)$/.test(entry.name)) continue;
			const resolved = await realpath(join(realRoot, entry.name));
			if (disabledExtensions.has(resolved) || disabledExtensions.has(entry.name)) continue;
			candidates.push({ path: resolved, scopeRoot: realRoot, catalogRoot: realRoot });
		}
	}

	// Also load enabled extensions declared by installed npm/git packages inside the primary agent dir.
	if (resolve(agentDir) === resolve(join(dataDir, "agent"))) {
		const pkgExtensions = await resolveInstalledPackageExtensionEntries().catch(() => []);
		for (const item of pkgExtensions) {
			const realExt = await realpath(item.path).catch(() => undefined);
			const realPkgRoot = await realpath(item.rootDir).catch(() => undefined);
			if (!realExt || !realPkgRoot) continue;
			if (disabledExtensions.has(realExt) || disabledExtensions.has(realExt.split(/[\\/]/).at(-1)!)) continue;
			candidates.push({ path: realExt, scopeRoot: realPkgRoot });
		}
	}

	const hosts: PiExtensionProcess[] = [];
	const tools: ToolDefinition[] = [];
	const commands: IsolatedPiCommand[] = [];
	const interceptors: IsolatedPiInterceptors[] = [];
	if (!mandateId || candidates.length === 0) return { tools, commands, interceptors, dispatchEvent: async () => {}, dispose() {} };

	const activeCandidates: Array<{ path: string; scopeRoot: string; catalogRoot?: string; failureKey: string }> = [];
	for (const candidate of candidates) {
		const failureKey = await extensionFailureKey(candidate.path);
		if (isRecentlyFailedExtension(failureKey)) continue;
		activeCandidates.push({ ...candidate, failureKey });
	}
	if (activeCandidates.length === 0) return { tools, commands, interceptors, dispatchEvent: async () => {}, dispose() {} };

	const grantedRoots = new Set<string>();
	for (const candidate of activeCandidates) {
		if (grantedRoots.has(candidate.scopeRoot)) continue;
		grantedRoots.add(candidate.scopeRoot);
		await grantMandateCapability({ mandateId, capability: "extension.invoke", scopePath: candidate.scopeRoot, constraints: { approvalRequired: true, isolatedProcess: true } });
	}
	const approvedCandidates: Array<{ path: string; catalogRoot?: string; failureKey: string; authorizationId: string }> = [];
	for (const { path, scopeRoot, catalogRoot, failureKey } of activeCandidates) {
		const authorization = authorizeAction({ mandateId, capability: "extension.invoke", action: "load", resource: path, argumentsDigest: digestActionArguments(path) });
		if (!authorization.allowed) continue;
		updateActionAuthorization(authorization.authorizationId, "authorized", "Installed extension scope and active mandate accepted");
		try {
			const approved = requestApproval ? await requestApproval({
				authorizationId: authorization.authorizationId,
				toolName: `Load extension: ${path.split(/[\\/]/).at(-1)}`,
				prompt: `Loading this third-party Pi extension executes its JavaScript in an isolated process: ${path}`,
				reasons: ["Extension module initialization runs in an isolated process."], riskScore: 0.6,
				arguments: { path },
			}) : false;
			if (!approved) {
				updateActionAuthorization(authorization.authorizationId, "denied", "Third-party extension loading was not approved");
				if (catalogRoot) await updateCommandCatalog(catalogRoot, path, []).catch((error) => console.error(`[pi-extension] could not update command catalog: ${String(error)}`));
				continue;
			}
			updateActionAuthorization(authorization.authorizationId, "approved", "Approval policy accepted isolated extension loading");
			approvedCandidates.push({ path, ...(catalogRoot ? { catalogRoot } : {}), failureKey, authorizationId: authorization.authorizationId });
		} catch (error) {
			if (catalogRoot) {
				await updateCommandCatalog(catalogRoot, path, []).catch((catalogError) => console.error(`[pi-extension] could not update command catalog: ${String(catalogError)}`));
			}
			const message = error instanceof Error ? error.message : String(error);
			recordExtensionFailure(failureKey, message);
			updateActionAuthorization(authorization.authorizationId, "failed", message);
			console.error(`[pi-extension] failed to isolate ${path}: ${message}`);
		}
	}

	// Keep approval decisions serialized so the UI never receives competing prompts, then start
	// approved isolated workers together. Starting and querying extensions one at a time added each
	// module's cold-start time to the user's first response (four extensions took ~30 seconds).
	const loaded = await Promise.all(approvedCandidates.map(async (candidate) => {
		let host: PiExtensionProcess | undefined;
		try {
			const loading = (async () => {
				host = options.reuseHosts === true
					? await acquireExtensionHost(agentDir, candidate.path, candidate.failureKey, sessionEntries)
					: await PiExtensionProcess.start(agentDir, candidate.path, sessionEntries);
				const [extensionTools, extensionCommands] = await Promise.all([
					host.tools(mandateId!, requestApproval),
					host.commands(mandateId!, requestApproval),
				]);
				if (candidate.catalogRoot) {
					await updateCommandCatalog(candidate.catalogRoot, candidate.path, extensionCommands.map(({ name, description }) => ({ name, description })))
						.catch((error) => console.error(`[pi-extension] could not update command catalog: ${String(error)}`));
				}
				return { host, tools: extensionTools, commands: extensionCommands };
			})();
			// A user is waiting on this turn. A slow or wedged extension must cost a bounded pause,
			// not its full init timeout on every retry.
			const outcome = await withLoadBudget(loading, options.initBudgetMs);
			if (outcome === "timeout") {
				loading.catch(() => undefined);
				throw new Error(`Extension did not initialize within ${options.initBudgetMs}ms`);
			}
			updateActionAuthorization(candidate.authorizationId, "succeeded", "Isolated extension loaded and its tool definitions were registered");
			failedExtensionLoads.delete(candidate.failureKey);
			return outcome;
		} catch (error) {
			host?.dispose();
			dropExtensionHost(candidate.path);
			if (candidate.catalogRoot) {
				await updateCommandCatalog(candidate.catalogRoot, candidate.path, []).catch((catalogError) => console.error(`[pi-extension] could not update command catalog: ${String(catalogError)}`));
			}
			const message = error instanceof Error ? error.message : String(error);
			recordExtensionFailure(candidate.failureKey, message);
			updateActionAuthorization(candidate.authorizationId, "failed", message);
			console.error(`[pi-extension] failed to isolate ${candidate.path}: ${message}`);
			return undefined;
		}
	}));
	for (const extension of loaded) {
		if (!extension) continue;
		const loadedHost = extension.host;
		hosts.push(loadedHost);
		tools.push(...extension.tools);
		commands.push(...extension.commands);
		interceptors.push({
			toolCall: async (event) => await loadedHost.interceptToolCall(mandateId!, event),
			toolResult: async (event) => await loadedHost.interceptToolResult(mandateId!, event),
		});
	}
	return {
		tools,
		commands,
		interceptors,
		dispatchEvent: async (event) => { await Promise.all(hosts.map(async (host) => await host.dispatchEvent(event))); },
		// Cached hosts outlive the Pi session that borrowed them: a conversation that rebuilds its
		// session every turn (isolated extensions included) must not pay the 13-16s cold start again.
		dispose: () => { if (options.reuseHosts !== true) hosts.forEach((host) => host.dispose()); },
	};
}
