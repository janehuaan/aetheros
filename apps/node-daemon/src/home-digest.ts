import { spawn } from "node:child_process";
import { fetch as networkFetch, ProxyAgent } from "undici";
import { listMcpServerConfigs, type McpServerConfig } from "./mcp-config.js";
import { storedAppToken } from "./app-auth.js";
import { getAppSettings } from "./conversation-config.js";
import { systemProxy } from "./network-proxy.js";
import { subscribeRuntimeSignal } from "./runtime-events.js";
import { withDeadline } from "./bounded-io.js";

export type HomeDigestKind = "mail" | "github" | "calendar";

export interface HomeDigestItem {
	id: string;
	kind: HomeDigestKind;
	/** Display label of the originating account/service, e.g. "gmail" / "GitHub" / "Google 日历". */
	source: string;
	title: string;
	from?: string;
	url?: string;
	at?: string;
	unread?: boolean;
}

export interface HomeDigest {
	items: HomeDigestItem[];
	counts: { mail: number; github: number; calendar: number };
	unreadCount: number;
	fetchedAt: string;
	/** Per-source failure messages; sources that succeeded are absent. */
	errors: Record<string, string>;
}

interface SourceResult {
	items: HomeDigestItem[];
	error?: string;
	/** Per-account failures that should not hide results from the other accounts. */
	errors?: Record<string, string>;
}

export interface HomeDigestDeps {
	listServers?: () => Promise<McpServerConfig[]>;
	fetchJson?: (url: string, init?: { headers?: Record<string, string> }) => Promise<unknown>;
	readAppToken?: (appId: string) => Promise<{ accessToken: string } | null>;
}

const CACHE_TTL_MS = 60_000;
/** Real-time perception cadence: refresh at most this often, driven by world signals. */
const REALTIME_STALE_MS = 120_000;
const WATCH_SAFETY_MS = 5 * 60_000;
const SOURCE_TIMEOUT_MS = 12_000;
/** IMAP login plus the first mailbox fetch regularly takes 10s+ on large inboxes. */
const MAIL_TIMEOUT_MS = 25_000;
const MAIL_LIMIT = 5;
/** Shown items per kind: a busy inbox must not push GitHub/calendar off the card. */
const MAIL_SHOWN = 5;
const GITHUB_SHOWN = 3;
const CALENDAR_SHOWN = 3;
const GITHUB_LIMIT = 8;
const CALENDAR_LIMIT = 8;

let cached: { fetchedAtMs: number; digest: HomeDigest } | null = null;

export function resetHomeDigestCache(): void {
	cached = null;
}

export async function getHomeDigest(options: { forceRefresh?: boolean } & HomeDigestDeps = {}): Promise<HomeDigest> {
	// One digest per minute is enough: the home card refreshes on focus, on demand and every 3 min.
	const useCache = !options.forceRefresh && cached && Date.now() - cached.fetchedAtMs < CACHE_TTL_MS;
	if (useCache && cached) return cached.digest;

	const listServers = options.listServers ?? (async () => (await listMcpServerConfigs()).servers);
	const fetchJson = options.fetchJson ?? defaultFetchJson;
	const readAppToken = options.readAppToken ?? storedAppToken;

	const [mail, github, calendar] = await Promise.all([
		loadMail(listServers, options).catch((error): SourceResult => ({ items: [], error: message(error) })),
		loadGithub(listServers, fetchJson).catch((error): SourceResult => ({ items: [], error: message(error) })),
		loadCalendar(readAppToken, fetchJson).catch((error): SourceResult => ({ items: [], error: message(error) })),
	]);

	// Keep the newest few per kind so a busy inbox cannot monopolize the card.
	const items = [
		...newest(mail.items, MAIL_SHOWN),
		...newest(github.items, GITHUB_SHOWN),
		...newest(calendar.items, CALENDAR_SHOWN),
	].sort(compareItems);
	const digest: HomeDigest = {
		items,
		counts: {
			mail: Math.min(mail.items.length, MAIL_SHOWN),
			github: Math.min(github.items.length, GITHUB_SHOWN),
			calendar: Math.min(calendar.items.length, CALENDAR_SHOWN),
		},
		unreadCount: items.filter((item) => item.unread).length,
		fetchedAt: new Date().toISOString(),
		errors: { ...(mail.errors ?? {}), ...buildErrors({ 邮件: mail.error, GitHub: github.error, 日程: calendar.error }) },
	};
	cached = { fetchedAtMs: Date.now(), digest };
	return digest;
}

