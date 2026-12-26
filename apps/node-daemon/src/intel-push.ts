import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { assertNodeWritesEnabled, databasePath } from "./paths.js";
import { getTechFeed, type TechFeedItem } from "./tech-feed-ops.js";
import { getMailDigest, type HomeDigestItem } from "./home-digest.js";

const STATE_KEY = "intel:push:state";
const STREAM_KEY = "intel:stream";
const MAX_SENT_IDS = 500;
const MAX_STREAM_MESSAGES = 200;

export type IntelStreamMessage = {
	id: string;
	role: "assistant" | "user";
	content: string;
	createdAt: string;
	kind?: "digest" | "hourly" | "breaking";
};

type IntelPushState = {
	lastDigestDate?: string;
	lastMailDate?: string;
	lastPushAt?: string;
	sentIds: string[];
	breaking?: { date: string; count: number };
};

export type IntelPushResult = {
	messageId: string;
	kind: "digest" | "hourly" | "breaking";
	items: Array<{ id: string; title: string; url: string; relevance: number }>;
	message: string;
};

function openRead(): DatabaseSync {
	return new DatabaseSync(databasePath, { readOnly: true });
}

function openWrite(): DatabaseSync {
	assertNodeWritesEnabled();
	return new DatabaseSync(databasePath);
}

function readJson<T>(key: string, fallback: T): T {
	try {
		const db = openRead();
		try {
			const row = db.prepare("SELECT value FROM key_values WHERE key=?").get(key) as { value?: string } | undefined;
			return row?.value ? JSON.parse(row.value) as T : fallback;
		} finally {
			db.close();
		}
	} catch {
		return fallback;
	}
}

function writeJson(key: string, value: unknown): void {
	const db = openWrite();
	try {
		const now = new Date().toISOString();
		db.prepare("INSERT INTO key_values(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at")
			.run(key, JSON.stringify(value), now);
	} finally {
		db.close();
	}
}

function readState(): IntelPushState {
	const parsed = readJson<Partial<IntelPushState>>(STATE_KEY, {});
	return {
		lastDigestDate: typeof parsed.lastDigestDate === "string" ? parsed.lastDigestDate : undefined,
		lastMailDate: typeof parsed.lastMailDate === "string" ? parsed.lastMailDate : undefined,
		lastPushAt: typeof parsed.lastPushAt === "string" ? parsed.lastPushAt : undefined,
		sentIds: Array.isArray(parsed.sentIds) ? parsed.sentIds.filter((id): id is string => typeof id === "string") : [],
		breaking: parsed.breaking && typeof parsed.breaking === "object" ? parsed.breaking as { date: string; count: number } : undefined,
	};
}

/** The Today page renders this stream; it is not a chat session in the sidebar. */
export function readIntelStream(limit = 80): { messages: IntelStreamMessage[]; lastPushAt?: string } {
	const parsed = readJson<{ messages?: unknown }>(STREAM_KEY, {});
	const messages = Array.isArray(parsed.messages)
		? parsed.messages.filter((message): message is IntelStreamMessage => Boolean(
			message && typeof message === "object"
			&& typeof (message as { id?: unknown }).id === "string"
			&& ((message as { role?: unknown }).role === "assistant" || (message as { role?: unknown }).role === "user")
			&& typeof (message as { content?: unknown }).content === "string",
		))
		: [];
	const state = readState();
	return { messages: messages.slice(-Math.max(1, Math.min(MAX_STREAM_MESSAGES, limit))), lastPushAt: state.lastPushAt };
}

function appendStreamMessage(message: IntelStreamMessage): void {
	const current = readJson<{ messages?: IntelStreamMessage[] }>(STREAM_KEY, {});
	const messages = Array.isArray(current.messages) ? current.messages : [];
	writeJson(STREAM_KEY, { messages: [...messages, message].slice(-MAX_STREAM_MESSAGES) });
}

