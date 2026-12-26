import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { appAccessToken } from "../app-auth.js";
import { fetchBounded } from "../bounded-io.js";

/**
 * Mail tools for OAuth-authorized apps (Gmail REST + Microsoft Graph). Runs as a stdio
 * MCP server so the agent reaches it through the normal MCP tool path; tokens come from
 * the local app authorization store and are refreshed in place when they expire.
 */

type MailApp = "gmail" | "outlook";
type MailSummary = { id: string; subject: string; from: string; date: string; unread?: boolean; preview?: string };

function appArg(): MailApp {
	const index = process.argv.indexOf("--app");
	const value = index >= 0 ? process.argv[index + 1] : "";
	if (value === "gmail" || value === "outlook") return value;
	throw new Error(`Unsupported mail app: ${value || "(none)"}`);
}

const APP = appArg();

async function authToken(): Promise<string> {
	const { token } = await appAccessToken(APP);
	return token.accessToken;
}

async function api<T>(url: string, init: RequestInit = {}): Promise<T> {
	const token = await authToken();
	const response = await fetchBounded(url, {
		...init,
		headers: {
			Authorization: `Bearer ${token}`,
			Accept: "application/json",
			...(init.body ? { "Content-Type": "application/json" } : {}),
			...(init.headers ?? {}),
		},
	}, 30_000);
	const text = await response.text();
	const payload = text ? JSON.parse(text) as unknown : {};
	if (!response.ok) {
		const message = payload && typeof payload === "object" && "error" in payload
			? JSON.stringify((payload as { error: unknown }).error)
			: text.slice(0, 400);
		throw new Error(`${APP} API ${response.status}: ${message}`);
	}
	return payload as T;
}