/** Full per-account mail list for the daily brief (the home card keeps only the newest few). */
export async function getMailDigest(options: HomeDigestDeps = {}): Promise<{ items: HomeDigestItem[]; errors: Record<string, string> }> {
	const listServers = options.listServers ?? (async () => (await listMcpServerConfigs()).servers);
	const result = await loadMail(listServers, options).catch((error): SourceResult => ({ items: [], error: message(error) }));
	return { items: result.items, errors: { ...(result.errors ?? {}), ...(result.error ? { 邮件: result.error } : {}) } };
}

function buildErrors(entries: Record<string, string | undefined>): Record<string, string> {
	const errors: Record<string, string> = {};
	for (const [source, error] of Object.entries(entries)) {
		if (error) errors[source] = error;
	}
	return errors;
}

function compareItems(a: HomeDigestItem, b: HomeDigestItem): number {
	return timestamp(b) - timestamp(a);
}

function newest(items: HomeDigestItem[], limit: number): HomeDigestItem[] {
	return [...items].sort(compareItems).slice(0, limit);
}

function timestamp(item: HomeDigestItem): number {
	return item.at ? Date.parse(item.at) || 0 : 0;
}

function message(error: unknown): string {
	return (error instanceof Error ? error.message : String(error)).slice(0, 160);
}

async function defaultFetchJson(url: string, init?: { headers?: Record<string, string> }): Promise<unknown> {
	const settings = await getAppSettings().catch(() => ({} as Record<string, unknown>));
	const proxyUrl = typeof settings.httpProxy === "string" && settings.httpProxy.trim()
		? settings.httpProxy.trim()
		: process.env.https_proxy ?? process.env.HTTPS_PROXY ?? process.env.http_proxy ?? process.env.HTTP_PROXY ?? systemProxy();
	const proxy = proxyUrl ? new ProxyAgent(proxyUrl) : undefined;
	const signal = AbortSignal.timeout(SOURCE_TIMEOUT_MS);
	try {
		const response = proxy
			? await networkFetch(url, { signal, headers: { "User-Agent": "AetherOS/1.2", ...init?.headers }, dispatcher: proxy })
			: await fetch(url, { signal, headers: { "User-Agent": "AetherOS/1.2", ...init?.headers } });
		if (!response.ok) throw new Error(`HTTP ${response.status}`);
		return await response.json();
	} finally {
		await proxy?.close().catch(() => undefined);
	}
}

// --- Mail (legacy IMAP mailboxes exposed through their own MCP stdio server) ---

interface MailEntry {
	id?: number | string;
	uid?: number | string;
	subject?: string;
	from?: string;
	date?: string;
	unread?: boolean;
	flags?: string[];
}

/** Parse the JSON payload printed by `<account>_list_emails` inside its text content block. */
export function parseMailListResponse(text: string, source: string): HomeDigestItem[] {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		throw new Error("邮件 MCP 返回了无法解析的内容");
	}
	if (!Array.isArray(parsed)) throw new Error("邮件 MCP 返回了意外格式");
	return parsed.slice(0, MAIL_LIMIT).flatMap((entry: MailEntry) => {
		const subject = typeof entry?.subject === "string" ? entry.subject.trim() : "";
		if (!subject) return [];
		const unread = typeof entry.unread === "boolean"
			? entry.unread
			: !Array.isArray(entry.flags) || !entry.flags.includes("\\Seen");
		return [{
			id: `mail:${source}:${entry.id ?? entry.uid ?? subject}`,
			kind: "mail" as const,
			source,
			title: subject,
			...(typeof entry.from === "string" ? { from: displaySender(entry.from) } : {}),
			...(typeof entry.date === "string" ? { at: entry.date } : {}),
			unread,
		}];
	});
}

