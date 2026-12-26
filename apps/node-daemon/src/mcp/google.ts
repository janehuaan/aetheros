import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { appAccessToken } from "../app-auth.js";
import { fetchBounded } from "../bounded-io.js";

/**
 * Google Workspace tools for OAuth-authorized apps (Calendar + Drive REST). Runs as a
 * stdio MCP server so the agent reaches Calendar/Drive through the normal MCP tool path.
 */

type GoogleApp = "google-calendar" | "google-drive";

function appArg(): GoogleApp {
	const index = process.argv.indexOf("--app");
	const value = index >= 0 ? process.argv[index + 1] : "";
	if (value === "google-calendar" || value === "google-drive") return value;
	throw new Error(`Unsupported Google app: ${value || "(none)"}`);
}

const APP = appArg();

async function api<T>(url: string, init: RequestInit = {}): Promise<T> {
	const { token } = await appAccessToken(APP);
	const response = await fetchBounded(url, {
		...init,
		headers: {
			Authorization: `Bearer ${token.accessToken}`,
			Accept: "application/json",
			...(init.body ? { "Content-Type": "application/json" } : {}),
			...(init.headers ?? {}),
		},
	}, 30_000);
	const text = await response.text();
	if (!response.ok) throw new Error(`${APP} API ${response.status}: ${text.slice(0, 400)}`);
	return (text ? JSON.parse(text) : {}) as T;
}

type CalendarEvent = {
	id?: string;
	summary?: string;
	description?: string;
	location?: string;
	start?: { dateTime?: string; date?: string };
	end?: { dateTime?: string; date?: string };
	htmlLink?: string;
	attendees?: Array<{ email?: string }>;
};

function eventSummary(event: CalendarEvent) {
	return {
		id: event.id ?? "",
		summary: event.summary ?? "(无标题)",
		start: event.start?.dateTime ?? event.start?.date ?? "",
		end: event.end?.dateTime ?? event.end?.date ?? "",
		...(event.location ? { location: event.location } : {}),
		...(event.htmlLink ? { link: event.htmlLink } : {}),
		...(event.attendees?.length ? { attendees: event.attendees.map((a) => a.email).filter(Boolean) } : {}),
	};
}

async function listEvents(input: { timeMin?: string; timeMax?: string; maxResults?: number; query?: string }) {
	const params = new URLSearchParams({
		singleEvents: "true",
		orderBy: "startTime",
		maxResults: String(input.maxResults ?? 10),
		timeMin: input.timeMin ?? new Date().toISOString(),
	});
	if (input.timeMax) params.set("timeMax", input.timeMax);
	if (input.query) params.set("q", input.query);
	const data = await api<{ items?: CalendarEvent[] }>(`https://www.googleapis.com/calendar/v3/calendars/primary/events?${params.toString()}`);
	return (data.items ?? []).map(eventSummary);
}

async function createEvent(input: { summary: string; start: string; end: string; description?: string; location?: string; attendees?: string[] }) {
	const body = {
		summary: input.summary,
		...(input.description ? { description: input.description } : {}),
		...(input.location ? { location: input.location } : {}),
		start: { dateTime: new Date(input.start).toISOString() },
		end: { dateTime: new Date(input.end).toISOString() },
		...(input.attendees?.length ? { attendees: input.attendees.map((email) => ({ email })) } : {}),
	};
	const created = await api<CalendarEvent>("https://www.googleapis.com/calendar/v3/calendars/primary/events", {
		method: "POST",
		body: JSON.stringify(body),
	});
	return eventSummary(created);
}

type DriveFile = { id?: string; name?: string; mimeType?: string; modifiedTime?: string; webViewLink?: string; size?: string };

const GOOGLE_DOC_MIME = "application/vnd.google-apps.document";

async function searchFiles(input: { query?: string; limit?: number }) {
	const params = new URLSearchParams({
		pageSize: String(input.limit ?? 10),
		fields: "files(id,name,mimeType,modifiedTime,webViewLink,size)",
		orderBy: "modifiedTime desc",
	});
	if (input.query) params.set("q", input.query);
	const data = await api<{ files?: DriveFile[] }>(`https://www.googleapis.com/drive/v3/files?${params.toString()}`);
	return (data.files ?? []).map((file) => ({
		id: file.id ?? "",
		name: file.name ?? "",
		mimeType: file.mimeType ?? "",
		modifiedTime: file.modifiedTime ?? "",
		...(file.webViewLink ? { link: file.webViewLink } : {}),
		...(file.size ? { size: file.size } : {}),
	}));
}

async function readFile(input: { fileId: string }) {
	const meta = await api<DriveFile>(`https://www.googleapis.com/drive/v3/files/${input.fileId}?fields=id,name,mimeType,webViewLink`);
	const { token } = await appAccessToken(APP);
	const isDoc = meta.mimeType === GOOGLE_DOC_MIME;
	const url = isDoc
		? `https://www.googleapis.com/drive/v3/files/${input.fileId}/export?mimeType=text/plain`
		: `https://www.googleapis.com/drive/v3/files/${input.fileId}?alt=media`;
	const response = await fetchBounded(url, { headers: { Authorization: `Bearer ${token.accessToken}` } }, 30_000);
	if (!response.ok) throw new Error(`Drive 读取失败 ${response.status}: ${(await response.text()).slice(0, 300)}`);
	const text = await response.text();
	return {
		name: meta.name ?? "",
		mimeType: meta.mimeType ?? "",
		...(meta.webViewLink ? { link: meta.webViewLink } : {}),
		text: text.slice(0, 20_000),
		truncated: text.length > 20_000,
	};
}

const server = new McpServer({ name: APP, version: "1.0.0" });

if (APP === "google-calendar") {
	server.registerTool(
		"calendar_list_events",
		{
			title: "查看日历日程",
			description: "列出主日历的日程（默认从现在开始），可按时间区间与关键词筛选。",
			inputSchema: {
				timeMin: z.string().optional(),
				timeMax: z.string().optional(),
				query: z.string().optional(),
				maxResults: z.number().int().min(1).max(50).optional(),
			},
		},
		async (input) => ({ content: [{ type: "text", text: JSON.stringify(await listEvents(input), null, 2) }] }),
	);
	server.registerTool(
		"calendar_create_event",
		{
			title: "创建日程",
			description: "在主日历创建一个日程，start/end 用 ISO 时间或 RFC3339。",
			inputSchema: {
				summary: z.string().min(1),
				start: z.string().min(10),
				end: z.string().min(10),
				description: z.string().optional(),
				location: z.string().optional(),
				attendees: z.array(z.string()).optional(),
			},
		},
		async (input) => ({ content: [{ type: "text", text: JSON.stringify(await createEvent(input), null, 2) }] }),
	);
} else {
	server.registerTool(
		"drive_search",
		{
			title: "搜索云端文件",
			description: "按 Drive 查询语法搜索文件，例如 name contains '周报' and mimeType = 'application/pdf'。",
			inputSchema: { query: z.string().optional(), limit: z.number().int().min(1).max(50).optional() },
		},
		async (input) => ({ content: [{ type: "text", text: JSON.stringify(await searchFiles(input), null, 2) }] }),
	);
	server.registerTool(
		"drive_read",
		{
			title: "读取文件内容",
			description: "读取一个文件的文本内容；Google 文档会导出为纯文本（最多 20000 字）。",
			inputSchema: { fileId: z.string().min(1) },
		},
		async (input) => ({ content: [{ type: "text", text: JSON.stringify(await readFile(input), null, 2) }] }),
	);
}

await server.connect(new StdioServerTransport());
