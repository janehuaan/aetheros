import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { assertNodeWritesEnabled, databasePath } from "./paths.js";

export type ConversationTraceEvent = {
	id: string;
	sessionId: string;
	sequence: number;
	type: string;
	summary: string;
	details: Record<string, string | number | boolean>;
	createdAt: string;
};

const cleanName = (input: unknown): string | undefined => typeof input === "string"
	? input.replace(/[\r\n\t]/g, " ").slice(0, 120)
	: undefined;

/**
 * One connection for the daemon's lifetime.
 *
 * The previous implementation opened a fresh `DatabaseSync` for every lifecycle event, which cost
 * ~6 ms per event on the real database (open + three statements). A turn emits one of these per
 * assistant message and two per tool call, so the connection churn was measurable on the agent
 * loop. `synchronous = NORMAL` is safe with WAL and avoids an fsync per commit; the sequence high
 * water mark is kept in memory so the `MAX(sequence)` scan runs once per session, not per event.
 */
type TraceConnection = {
	path: string;
	db: DatabaseSync;
	sequences: Map<string, number>;
	writesSincePrune: number;
};

let traceConnection: TraceConnection | undefined;

function openTraceDatabase(path: string): TraceConnection {
	assertNodeWritesEnabled();
	const db = new DatabaseSync(path);
	db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;");
	return { path, db, sequences: new Map(), writesSincePrune: 0 };
}

function traceDb(): TraceConnection {
	const path = databasePath;
	if (traceConnection?.path === path) return traceConnection;
	closeConversationTraceDatabase();
	traceConnection = openTraceDatabase(path);
	return traceConnection;
}

/** Drop the cached connection (database recreated, daemon shutdown, or tests). */
export function closeConversationTraceDatabase(): void {
	const current = traceConnection;
	traceConnection = undefined;
	if (!current) return;
	try { current.db.close(); } catch { /* already closed */ }
}

function nextSequence(connection: TraceConnection, sessionId: string): number {
	const cached = connection.sequences.get(sessionId);
	if (cached !== undefined) {
		connection.sequences.set(sessionId, cached + 1);
		return cached;
	}
	const row = connection.db
		.prepare("SELECT COALESCE(MAX(sequence),0)+1 AS sequence FROM conversation_trace_events WHERE session_id=?")
		.get(sessionId) as { sequence?: number } | undefined;
	const next = Number(row?.sequence ?? 1);
	connection.sequences.set(sessionId, next + 1);
	return next;
}

/** Persist only explicitly selected lifecycle metadata; message/tool content is never stored. */
export function recordConversationTraceEvent(sessionId: string, event: unknown): void {
	if (!/^[A-Za-z0-9._:-]{1,200}$/.test(sessionId)) return;
	const value = event && typeof event === "object" ? event as Record<string, unknown> : {};
	const type = typeof value.type === "string" ? value.type : "";
	const details: ConversationTraceEvent["details"] = {};
	let summary: string | undefined;
	if (type === "agent_start") summary = "Agent 已启动";
	else if (type === "agent_end") summary = "Agent 本轮结束";
	else if (type === "agent_settled") {
		const status = value.status === "succeeded" || value.status === "failed" || value.status === "cancelled" ? value.status : undefined;
		if (status) details.status = status;
		summary = status === "failed" ? "Agent 执行失败" : status === "cancelled" ? "Agent 已取消" : "Agent 已完成";
	} else if (type === "turn_start") summary = "开始新一轮推理";
	else if (type === "turn_end") summary = "本轮推理完成";
	else if (type === "message_end") {
		const role = cleanName((value.message as Record<string, unknown> | undefined)?.role);
		if (role !== "assistant") return;
		details.role = role;
		summary = "模型消息完成";
	} else if (type === "tool_execution_start" || type === "tool_execution_end") {
		const toolName = cleanName(value.toolName);
		if (toolName) details.toolName = toolName;
		if (type === "tool_execution_end") {
			if (typeof value.isError === "boolean") details.isError = value.isError;
			if (typeof value.durationMs === "number" && Number.isFinite(value.durationMs)) details.durationMs = Math.max(0, Math.trunc(value.durationMs));
		}
		summary = `${toolName ? `工具 ${toolName}` : "工具"}${type === "tool_execution_start" ? "开始执行" : value.isError === true ? "执行失败" : "执行完成"}`;
		if (typeof details.durationMs === "number") summary += `（${details.durationMs} ms）`;
	} else if (type === "auto_retry_start" || type === "auto_retry_end") {
		if (typeof value.attempt === "number" && Number.isFinite(value.attempt)) details.attempt = Math.max(0, Math.trunc(value.attempt));
		if (typeof value.maxAttempts === "number" && Number.isFinite(value.maxAttempts)) details.maxAttempts = Math.max(0, Math.trunc(value.maxAttempts));
		summary = type === "auto_retry_start" ? `模型请求重试（${details.attempt ?? "?"}/${details.maxAttempts ?? "?"}）` : (value.success === true ? "模型请求重试成功" : "模型请求重试结束");
	} else if (type === "compaction_start") summary = "开始压缩上下文";
	else if (type === "compaction_end") summary = value.aborted === true ? "上下文压缩中止" : "上下文压缩完成";
	if (!summary) return;

	assertNodeWritesEnabled();
	const connection = traceDb();
	const sequence = nextSequence(connection, sessionId);
	connection.db.prepare("INSERT INTO conversation_trace_events(id,session_id,sequence,event_type,summary,details_json,created_at) VALUES(?,?,?,?,?,?,?)")
		.run(`cte-${randomUUID()}`, sessionId, sequence, type, summary, JSON.stringify(details), new Date().toISOString());
	connection.writesSincePrune += 1;
	// Prune in batches: the old per-event DELETE with a correlated subquery doubled the write cost.
	if (connection.writesSincePrune % 200 === 0) {
		connection.db.prepare(`DELETE FROM conversation_trace_events WHERE session_id=? AND sequence <= (
			SELECT sequence FROM conversation_trace_events WHERE session_id=? ORDER BY sequence DESC LIMIT 1 OFFSET 1999
		)`).run(sessionId, sessionId);
	}
}
