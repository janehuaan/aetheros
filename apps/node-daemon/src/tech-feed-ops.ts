import { fetch as networkFetch, ProxyAgent } from "undici";
import { getAppSettings } from "./conversation-config.js";
import { buildIntelInterestProfile, scoreIntelItem, type IntelInterestProfile } from "./intel-personalization.js";
import { systemProxy } from "./network-proxy.js";

export type TechFeedCategory = "ai-agent" | "ai" | "tech";
export type TechFeedTopic = "all" | TechFeedCategory;
export type TechFeedKind = "news" | "paper" | "repo";

export interface TechFeedItem {
	id: string;
	title: string;
	url: string;
	source: string;
	category: TechFeedCategory;
	kind: TechFeedKind;
	/** Lab or publication for company news, for example OpenAI or Google DeepMind. */
	company?: string;
	publishedAt: string;
	score?: number;
	commentsCount?: number;
	summary?: string;
	stars?: number;
	language?: string;
	/** Memory-derived match strength; 0 when the user's notes do not mention the item. */
	relevance?: number;
	/** Human-readable interest labels that matched this item. */
	matchReasons?: string[];
}

export interface TechFeedResponse {
	items: TechFeedItem[];
	fetchedAt: string;
	sources: string[];
	partialError?: string;
	unavailable?: string[];
	interests?: Array<{ id: string; label: string; weight: number }>;
}

export interface TechFeedOptions {
	topic?: TechFeedTopic;
	forceRefresh?: boolean;
	limit?: number;
	/** Test-only override for JSON HTTP requests. */
	fetchJson?: (url: string) => Promise<unknown>;
	/** Test-only override for RSS/Atom requests; without it textual sources are skipped. */
	fetchText?: (url: string) => Promise<string>;
	/** Disable memory ranking, or inject a deterministic profile in tests. */
	personalize?: boolean;
	interestProfile?: IntelInterestProfile;
}

const CACHE_TTL_MS = 10 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 10_000;

const AI_AGENT_PATTERN =
	/\b(ai\s*agent|agents?|agentic|multi-agent|mcp|model context protocol|tool\s*use|function\s*calling|autonomous|claude\s*code|codex|cursor|windsurf|openclaw|langgraph|autogen|crewai|swarm|computer\s*use|browser\s*use)\b/i;

const AI_PATTERN =
	/\b(ai|llm|llms|gpt|openai|anthropic|claude|gemini|deepseek|qwen|llama|mistral|transformer|reasoning|inference|rag|embedding|diffusion|neural|machine learning|ml)\b/i;

let cachedFeed: { fetchedAtMs: number; response: TechFeedResponse } | null = null;

export function resetTechFeedCache(): void {
	cachedFeed = null;
}

export function classifyTechFeedItem(title: string, summary = ""): TechFeedCategory {
	const text = `${title} ${summary}`;
	if (AI_AGENT_PATTERN.test(text)) return "ai-agent";
	if (AI_PATTERN.test(text)) return "ai";
	return "tech";
}

async function defaultFetchJson(url: string): Promise<unknown> {
	const settings = await getAppSettings().catch(() => ({} as Record<string, unknown>));
	const proxyUrl = typeof settings.httpProxy === "string" && settings.httpProxy.trim()
		? settings.httpProxy.trim()
		: process.env.https_proxy ?? process.env.HTTPS_PROXY ?? process.env.http_proxy ?? process.env.HTTP_PROXY ?? systemProxy();
	const proxy = proxyUrl ? new ProxyAgent(proxyUrl) : undefined;
	const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
	const headers: Record<string, string> = { "User-Agent": "AetherOS/1.2" };
	const githubToken = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
	if (githubToken && url.includes("api.github.com")) headers.Authorization = `Bearer ${githubToken}`;
	try {
		const response = proxy
			? await networkFetch(url, { signal, headers, dispatcher: proxy })
			: await fetch(url, { signal, headers });
		if (!response.ok) {
			throw new Error(`HTTP ${response.status}`);
		}
		return await response.json();
	} finally {
		await proxy?.close().catch(() => undefined);
	}
}