function displaySender(raw: string): string {
	const match = raw.match(/^\s*"?\s*(.*?)"?\s*<[^>]+>\s*$/);
	const name = (match?.[1] ?? raw).trim();
	return (name || raw).slice(0, 60);
}

async function loadMail(listServers: HomeDigestDeps["listServers"], deps: HomeDigestDeps): Promise<SourceResult> {
	const servers = (await listServers!()).filter((server) =>
		server.enabled !== false && !server.disabled && server.env?.EMAIL_USER && server.env?.EMAIL_PASS && server.command);
	if (!servers.length) return { items: [] };
	const results = await Promise.all(servers.map(async (server) => {
		const label = server.env?.EMAIL_ACCOUNT_NAME || server.name;
		try {
			return { ...(await fetchMailFromServer(server)), label };
		} catch (error) {
			return { items: [], error: message(error), label };
		}
	}));
	const items = results.flatMap((result) => result.items);
	const errors: Record<string, string> = {};
	for (const result of results) {
		if (result.error) errors[`邮件 · ${result.label}`] = result.error;
	}
	return { items, ...(Object.keys(errors).length ? { errors } : {}) };
}

async function fetchMailFromServer(server: McpServerConfig): Promise<SourceResult> {
	const source = server.env?.EMAIL_ACCOUNT_NAME || server.name;
	const raw = await callStdioTool(server, "mail_list", { mailbox: "INBOX", limit: MAIL_LIMIT, unseen_only: false });
	return { items: parseMailListResponse(raw, source) };
}

/** Minimal JSON-RPC client for one tool call against a stdio MCP server, then shuts it down. */
function callStdioTool(server: McpServerConfig, tool: string, args: Record<string, unknown>): Promise<string> {
	return new Promise((resolve, reject) => {
		const child = spawn(server.command!, server.args ?? [], {
			stdio: ["pipe", "pipe", "pipe"],
			env: { ...process.env, ...server.env },
		});
		let stdout = "";
		let stderr = "";
		let settled = false;
		const timer = setTimeout(() => finish(new Error(`邮件服务超时 (${MAIL_TIMEOUT_MS / 1000}s)`)), MAIL_TIMEOUT_MS);
		timer.unref();
		const send = (payload: Record<string, unknown>) => child.stdin.write(`${JSON.stringify(payload)}\n`);
		const finish = (error?: Error, value?: string) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			child.kill();
			if (error) reject(error);
			else resolve(value!);
		};
		child.on("error", (error) => finish(error instanceof Error ? error : new Error(String(error))));
		child.stdout.on("data", (chunk) => {
			stdout += chunk.toString();
			for (const line of stdout.split("\n")) {
				let msg: { id?: number; result?: { content?: Array<{ type?: string; text?: string }> }; error?: unknown };
				try {
					msg = JSON.parse(line);
				} catch {
					continue;
				}
				if (msg.id === 1) {
					send({ jsonrpc: "2.0", method: "notifications/initialized" });
					send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: tool, arguments: args } });
				} else if (msg.id === 2) {
					if (msg.error) {
						finish(new Error(`邮件 MCP 调用失败: ${JSON.stringify(msg.error).slice(0, 120)}`));
					} else {
						const text = msg.result?.content?.find((block) => block.type === "text")?.text;
						finish(text ? undefined : new Error("邮件 MCP 没有返回内容"), text ?? "");
					}
				}
			}
		});
		child.stderr.on("data", (chunk) => {
			stderr += chunk.toString();
		});
		child.on("close", () => finish(new Error(`邮件服务提前退出: ${stderr.slice(0, 120)}`)));
		send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "AetherOS", version: "1.0" } } });
	});
}

