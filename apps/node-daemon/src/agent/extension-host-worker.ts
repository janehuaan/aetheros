import { createInterface } from "node:readline";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import dgram from "node:dgram";
import http2 from "node:http2";
import dns from "node:dns";
import dnsPromises from "node:dns/promises";
import workerThreads from "node:worker_threads";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { createHmac, timingSafeEqual } from "node:crypto";
import type { AgentSession, FileEntry } from "@earendil-works/pi-coding-agent";

type Request = { id: string; type: "init" | "list_tools" | "list_commands" | "execute" | "execute_command" | "dispatch_event" | "intercept_tool_call" | "intercept_tool_result" | "ui_response"; toolName?: string; commandName?: string; args?: string; toolCallId?: string; params?: unknown; event?: Record<string, unknown>; sessionEntries?: FileEntry[]; uiRequestId?: string; value?: unknown; secret?: string; mac?: string };
let session: AgentSession | undefined;
let initialization: Promise<AgentSession> | undefined;
let channelSecret: string | undefined;
let nextUiRequestId = 0;
const pendingUiResponses = new Map<string, (value: unknown) => void>();
const protocolWrite = process.stdout.write.bind(process.stdout);
process.stdout.write = ((chunk: Uint8Array | string, ...args: unknown[]) => process.stderr.write(chunk, ...(args as []))) as typeof process.stdout.write;
console.log = (...args) => console.error(...args);
console.info = (...args) => console.error(...args);

function denyAmbientNetwork(): void {
	const denied = (): never => { throw new Error("Pi extension network access is disabled; use an OS Runtime capability instead"); };
	// Loopback stays reachable so extension bridges can call local services
	// (e.g. the magpie gateway on 127.0.0.1) without opening the outside world.
	const realFetch = globalThis.fetch;
	const realWebSocket = globalThis.WebSocket;
	const isLoopback = (raw: unknown): boolean => {
		try { return /^(https?|wss?):\/\/(localhost|127\.0\.0\.1|\[::1\])([:/]|$)/i.test(String(raw)); }
		catch { return false; }
	};
	Reflect.set(globalThis, "fetch", (input: string | URL | Request, init?: RequestInit) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : String(input);
		if (typeof realFetch === "function" && isLoopback(url)) return (realFetch as (u: string | URL | Request, i?: RequestInit) => Promise<Response>)(input, init);
		return denied();
	});
	Reflect.set(globalThis, "WebSocket", class {
		constructor(input: string | URL, protocols?: string | string[]) {
			if (typeof realWebSocket === "function" && isLoopback(input)) return new realWebSocket(input, protocols);
			denied();
		}
	});
	for (const api of [http, https]) {
		Reflect.set(api, "request", denied);
		Reflect.set(api, "get", denied);
	}
	Reflect.set(net, "connect", denied);
	Reflect.set(net, "createConnection", denied);
	Reflect.set(net.Socket.prototype, "connect", denied);
	Reflect.set(tls, "connect", denied);
	Reflect.set(dgram, "createSocket", denied);
	Reflect.set(http2, "connect", denied);
	Reflect.set(dns, "lookup", denied);
	Reflect.set(dns, "lookupService", denied);
	Reflect.set(dns, "resolve", denied);
	Reflect.set(dns, "resolve4", denied);
	Reflect.set(dns, "resolve6", denied);
	Reflect.set(dns, "resolveAny", denied);
	Reflect.set(dns, "resolveCname", denied);
	Reflect.set(dns, "resolveMx", denied);
	Reflect.set(dns, "resolveNaptr", denied);
	Reflect.set(dns, "resolveNs", denied);
	Reflect.set(dns, "resolvePtr", denied);
	Reflect.set(dns, "resolveSoa", denied);
	Reflect.set(dns, "resolveSrv", denied);
	Reflect.set(dns, "resolveTxt", denied);
	Reflect.set(dns, "reverse", denied);
	for (const name of ["lookup", "lookupService", "resolve", "resolve4", "resolve6", "resolveAny", "resolveCname", "resolveMx", "resolveNaptr", "resolveNs", "resolvePtr", "resolveSoa", "resolveSrv", "resolveTxt", "reverse"]) {
		Reflect.set(dnsPromises, name, denied);
		Reflect.set(dns.promises, name, denied);
	}
	Reflect.set(workerThreads, "Worker", class { constructor() { denied(); } });
	syncBuiltinESMExports();
}