async function defaultFetchText(url: string): Promise<string> {
	const settings = await getAppSettings().catch(() => ({} as Record<string, unknown>));
	const proxyUrl = typeof settings.httpProxy === "string" && settings.httpProxy.trim()
		? settings.httpProxy.trim()
		: process.env.https_proxy ?? process.env.HTTPS_PROXY ?? process.env.http_proxy ?? process.env.HTTP_PROXY ?? systemProxy();
	const proxy = proxyUrl ? new ProxyAgent(proxyUrl) : undefined;
	const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
	try {
		const response = proxy
			? await networkFetch(url, { signal, headers: { "User-Agent": "AetherOS/1.2", Accept: "application/rss+xml, application/atom+xml, application/xml, text/xml" }, dispatcher: proxy })
			: await fetch(url, { signal, headers: { "User-Agent": "AetherOS/1.2", Accept: "application/rss+xml, application/atom+xml, application/xml, text/xml" } });
		if (!response.ok) throw new Error(`HTTP ${response.status}`);
		return await response.text();
	} finally {
		await proxy?.close().catch(() => undefined);
	}
}

function decodeXml(value: string): string {
	return value
		.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
		.replace(/<[^>]+>/g, " ")
		.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&apos;/g, "'").replace(/&amp;/g, "&")
		.replace(/\s+/g, " ")
		.trim();
}

function feedField(block: string, tag: string): string | undefined {
	const match = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, "i").exec(block);
	if (!match) return undefined;
	const value = decodeXml(match[1]);
	return value || undefined;
}

function feedLink(block: string): string | undefined {
	const href = /<link[^>]*href="([^"]+)"/i.exec(block);
	if (href?.[1]) return decodeXml(href[1]);
	return feedField(block, "link");
}

/** Parse the RSS/Atom subset published by lab blogs and paper feeds. */
export function parseTechFeedXml(xml: string, source: string, company?: string, kind: TechFeedKind = "news"): TechFeedItem[] {
	const blocks = [...xml.matchAll(/<(item|entry)[\s>][\s\S]*?<\/\1>/gi)].map((match) => match[0]);
	const items: TechFeedItem[] = [];
	for (const block of blocks) {
		const title = feedField(block, "title");
		const url = feedLink(block) ?? "";
		if (!title || !url) continue;
		const rawSummary = feedField(block, "description") ?? feedField(block, "summary") ?? feedField(block, "content") ?? "";
		const summary = rawSummary.slice(0, 260);
		const publishedAt = feedField(block, "pubDate") ?? feedField(block, "published") ?? feedField(block, "updated") ?? new Date().toISOString();
		items.push({
			id: `feed:${url}`,
			title,
			url,
			source,
			category: classifyTechFeedItem(title, summary),
			kind,
			...(company ? { company } : {}),
			publishedAt: Number.isNaN(new Date(publishedAt).getTime()) ? new Date().toISOString() : publishedAt,
			...(summary ? { summary } : {}),
		});
	}
	return items;
}

interface HnHit {
	objectID?: string;
	title?: string | null;
	story_title?: string | null;
	url?: string | null;
	story_url?: string | null;
	points?: number | null;
	num_comments?: number | null;
	created_at?: string | null;
}

interface HfDailyPaper {
	paper?: {
		id?: string;
		title?: string;
		summary?: string;
		publishedAt?: string;
		upvotes?: number;
	};
	title?: string;
	summary?: string;
	publishedAt?: string;
}

function normalizeHnHits(payload: unknown, sourceLabel: string): TechFeedItem[] {
	const hits = Array.isArray((payload as { hits?: unknown })?.hits)
		? ((payload as { hits: HnHit[] }).hits)
		: [];
	const items: TechFeedItem[] = [];
	for (const hit of hits) {
		const title = (hit.title || hit.story_title || "").trim();
		const id = String(hit.objectID || "").trim();
		if (!title || !id) continue;
		const url = (hit.url || hit.story_url || `https://news.ycombinator.com/item?id=${id}`).trim();
		const publishedAt = typeof hit.created_at === "string" && hit.created_at
			? hit.created_at
			: new Date().toISOString();
		items.push({
			id: `hn:${id}`,
			title,
			url,
			source: sourceLabel,
			category: classifyTechFeedItem(title),
			kind: "news",
			publishedAt,
			...(typeof hit.points === "number" ? { score: hit.points } : {}),
			...(typeof hit.num_comments === "number" ? { commentsCount: hit.num_comments } : {}),
		});
	}
	return items;
}