/** The user's inline reply on Today; used as immediate steering for the next push. */
export function appendIntelReply(text: string): IntelStreamMessage {
	const content = text.trim().slice(0, 2_000);
	if (!content) throw new Error("回复内容不能为空");
	const message: IntelStreamMessage = { id: randomUUID(), role: "user", content, createdAt: new Date().toISOString() };
	appendStreamMessage(message);
	return message;
}

function localDate(now = new Date()): string {
	return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

function relativeTime(iso: string): string {
	const ms = Date.parse(iso);
	if (!Number.isFinite(ms)) return "";
	const minutes = Math.max(0, Math.round((Date.now() - ms) / 60_000));
	if (minutes < 60) return `${minutes} 分钟前`;
	const hours = Math.round(minutes / 60);
	if (hours < 24) return `${hours} 小时前`;
	return `${Math.round(hours / 24)} 天前`;
}

function greeting(now: Date): string {
	const hour = now.getHours();
	if (hour < 6) return "夜深了";
	if (hour < 12) return "早上好";
	if (hour < 18) return "下午好";
	return "晚上好";
}

function renderItem(item: TechFeedItem, index: number): string {
	const meta = [
		item.company ?? item.source,
		relativeTime(item.publishedAt),
		item.stars !== undefined ? `★ ${item.stars}` : undefined,
		item.matchReasons?.length ? `关注：${item.matchReasons.slice(0, 2).join(" / ")}` : undefined,
	].filter(Boolean).join(" · ");
	const summary = item.summary ? `\n   ${item.summary.replace(/\s+/g, " ").slice(0, 180)}` : "";
	return `${index + 1}. **[${item.title}](${item.url})**\n   ${meta}${summary}`;
}

function renderMessage(kind: "digest" | "hourly" | "breaking", items: TechFeedItem[], now = new Date()): string {
	if (kind === "breaking" && items.length === 1) {
		const item = items[0]!;
		return `${renderItem(item, 0)}\n\n_这条和你最近在做的事情相关，先推给你。_`;
	}
	const dateLabel = now.toLocaleDateString("zh-CN", { month: "long", day: "numeric", weekday: "long" });
	const relevant = items.some((item) => (item.relevance ?? 0) > 0);
	const intro = kind === "hourly"
		? `过去这一小时有 ${items.length} 条和你相关的新动态`
		: relevant
			? "我挑了这些和你最近在做的方向相关的资讯"
			: "我挑了这些今天值得看的 AI 资讯";
	return `${greeting(now)}，${dateLabel}，${intro}：\n\n${items.map(renderItem).join("\n\n")}\n\n_来自「今日情报」· 提炼自你的记忆与项目_`;
}

function renderMailSection(items: HomeDigestItem[], errors: Record<string, string>): string {
	if (!items.length) {
		const reason = Object.values(errors)[0];
		return reason ? `**今日邮箱**\n邮箱暂不可用：${reason}` : "";
	}
	const groups = new Map<string, HomeDigestItem[]>();
	for (const item of items) {
		const list = groups.get(item.source) ?? [];
		list.push(item);
		groups.set(item.source, list);
	}
	const sections: string[] = [];
	for (const [source, entries] of groups) {
		const unread = entries.filter((item) => item.unread).length;
		const lines = entries.slice(0, 3).map((item) => {
			const from = item.from ? `${item.from} · ` : "";
			return `- ${item.title} — ${from}${relativeTime(item.at ?? "")}`;
		});
		sections.push(`**${source}** · ${unread} 封未读\n${lines.join("\n")}`);
	}
	return `**今日邮箱**\n${sections.join("\n\n")}`;
}

/**
 * Push a digest or one high-signal item into Today's message stream.
 *
 * Sent item ids are persisted so a daemon restart cannot spam the same links; the stream is
 * separate from chat sessions, so this never creates a new sidebar conversation.
 */
export async function pushIntel(options: { force?: boolean; kind?: "digest" | "hourly" | "breaking"; now?: Date } = {}): Promise<IntelPushResult | null> {
	const now = options.now ?? new Date();
	const kind = options.kind ?? "hourly";
	const state = readState();
	const today = localDate(now);
	if (!options.force && kind === "digest" && state.lastDigestDate === today) return null;
	if (!options.force && kind === "hourly") {
		const sinceLastPush = state.lastPushAt ? now.getTime() - Date.parse(state.lastPushAt) : Infinity;
		if (sinceLastPush < 55 * 60_000) return null;
	}
	if (!options.force && kind === "breaking") {
		const count = state.breaking?.date === today ? state.breaking.count : 0;
		const hour = now.getHours();
		const sinceLastPush = state.lastPushAt ? now.getTime() - Date.parse(state.lastPushAt) : Infinity;
		if (count >= 2 || hour >= 23 || hour < 8 || sinceLastPush < 3 * 60 * 60_000) return null;
	}

	const feed = await getTechFeed({ limit: 100 });
	const sent = new Set(state.sentIds);
	const candidates = feed.items.filter((item) => !sent.has(item.id));
	const ranked = [...candidates].sort((a, b) =>
		((b.relevance ?? 0) - (a.relevance ?? 0))
		|| (new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime()));
	const relevant = ranked.filter((item) => (item.relevance ?? 0) > 0);
	const breakingCandidates = ranked.filter((item) => (item.relevance ?? 0) >= 15);
	const picked = kind === "breaking"
		? (breakingCandidates.length ? breakingCandidates : (options.force ? relevant : [])).slice(0, 1)
		: kind === "hourly"
			? relevant.slice(0, 4)
			: (relevant.length ? relevant : ranked).slice(0, 5);

	// A daily mailbox brief rides along with the first push after 08:00. The mail MCP is
	// slow (IMAP), so this is once per day, not on every hourly update.
	const includeMail = kind !== "breaking" && state.lastMailDate !== today;
	const mail = includeMail ? await getMailDigest().catch(() => ({ items: [] as HomeDigestItem[], errors: {} as Record<string, string> })) : { items: [], errors: {} };
	const mailSection = includeMail ? renderMailSection(mail.items, mail.errors) : "";
	if (!picked.length && !mailSection) return null;

	const parts = [picked.length ? renderMessage(kind, picked, now) : ""];
	if (mailSection) parts.push(mailSection);
	const text = parts.filter(Boolean).join("\n\n---\n\n");
	const messageId = randomUUID();
	appendStreamMessage({ id: messageId, role: "assistant", content: text, createdAt: now.toISOString(), kind });

	writeJson(STATE_KEY, {
		...state,
		lastDigestDate: kind === "digest" ? today : state.lastDigestDate,
		lastMailDate: includeMail ? today : state.lastMailDate,
		lastPushAt: now.toISOString(),
		sentIds: [...state.sentIds, ...picked.map((item) => item.id)].slice(-MAX_SENT_IDS),
		breaking: kind === "breaking" ? { date: today, count: (state.breaking?.date === today ? state.breaking.count : 0) + 1 } : state.breaking,
	} satisfies IntelPushState);

	return {
		messageId,
		kind,
		items: picked.map((item) => ({ id: item.id, title: item.title, url: item.url, relevance: item.relevance ?? 0 })),
		message: text,
	};
}

/**
 * Called by the daemon scheduler. The assistant updates Today about once an hour while the user
 * is awake; quiet hours keep it from becoming a 3 a.m. alarm clock.
 */
export async function runIntelPushCycle(now = new Date()): Promise<IntelPushResult | null> {
	const hour = now.getHours();
	if (hour >= 23 || hour < 8) return null;
	const state = readState();
	const sinceLastPush = state.lastPushAt ? now.getTime() - Date.parse(state.lastPushAt) : Infinity;
	if (sinceLastPush < 55 * 60_000) return null;
	return pushIntel({ kind: "hourly", now });
}
