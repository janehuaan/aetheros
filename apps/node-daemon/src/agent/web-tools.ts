import { realpathSync } from "node:fs";
import { Type } from "typebox";
import { fetch as networkFetch, ProxyAgent } from "undici";
import { getAppSettings } from "../conversation-config.js";
import { systemProxy } from "../network-proxy.js";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { assertActionAuthorizationExecutable, authorizeAction, claimActionAuthorizationExecutable, digestActionArguments, updateActionAuthorization } from "../authorization-ops.js";

const MAX_RESPONSE_BYTES = 600_000;
const MAX_TEXT_CHARS = 20_000;
const MAX_REDIRECTS = 5;
const MAX_RESULTS = 8;
const REQUEST_TIMEOUT_MS = 15_000;
const RETRY_DELAY_MS = 400;
// Sites and feeds gate on the client signature, so present a desktop browser instead of a bot string.
const USER_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const BASE_HEADERS = { "User-Agent": USER_AGENT, "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8", "Accept-Language": "en-US,en;q=0.9" };
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
const BLOCKED_STATUS = new Set([401, 403, 429, 451, 503]);

function decodeXml(value: string): string {
	return value.replace(/&#(x[0-9a-f]+|\d+);|&(amp|lt|gt|quot|apos|nbsp);/gi, (match, number: string | undefined, named: string | undefined) => {
		if (number) return String.fromCodePoint(Number.parseInt(number.startsWith("x") ? number.slice(1) : number, number.startsWith("x") ? 16 : 10));
		return ({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " } as Record<string, string>)[named?.toLowerCase() ?? ""] ?? match;
	});
}

function plainText(html: string): string {
	return decodeXml(html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ").replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ").replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim().slice(0, MAX_TEXT_CHARS);
}

/** Reject credentials, non-HTTPS schemes and host names that resolve inside the machine or a LAN. */
function assertPublicHttpsUrl(url: URL): void {
	if (url.protocol !== "https:" || url.username || url.password) throw new Error("A public HTTPS URL is required");
	const host = url.hostname.toLowerCase();
	if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || /^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(":")) throw new Error("A public hostname is required");
}

async function resolveProxyUrl(): Promise<string | undefined> {
	const settings = await getAppSettings();
	if (typeof settings.httpProxy === "string" && settings.httpProxy.trim()) return settings.httpProxy.trim();
	return process.env.https_proxy ?? process.env.HTTPS_PROXY ?? process.env.http_proxy ?? process.env.HTTP_PROXY ?? systemProxy();
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** One HTTP attempt, retrying once on rate limiting and transient upstream failures. */
async function sendWithRetry(url: URL, signal: AbortSignal, proxy: ProxyAgent | undefined, options: RequestOptions = {}) {
	const headers = { ...BASE_HEADERS, ...(options.headers ?? {}) };
	const method = options.method ?? "GET";
	for (let attempt = 0; ; attempt += 1) {
		let response;
		try {
			response = proxy
				? await networkFetch(url, { signal, method, body: options.body, headers, redirect: "manual", dispatcher: proxy })
				: await networkFetch(url, { signal, method, body: options.body, headers, redirect: "manual" });
		} catch (error) {
			const cause = error instanceof Error && error.cause instanceof Error ? error.cause.message : "";
			throw new Error(`Web request failed: ${error instanceof Error ? error.message : String(error)}${cause ? ` (${cause})` : ""}`);
		}
		if (attempt === 0 && RETRYABLE_STATUS.has(response.status)) {
			await response.body?.cancel().catch(() => undefined);
			await sleep(RETRY_DELAY_MS);
			continue;
		}
		return response;
	}
}

async function readBoundedText(response: Awaited<ReturnType<typeof sendWithRetry>>, maxBytes: number): Promise<string> {
	const length = Number(response.headers.get("content-length"));
	if (Number.isFinite(length) && length > maxBytes) { await response.body?.cancel().catch(() => undefined); throw new Error("Web response is too large"); }
	const reader = response.body?.getReader();
	if (!reader) return "";
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			total += value.byteLength;
			if (total > maxBytes) throw new Error("Web response is too large");
			chunks.push(value);
		}
	} finally { await reader.cancel().catch(() => undefined); }
	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
	return new TextDecoder().decode(bytes);
}