function normalizeHfPapers(payload: unknown): TechFeedItem[] {
	if (!Array.isArray(payload)) return [];
	const items: TechFeedItem[] = [];
	for (const entry of payload as HfDailyPaper[]) {
		const paper = entry.paper ?? {};
		const id = (paper.id || "").trim();
		const title = (paper.title || entry.title || "").trim();
		if (!id || !title) continue;
		const summary = (paper.summary || entry.summary || "").replace(/\s+/g, " ").trim().slice(0, 220);
		const publishedAt = (paper.publishedAt || entry.publishedAt || new Date().toISOString()).trim();
		items.push({
			id: `hf:${id}`,
			title,
			url: `https://huggingface.co/papers/${id}`,
			source: "Hugging Face Papers",
			category: classifyTechFeedItem(title, summary),
			kind: "paper",
			publishedAt,
			...(typeof paper.upvotes === "number" ? { score: paper.upvotes } : {}),
			...(summary ? { summary } : {}),
		});
	}
	return items;
}

interface GithubRepo {
	full_name?: string;
	html_url?: string;
	description?: string | null;
	stargazers_count?: number;
	language?: string | null;
	pushed_at?: string | null;
	updated_at?: string | null;
}

function normalizeGithubRepos(payload: unknown): TechFeedItem[] {
	const repos = Array.isArray((payload as { items?: unknown })?.items) ? (payload as { items: GithubRepo[] }).items : [];
	const items: TechFeedItem[] = [];
	for (const repo of repos) {
		const name = (repo.full_name ?? "").trim();
		const url = (repo.html_url ?? "").trim();
		if (!name || !url) continue;
		const stars = typeof repo.stargazers_count === "number" ? repo.stargazers_count : 0;
		if (stars < 50) continue;
		const summary = (repo.description ?? "").replace(/\s+/g, " ").trim().slice(0, 220);
		items.push({
			id: `gh:${name}`,
			title: name,
			url,
			source: "GitHub",
			category: "ai-agent",
			kind: "repo",
			publishedAt: repo.pushed_at || repo.updated_at || new Date().toISOString(),
			...(stars ? { score: stars, stars } : {}),
			...(repo.language ? { language: repo.language } : {}),
			...(summary ? { summary } : {}),
		});
	}
	return items;
}

function filterAndLimit(items: TechFeedItem[], topic: TechFeedTopic, limit: number): TechFeedItem[] {
	const filtered = topic === "all" ? items : items.filter((item) => item.category === topic);
	return filtered.slice(0, limit);
}

