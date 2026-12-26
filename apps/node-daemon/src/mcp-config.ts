import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { assertNodeWritesEnabled, dataDir } from "./paths.js";
import { McpServerConfigSchema, type McpServerConfig } from "./contracts.js";
export type { McpServerConfig };

export const mcpConfigPath = join(dataDir, "agent", "mcp_servers.json");
export type ConfiguredMcpServer = { config: McpServerConfig; digest: string };
export type McpServerState = {
	name: string;
	status: "configured" | "disabled" | "starting" | "connected" | "disconnected" | "approval_required" | "error";
	toolCount: number;
	error?: string;
	toolNames: string[];
	transport?: McpServerConfig["transport"];
	enabled?: boolean;
	exposure?: "direct" | "deferred";
	command?: string;
	args?: string[];
	url?: string;
	envKeys?: string[];
	headerKeys?: string[];
	timeoutMs?: number;
};
type CachedState = { connectionId: string; state: McpServerState };
const states = new Map<string, Map<string, CachedState>>();

function configDigest(config: McpServerConfig): string {
	return createHash("sha256").update(JSON.stringify({
		...config,
		env: Object.fromEntries(Object.entries(config.env).sort(([left], [right]) => left.localeCompare(right))),
		headers: Object.fromEntries(Object.entries(config.headers).sort(([left], [right]) => left.localeCompare(right))),
	})).digest("hex");
}

function collectConfigSecrets(config: McpServerConfig): string[] {
	const secrets = [
		...Object.values(config.env),
		...Object.values(config.headers).flatMap((value) => [value, value.replace(/^Bearer\s+/i, "")]),
	]
		.map((value) => value.trim())
		.filter((value) => value.length >= 4);
	return [...new Set(secrets)].sort((left, right) => right.length - left.length);
}