type RequestOptions = { method?: "GET" | "POST"; body?: string; headers?: Record<string, string>; maxBytes?: number };

/**
 * Fetch a public HTTPS document, following redirects itself so that link shorteners, http→https hops
 * and moved pages resolve. Every hop is re-validated, because a public URL may redirect to the LAN.
 */
async function boundedFetch(target: URL, signal?: AbortSignal, options: RequestOptions = {}): Promise<{ url: URL; text: string }> {
	const requestSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]) : AbortSignal.timeout(REQUEST_TIMEOUT_MS);
	const maxBytes = options.maxBytes ?? MAX_RESPONSE_BYTES;
	const proxyUrl = await resolveProxyUrl();
	const proxy = proxyUrl ? new ProxyAgent(proxyUrl) : undefined;
	try {
		let url = target;
		for (let hop = 0; ; hop += 1) {
			assertPublicHttpsUrl(url);
			const response = await sendWithRetry(url, requestSignal, proxy, options);
			if (response.status >= 300 && response.status < 400) {
				const location = response.headers.get("location");
				await response.body?.cancel().catch(() => undefined);
				if (!location) throw new Error(`HTTP ${response.status} without a Location header`);
				if (hop >= MAX_REDIRECTS) throw new Error(`Too many redirects (>${MAX_REDIRECTS})`);
				url = new URL(location, url);
				continue;
			}
			if (!response.ok) {
				await response.body?.cancel().catch(() => undefined);
				throw new Error(`HTTP ${response.status}${BLOCKED_STATUS.has(response.status) ? " (this site rejects automated clients; open it with the browser tool instead)" : ""}`);
			}
			return { url, text: await readBoundedText(response, maxBytes) };
		}
	} finally { await proxy?.close().catch(() => undefined); }
}

/**
 * Google News serves article links as `news.google.com/rss/articles/<id>` wrappers around a JS app that
 * carries no readable text. Resolve the wrapper to the publisher URL through Google's own lookup.
 */
async function resolveNewsArticle(url: URL, signal?: AbortSignal): Promise<URL | undefined> {
	if (url.hostname !== "news.google.com" || !url.pathname.startsWith("/rss/articles/")) return undefined;
	let page: string;
	try { page = (await boundedFetch(url, signal, { maxBytes: 1_500_000 })).text; } catch { return undefined; }
	const articleId = page.match(/data-n-a-id="([^"]+)"/)?.[1];
	const signature = page.match(/data-n-a-sg="([^"]+)"/)?.[1];
	const timestamp = page.match(/data-n-a-ts="(\d+)"/)?.[1];
	if (!articleId || !signature || !timestamp) return undefined;
	const request = JSON.stringify([[["Fbv4je", JSON.stringify([
		"garturlreq",
		[["X", "X", ["X", "X"], null, null, 1, 1, "US:en", null, 1, null, null, null, null, null, 0, 1], "X", "X", 1, [1, 1, 1], 1, 1, null, 0, 0, null, 0],
		articleId,
		Number(timestamp),
		signature,
	])]]]);
	try {
		const response = await boundedFetch(new URL("https://news.google.com/_/DotsSplashUi/data/batchexecute"), signal, {
			method: "POST",
			body: `f.req=${encodeURIComponent(request)}`,
			headers: { "content-type": "application/x-www-form-urlencoded;charset=UTF-8" },
		});
		const target = response.text.replace(/\\"/g, '"').match(/garturlres","(https?:[^"\\]+)/)?.[1];
		return target ? new URL(target) : undefined;
	} catch { return undefined; }
}

type SearchHit = { title: string; url: string; snippet: string; publishedAt: string };

/** Feed fields arrive entity-escaped, so an escaped `<a>` survives the first strip and must be stripped again. */
function feedText(value: string): string {
	return plainText(plainText(value));
}