function send(value: unknown): void {
	const message = value as Record<string, unknown>;
	if (!channelSecret) return;
	const mac = createHmac("sha256", channelSecret).update(JSON.stringify(message)).digest("hex");
	protocolWrite(`${JSON.stringify({ ...message, mac })}\n`);
}

function validMac(secret: string, message: Record<string, unknown>): boolean {
	if (typeof message.mac !== "string") return false;
	const { mac, ...unsigned } = message;
	const expected = Buffer.from(createHmac("sha256", secret).update(JSON.stringify(unsigned)).digest("hex"), "hex");
	const received = Buffer.from(mac, "hex");
	return received.length === expected.length && timingSafeEqual(received, expected);
}

async function initialize(sessionEntries: FileEntry[] = []): Promise<AgentSession> {
	if (session) return session;
	if (initialization) return initialization;
	initialization = (async () => {
		// Third-party extensions receive no ambient network. Any future network
		// integration must be brokered by an explicitly authorized OS capability.
		denyAmbientNetwork();
		const { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } = await import("@earendil-works/pi-coding-agent");
		const extensionPath = process.argv[2];
		const workspace = process.argv[3];
		const agentDir = process.argv[4];
		const runtimeDir = process.argv[5];
		if (!extensionPath || !workspace || !agentDir || !runtimeDir) throw new Error("extension host arguments are incomplete");
		const modelRuntime = await ModelRuntime.create({
			authPath: join(runtimeDir, "auth.json"), modelsPath: join(runtimeDir, "models.json"),
			allowModelNetwork: false, refreshOnCreate: false,
		});
		const settingsManager = SettingsManager.inMemory();
		const resourceLoader = new DefaultResourceLoader({
			cwd: workspace, agentDir, settingsManager, additionalExtensionPaths: [extensionPath],
			noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
		});
		await resourceLoader.reload({ resolveProjectTrust: async () => false });
		const extensionErrors = resourceLoader.getExtensions().errors;
		if (extensionErrors.length > 0) {
			throw new Error(extensionErrors.map((entry) => entry.error).join("; "));
		}
		const created = await createAgentSession({
			cwd: workspace, agentDir, modelRuntime, settingsManager, resourceLoader,
			 sessionManager: SessionManager.inMemory(workspace, undefined, sessionEntries), noTools: "all", customTools: [],
		});
		session = created.session;
		return created.session;
	})();
	return await initialization;
}

function requestUi(parentRequestId: string, method: string, fields: Record<string, unknown> = {}): Promise<unknown> {
	const uiRequestId = `ui-${++nextUiRequestId}`;
	return new Promise((resolve) => {
		pendingUiResponses.set(uiRequestId, resolve);
		send({ id: parentRequestId, type: "update", update: { kind: "ui_request", uiRequestId, method, ...fields } });
	});
}

function notifyUi(parentRequestId: string, method: string, fields: Record<string, unknown> = {}): void {
	send({ id: parentRequestId, type: "update", update: { kind: "ui_request", method, ...fields } });
}

function createRemoteUiContext(parentRequestId: string) {
	const noop = () => undefined;
	return {
		select: async (title: string, options: string[], opts?: { timeout?: number }) => await requestUi(parentRequestId, "select", { title, options, ...(opts?.timeout !== undefined ? { timeout: opts.timeout } : {}) }) as string | undefined,
		confirm: async (title: string, message: string, opts?: { timeout?: number }) => Boolean(await requestUi(parentRequestId, "confirm", { title, message, ...(opts?.timeout !== undefined ? { timeout: opts.timeout } : {}) })),
		input: async (title: string, placeholder?: string, opts?: { timeout?: number }) => await requestUi(parentRequestId, "input", { title, ...(placeholder ? { placeholder } : {}), ...(opts?.timeout !== undefined ? { timeout: opts.timeout } : {}) }) as string | undefined,
		notify: (message: string, notifyType: "info" | "warning" | "error" = "info") => notifyUi(parentRequestId, "notify", { message, notifyType }),
		onTerminalInput: () => () => undefined,
		setStatus: noop, setWorkingMessage: noop, setWorkingVisible: noop, setWorkingIndicator: noop,
		setHiddenThinkingLabel: noop, setWidget: noop, setFooter: noop, setHeader: noop, setTitle: noop,
		custom: async () => { throw new Error("Custom terminal UI is unavailable in the Electron Pi extension host"); },
		pasteToEditor: (text: string) => notifyUi(parentRequestId, "set_editor_text", { text }),
		setEditorText: (text: string) => notifyUi(parentRequestId, "set_editor_text", { text }),
		getEditorText: () => "",
		editor: async (title: string, prefill?: string) => await requestUi(parentRequestId, "editor", { title, ...(prefill ? { prefill } : {}) }) as string | undefined,
		addAutocompleteProvider: noop, setEditorComponent: noop,
	};
}

