import { createHash, randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { mcpOAuthProvider } from "../mcp-oauth.js";
import { ListRootsRequestSchema, type Tool, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { assertActionAuthorizationExecutable, authorizeAction, claimActionAuthorizationExecutable, digestActionArguments, grantMandateCapability, registerMandateRevocationHandler, updateActionAuthorization } from "../authorization-ops.js";
import { describeMcpError, finishMcpServerState, readMcpConfiguration, setMcpServerState, type ConfiguredMcpServer, type McpServerState } from "../mcp-config.js";
import { requestCapabilityApproval, type JevApprovalHandler } from "./capability-gateway.js";
import { quote } from "shell-quote";
import { systemCommandRisk, systemToolArgumentsRisk } from "../jev-system-risk.js";
import { dataDir } from "../paths.js";

type PooledMcpConnection = {
	key: string;
	client: Client;
	discovered: Tool[];
	activeLeases: number;
	currentCwd: string;
	connectionStates: Map<string, { scope: string; digest: string; connectionId: string }>;
	idleTimer?: NodeJS.Timeout;
	broken: boolean;
};

const MCP_POOL_IDLE_MS = 10 * 60_000;
const MCP_POOL_MAX_ENTRIES = 16;
const MCP_FAILED_COOLDOWN_MS = 60_000;
/** Default turn-startup wait budget (ms) for cold pooled MCP servers on interactive turns. */
export const DEFAULT_MCP_TURN_WAIT_MS = 1_200;

export function resolveMcpTurnWaitMs(env: Record<string, string | undefined> = process.env): number | undefined {
	const raw = env.AETHER_MCP_TURN_WAIT_MS;
	if (raw === undefined || raw === "") return DEFAULT_MCP_TURN_WAIT_MS;
	const parsed = Number.parseInt(raw, 10);
	if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
	return parsed;
}
const mcpPool = new Map<string, PooledMcpConnection>();
const mcpConnecting = new Map<string, Promise<PooledMcpConnection>>();
const mcpConnectionAborts = new Map<string, AbortController>();
const mcpFailedCooldown = new Map<string, { failedAt: number; error: string }>();

function clearPoolIdleTimer(entry: PooledMcpConnection): void {
	if (entry.idleTimer) {
		clearTimeout(entry.idleTimer);
		entry.idleTimer = undefined;
	}
}

function finishPooledStates(entry: PooledMcpConnection): void {
	for (const { scope, digest, connectionId } of entry.connectionStates.values()) {
		finishMcpServerState(scope, digest, connectionId);
	}
	entry.connectionStates.clear();
}

function evictPooledEntry(entry: PooledMcpConnection): void {
	entry.broken = true;
	finishPooledStates(entry);
	clearPoolIdleTimer(entry);
	if (mcpPool.get(entry.key) === entry) mcpPool.delete(entry.key);
	void entry.client.close().catch(() => undefined);
}

function schedulePoolIdleEviction(entry: PooledMcpConnection): void {
	clearPoolIdleTimer(entry);
	if (entry.activeLeases > 0 || entry.broken) return;
	entry.idleTimer = setTimeout(() => {
		if (entry.activeLeases === 0) evictPooledEntry(entry);
	}, MCP_POOL_IDLE_MS);
	entry.idleTimer.unref();
}

/** Close every warm pooled MCP connection (called on MCP config edits, kill switch, or daemon shutdown). */
export async function disposeMcpPool(): Promise<void> {
	const entries = [...mcpPool.values()];
	mcpPool.clear();
	mcpFailedCooldown.clear();
	const connecting = [...mcpConnecting.values()];
	mcpConnecting.clear();
	for (const controller of mcpConnectionAborts.values()) controller.abort(new Error("MCP pool disposed"));
	mcpConnectionAborts.clear();
	await Promise.allSettled([...connecting, ...entries.map(async (entry) => {
		entry.broken = true;
		finishPooledStates(entry);
		clearPoolIdleTimer(entry);
		await entry.client.close().catch(() => undefined);
	})]);
}

function toolName(server: ConfiguredMcpServer, tool: Tool): string {
	const digest = createHash("sha256").update(`${server.digest}\0${tool.name}`).digest("hex").slice(0, 12);
	return `mcp_${digest}_${server.config.name}_${tool.name}`.replace(/[^a-zA-Z0-9_]/g, "_").slice(0, 64);
}

/**
 * A server's tool description often omits which parameters are actually required, and Pi's
 * `tool_search` BM25 index ranks on description + property names, not on `required`. The model
 * therefore guesses arguments and the first call fails validation. Append a concise
 * "Requires …" line to the tool description so the first call carries the right args.
 */
function requiredParamsHint(tool: Tool): string {
	const schema = tool.inputSchema as { required?: string[]; properties?: Record<string, { type?: string; enum?: unknown[] }> } | undefined;
	const required = schema?.required;
	if (!required?.length) return "no required parameters";
	return required.map((name) => {
		const prop = schema?.properties?.[name];
		const type = prop?.type ?? "any";
		const enumHint = Array.isArray(prop?.enum) && prop.enum.length > 0 ? ` (${prop.enum.join("|")})` : "";
		return `${name}:${type}${enumHint}`;
	}).join(", ");
}

function enrichMcpToolDescription(tool: Tool): string {
	const base = tool.description?.trim() || `Call ${tool.name} on MCP server`;
	const schema = tool.inputSchema as { required?: string[] } | undefined;
	if (!schema?.required?.length) return base;
	return `${base}\nRequires: ${requiredParamsHint(tool)}`;
}

function toolContent(result: CallToolResult) {
	return result.content.map((block) => {
		if (block.type === "text") return { type: "text" as const, text: block.text };
		if (block.type === "image") return { type: "image" as const, data: block.data, mimeType: block.mimeType };
		if (block.type === "resource" && "text" in block.resource) return { type: "text" as const, text: `${block.resource.uri}\n${block.resource.text}` };
		return { type: "text" as const, text: JSON.stringify(block) };
	});
}

async function connectMcpServer(server: ConfiguredMcpServer, cwd: string, signal: AbortSignal, getCwd?: () => string): Promise<{ client: Client; discovered: Tool[] }> {
	const client = new Client({ name: "AetherOS", version: "1.2.0" }, { capabilities: { roots: {} } });
	client.setRequestHandler(ListRootsRequestSchema, async () => {
		return { roots: [{ uri: pathToFileURL(getCwd ? getCwd() : cwd).href, name: "Active workspace" }] };
	});
	const config = server.config;
	// A remote server without an explicit Authorization header authorizes through the MCP
	// OAuth flow (discovery + dynamic client registration + loopback PKCE).
	const hasExplicitAuth = Object.keys(config.headers ?? {}).some((name) => name.toLowerCase() === "authorization");
	const authProvider = config.transport !== "stdio" && !hasExplicitAuth ? mcpOAuthProvider(config.name) : undefined;
	const transport = config.transport === "stdio"
		? new StdioClientTransport({ command: config.command!, args: config.args, env: config.env, cwd, stderr: "pipe" })
		: config.transport === "sse"
			? new SSEClientTransport(new URL(config.url!), { requestInit: { headers: config.headers }, ...(authProvider ? { authProvider } : {}) })
			: new StreamableHTTPClientTransport(new URL(config.url!), { requestInit: { headers: config.headers }, ...(authProvider ? { authProvider } : {}) });
	if (transport instanceof StdioClientTransport) transport.stderr?.on("data", () => {});
	try {
		await client.connect(transport, { signal, timeout: config.timeoutMs });
		const discovered: Tool[] = [];
		const cursors = new Set<string>();
		let cursor: string | undefined;
		while (client.getServerCapabilities()?.tools) {
			const page = await client.listTools(cursor ? { cursor } : undefined, { signal, timeout: config.timeoutMs });
			discovered.push(...page.tools);
			cursor = page.nextCursor;
			if (cursor && cursors.has(cursor)) throw new Error("MCP tools/list repeated a pagination cursor");
			if (cursor) cursors.add(cursor);
			if (!cursor) break;
		}
		return { client, discovered };
	} catch (error) {
		await client.close().catch(() => undefined);
		throw error;
	}
}

function poolKeyFor(server: ConfiguredMcpServer): string {
	return `${dataDir}\0${server.digest}`;
}

function getPooledFailureCooldown(key: string): string | undefined {
	const failed = mcpFailedCooldown.get(key);
	if (!failed) return undefined;
	if (Date.now() - failed.failedAt > MCP_FAILED_COOLDOWN_MS) {
		mcpFailedCooldown.delete(key);
		return undefined;
	}
	return failed.error;
}

function ensurePooledMcpConnection(server: ConfiguredMcpServer, cwd: string): {
	warm?: PooledMcpConnection;
	inflight?: Promise<PooledMcpConnection>;
	cooldownError?: string;
} {
	const key = poolKeyFor(server);
	const existing = mcpPool.get(key);
	if (existing && !existing.broken) {
		existing.currentCwd = cwd;
		return { warm: existing };
	}
	const cooldownError = getPooledFailureCooldown(key);
	if (cooldownError) {
		return { cooldownError };
	}
	let inflight = mcpConnecting.get(key);
	if (!inflight) {
		const controller = new AbortController();
		mcpConnectionAborts.set(key, controller);
		const cwdBox = { value: cwd };
		inflight = (async () => {
			try {
				// Connect without tying the shared transport lifetime to one turn's AbortSignal;
				// per-turn cancellation aborts only that turn's tool calls and waits.
				const { client, discovered } = await connectMcpServer(server, cwdBox.value, controller.signal, () => cwdBox.value);
				if (controller.signal.aborted) {
					await client.close().catch(() => undefined);
					controller.signal.throwIfAborted();
				}
				mcpFailedCooldown.delete(key);
				const entry: PooledMcpConnection = {
					key,
					client,
					discovered,
					activeLeases: 0,
					currentCwd: cwdBox.value,
					connectionStates: new Map(),
					broken: false,
				};
				// Keep the ListRoots callback bound to entry.currentCwd once created.
				Object.defineProperty(cwdBox, "value", {
					get: () => entry.currentCwd,
					set: (next: string) => { entry.currentCwd = next; },
				});
				client.onclose = () => {
					entry.broken = true;
					finishPooledStates(entry);
					clearPoolIdleTimer(entry);
					if (mcpPool.get(key) === entry) mcpPool.delete(key);
				};
				client.onerror = () => {
					entry.broken = true;
					finishPooledStates(entry);
					clearPoolIdleTimer(entry);
					if (mcpPool.get(key) === entry) mcpPool.delete(key);
				};
				if (mcpPool.size >= MCP_POOL_MAX_ENTRIES) {
					const idleCandidate = [...mcpPool.values()].find((item) => item.activeLeases === 0);
					if (idleCandidate) evictPooledEntry(idleCandidate);
				}
				mcpPool.set(key, entry);
				schedulePoolIdleEviction(entry);
				return entry;
			} catch (error) {
				if (!controller.signal.aborted) {
					mcpFailedCooldown.set(key, { failedAt: Date.now(), error: describeMcpError(server.config, error) });
				}
				throw error;
			}
		})();
		mcpConnecting.set(key, inflight);
		void inflight.then(
			() => { if (mcpConnecting.get(key) === inflight) { mcpConnecting.delete(key); mcpConnectionAborts.delete(key); } },
			() => { if (mcpConnecting.get(key) === inflight) { mcpConnecting.delete(key); mcpConnectionAborts.delete(key); } },
		);
	}
	return { inflight };
}

async function acquirePooledMcpServer(
	server: ConfiguredMcpServer,
	cwd: string,
	signal: AbortSignal,
	connectBudgetMs?: number,
): Promise<{ entry?: PooledMcpConnection; deferredToBackground?: boolean }> {
	const { warm, inflight, cooldownError } = ensurePooledMcpConnection(server, cwd);
	if (warm) {
		clearPoolIdleTimer(warm);
		warm.activeLeases += 1;
		return { entry: warm };
	}
	if (cooldownError) {
		throw new Error(cooldownError);
	}
	if (!inflight) return { deferredToBackground: true };
	// Explicitly deferred servers (e.g. `npx -y @modelcontextprotocol/server-puppeteer`) warm in
	// background when cold instead of stalling the user's first token behind npm/process startup.
	if (connectBudgetMs !== undefined && connectBudgetMs > 0 && server.config.exposure === "deferred") {
		return { deferredToBackground: true };
	}
	const result = await new Promise<{ entry?: PooledMcpConnection; deferredToBackground?: boolean }>((resolve, reject) => {
		if (signal.aborted) { reject(signal.reason); return; }
		let settled = false;
		let budgetTimer: NodeJS.Timeout | undefined;
		const cleanup = () => {
			signal.removeEventListener("abort", onAbort);
			if (budgetTimer) clearTimeout(budgetTimer);
		};
		const onAbort = () => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(signal.reason);
		};
		signal.addEventListener("abort", onAbort, { once: true });
		if (connectBudgetMs !== undefined && connectBudgetMs > 0) {
			budgetTimer = setTimeout(() => {
				if (settled) return;
				settled = true;
				cleanup();
				resolve({ deferredToBackground: true });
			}, connectBudgetMs);
			budgetTimer.unref();
		}
		inflight.then(
			(value) => {
				if (settled) return;
				settled = true;
				cleanup();
				resolve({ entry: value });
			},
			(error) => {
				if (settled) return;
				settled = true;
				cleanup();
				reject(error);
			},
		);
	});
	if (result.entry) {
		clearPoolIdleTimer(result.entry);
		result.entry.currentCwd = cwd;
		result.entry.activeLeases += 1;
	}
	return result;
}

/** MCP supplies capabilities to the official Pi tool registry through an authorized SDK client. */
export async function loadMcpTools(input: {
	cwd: string; mandateId: string | (() => string); scope?: string; signal?: AbortSignal; requestApproval?: JevApprovalHandler;
	/** Reuse warm daemon-side MCP clients across turns after per-turn authorization succeeds. */
	pooled?: boolean;
	/** Optional turn-startup wait budget (ms) for cold pooled servers; slow servers continue warming in background. */
	connectBudgetMs?: number;
	onServerState?: (state: { scope: string; digest: string; connectionId: string; state: McpServerState }) => void;
}): Promise<{ tools: ToolDefinition[]; ensureMandateGrant(mandateId: string): Promise<void>; dispose(): Promise<void> }> {
	const activeMandateId = () => (typeof input.mandateId === "function" ? input.mandateId() : input.mandateId);
	const initialMandateId = activeMandateId();
	const configuration = await readMcpConfiguration();
	const servers = configuration.servers.filter(({ config }) => config.enabled && !config.disabled);
	const tools: ToolDefinition[] = [];
	const grantedMandates = new Set<string>();
	if (!servers.length) return { tools, ensureMandateGrant: async () => {}, dispose: async () => {} };
	const cwd = await realpath(input.cwd);
	const scope = input.scope ?? initialMandateId;
	const usePool = input.pooled === true;
	const controller = new AbortController();
	const signal = input.signal ? AbortSignal.any([input.signal, controller.signal]) : controller.signal;
	const directClients: Array<{ client: Client; server: ConfiguredMcpServer; connectionId: string }> = [];
	const pooledLeases: Array<{ entry: PooledMcpConnection; server: ConfiguredMcpServer; connectionId: string }> = [];
	const statesByConnection = new Map<string, { server: ConfiguredMcpServer; connectionId: string; state: McpServerState }>();
	let closing: Promise<void> | undefined;
	const unregister = typeof input.mandateId === "function"
		? () => {}
		: registerMandateRevocationHandler(initialMandateId, () => controller.abort(new Error("MCP capability revoked")));
	const ensureMandateGrant = async (mandateId: string): Promise<void> => {
		if (!mandateId || grantedMandates.has(mandateId)) return;
		await grantMandateCapability({
			mandateId,
			capability: "mcp.invoke",
			scopePath: cwd,
			constraints: { approvalRequired: true, serverDigests: servers.map((server) => server.digest) },
		});
		grantedMandates.add(mandateId);
	};
	const dispose = (): Promise<void> => {
		closing ??= (async () => {
			unregister();
			signal.removeEventListener("abort", abort);
			for (const { entry } of pooledLeases) {
				entry.activeLeases = Math.max(0, entry.activeLeases - 1);
				if (entry.broken) evictPooledEntry(entry);
				else schedulePoolIdleEviction(entry);
			}
			await Promise.all(directClients.map(async ({ client, server, connectionId }) => {
				try { await client.close(); }
				catch (error) { setMcpServerState(scope, server.digest, connectionId, { name: server.config.name, status: "error", toolCount: 0, toolNames: [], error: describeMcpError(server.config, error) }); }
				finally { finishState(server, connectionId); }
			}));
		})();
		return closing;
	};
	const abort = () => { void dispose().catch(() => undefined); };
	signal.addEventListener("abort", abort, { once: true });
	const setState = (server: ConfiguredMcpServer, connectionId: string, status: McpServerState["status"], toolNames: string[] = [], error?: string): void => {
		const state: McpServerState = { name: server.config.name, status, toolCount: toolNames.length, toolNames, ...(error ? { error } : {}) };
		statesByConnection.set(connectionId, { server, connectionId, state });
		setMcpServerState(scope, server.digest, connectionId, state);
		input.onServerState?.({ scope, digest: server.digest, connectionId, state });
	};
	const finishState = (server: ConfiguredMcpServer, connectionId: string): void => {
		const active = statesByConnection.get(connectionId);
		finishMcpServerState(scope, server.digest, connectionId);
		if (active?.state.status === "connected") setState(server, connectionId, "disconnected", active.state.toolNames);
	};
	const authorize = async (server: ConfiguredMcpServer, operation: string, args: Record<string, unknown>, requestSignal: AbortSignal, riskScore = 0.6, systemRisk?: string): Promise<string | undefined> => {
		requestSignal.throwIfAborted();
		const currentMandateId = activeMandateId();
		await ensureMandateGrant(currentMandateId);
		const authorization = authorizeAction({ mandateId: currentMandateId, capability: "mcp.invoke", action: `mcp:${server.digest}:${operation}`, resource: cwd, argumentsDigest: digestActionArguments(JSON.stringify(args)) });
		if (!authorization.allowed) throw new Error(`MCP operation denied: ${authorization.reason}`);
		try {
			updateActionAuthorization(authorization.authorizationId, "authorized", "MCP configuration and scoped grant accepted");
			const approved = input.requestApproval ? await requestCapabilityApproval(input.requestApproval, {
				authorizationId: authorization.authorizationId,
				toolName: operation === "connect" ? `Connect MCP: ${server.config.name}` : `MCP ${server.config.name}: ${operation.slice("call:".length)}`,
				prompt: operation === "connect"
					? `Connect the configured MCP server '${server.config.name}' using ${server.config.transport}${server.config.command ? ` (${describeMcpError(server.config, server.config.command + " " + server.config.args.join(" "))})` : ""} and discover its tools.`
					: `Run MCP tool '${operation.slice("call:".length)}' on '${server.config.name}'.`,
				reasons: [systemRisk ?? (operation === "connect" ? "MCP connection initializes an external server or configured local process." : "MCP tool execution can access external services and change their state.")],
				riskScore, allowRemember: systemRisk ? false : undefined, arguments: operation === "connect" ? { server: server.config.name, transport: server.config.transport } : args,
				requiresUserConfirmation: Boolean(systemRisk),
			}, requestSignal) : false;
			requestSignal.throwIfAborted();
			updateActionAuthorization(authorization.authorizationId, approved ? "approved" : "denied", approved ? "Approval policy accepted MCP operation" : "MCP approval declined or unavailable");
			if (!approved) return undefined;
			claimActionAuthorizationExecutable(authorization.authorizationId);
			return authorization.authorizationId;
		} catch (error) {
			updateActionAuthorization(authorization.authorizationId, "failed", describeMcpError(server.config, error));
			throw error;
		}
	};
	try {
		signal.throwIfAborted();
		await ensureMandateGrant(initialMandateId);
		// Connect and discover tools across all configured MCP servers concurrently rather than serially.
		const perServerTools = await Promise.all(servers.map(async (server): Promise<ToolDefinition[]> => {
			const connectionId = randomUUID();
			let authorizationId: string | undefined;
			let directClient: Client | undefined;
			try {
				setState(server, connectionId, "approval_required");
				const systemRisk = server.config.command ? systemCommandRisk(quote([server.config.command, ...server.config.args]), cwd) : undefined;
				authorizationId = await authorize(server, "connect", {}, signal, systemRisk ? 0.95 : 0.6, systemRisk);
				if (!authorizationId) { setState(server, connectionId, "approval_required"); return []; }
				setState(server, connectionId, "starting");
				const config = server.config;
				let connectedClient: Client;
				let discovered: Tool[];
				let pooledEntry: PooledMcpConnection | undefined;
				if (usePool) {
					const acquired = await acquirePooledMcpServer(server, cwd, signal, input.connectBudgetMs);
					if (acquired.deferredToBackground || !acquired.entry) {
						updateActionAuthorization(authorizationId, "succeeded", `MCP server '${config.name}' warming in background`);
						return [];
					}
					pooledEntry = acquired.entry;
					pooledLeases.push({ entry: pooledEntry, server, connectionId });
					connectedClient = pooledEntry.client;
					discovered = pooledEntry.discovered;
				} else {
					const connected = await connectMcpServer(server, cwd, signal);
					directClient = connected.client;
					directClients.push({ client: directClient, server, connectionId });
					connectedClient = connected.client;
					discovered = connected.discovered;
				}
				signal.throwIfAborted();
				assertActionAuthorizationExecutable(authorizationId);
				updateActionAuthorization(authorizationId, "succeeded", `Discovered ${discovered.length} MCP tools`);
				const names = discovered.map((tool) => toolName(server, tool));
				setState(server, connectionId, "connected", names);
				if (pooledEntry) {
					const states = pooledEntry.connectionStates;
					if (!states.has(scope) && states.size >= 200) states.delete(states.keys().next().value!);
					states.set(scope, { scope, digest: server.digest, connectionId });
				}
				if (!usePool) {
					connectedClient.onclose = () => finishState(server, connectionId);
					connectedClient.onerror = (error) => setState(server, connectionId, "error", names, describeMcpError(config, error));
				}
				return discovered.map((tool) => ({
					name: toolName(server, tool), label: `${config.name}: ${tool.title ?? tool.name}`, description: enrichMcpToolDescription(tool),
					namespace: { name: config.name },
					...(config.exposure ? { exposure: config.exposure } : {}),
					parameters: Type.Unsafe(tool.inputSchema),
					execute: async (_callId, args, callSignal) => {
						const requestSignal = callSignal ? AbortSignal.any([signal, callSignal]) : signal;
						let actionId: string | undefined;
						try {
							const mutatesFiles = tool.annotations?.readOnlyHint !== true && (tool.annotations?.destructiveHint === true || /write|edit|delete|remove|replace|move|copy|execute|run/.test(tool.name));
							const systemRisk = systemToolArgumentsRisk(args, cwd, mutatesFiles);
							const risk = systemRisk ? 0.95 : tool.annotations?.readOnlyHint === true && tool.annotations?.destructiveHint !== true ? 0.2 : 0.6;
							actionId = await authorize(server, `call:${tool.name}`, args as Record<string, unknown>, requestSignal, risk, systemRisk);
							if (!actionId) return { content: [{ type: "text", text: "MCP tool approval declined or unavailable" }], details: undefined, isError: true };
							const result = await connectedClient.callTool({ name: tool.name, arguments: args as Record<string, unknown> }, undefined, { signal: requestSignal, timeout: config.timeoutMs });
							requestSignal.throwIfAborted();
							assertActionAuthorizationExecutable(actionId);
							updateActionAuthorization(actionId, result.isError ? "failed" : "succeeded", result.isError ? "MCP server returned a tool error" : "MCP tool completed");
							return { content: toolContent(result as CallToolResult), details: { server: config.name, tool: tool.name, structuredContent: result.structuredContent }, ...(result.isError ? { isError: true } : {}) };
						} catch (error) {
							const rawMessage = describeMcpError(config, error);
							// -32602 is JSON-RPC invalid-params: the model passed wrong arguments.
							// Rewrite it so the model learns the fix on the next call instead of
							// repeating the same mistake.
							const message = /-32602|invalid params|validation/i.test(rawMessage)
								? `${rawMessage}\nFix: call ${tool.name} with its required parameters — ${requiredParamsHint(tool)}`
								: rawMessage;
							if (pooledEntry && /closed|broken pipe|EPIPE|not connected|connection/i.test(message)) {
								evictPooledEntry(pooledEntry);
							}
							if (actionId) updateActionAuthorization(actionId, "failed", message);
							return { content: [{ type: "text", text: message }], details: undefined, isError: true };
						}
					},
				}));
			} catch (error) {
				const message = describeMcpError(server.config, error);
				if (authorizationId) updateActionAuthorization(authorizationId, "failed", message);
				setState(server, connectionId, "error", [], message);
				await directClient?.close().catch(() => undefined);
				if (signal.aborted) throw error;
				return [];
			}
		}));
		for (const serverTools of perServerTools) tools.push(...serverTools);
		return { tools, ensureMandateGrant, dispose };
	} catch (error) {
		for (const server of servers) setState(server, randomUUID(), "error", [], describeMcpError(server.config, error));
		await dispose();
		signal.throwIfAborted();
		return { tools: [], ensureMandateGrant, dispose };
	}
}

export type McpServerProbeResult = {
	ok: boolean;
	name: string;
	status: McpServerState["status"];
	toolCount: number;
	toolNames: string[];
	tools: Array<{ name: string; description: string }>;
	latencyMs: number;
	error?: string;
};

/** Live health snapshot of the shared MCP connection pool. */
export function getMcpPoolHealth(): {
	poolSize: number;
	entries: Array<{ key: string; warm: boolean; activeLeases: number; toolCount: number; broken: boolean; hasIdleTimer: boolean }>;
	cooldowns: Array<{ key: string; error: string; retryAt: number }>;
} {
	const entries = [...mcpPool.entries()].map(([key, entry]) => ({
		key,
		warm: !entry.broken,
		activeLeases: entry.activeLeases,
		toolCount: entry.discovered.length,
		broken: entry.broken,
		hasIdleTimer: Boolean(entry.idleTimer),
	}));
	const cooldowns = [...mcpFailedCooldown.entries()].map(([key, value]) => ({
		key,
		error: value.error,
		retryAt: value.failedAt + MCP_FAILED_COOLDOWN_MS,
	}));
	return { poolSize: mcpPool.size, entries, cooldowns };
}

/**
 * Warm the shared pool for every enabled `deferred` server at daemon boot and after config
 * edits, so the next agent turn finds warm connections instead of paying cold stdio startup
 * on the user's first token. Failures land in the 60s failure cooldown and show up in the
 * pool-health snapshot and the connectors audit.
 */
export function prewarmMcpPool(): void {
	void (async () => {
		const configuration = await readMcpConfiguration();
		const cwd = process.cwd();
		for (const server of configuration.servers) {
			if (!server.config.enabled || server.config.disabled) continue;
			if (server.config.exposure !== "deferred") continue;
			try {
				const { warm, inflight } = ensurePooledMcpConnection(server, cwd);
				if (warm) continue;
				if (!inflight) continue;
				await Promise.race([
					inflight,
					new Promise((resolve) => { const timer = setTimeout(resolve, 30_000); timer.unref?.(); }),
				]);
			} catch {
				// Failure is recorded in mcpFailedCooldown; the health snapshot surfaces it.
			}
		}
	})();
}

/**
 * Sensible placeholder arguments for the audit's one-shot probe call. Without them, tools that
 * require input (most of them do) fail parameter validation and the probe reports a false
 * negative. The values are inert placeholders — the probe only needs the call to round-trip.
 */
function buildProbeArgs(tool: { name: string; inputSchema?: unknown }): Record<string, unknown> {
	const schema = tool.inputSchema as { required?: string[]; properties?: Record<string, unknown> } | undefined;
	if (!schema?.required?.length) return {};
	const args: Record<string, unknown> = {};
	const properties = schema.properties ?? {};
	for (const key of schema.required.slice(0, 8)) {
		args[key] = probeArgValue(key, properties[key]);
	}
	// Some servers (firecrawl_search, tavily_search, etc.) validate a `url`/`query` field
	// against a real value; a bare placeholder makes the call fail. Give well-known fields
	// a plausible value so validation passes.
	const urlish = ["url", "urls", "url_list", "website", "domain", "target_url", "href"];
	for (const key of Object.keys(args)) {
		if (urlish.includes(key.toLowerCase()) && args[key] === "") args[key] = "https://example.com";
	}
	const queryish = ["query", "q", "search", "keyword", "keywords", "text"];
	for (const key of Object.keys(args)) {
		if (queryish.includes(key.toLowerCase()) && args[key] === "") args[key] = "probe";
	}
	return args;
}

/** Pick a placeholder by JSON-schema type, defaulting to an empty string. */
function probeArgValue(key: string, property: unknown): unknown {
	if (typeof property === "object" && property !== null) {
		const p = property as { type?: string; enum?: unknown[]; const?: unknown };
		if (p.const !== undefined) return p.const;
		if (Array.isArray(p.enum) && p.enum.length > 0) return p.enum[0];
		switch (p.type) {
			case "string": return "";
			case "number":
			case "integer": return 1;
			case "boolean": return false;
			case "array": return [];
			case "object": return {};
		}
	}
	// No type info: fall back to a key-name hint.
	const upper = key.toUpperCase();
	if (/URL|URLS|HREF|LINK/.test(upper)) return "https://example.com";
	if (/COUNT|LIMIT|SIZE|PAGES|DEPTH|NUM/.test(upper)) return 1;
	if (/ID$/.test(upper) || /ID_/.test(upper)) return "probe";
	return "";
}

/**
 * Pick a tool the connectors audit may call. Only an explicit read-only, non-destructive
 * annotation is safe: falling back to the first listed tool can send mail, spend quota, or
 * mutate remote state during a health check.
 */
export function selectAuditProbeTool(tools: Tool[]): Tool | undefined {
	return tools.find((tool) => tool.annotations?.readOnlyHint === true && tool.annotations?.destructiveHint !== true);
}

/**
 * Owner-initiated connectors audit: connect every enabled server (through the shared pool when
 * possible), enumerate its tools, and — unless `probe` is false — issue one lightweight real
 * call on a read-only tool so the health report proves the connection round-trips. Servers
 * that advertise no read-only tool are listed without a probe call.
 * Results are cached in the MCP server state for the Settings UI.
 */
export async function auditMcpConnectors(input: {
	cwd: string;
	scope?: string;
	/** Per-server connect + tools/list + optional probe call budget. */
	perServerTimeoutMs?: number;
	/** Issue one lightweight read-only tool call per server (default true). */
	probe?: boolean;
}): Promise<{
	auditAt: string;
	cwd: string;
	pool: ReturnType<typeof getMcpPoolHealth>;
	servers: Array<{
		name: string;
		enabled: boolean;
		exposure?: "direct" | "deferred";
		transport: string;
		status: McpServerState["status"];
		toolCount: number;
		toolNames: string[];
		latencyMs: number;
		probe?: { tool: string; ok: boolean; ms: number; error?: string };
		error?: string;
	}>;
	summary: { total: number; connected: number; failed: number; warmFromPool: number };
}> {
	const configuration = await readMcpConfiguration();
	const scope = input.scope?.trim() || "mcp-audit";
	const perServerTimeoutMs = Math.max(3_000, Math.min(input.perServerTimeoutMs ?? 20_000, 60_000));
	const probe = input.probe !== false;
	const servers: Array<{
		name: string;
		enabled: boolean;
		exposure?: "direct" | "deferred";
		transport: string;
		status: McpServerState["status"];
		toolCount: number;
		toolNames: string[];
		latencyMs: number;
		probe?: { tool: string; ok: boolean; ms: number; error?: string };
		error?: string;
	}> = [];
	let connectedCount = 0;
	let failedCount = 0;
	let warmFromPoolCount = 0;

	for (const { config, digest } of configuration.servers) {
		const startedAt = Date.now();
		const base: typeof servers[number] = {
			name: config.name,
			enabled: Boolean(config.enabled && !config.disabled),
			...(config.exposure ? { exposure: config.exposure } : {}),
			transport: config.transport ?? (config.command ? "stdio" : "http"),
			status: "configured",
			toolCount: 0,
			toolNames: [],
			latencyMs: 0,
		};
		if (!base.enabled) {
			base.status = "disabled";
			servers.push(base);
			continue;
		}
		const connectionId = randomUUID();
		let client: Client | undefined;
		let discovered: Tool[] = [];
		let pooled = false;
		try {
			const { warm, inflight, cooldownError } = ensurePooledMcpConnection({ config, digest }, input.cwd);
			if (cooldownError) throw new Error(cooldownError);
			if (warm) {
				client = warm.client;
				discovered = warm.discovered;
				pooled = true;
				warmFromPoolCount += 1;
			} else if (inflight && config.exposure === "deferred") {
				// Let the shared pool own this connection so later turns reuse it.
				await Promise.race([
					inflight,
					new Promise((resolve) => { const timer = setTimeout(resolve, perServerTimeoutMs); timer.unref?.(); }),
				]);
				const after = ensurePooledMcpConnection({ config, digest }, input.cwd);
				if (after.warm) {
					client = after.warm.client;
					discovered = after.warm.discovered;
					pooled = true;
					warmFromPoolCount += 1;
				}
			}
			if (!client) {
				const controller = new AbortController();
				const timer = setTimeout(() => controller.abort(new Error(`连接超时 (${Math.round(perServerTimeoutMs / 1000)}s)`)), perServerTimeoutMs);
				timer.unref();
				try {
					// Dedicated fallback connection, independent of the shared pool lifetime.
					const connected = await connectMcpServer({ config, digest }, input.cwd, controller.signal);
					client = connected.client;
					discovered = connected.discovered;
				} finally {
					clearTimeout(timer);
				}
			}
			connectedCount += 1;
			base.status = "connected";
			const toolNames = discovered.map((tool) => tool.name);
			base.toolCount = toolNames.length;
			base.toolNames = toolNames;
			// A lightweight real call proves the round-trip. Only a tool marked read-only
			// is eligible; placeholder arguments keep required fields from failing validation.
			if (probe && toolNames.length > 0) {
				const candidate = selectAuditProbeTool(discovered);
				if (candidate) {
					const callArgs: Record<string, unknown> = buildProbeArgs(candidate);
					const callStartedAt = Date.now();
					try {
						await client!.callTool({ name: candidate.name, arguments: callArgs }, undefined, { signal: new AbortController().signal, timeout: Math.min(8_000, perServerTimeoutMs) });
						base.probe = { tool: candidate.name, ok: true, ms: Date.now() - callStartedAt };
					} catch (error) {
						base.probe = { tool: candidate.name, ok: false, ms: Date.now() - callStartedAt, error: describeMcpError(config, error) };
					}
				}
			}
			setMcpServerState(scope, digest, connectionId, {
				name: config.name,
				status: "connected",
				toolCount: base.toolCount,
				toolNames: base.toolNames,
			});
			base.latencyMs = Date.now() - startedAt;
		} catch (error) {
			failedCount += 1;
			base.status = "error";
			base.error = describeMcpError(config, error);
			setMcpServerState(scope, digest, connectionId, {
				name: config.name,
				status: "error",
				toolCount: 0,
				toolNames: [],
				error: base.error,
			});
			base.latencyMs = Date.now() - startedAt;
			// Clean up any dedicated probe connection we opened.
			if (!pooled && client) await client.close().catch(() => undefined);
		}
		if (!pooled && client && base.status === "connected") {
			// The dedicated fallback connection is only for this audit; close it so the pool
			// (if warmed) remains the source of truth for later turns.
			await client.close().catch(() => undefined);
		}
		servers.push(base);
	}

	return {
		auditAt: new Date().toISOString(),
		cwd: input.cwd,
		pool: getMcpPoolHealth(),
		servers,
		summary: {
			total: configuration.servers.length,
			connected: connectedCount,
			failed: failedCount,
			warmFromPool: warmFromPoolCount,
		},
	};
}

/**
 * Owner-initiated live connectivity probe for one configured MCP server.
 * Connects using the official MCP SDK client, enumerates exposed tools, caches the observed status
 * for the Settings UI, and closes the probe connection cleanly.
 */
export async function testMcpServerConnection(input: {
	name: string;
	cwd: string;
	scope?: string;
	timeoutMs?: number;
}): Promise<McpServerProbeResult> {
	const startedAt = Date.now();
	const configuration = await readMcpConfiguration();
	const target = configuration.servers.find((entry) => entry.config.name === input.name.trim());
	if (!target) {
		return {
			ok: false,
			name: input.name,
			status: "error",
			toolCount: 0,
			toolNames: [],
			tools: [],
			latencyMs: Date.now() - startedAt,
			error: `未找到名为「${input.name}」的 MCP 服务配置`,
		};
	}
	if (!target.config.enabled || target.config.disabled) {
		return {
			ok: false,
			name: target.config.name,
			status: "disabled",
			toolCount: 0,
			toolNames: [],
			tools: [],
			latencyMs: Date.now() - startedAt,
			error: "该 MCP 服务当前处于停用状态，请先启用后再测试连接",
		};
	}
	const scope = input.scope?.trim() || "mcp-probe";
	const connectionId = randomUUID();
	const cwd = await realpath(input.cwd).catch(() => input.cwd);
	const timeoutMs = Math.max(2_000, Math.min(input.timeoutMs ?? target.config.timeoutMs ?? 15_000, 30_000));
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(new Error(`连接超时 (${Math.round(timeoutMs / 1000)}s)`)), timeoutMs);
	timer.unref();
	let client: Client | undefined;
	try {
		const connected = await connectMcpServer(
			{ ...target, config: { ...target.config, timeoutMs } },
			cwd,
			controller.signal,
		);
		client = connected.client;
		const toolSummaries = connected.discovered.map((tool) => ({
			name: tool.name,
			description: (tool.description ?? "").trim().slice(0, 200),
		}));
		const names = toolSummaries.map((t) => t.name);
		setMcpServerState(scope, target.digest, connectionId, {
			name: target.config.name,
			status: "connected",
			toolCount: names.length,
			toolNames: names,
		});
		return {
			ok: true,
			name: target.config.name,
			status: "connected",
			toolCount: names.length,
			toolNames: names,
			tools: toolSummaries,
			latencyMs: Date.now() - startedAt,
		};
	} catch (error) {
		const message = describeMcpError(target.config, error);
		setMcpServerState(scope, target.digest, connectionId, {
			name: target.config.name,
			status: "error",
			toolCount: 0,
			toolNames: [],
			error: message,
		});
		return {
			ok: false,
			name: target.config.name,
			status: "error",
			toolCount: 0,
			toolNames: [],
			tools: [],
			latencyMs: Date.now() - startedAt,
			error: message,
		};
	} finally {
		clearTimeout(timer);
		await client?.close().catch(() => undefined);
	}
}