function redactSecretStrings(text: string, secrets: string[]): string {
	let output = text;
	for (const secret of secrets) {
		if (output.includes(secret)) output = output.split(secret).join("[REDACTED]");
	}
	// Redact embedded URL credentials (e.g. postgresql://user:pass@host)
	output = output.replace(/([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)([^/\s@]+)(@)/gi, "$1[REDACTED]$3");
	// Redact sensitive query parameters (?token=..., ?api_key=..., ?secret=...)
	output = output.replace(/([?&](?:api[_-]?key|token|secret|password|auth|key)=)([^&#\s]+)/gi, "$1[REDACTED]");
	return output;
}

function sanitizeArgsForSummary(args: string[], secrets: string[]): string[] {
	const sensitiveFlag = /^(?:-s|--secret|--token|--api-?key|--password|--auth|--bearer)$/i;
	const sensitiveEqFlag = /^(--(?:secret|token|api-?key|password|auth|bearer)=)(.+)$/i;
	const out: string[] = [];
	for (let i = 0; i < args.length; i += 1) {
		const raw = args[i]!;
		if (i > 0 && sensitiveFlag.test(args[i - 1]!)) {
			out.push("[REDACTED]");
			continue;
		}
		if (sensitiveEqFlag.test(raw)) {
			out.push(raw.replace(sensitiveEqFlag, "$1[REDACTED]"));
			continue;
		}
		out.push(redactSecretStrings(raw, secrets));
	}
	return out;
}

function summarizeConfig(config: McpServerConfig): Pick<McpServerState, "transport" | "enabled" | "exposure" | "command" | "args" | "url" | "envKeys" | "headerKeys" | "timeoutMs"> {
	const secrets = collectConfigSecrets(config);
	return {
		transport: config.transport ?? (config.command ? "stdio" : "http"),
		enabled: config.enabled && !config.disabled,
		...(config.exposure ? { exposure: config.exposure } : {}),
		...(config.command ? { command: config.command, args: sanitizeArgsForSummary(config.args, secrets) } : {}),
		...(config.url ? { url: redactSecretStrings(config.url, secrets) } : {}),
		envKeys: Object.keys(config.env).sort(),
		headerKeys: Object.keys(config.headers).sort(),
		timeoutMs: config.timeoutMs,
	};
}

/** Read owner-authored MCP configuration without starting processes or making connections. */
export function parseMcpConfiguration(content: string): { servers: ConfiguredMcpServer[]; diagnostics: string[] } {
	let raw: unknown;
	try { raw = JSON.parse(content); }
	catch { return { servers: [], diagnostics: ["MCP configuration contains invalid JSON."] }; }
	let entries: unknown[];
	if (Array.isArray(raw)) entries = raw;
	else if (raw && typeof raw === "object" && "mcpServers" in raw && raw.mcpServers && typeof raw.mcpServers === "object" && !Array.isArray(raw.mcpServers)) {
		entries = Object.entries(raw.mcpServers).map(([name, value]) => ({ ...(value && typeof value === "object" ? value : {}), name }));
	} else return { servers: [], diagnostics: ["MCP configuration must contain an array or a mcpServers object."] };
	const servers: ConfiguredMcpServer[] = [];
	const diagnostics: string[] = [];
	const names = new Set<string>();
	for (const [index, entry] of entries.entries()) {
		const input = entry && typeof entry === "object" ? entry as Record<string, unknown> : {};
		const parsed = McpServerConfigSchema.safeParse({ ...input, transport: input.transport ?? input.type });
		if (!parsed.success) { diagnostics.push(`Invalid MCP server entry ${index + 1}. Check its name, transport, arguments, and credentials fields.`); continue; }
		const config = parsed.data;
		if (names.has(config.name)) { diagnostics.push(`Duplicate MCP server name '${config.name}'.`); continue; }
		names.add(config.name);
		config.transport ??= config.command ? "stdio" : "http";
		servers.push({ config, digest: configDigest(config) });
	}
	return { servers, diagnostics };
}

export async function readMcpConfigurationText(): Promise<{ content: string }> {
	try { return { content: await readFile(mcpConfigPath, "utf8") }; }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { content: "[]\n" };
		throw new Error("Unable to read agent/mcp_servers.json");
	}
}

export async function readMcpConfiguration(): Promise<{ servers: ConfiguredMcpServer[]; diagnostics: string[] }> {
	try { return parseMcpConfiguration((await readMcpConfigurationText()).content); }
	catch { return { servers: [], diagnostics: ["Unable to read agent/mcp_servers.json"] }; }
}

/** Pi's own CLI keeps MCP servers in `agent/mcp.json`; AetherOS reads `agent/mcp_servers.json`. */
export const piMcpConfigPath = join(dataDir, "agent", "mcp.json");

/**
 * Adopt servers registered by Pi's CLI into `mcp_servers.json` once at startup.
 *
 * Both files live in the same agent directory, but Pi's command writes `mcp.json` while the desktop
 * reads `mcp_servers.json`, so a server registered through Pi silently never reaches AetherOS.
 * Existing entries win by name; the source file is left untouched and the merge is idempotent.
 */
export async function importPiMcpConfiguration(): Promise<{ imported: string[]; diagnostics: string[] }> {
	let piText: string;
	try { piText = await readFile(piMcpConfigPath, "utf8"); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { imported: [], diagnostics: [] };
		return { imported: [], diagnostics: [`Unable to read agent/mcp.json: ${error instanceof Error ? error.message : String(error)}`] };
	}
	const pi = parseMcpConfiguration(piText);
	if (pi.servers.length === 0) return { imported: [], diagnostics: pi.diagnostics };
	let currentText: string;
	try { currentText = (await readMcpConfigurationText()).content; }
	catch { currentText = "[]\n"; }
	const known = new Set(parseMcpConfiguration(currentText).servers.map((server) => server.config.name));
	const adopted = pi.servers.filter((server) => !known.has(server.config.name)).map((server) => server.config);
	if (adopted.length === 0) return { imported: [], diagnostics: pi.diagnostics };
	let raw: unknown;
	try { raw = JSON.parse(currentText); }
	catch { raw = []; }
	if (Array.isArray(raw)) raw.push(...adopted);
	else {
		const container = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
		const servers = container.mcpServers && typeof container.mcpServers === "object" && !Array.isArray(container.mcpServers)
			? container.mcpServers as Record<string, unknown>
			: {};
		for (const config of adopted) servers[config.name] = config;
		container.mcpServers = servers;
		raw = container;
	}
	// Same atomic write the settings UI uses, so validation and 0600 permissions still hold.
	await saveMcpConfigurationText(`${JSON.stringify(raw, null, 2)}\n`);
	return { imported: adopted.map((config) => config.name), diagnostics: pi.diagnostics };
}

export async function saveMcpConfigurationText(content: string): Promise<void> {
	assertNodeWritesEnabled();
	const parsed = parseMcpConfiguration(content);
	if (parsed.diagnostics.length) throw new Error(parsed.diagnostics.join("\n"));
	await mkdir(dirname(mcpConfigPath), { recursive: true, mode: 0o700 });
	const temporary = `${mcpConfigPath}.${randomUUID()}.tmp`;
	try {
		await writeFile(temporary, content, { encoding: "utf8", mode: 0o600 });
		await rename(temporary, mcpConfigPath);
	} finally { await rm(temporary, { force: true }); }
}

function serializeMcpServerEntry(config: McpServerConfig): Record<string, unknown> {
	const transport = config.transport ?? (config.command ? "stdio" : "http");
	return {
		name: config.name,
		transport,
		...(config.command ? { command: config.command, args: config.args } : {}),
		...(config.url ? { url: config.url } : {}),
		...(Object.keys(config.env).length ? { env: config.env } : {}),
		...(Object.keys(config.headers).length ? { headers: config.headers } : {}),
		enabled: config.enabled && !config.disabled,
		...(config.exposure ? { exposure: config.exposure } : {}),
		...(config.timeoutMs !== 30_000 ? { timeoutMs: config.timeoutMs } : {}),
	};
}

/** Return structured MCP server configurations for the owner Settings UI. */
export async function listMcpServerConfigs(): Promise<{ servers: McpServerConfig[]; diagnostics: string[] }> {
	const parsed = await readMcpConfiguration();
	return { servers: parsed.servers.map((entry) => entry.config), diagnostics: parsed.diagnostics };
}

/** Create or update one MCP server in `mcp_servers.json` atomically without disturbing sibling servers. */
export async function upsertMcpServer(input: Record<string, unknown>, previousName?: string): Promise<McpServerConfig> {
	const normalized = {
		...input,
		transport: input.transport ?? input.type ?? (typeof input.command === "string" && input.command.trim() ? "stdio" : "http"),
		disabled: input.enabled === false ? true : Boolean(input.disabled),
		enabled: input.enabled === undefined ? !Boolean(input.disabled) : Boolean(input.enabled),
	};
	const validated = McpServerConfigSchema.safeParse(normalized);
	if (!validated.success) {
		const issue = validated.error.issues[0];
		throw new Error(issue ? `MCP 配置无效 (${issue.path.join(".") || "server"}): ${issue.message}` : "MCP 服务配置无效");
	}
	const nextConfig = validated.data;
	nextConfig.transport ??= nextConfig.command ? "stdio" : "http";

	const current = await readMcpConfiguration();
	const targetKey = (previousName?.trim() || nextConfig.name).toLowerCase();
	const nextList: McpServerConfig[] = [];
	let replaced = false;
	for (const entry of current.servers) {
		if (entry.config.name.toLowerCase() === targetKey || entry.config.name.toLowerCase() === nextConfig.name.toLowerCase()) {
			if (!replaced) {
				nextList.push(nextConfig);
				replaced = true;
			}
			continue;
		}
		nextList.push(entry.config);
	}
	if (!replaced) nextList.push(nextConfig);

	const content = `${JSON.stringify(nextList.map(serializeMcpServerEntry), null, 2)}\n`;
	await saveMcpConfigurationText(content);
	return nextConfig;
}

/** Delete one configured MCP server by name from `mcp_servers.json`. */
export async function deleteMcpServer(name: string): Promise<boolean> {
	const target = name.trim();
	if (!target) throw new Error("MCP server name is required");
	const current = await readMcpConfiguration();
	const nextList = current.servers.filter((entry) => entry.config.name !== target).map((entry) => entry.config);
	if (nextList.length === current.servers.length) return false;
	const content = `${JSON.stringify(nextList.map(serializeMcpServerEntry), null, 2)}\n`;
	await saveMcpConfigurationText(content);
	return true;
}

/** Toggle one configured MCP server's enabled state without losing its arguments or env vars. */
export async function setMcpServerEnabled(name: string, enabled: boolean): Promise<McpServerConfig> {
	const target = name.trim();
	const current = await readMcpConfiguration();
	const existing = current.servers.find((entry) => entry.config.name === target);
	if (!existing) throw new Error(`MCP server not found: ${target}`);
	return await upsertMcpServer({ ...existing.config, enabled, disabled: !enabled }, target);
}

export function setMcpServerState(scope: string, digest: string, connectionId: string, state: McpServerState): void {
	let scoped = states.get(scope);
	if (!scoped) {
		if (states.size >= 200) states.delete(states.keys().next().value!);
		scoped = new Map();
		states.set(scope, scoped);
	}
	scoped.set(digest, { connectionId, state });
}

export function finishMcpServerState(scope: string, digest: string, connectionId: string): void {
	const current = states.get(scope)?.get(digest);
	if (current?.connectionId !== connectionId || current.state.status !== "connected") return;
	current.state = { ...current.state, status: "disconnected" };
}

export async function describeMcpServers(scope?: string): Promise<{ configured: boolean; loaded: boolean; servers: McpServerState[]; diagnostics: string[] }> {
	const configuration = await readMcpConfiguration();
	const servers = configuration.servers.map(({ config, digest }) => {
		let cached = scope ? states.get(scope)?.get(digest) : undefined;
		if (!scope) {
			const candidates = [...states.values()].flatMap((items) => items.has(digest) ? [items.get(digest)!] : []);
			cached = candidates.find((item) => item.state.status === "connected") ?? candidates.at(-1);
		}
		const meta = summarizeConfig(config);
		const isEnabled = config.enabled && !config.disabled;
		if (!isEnabled) {
			return { name: config.name, status: "disabled" as const, toolCount: 0, toolNames: [], ...meta };
		}
		if (cached?.state) {
			return { ...cached.state, ...meta };
		}
		return { name: config.name, status: "configured" as const, toolCount: 0, toolNames: [], ...meta };
	});
	return { configured: configuration.servers.length > 0 || configuration.diagnostics.length > 0, loaded: servers.some((server) => server.status === "connected"), servers, diagnostics: configuration.diagnostics };
}

export function describeMcpError(config: McpServerConfig, error: unknown): string {
	let message = error instanceof Error ? error.message : String(error);
	const secrets = [...Object.values(config.headers), ...Object.entries(config.env).filter(([key]) => /token|secret|password|key|auth/i.test(key)).map(([, value]) => value)];
	if (config.url) secrets.push(config.url);
	for (const value of secrets) if (value) message = message.replaceAll(value, "<redacted>");
	return message.slice(0, 1000);
}