function base64Url(value: string): string {
	return Buffer.from(value, "utf8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function gmailHeader(headers: Array<{ name?: string; value?: string }> | undefined, name: string): string {
	const match = headers?.find((header) => header.name?.toLowerCase() === name.toLowerCase());
	return match?.value ?? "";
}

function graphBodyText(message: Record<string, unknown>): string {
	const body = message.body as { content?: string } | undefined;
	if (typeof body?.content === "string" && body.content) return body.content.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
	const preview = message.bodyPreview;
	return typeof preview === "string" ? preview : "";
}

async function listGmail(query: string | undefined, limit: number): Promise<MailSummary[]> {
	const params = new URLSearchParams({ maxResults: String(limit) });
	if (query) params.set("q", query);
	const listed = await api<{ messages?: Array<{ id: string }> }>(`https://gmail.googleapis.com/gmail/v1/users/me/messages?${params.toString()}`);
	const rows: MailSummary[] = [];
	for (const item of listed.messages ?? []) {
		const message = await api<{ id: string; snippet?: string; payload?: { headers?: Array<{ name?: string; value?: string }> }; labelIds?: string[] }>(
			`https://gmail.googleapis.com/gmail/v1/users/me/messages/${item.id}?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=Date`,
		);
		rows.push({
			id: message.id,
			subject: gmailHeader(message.payload?.headers, "Subject") || "(无主题)",
			from: gmailHeader(message.payload?.headers, "From"),
			date: gmailHeader(message.payload?.headers, "Date"),
			...(message.labelIds?.includes("UNREAD") ? { unread: true } : {}),
			...(message.snippet ? { preview: message.snippet.slice(0, 160) } : {}),
		});
	}
	return rows;
}

async function readGmail(id: string): Promise<{ subject: string; from: string; to: string; date: string; text: string }> {
	const message = await api<{ payload?: { headers?: Array<{ name?: string; value?: string }>; body?: { data?: string }; parts?: Array<{ mimeType?: string; body?: { data?: string } }> } }>(
		`https://gmail.googleapis.com/gmail/v1/users/me/messages/${id}?format=full`,
	);
	const decode = (data?: string) => data ? Buffer.from(data.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8") : "";
	const plainPart = message.payload?.parts?.find((part) => part.mimeType === "text/plain");
	const raw = decode(plainPart?.body?.data ?? message.payload?.body?.data);
	return {
		subject: gmailHeader(message.payload?.headers, "Subject"),
		from: gmailHeader(message.payload?.headers, "From"),
		to: gmailHeader(message.payload?.headers, "To"),
		date: gmailHeader(message.payload?.headers, "Date"),
		text: (raw || decode(message.payload?.body?.data)).slice(0, 8000),
	};
}

async function sendGmail(input: { to: string; subject: string; body: string; cc?: string }): Promise<{ ok: true }> {
	const headers = [
		`To: ${input.to}`,
		...(input.cc ? [`Cc: ${input.cc}`] : []),
		`Subject: ${input.subject}`,
		"MIME-Version: 1.0",
		"Content-Type: text/plain; charset=UTF-8",
		"",
		input.body,
	].join("\r\n");
	await api("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
		method: "POST",
		body: JSON.stringify({ raw: base64Url(headers) }),
	});
	return { ok: true };
}

async function listOutlook(query: string | undefined, limit: number): Promise<MailSummary[]> {
	const params = new URLSearchParams({ $top: String(limit), $select: "id,subject,from,receivedDateTime,isRead,bodyPreview", $orderby: "receivedDateTime desc" });
	if (query) params.set("$search", `"${query}"`);
	const listed = await api<{ value?: Array<Record<string, unknown>> }>(`https://graph.microsoft.com/v1.0/me/messages?${params.toString()}`);
	return (listed.value ?? []).map((message) => {
		const from = message.from as { emailAddress?: { name?: string; address?: string } } | undefined;
		return {
			id: String(message.id ?? ""),
			subject: String(message.subject ?? "(无主题)"),
			from: from?.emailAddress?.address ?? "",
			date: String(message.receivedDateTime ?? ""),
			...(message.isRead === false ? { unread: true } : {}),
			...(typeof message.bodyPreview === "string" ? { preview: message.bodyPreview.slice(0, 160) } : {}),
		};
	});
}

async function readOutlook(id: string): Promise<{ subject: string; from: string; to: string; date: string; text: string }> {
	const message = await api<Record<string, unknown>>(`https://graph.microsoft.com/v1.0/me/messages/${id}?$select=subject,from,toRecipients,receivedDateTime,body,bodyPreview`);
	const from = message.from as { emailAddress?: { address?: string } } | undefined;
	const recipients = (message.toRecipients as Array<{ emailAddress?: { address?: string } }> | undefined) ?? [];
	return {
		subject: String(message.subject ?? ""),
		from: from?.emailAddress?.address ?? "",
		to: recipients.map((row) => row.emailAddress?.address ?? "").filter(Boolean).join(", "),
		date: String(message.receivedDateTime ?? ""),
		text: graphBodyText(message).slice(0, 8000),
	};
}

async function sendOutlook(input: { to: string; subject: string; body: string; cc?: string }): Promise<{ ok: true }> {
	const recipients = (value: string) => value.split(/[,;]/).map((address) => address.trim()).filter(Boolean).map((address) => ({ emailAddress: { address } }));
	await api("https://graph.microsoft.com/v1.0/me/sendMail", {
		method: "POST",
		body: JSON.stringify({
			message: {
				subject: input.subject,
				body: { contentType: "Text", content: input.body },
				toRecipients: recipients(input.to),
				...(input.cc ? { ccRecipients: recipients(input.cc) } : {}),
			},
		}),
	});
	return { ok: true };
}

const server = new McpServer({ name: `${APP}-mail`, version: "1.0.0" });

server.registerTool(
	"mail_list",
	{
		title: "列出邮件",
		description: "列出最近的邮件（可带搜索词），返回主题、发件人、时间与摘要。",
		inputSchema: { query: z.string().optional(), limit: z.number().int().min(1).max(50).optional() },
	},
	async ({ query, limit }) => {
		const rows = APP === "gmail" ? await listGmail(query, limit ?? 10) : await listOutlook(query, limit ?? 10);
		return { content: [{ type: "text", text: rows.length ? JSON.stringify(rows, null, 2) : "没有找到邮件。" }] };
	},
);

server.registerTool(
	"mail_read",
	{
		title: "读取邮件",
		description: "按 id 读取一封邮件的正文纯文本（最多 8000 字）。",
		inputSchema: { id: z.string().min(1) },
	},
	async ({ id }) => {
		const message = APP === "gmail" ? await readGmail(id) : await readOutlook(id);
		return { content: [{ type: "text", text: JSON.stringify(message, null, 2) }] };
	},
);

server.registerTool(
	"mail_send",
	{
		title: "发送邮件",
		description: "发送一封纯文本邮件。",
		inputSchema: { to: z.string().min(3), subject: z.string().min(1), body: z.string().min(1), cc: z.string().optional() },
	},
	async (input) => {
		await (APP === "gmail" ? sendGmail(input) : sendOutlook(input));
		return { content: [{ type: "text", text: `已发送给 ${input.to}` }] };
	},
);

await server.connect(new StdioServerTransport());
