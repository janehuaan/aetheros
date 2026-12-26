import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";

/**
 * What an agent is doing *right now*, per conversation.
 *
 * The board only records what a member chose to post, so a lane could say "执行中" for ten minutes
 * with nothing to show. The pi runtime already streams tool calls and text deltas while a turn
 * runs; this module turns that stream into a small bounded ring per conversation, which the swarm
 * pane reads over RPC. Purely in-memory and best-effort: losing it on restart costs a redraw, never
 * work.
 */

export type ActivityKind = "wake" | "tool" | "text" | "error" | "done";

export type ActivityEvent = {
	at: number;
	kind: ActivityKind;
	/** Tool name for `tool`, otherwise the text of the event. */
	label: string;
	/** One-line argument digest for a tool call. */
	detail?: string;
	durationMs?: number;
	isError?: boolean;
	toolCallId?: string;
};

export type AgentActivity = {
	phase: "running" | "idle";
	startedAt?: number;
	updatedAt: number;
	currentTool?: { name: string; detail: string; at: number };
	/** Tail of the assistant text still being streamed. */
	streamText?: string;
	events: ActivityEvent[];
};

const MAX_EVENTS = 40;
const MAX_ACTIVITIES = 200;
const activities = new Map<string, AgentActivity>();

function entry(sessionId: string): AgentActivity {
	const existing = activities.get(sessionId);
	if (existing) {
		// Refresh recency so the cap evicts the least recently active session, not the oldest key.
		activities.delete(sessionId);
		activities.set(sessionId, existing);
		return existing;
	}
	if (activities.size >= MAX_ACTIVITIES) {
		const oldest = activities.keys().next().value;
		if (oldest !== undefined) activities.delete(oldest);
	}
	const created: AgentActivity = { phase: "idle", updatedAt: Date.now(), events: [] };
	activities.set(sessionId, created);
	return created;
}

function push(sessionId: string, event: ActivityEvent): void {
	const current = entry(sessionId);
	current.events.push(event);
	if (current.events.length > MAX_EVENTS) current.events.splice(0, current.events.length - MAX_EVENTS);
	current.updatedAt = event.at;
}

function clip(text: string, max = 160): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** A tool call has to fit one rail line: commands and paths yes, whole JSON blobs no. */
export function describeToolArgs(name: string, args: unknown): string {
	const record = (args ?? {}) as Record<string, unknown>;
	const text = (key: string) => (typeof record[key] === "string" ? (record[key] as string) : undefined);
	switch (name) {
		case "bash":
		case "shell":
			return clip(text("command") ?? "", 140);
		case "read_file":
		case "write_file":
		case "edit":
		case "read":
		case "write":
			return clip(text("file_path") ?? text("path") ?? "", 140);
		case "grep":
		case "search":
			return clip([text("pattern"), text("path")].filter(Boolean).join("  ·  "), 140);
		case "glob":
			return clip(text("pattern") ?? "", 140);
		default: {
			const compact = Object.entries(record)
				.filter(([, value]) => typeof value === "string" || typeof value === "number" || typeof value === "boolean")
				.slice(0, 3)
				.map(([key, value]) => `${key}=${String(value).slice(0, 40)}`)
				.join(" ");
			return clip(compact, 140);
		}
	}
}

function messageText(message: unknown): string {
	const content = (message as { content?: unknown } | null)?.content;
	if (typeof content === "string") return content.trim();
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const part of content) {
		if (part && typeof part === "object" && (part as { type?: string }).type === "text") {
			const text = (part as { text?: unknown }).text;
			if (typeof text === "string" && text.trim()) parts.push(text);
		}
	}
	return parts.join(" ").trim();
}

/**
 * Tail of the text still streaming.
 *
 * Called on every token delta, so it reads only the last content part: joining the whole message
 * each time turns a long answer into quadratic work.
 */
function streamingTail(message: unknown, max = 200): string {
	const content = (message as { content?: unknown } | null)?.content;
	if (typeof content === "string") return clip(content.slice(-max * 2), max);
	if (!Array.isArray(content) || content.length === 0) return "";
	const last = content[content.length - 1] as { type?: string; text?: unknown } | null;
	if (!last || last.type !== "text" || typeof last.text !== "string") return "";
	return clip(last.text.slice(-max * 2), max);
}

/** Feed one pi event into the ring. Unknown event types are ignored on purpose. */
export function recordActivity(sessionId: string, event: AgentSessionEvent): void {
	const at = Date.now();
	switch (event.type) {
		case "agent_start": {
			const current = entry(sessionId);
			current.phase = "running";
			current.startedAt = at;
			current.updatedAt = at;
			return;
		}
		case "tool_execution_start": {
			const detail = describeToolArgs(event.toolName, event.args);
			const current = entry(sessionId);
			current.currentTool = { name: event.toolName, detail, at };
			current.streamText = undefined;
			push(sessionId, { at, kind: "tool", label: event.toolName, detail, toolCallId: event.toolCallId });
			return;
		}
		case "tool_execution_end": {
			const current = entry(sessionId);
			for (let index = current.events.length - 1; index >= 0; index -= 1) {
				const candidate = current.events[index];
				if (candidate && candidate.toolCallId === event.toolCallId) {
					candidate.durationMs = event.durationMs;
					candidate.isError = event.isError;
					break;
				}
			}
			if (current.currentTool?.name === event.toolName) current.currentTool = undefined;
			current.updatedAt = at;
			return;
		}
		case "message_update": {
			const tail = streamingTail(event.message);
			if (!tail) return;
			const current = entry(sessionId);
			current.streamText = tail;
			current.updatedAt = at;
			return;
		}
		case "turn_end": {
			const text = messageText(event.message);
			const current = entry(sessionId);
			current.streamText = undefined;
			if (text) push(sessionId, { at, kind: "text", label: clip(text, 180) });
			return;
		}
		case "agent_end": {
			const current = entry(sessionId);
			current.phase = "idle";
			current.currentTool = undefined;
			current.streamText = undefined;
			current.updatedAt = at;
			return;
		}
		default:
			return;
	}
}

/** Announce what woke an agent; the turn itself is recorded by `recordActivity`. */
export function beginActivity(sessionId: string, label: string): void {
	const at = Date.now();
	const current = entry(sessionId);
	current.phase = "running";
	current.startedAt = at;
	current.updatedAt = at;
	push(sessionId, { at, kind: "wake", label: clip(label, 160) });
}

export function finishActivity(sessionId: string, outcome: "done" | "error", note?: string): void {
	const at = Date.now();
	const current = entry(sessionId);
	current.phase = "idle";
	current.currentTool = undefined;
	current.streamText = undefined;
	current.updatedAt = at;
	push(sessionId, {
		at,
		kind: outcome === "error" ? "error" : "done",
		label: note ? clip(note, 160) : outcome === "error" ? "本轮失败" : "本轮完成",
	});
}

export function readActivity(sessionId: string): AgentActivity | undefined {
	return activities.get(sessionId);
}

export function forgetActivity(sessionId: string): void {
	activities.delete(sessionId);
}