function parseFeed(xml: string): SearchHit[] {
	const hits: SearchHit[] = [];
	for (const match of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
		const block = match[1]!;
		const field = (name: string) => block.match(new RegExp(`<${name}>([\\s\\S]*?)<\\/${name}>`))?.[1] ?? "";
		const url = decodeXml(field("link"));
		if (!url) continue;
		const title = feedText(field("title")) || url;
		const snippet = feedText(field("description"));
		hits.push({ title, url, snippet: snippet === title ? "" : snippet, publishedAt: feedText(field("pubDate")) });
	}
	return hits;
}

/** Google News honours the query's own words and returns publication dates; ask it in the query's language. */
function newsFeedUrl(query: string): URL {
	const cjk = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/.test(query);
	const url = new URL("https://news.google.com/rss/search");
	url.searchParams.set("q", query);
	url.searchParams.set("hl", cjk ? "zh-CN" : "en-US");
	url.searchParams.set("gl", cjk ? "CN" : "US");
	url.searchParams.set("ceid", cjk ? "CN:zh-Hans" : "US:en");
	return url;
}

function bingFeedUrl(query: string): URL {
	return new URL(`https://www.bing.com/search?format=rss&q=${encodeURIComponent(query)}`);
}

const SEARCH_SOURCES = [
	{ name: "Google News", url: (query: string) => newsFeedUrl(query) },
	{ name: "Bing", url: (query: string) => bingFeedUrl(query) },
] as const;

const STOPWORDS = new Set([
	"the", "and", "for", "with", "that", "this", "from", "into", "about", "what", "when", "where", "which", "how", "why",
	"are", "was", "were", "has", "have", "had", "not", "but", "you", "your", "our", "its", "their", "them", "they", "can",
	"could", "should", "would", "will", "does", "did", "use", "using", "get", "vs", "versus", "site", "www", "com", "news", "latest",
]);

/**
 * Split a query into the terms an answer must contain to count as on-topic. Versions, file names,
 * `site:` hosts and CJK words are hard terms: an engine that drops them is not answering the query.
 */