// --- GitHub (PAT from the configured remote MCP entry, via REST notifications) ---

interface GithubNotification {
	id?: number | string;
	subject?: { title?: string; type?: string };
	repository?: { full_name?: string };
	updated_at?: string;
	unread?: boolean;
	reason?: string;
}

export function parseGithubNotifications(payload: unknown): HomeDigestItem[] {
	if (!Array.isArray(payload)) return [];
	return payload.slice(0, GITHUB_LIMIT).flatMap((entry: GithubNotification) => {
		const title = (entry?.subject?.title ?? "").trim();
		const repo = (entry?.repository?.full_name ?? "").trim();
		if (!title || !repo) return [];
		return [{
			id: `github:${entry.id ?? `${repo}/${title}`}`,
			kind: "github" as const,
			source: "GitHub",
			title,
			...(repo ? { from: repo } : {}),
			url: "https://github.com/notifications",
			...(typeof entry.updated_at === "string" ? { at: entry.updated_at } : {}),
			unread: entry.unread !== false,
		}];
	});
}

async function loadGithub(listServers: HomeDigestDeps["listServers"], fetchJson: HomeDigestDeps["fetchJson"]): Promise<SourceResult> {
	const servers = await listServers!();
	const github = servers.find((server) => server.name.toLowerCase() === "github" && server.enabled !== false && !server.disabled);
	const authorization = github?.headers?.Authorization ?? "";
	const token = authorization.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
	if (!token) return { items: [] };
	const headers = {
		Authorization: `Bearer ${token}`,
		Accept: "application/vnd.github+json",
		"X-GitHub-Api-Version": "2022-11-28",
	};
	try {
		return { items: parseGithubNotifications(await fetchJson!("https://api.github.com/notifications?per_page=10", { headers })) };
	} catch (error) {
		// Fine-grained PATs rarely carry the Notifications permission; assigned/mentioning
		// issues and PRs are the closest equivalent the token can read.
		if (!/HTTP (403|404)/.test(message(error))) throw error;
		return {
			items: parseGithubIssues(await fetchJson!("https://api.github.com/issues?filter=all&state=open&sort=updated&per_page=10", { headers })),
		};
	}
}

interface GithubIssue {
	id?: number | string;
	title?: string;
	html_url?: string;
	updated_at?: string;
	repository_url?: string;
	pull_request?: unknown;
}

/** Fallback item shape for tokens that cannot read /notifications. */
export function parseGithubIssues(payload: unknown): HomeDigestItem[] {
	if (!Array.isArray(payload)) return [];
	return payload.slice(0, GITHUB_LIMIT).flatMap((entry: GithubIssue) => {
		const title = (entry?.title ?? "").trim();
		if (!title) return [];
		const repo = (entry.repository_url ?? "").split("/repos/").pop() ?? "";
		return [{
			id: `github:${entry.id ?? title}`,
			kind: "github" as const,
			source: "GitHub",
			title,
			...(repo ? { from: repo } : {}),
			...(entry.html_url ? { url: entry.html_url } : {}),
			...(typeof entry.updated_at === "string" ? { at: entry.updated_at } : {}),
		}];
	});
}

// --- Calendar (only when Google Calendar has been authorized in the app catalog) ---

interface CalendarEvent {
	id?: string;
	summary?: string;
	htmlLink?: string;
	start?: { dateTime?: string; date?: string };
}

export function parseCalendarEvents(payload: unknown): HomeDigestItem[] {
	const events = (payload as { items?: unknown })?.items;
	if (!Array.isArray(events)) return [];
	return events.slice(0, CALENDAR_LIMIT).flatMap((entry: CalendarEvent) => {
		const title = (entry?.summary ?? "").trim();
		if (!title) return [];
		return [{
			id: `calendar:${entry.id ?? title}`,
			kind: "calendar" as const,
			source: "Google 日历",
			title,
			...(entry.htmlLink ? { url: entry.htmlLink } : {}),
			...(entry.start?.dateTime || entry.start?.date ? { at: entry.start.dateTime ?? entry.start.date } : {}),
		}];
	});
}