function serializableTool(tool: ReturnType<AgentSession["extensionRunner"]["getAllRegisteredTools"]>[number]) {
	const definition = tool.definition;
	return {
		name: definition.name, label: definition.label, description: definition.description,
		...(definition.promptSnippet ? { promptSnippet: definition.promptSnippet } : {}),
		parameters: JSON.parse(JSON.stringify(definition.parameters)) as Record<string, unknown>,
	};
}

async function handle(request: Request): Promise<void> {
	try {
		const active = await initialize(request.sessionEntries);
		if (request.type === "init" || request.type === "list_tools" || request.type === "list_commands") {
			send({ id: request.id, type: "ready", tools: active.extensionRunner.getAllRegisteredTools().map(serializableTool), commands: active.extensionRunner.getRegisteredCommands().map((command) => ({ name: command.invocationName, description: command.description ?? "Pi extension command" })) });
			return;
		}
		if (request.type === "dispatch_event") {
			if (!request.event || typeof request.event.type !== "string") throw new Error("invalid Pi extension lifecycle event");
			await active.extensionRunner.emit(request.event as never);
			send({ id: request.id, type: "result" });
			return;
		}
		if (request.type === "intercept_tool_call") {
			if (!request.event || request.event.type !== "tool_call" || !request.event.input || typeof request.event.input !== "object") throw new Error("invalid Pi tool_call interceptor event");
			const event = structuredClone(request.event);
			const hookResult = await active.extensionRunner.emitToolCall(event as never);
			send({ id: request.id, type: "result", result: { hookResult, input: event.input } });
			return;
		}
		if (request.type === "intercept_tool_result") {
			if (!request.event || request.event.type !== "tool_result" || !Array.isArray(request.event.content)) throw new Error("invalid Pi tool_result interceptor event");
			const hookResult = await active.extensionRunner.emitToolResult(structuredClone(request.event) as never);
			send({ id: request.id, type: "result", result: { hookResult } });
			return;
		}
		if (request.type === "execute_command") {
			if (!request.commandName) throw new Error("invalid Pi extension command");
			const command = active.extensionRunner.getRegisteredCommands().find((candidate) => candidate.invocationName === request.commandName);
			if (!command) throw new Error(`Pi extension command is not registered: ${request.commandName}`);
			active.extensionRunner.setUIContext(createRemoteUiContext(request.id) as never, "rpc");
			await command.handler(request.args ?? "", active.extensionRunner.createCommandContext());
			send({ id: request.id, type: "result" });
			return;
		}
		if (request.type !== "execute" || !request.toolName || !request.toolCallId) throw new Error("invalid extension host command");
		const tool = active.extensionRunner.getAllRegisteredTools().find((candidate) => candidate.definition.name === request.toolName);
		if (!tool) throw new Error(`extension tool is not registered: ${request.toolName}`);
		const controller = new AbortController();
		const context = active.extensionRunner.createToolContext(request.toolCallId, controller.signal);
		const result = await tool.definition.execute(request.toolCallId, request.params as never, controller.signal, (update) => {
			send({ id: request.id, type: "update", update });
		}, context);
		send({ id: request.id, type: "result", result });
	} catch (error) {
		send({ id: request.id, type: "result", error: error instanceof Error ? error.stack ?? error.message : String(error) });
	}
}

const lines = createInterface({ input: process.stdin });
let requestQueue = Promise.resolve();
for await (const line of lines) {
	try {
		const message = JSON.parse(line) as Request;
		if (!channelSecret) {
			if (message.type !== "init" || typeof message.secret !== "string" || !validMac(message.secret, message as unknown as Record<string, unknown>)) continue;
			channelSecret = message.secret;
		} else if (!validMac(channelSecret, message as unknown as Record<string, unknown>)) continue;
		if (message.type === "ui_response") {
			if (typeof message.uiRequestId === "string") {
				pendingUiResponses.get(message.uiRequestId)?.(message.value);
				pendingUiResponses.delete(message.uiRequestId);
			}
			continue;
		}
		requestQueue = requestQueue.then(() => handle(message)).catch((error) => {
			console.error(`[pi-extension] request failed: ${error instanceof Error ? error.message : String(error)}`);
		});
	}
	catch (error) { console.error(`[pi-extension] invalid IPC frame: ${error instanceof Error ? error.message : String(error)}`); }
}
session?.dispose();