function queryTerms(query: string): { hard: string[]; soft: string[] } {
	const lowered = query.toLowerCase();
	const hard = new Set<string>();
	for (const match of lowered.matchAll(/site:([a-z0-9.-]+)/g)) hard.add(match[1]!);
	for (const match of lowered.matchAll(/\bv?(\d+(?:\.\d+)+)\b/g)) hard.add(match[1]!);
	for (const match of lowered.matchAll(/[\w-]*[\w-]+\.(?:json|ya?ml|ts|tsx|js|jsx|py|go|rs|md|toml|lock|txt|sh)\b/g)) hard.add(match[0]);
	for (const match of lowered.matchAll(/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]{2,}/g)) hard.add(match[0]);
	const soft = (lowered.match(/[a-z][a-z0-9_+#-]{2,}/g) ?? []).filter((word) => !STOPWORDS.has(word) && !hard.has(word));
	return { hard: [...hard], soft: [...new Set(soft)] };
}

/** A source passes when its results actually contain the query's distinctive terms. */
function checkRelevance(query: string, hits: SearchHit[]): { ok: boolean; matched: number; total: number } {
	const text = hits.map((hit) => `${hit.title} ${hit.snippet}`).join(" \n ").toLowerCase();
	const { hard, soft } = queryTerms(query);
	const present = (term: string) => term.length > 0 && text.includes(term);
	if (hard.length > 0) {
		const matched = hard.filter(present).length;
		return { ok: matched >= Math.ceil(hard.length / 2), matched, total: hard.length };
	}
	if (soft.length === 0) return { ok: true, matched: 0, total: 0 };
	const matched = soft.filter(present).length;
	return { ok: matched / soft.length >= 0.5, matched, total: soft.length };
}

/** Feed ranking puts brand pages first, so surface the hits that actually carry the query terms. */
function rankHits(query: string, hits: SearchHit[]): SearchHit[] {
	const { hard, soft } = queryTerms(query);
	const terms = [...hard, ...soft];
	if (!terms.length) return hits;
	const score = (hit: SearchHit) => {
		const text = `${hit.title} ${hit.snippet}`.toLowerCase();
		return terms.filter((term) => text.includes(term)).length;
	};
	return hits.map((hit, index) => ({ hit, index, score: score(hit) })).sort((a, b) => b.score - a.score || a.index - b.index).map((entry) => entry.hit);
}

function renderHits(hits: SearchHit[]): string {
	return hits.map((hit) => {
		const meta = [hit.snippet, hit.publishedAt].filter(Boolean).join(" · ");
		return [hit.title, hit.url, meta].filter(Boolean).join("\n");
	}).join("\n\n");
}

function result(text: string, isError = false) {
	return { content: [{ type: "text" as const, text }], details: undefined, ...(isError ? { isError: true } : {}) };
}

export function createWebTools(cwd: string, mandateId: string | (() => string)): ToolDefinition[] {
	const resolveMandateId = typeof mandateId === "function" ? mandateId : () => mandateId;
	const resource = realpathSync.native(cwd);
	async function execute(action: string, args: unknown, operation: () => Promise<string>) {
		const authorization = authorizeAction({ mandateId: resolveMandateId(), capability: "web.read", action, resource, argumentsDigest: digestActionArguments(JSON.stringify(args)) });
		if (!authorization.allowed) return result(`Web access denied: ${authorization.reason}`, true);
		try {
			updateActionAuthorization(authorization.authorizationId, "authorized", "Web read grant accepted");
			claimActionAuthorizationExecutable(authorization.authorizationId);
			const text = await operation();
			assertActionAuthorizationExecutable(authorization.authorizationId);
			updateActionAuthorization(authorization.authorizationId, "succeeded", action);
			return result(text);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			updateActionAuthorization(authorization.authorizationId, "failed", message);
			return result(message, true);
		}
	}
	const searchSchema = Type.Object({ query: Type.String({ minLength: 1, maxLength: 300 }) });
	const search: ToolDefinition<typeof searchSchema> = {
		name: "web_search", label: "Search the web", description: "Search the public web for recent information. Returns result titles, source URLs, publication dates and snippets. Open a result with web_fetch for details.",
		parameters: searchSchema,
		execute: async (_id, args, signal) => execute("tool:web_search", args, async () => {
			const query = args.query.trim();
			const failures: string[] = [];
			let degraded: { source: string; hits: SearchHit[]; matched: number; total: number } | undefined;
			for (const source of SEARCH_SOURCES) {
				let hits: SearchHit[];
				try {
					hits = parseFeed((await boundedFetch(source.url(query), signal)).text).slice(0, MAX_RESULTS);
				} catch (error) {
					failures.push(`${source.name}: ${error instanceof Error ? error.message : String(error)}`);
					continue;
				}
				if (!hits.length) { failures.push(`${source.name}: no results`); continue; }
				const relevance = checkRelevance(query, hits);
				if (relevance.ok) return renderHits(rankHits(query, hits));
				const ratio = relevance.total ? relevance.matched / relevance.total : 0;
				if (!degraded || ratio > degraded.matched / degraded.total) degraded = { source: source.name, hits, ...relevance };
			}
			if (degraded) {
				return `Search quality warning: ${degraded.source} matched only ${degraded.matched}/${degraded.total} of the query's distinctive terms, so these results may be off-topic. Verify each one with web_fetch before relying on it.\n\n${renderHits(degraded.hits)}`;
			}
			throw new Error(`Search unavailable: ${failures.join("; ") || "no results"}`);
		}),
	};
	const fetchSchema = Type.Object({ url: Type.String({ minLength: 1 }) });
	const fetchPage: ToolDefinition<typeof fetchSchema> = {
		name: "web_fetch", label: "Read web page", description: "Read public HTTPS page text from a search result, up to 20,000 characters. Redirects and Google News links are resolved.",
		parameters: fetchSchema,
		execute: async (_id, args, signal) => execute("tool:web_fetch", args, async () => {
			const target = new URL(args.url);
			const resolved = await resolveNewsArticle(target, signal);
			const response = await boundedFetch(resolved ?? target, signal);
			return `${response.url.href}\n${plainText(response.text)}`;
		}),
	};
	return [search, fetchPage];
}