export async function getTechFeed(options: TechFeedOptions = {}): Promise<TechFeedResponse> {
	const topic: TechFeedTopic = options.topic === "ai-agent" || options.topic === "ai" || options.topic === "tech"
		? options.topic
		: "all";
	const limit = typeof options.limit === "number" && Number.isFinite(options.limit)
		? Math.max(1, Math.min(100, Math.round(options.limit)))
		: 40;

	const useCache = !options.forceRefresh && !options.fetchJson && cachedFeed && (Date.now() - cachedFeed.fetchedAtMs < CACHE_TTL_MS);
	if (useCache && cachedFeed) {
		return {
			...cachedFeed.response,
			items: filterAndLimit(cachedFeed.response.items, topic, limit),
		};
	}

	const fetchJson = options.fetchJson ?? defaultFetchJson;
	const fetchText = options.fetchText ?? (options.fetchJson
		? async () => { throw new Error("text feed source is not stubbed"); }
		: defaultFetchText);
	const jsonSources = [
		{
			name: "Hacker News AI",
			url: "https://hn.algolia.com/api/v1/search_by_date?query=AI%20agent%20OR%20LLM%20OR%20OpenAI%20OR%20Anthropic%20OR%20Gemini%20OR%20MCP&tags=story&hitsPerPage=18",
			parse: (data: unknown) => normalizeHnHits(data, "Hacker News"),
		},
		{
			name: "Hacker News Tech",
			url: "https://hn.algolia.com/api/v1/search?tags=front_page&hitsPerPage=15",
			parse: (data: unknown) => normalizeHnHits(data, "Hacker News"),
		},
		{
			name: "Hacker News Anthropic",
			url: "https://hn.algolia.com/api/v1/search_by_date?query=Anthropic&tags=story&hitsPerPage=6&restrictSearchableAttributes=title",
			parse: (data: unknown) => normalizeHnHits(data, "Hacker News").map((item) => ({ ...item, company: "Anthropic" })),
		},
		{
			name: "Hacker News DeepSeek",
			url: "https://hn.algolia.com/api/v1/search_by_date?query=DeepSeek&tags=story&hitsPerPage=6&restrictSearchableAttributes=title",
			parse: (data: unknown) => normalizeHnHits(data, "Hacker News").map((item) => ({ ...item, company: "DeepSeek" })),
		},
		{
			name: "Hacker News xAI",
			url: "https://hn.algolia.com/api/v1/search_by_date?query=%22xAI%22&tags=story&hitsPerPage=6&restrictSearchableAttributes=title",
			parse: (data: unknown) => normalizeHnHits(data, "Hacker News").map((item) => ({ ...item, company: "xAI" })),
		},
		{
			name: "Hacker News Meta AI",
			url: "https://hn.algolia.com/api/v1/search_by_date?query=Meta%20AI&tags=story&hitsPerPage=6&restrictSearchableAttributes=title",
			parse: (data: unknown) => normalizeHnHits(data, "Hacker News").map((item) => ({ ...item, company: "Meta AI" })),
		},
		{
			name: "Hugging Face Papers",
			url: "https://huggingface.co/api/daily_papers?limit=12",
			parse: (data: unknown) => normalizeHfPapers(data),
		},
		{
			name: "GitHub AI Agent",
			url: "https://api.github.com/search/repositories?q=topic%3Aai-agent%20stars%3A%3E50&sort=updated&order=desc&per_page=15",
			parse: (data: unknown) => normalizeGithubRepos(data),
		},
	];
	// Top AI lab blogs. Each feed is optional: one blocked or changed URL must not take
	// the whole page down; failures are surfaced through partialError.
	const textSources = [
		{ name: "OpenAI", company: "OpenAI", url: "https://openai.com/news/rss.xml" },
		{ name: "Google DeepMind", company: "Google DeepMind", url: "https://deepmind.google/blog/rss.xml" },
		{ name: "Google AI", company: "Google", url: "https://blog.google/technology/ai/rss/" },
		{ name: "NVIDIA", company: "NVIDIA", url: "https://blogs.nvidia.com/feed/" },
		{ name: "Microsoft Research", company: "Microsoft", url: "https://www.microsoft.com/en-us/research/feed/" },
		{ name: "Qwen", company: "Alibaba Qwen", url: "https://qwenlm.github.io/blog/index.xml" },
		{ name: "TechCrunch AI", company: "TechCrunch", url: "https://techcrunch.com/category/artificial-intelligence/feed/" },
	];

	const results = await Promise.allSettled([
		...jsonSources.map(async (src) => ({
			name: src.name,
			items: src.parse(await fetchJson(src.url)),
		})),
		...textSources.map(async (src) => ({
			name: src.name,
			items: parseTechFeedXml(await fetchText(src.url), src.name, src.company),
		})),
	]);

	const merged: TechFeedItem[] = [];
	const seenKeys = new Set<string>();
	const succeededSources: string[] = [];
	const failedSources: string[] = [];
	const errors: string[] = [];

	const sourceNames = [...jsonSources.map((src) => src.name), ...textSources.map((src) => src.name)];
	for (let i = 0; i < results.length; i++) {
		const res = results[i];
		const srcName = sourceNames[i] ?? `source-${i}`;
		if (res.status === "fulfilled") {
			succeededSources.push(srcName);
			for (const item of res.value.items) {
				const dedupeKey = item.url.toLowerCase();
				if (seenKeys.has(dedupeKey)) continue;
				seenKeys.add(dedupeKey);
				merged.push(item);
			}
		} else {
			failedSources.push(srcName);
			errors.push(`${srcName}: ${res.reason instanceof Error ? res.reason.message : String(res.reason)}`);
		}
	}

	if (merged.length === 0 && errors.length > 0) {
		throw new Error(`实时资讯获取失败：${errors.join("; ")}`);
	}

	merged.sort((a, b) => new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime());

	const usePersonalization = options.personalize ?? !(options.fetchJson || options.fetchText);
	const interestProfile = usePersonalization
		? options.interestProfile ?? await buildIntelInterestProfile().catch(() => undefined)
		: options.interestProfile;
	if (interestProfile) {
		for (const item of merged) {
			const scored = scoreIntelItem(item, interestProfile);
			item.relevance = scored.relevance;
			item.matchReasons = scored.reasons;
		}
	}

	const fullResponse: TechFeedResponse = {
		items: merged,
		fetchedAt: new Date().toISOString(),
		sources: succeededSources,
		...(errors.length > 0 ? { partialError: errors.join("; ") } : {}),
		...(failedSources.length > 0 ? { unavailable: failedSources } : {}),
		...(interestProfile ? { interests: interestProfile.interests.map(({ id, label, weight }) => ({ id, label, weight })) } : {}),
	};

	if (!options.fetchJson) {
		cachedFeed = { fetchedAtMs: Date.now(), response: fullResponse };
	}

	return {
		...fullResponse,
		items: filterAndLimit(merged, topic, limit),
	};
}