async function loadCalendar(readAppToken: HomeDigestDeps["readAppToken"], fetchJson: HomeDigestDeps["fetchJson"]): Promise<SourceResult> {
	const token = await readAppToken!("google-calendar");
	if (!token?.accessToken) return { items: [] };
	const timeMin = new Date().toISOString();
	const timeMax = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
	const payload = await fetchJson!(
		`https://www.googleapis.com/calendar/v3/calendars/primary/events?timeMin=${encodeURIComponent(timeMin)}&timeMax=${encodeURIComponent(timeMax)}&maxResults=${CALENDAR_LIMIT}&singleEvents=true&orderBy=startTime`,
		{ headers: { Authorization: `Bearer ${token.accessToken}` } },
	);
	return { items: parseCalendarEvents(payload) };
}


// --- Real-time perception wiring ---

export interface HomeDigestWatchDeps extends HomeDigestDeps {
	/** World-sensor signal source; defaults to the daemon's runtime signal bus. */
	subscribeSignal?: (handler: () => void) => () => void;
	now?: () => number;
}

interface Watcher {
	deps: HomeDigestWatchDeps;
	listeners: Set<(digest: HomeDigest) => void>;
	unsubscribeSignal?: () => void;
	timer?: NodeJS.Timeout;
	lastDeliveredAt: number;
	refreshing: boolean;
	stale: boolean;
}

let watcher: Watcher | undefined;

/**
 * Feed the home "消息" card from the same perception loop as the world model:
 * one refresh when the surface subscribes, then a refresh only when a world
 * observation arrives and the last snapshot is older than REALTIME_STALE_MS.
 */
export function watchHomeDigest(listener: (digest: HomeDigest) => void, deps: HomeDigestWatchDeps = {}): () => void {
	const active = watcher ?? startWatcher(deps);
	watcher = active;
	active.listeners.add(listener);
	if (cached && !active.refreshing) listener(cached.digest);
	void refreshWatcher(active, true);
	return () => {
		active.listeners.delete(listener);
		if (active.listeners.size === 0) {
			active.unsubscribeSignal?.();
			if (active.timer) clearInterval(active.timer);
			watcher = undefined;
		}
	};
}

function startWatcher(deps: HomeDigestWatchDeps): Watcher {
	const active: Watcher = {
		deps,
		listeners: new Set(),
		lastDeliveredAt: 0,
		refreshing: false,
		stale: false,
	};
	const subscribeSignal = deps.subscribeSignal ?? ((handler: () => void) => subscribeRuntimeSignal("world.observation.changed", handler));
	active.unsubscribeSignal = subscribeSignal(() => {
		const now = (active.deps.now ?? Date.now)();
		if (now - active.lastDeliveredAt < REALTIME_STALE_MS) return;
		void refreshWatcher(active, false);
	});
	const timer = setInterval(() => void refreshWatcher(active, false), WATCH_SAFETY_MS);
	timer.unref();
	active.timer = timer;
	return active;
}

async function refreshWatcher(active: Watcher, force: boolean): Promise<void> {
	if (active.refreshing) {
		active.stale = true;
		return;
	}
	active.refreshing = true;
	try {
		const digest = await withDeadline(getHomeDigest({ ...active.deps, forceRefresh: force }), 30_000, "home digest refresh");
		active.lastDeliveredAt = (active.deps.now ?? Date.now)();
		for (const listener of active.listeners) listener(digest);
	} catch {
		// A failed refresh keeps the previous snapshot on screen; the next world
		// signal or the safety timer retries.
	} finally {
		active.refreshing = false;
		if (active.stale) {
			active.stale = false;
			void refreshWatcher(active, false);
		}
	}
}
