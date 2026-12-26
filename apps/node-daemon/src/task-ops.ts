import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getDaemonEpoch } from "./database.js";
import { RunSchema, RunStatusSchema, TaskInputSchema, TaskSchema } from "./contracts.js";
import { assertNodeWritesEnabled, dataDir, databasePath } from "./paths.js";
import { nextTaskRun } from "./task-schedule.js";
import { createSqliteUnitOfWork, withNodeUnitOfWork } from "./persistence.js";

type TaskInput = {
	title?: string;
	prompt?: string;
	cwd?: string;
	model?: string;
	schedule?: unknown;
	steps?: unknown;
	goalId?: string | null;
};

export type FinishTaskRunInput = {
	status: "succeeded" | "failed" | "cancelled" | "interrupted";
	result?: string | null;
	error?: string | null;
	exitCode?: number | null;
	limitReason?: string | null;
};

export function getTaskRunResourceBudget(runId: string, now = Date.now()): { totalTokensUsed: number; totalToolCallsUsed: number; maxTotalTokens: number; maxToolCalls: number; maxDurationMs: number; maxMemoryMb: number; peakRssBytes: number; maxCpuSeconds: number; totalCpuMillisUsed: number; elapsedMs: number } {
	const db = openDatabase(true);
	try {
		const row = db.prepare("SELECT total_tokens_used AS totalTokensUsed,total_tool_calls_used AS totalToolCallsUsed,max_total_tokens AS maxTotalTokens,max_tool_calls AS maxToolCalls,max_duration_ms AS maxDurationMs,max_memory_mb AS maxMemoryMb,peak_rss_bytes AS peakRssBytes,max_cpu_seconds AS maxCpuSeconds,total_cpu_millis_used AS totalCpuMillisUsed,started_at AS startedAt FROM task_runs WHERE id=?")
			.get(runId) as { totalTokensUsed: number; totalToolCallsUsed: number; maxTotalTokens: number; maxToolCalls: number; maxDurationMs: number; maxMemoryMb: number; peakRssBytes: number; maxCpuSeconds: number; totalCpuMillisUsed: number; startedAt: string | null } | undefined;
		if (!row) throw new Error(`Task Run not found: ${runId}`);
		const startedAt = row.startedAt ? Date.parse(row.startedAt) : now;
		return { totalTokensUsed: Number(row.totalTokensUsed), totalToolCallsUsed: Number(row.totalToolCallsUsed), maxTotalTokens: Number(row.maxTotalTokens), maxToolCalls: Number(row.maxToolCalls), maxDurationMs: Number(row.maxDurationMs), maxMemoryMb: Number(row.maxMemoryMb), peakRssBytes: Number(row.peakRssBytes), maxCpuSeconds: Number(row.maxCpuSeconds), totalCpuMillisUsed: Number(row.totalCpuMillisUsed), elapsedMs: Math.max(0, now - (Number.isFinite(startedAt) ? startedAt : now)) };
	} finally { db.close(); }
}

/** Persist the high-water mark of an isolated worker tree without retaining every sample. */
export function recordTaskRunMemorySample(runId: string, rssBytes: number): void {
	assertNodeWritesEnabled();
	const rss = Number.isFinite(rssBytes) ? Math.max(0, Math.trunc(rssBytes)) : 0;
	const db = openDatabase(false);
	try { db.prepare("UPDATE task_runs SET peak_rss_bytes=MAX(peak_rss_bytes,?),revision=revision+1 WHERE id=? AND status='running'").run(rss, runId); }
	finally { db.close(); }
}

/** Add positive worker-tree CPU counter deltas to a durable Task Run. */
export function recordTaskRunCpuMillis(runId: string, cpuMillis: number): void {
	assertNodeWritesEnabled();
	const delta = Number.isFinite(cpuMillis) ? Math.max(0, Math.trunc(cpuMillis)) : 0;
	if (!delta) return;
	const db = openDatabase(false);
	try { db.prepare("UPDATE task_runs SET total_cpu_millis_used=total_cpu_millis_used+?,revision=revision+1 WHERE id=? AND status='running'").run(delta, runId); }
	finally { db.close(); }
}

/** Add one completed or interrupted Pi turn's measured usage to its durable Task Run. */
export function recordTaskRunUsage(runId: string, usage: { totalTokens: number; toolCalls: number }): void {
	assertNodeWritesEnabled();
	const tokens = Number.isFinite(usage.totalTokens) ? Math.max(0, Math.trunc(usage.totalTokens)) : 0;
	const toolCalls = Number.isFinite(usage.toolCalls) ? Math.max(0, Math.trunc(usage.toolCalls)) : 0;
	const db = openDatabase(false);
	try { db.prepare("UPDATE task_runs SET total_tokens_used=total_tokens_used+?,total_tool_calls_used=total_tool_calls_used+?,usage_recorded=1,revision=revision+1 WHERE id=? AND status='running'").run(tokens, toolCalls, runId); }
	finally { db.close(); }
}

export type TaskRunTraceEvent = {
	id: string;
	runId: string;
	stepRunId?: string | null;
	sequence: number;
	type: string;
	summary: string;
	details: Record<string, string | number | boolean>;
	createdAt: string;
};

/** Persist only lifecycle metadata from official Pi events; never retain prompts, arguments, or results. */
export function recordTaskRunTraceEvent(runId: string, stepRunId: string, event: unknown): void {
	assertNodeWritesEnabled();
	const value = event && typeof event === "object" ? event as Record<string, unknown> : {};
	const type = typeof value.type === "string" ? value.type : "";
	const details: TaskRunTraceEvent["details"] = {};
	const cleanName = (input: unknown): string | undefined => typeof input === "string" ? input.replace(/[\r\n\t]/g, " ").slice(0, 120) : undefined;
	let summary: string | undefined;
	if (type === "task_run_started") summary = "任务运行已启动";
	else if (type === "task_run_succeeded") summary = "任务运行已完成";
	else if (type === "task_run_failed") summary = "任务运行失败";
	else if (type === "task_run_cancelled") summary = "任务运行已取消";
	else if (type === "agent_start") summary = "Agent 已启动";
	else if (type === "agent_end") summary = "Agent 本轮结束";
	else if (type === "agent_settled") summary = value.aborted === true ? "Agent 已中止" : "Agent 已完成";
	else if (type === "turn_start") summary = "开始新一轮推理";
	else if (type === "turn_end") summary = "本轮推理完成";
	else if (type === "message_start" || type === "message_end") {
		const role = cleanName((value.message as Record<string, unknown> | undefined)?.role);
		if (role) details.role = role;
		summary = `${role === "assistant" ? "模型消息" : role === "toolResult" ? "工具结果" : role === "user" ? "用户消息" : "消息"}${type === "message_start" ? "开始" : "完成"}`;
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
	else return;

	const db = openDatabase(false);
	try {
		const sequence = Number((db.prepare("SELECT COALESCE(MAX(sequence),0)+1 AS sequence FROM task_run_events WHERE run_id=?").get(runId) as { sequence: number }).sequence);
		const createdAt = new Date().toISOString();
		db.prepare(`INSERT INTO task_run_events(id,run_id,step_run_id,sequence,event_type,summary,details_json,created_at)
			SELECT ?,?,?,?, ?,?,?,? WHERE EXISTS (SELECT 1 FROM task_runs WHERE id=?)`)
			.run(`tre-${randomUUID()}`, runId, stepRunId || null, sequence, type, summary, JSON.stringify(details), createdAt, runId);
		db.prepare(`DELETE FROM task_run_events WHERE run_id=? AND sequence <= (
			SELECT sequence FROM task_run_events WHERE run_id=? ORDER BY sequence DESC LIMIT 1 OFFSET 1999
		)`).run(runId, runId);
	} finally { db.close(); }
}

export function listTaskRunTraceEvents(runId: string): { events: TaskRunTraceEvent[] } {
	if (!/^[A-Za-z0-9._-]{1,128}$/.test(runId)) throw new Error("Invalid runId");
	const db = openDatabase(true);
	try {
		const events = db.prepare(`SELECT id,run_id AS runId,step_run_id AS stepRunId,sequence,event_type AS type,
			summary,details_json AS detailsJson,created_at AS createdAt FROM task_run_events
			WHERE run_id=? ORDER BY sequence DESC LIMIT 1000`).all(runId) as Array<Record<string, unknown>>;
		return { events: events.reverse().map((row) => ({
			id: String(row.id), runId: String(row.runId), stepRunId: row.stepRunId == null ? null : String(row.stepRunId),
			sequence: Number(row.sequence), type: String(row.type), summary: String(row.summary),
			details: JSON.parse(String(row.detailsJson)) as TaskRunTraceEvent["details"], createdAt: String(row.createdAt),
		})) };
	} finally { db.close(); }
}

export function ticketRuntimeTaskId(ticketId: string): string { return `ticket-${ticketId}`; }

function assertTaskReviewsResolved(db: DatabaseSync, taskId: string): void {
	const review = db.prepare(`SELECT s.id,s.step_id AS stepId FROM task_step_runs s
		JOIN task_runs r ON r.id=s.run_id WHERE r.task_id=? AND s.status='needs_review'
		ORDER BY s.started_at LIMIT 1`).get(taskId) as { id: string; stepId: string } | undefined;
	if (review) throw new Error(`Task is blocked by unresolved side-effect review for step '${review.stepId}' (${review.id})`);
}

/** Insert the durable Task + queued Run rows in the caller's Ticket admission transaction. */
export function insertTicketTaskRuntime(db: DatabaseSync, input: { ticketId: string; title: string; prompt: string; cwd: string; createdAt: string; epoch: number }): { taskId: string; runId: string } {
	assertNodeWritesEnabled();
	const taskId = ticketRuntimeTaskId(input.ticketId);
	const existing = db.prepare("SELECT id FROM tasks WHERE id=?").get(taskId) as { id: string } | undefined;
	if (existing) {
		const run = db.prepare("SELECT id FROM task_runs WHERE task_id=? AND status IN ('queued','running') ORDER BY created_at LIMIT 1").get(taskId) as { id: string } | undefined;
		if (!run) throw new Error(`Task Runtime linkage is missing an active run for Ticket ${input.ticketId}`);
		return { taskId, runId: run.id };
	}
	const runId = `run-${randomUUID()}`;
	db.prepare(`INSERT INTO tasks(id,title,prompt,cwd,schedule,status,next_run_at,created_at,updated_at,model,steps,revision,epoch)
		VALUES(?,?,?,?,?,'active',NULL,?,?,NULL,?,1,?)`).run(
		taskId, input.title, input.prompt, input.cwd, JSON.stringify({ kind: "ticket" }), input.createdAt, input.createdAt,
		JSON.stringify([{ id: "superagent-worker", title: "SuperAgent worker", prompt: input.prompt }]), input.epoch,
	);
	db.prepare(`INSERT INTO task_runs(id,task_id,status,trigger,created_at,started_at,finished_at,exit_code,result,error,attempt,revision,epoch)
		VALUES(?,?,'queued','superagent',?,NULL,NULL,NULL,NULL,NULL,1,1,?)`).run(runId, taskId, input.createdAt, input.epoch);
	return { taskId, runId };
}

/** Repair Ticket rows admitted before the Task Runtime linkage was installed. */
export function ensureTicketTaskRuntime(input: { ticketId: string; title: string; prompt: string; cwd: string; createdAt: string }): void {
	assertNodeWritesEnabled();
	const db = openDatabase(false);
	try {
		db.exec("BEGIN IMMEDIATE");
		try {
			if (!db.prepare("SELECT 1 FROM work_tickets WHERE id=?").get(input.ticketId)) { db.exec("COMMIT"); return; }
			const taskId = ticketRuntimeTaskId(input.ticketId);
			const exists = db.prepare("SELECT id FROM tasks WHERE id=?").get(taskId);
			const runtime = !exists
				? insertTicketTaskRuntime(db, { ...input, epoch: getDaemonEpoch() })
				: enqueueTicketTaskRuntimeRun(db, { ticketId: input.ticketId, createdAt: input.createdAt, epoch: getDaemonEpoch() });
			db.prepare(`UPDATE work_assignments SET task_id=?,task_run_id=? WHERE id=(
				SELECT id FROM work_assignments WHERE ticket_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1)`)
				.run(runtime.taskId, runtime.runId, input.ticketId);
			db.exec("COMMIT");
		}
		catch (error) { db.exec("ROLLBACK"); throw error; }
	} finally { db.close(); }
}

/** Reopen a completed Ticket Task and enqueue a new Task Run for a follow-up assignment. */
export function enqueueTicketTaskRuntimeRun(db: DatabaseSync, input: { ticketId: string; createdAt: string; epoch: number }): { taskId: string; runId: string } {
	assertNodeWritesEnabled();
	const taskId = ticketRuntimeTaskId(input.ticketId);
	assertTaskReviewsResolved(db, taskId);
	const task = db.prepare("SELECT id,prompt,status FROM tasks WHERE id=?").get(taskId) as { id: string; prompt: string; status: string } | undefined;
	if (!task) throw new Error(`Task Runtime record is missing for Ticket ${input.ticketId}`);
	const active = db.prepare("SELECT id,status,epoch FROM task_runs WHERE task_id=? AND status IN ('queued','running') ORDER BY created_at LIMIT 1").get(taskId) as { id: string; status: string; epoch: number } | undefined;
	if (active) {
		if (active.status === "queued" && Number(active.epoch) !== input.epoch) {
			const adopted = db.prepare("UPDATE task_runs SET epoch=?,revision=revision+1 WHERE id=? AND status='queued' AND epoch=?").run(input.epoch, active.id, active.epoch);
			if (Number(adopted.changes) !== 1) throw new Error(`Queued Task Run changed during recovery: ${active.id}`);
		}
		return { taskId, runId: active.id };
	}
	if (task.status === "completed") db.prepare("UPDATE tasks SET status='active',revision=revision+1,updated_at=? WHERE id=? AND status='completed'").run(input.createdAt, taskId);
	const runId = `run-${randomUUID()}`;
	db.prepare(`INSERT INTO task_runs(id,task_id,status,trigger,created_at,started_at,finished_at,exit_code,result,error,attempt,revision,epoch)
		VALUES(?,?,'queued','superagent',?,NULL,NULL,NULL,NULL,NULL,1,1,?)`).run(runId, taskId, input.createdAt, input.epoch);
	return { taskId, runId };
}

export function finishTicketTaskRuntime(input: { taskId: string; runId: string; outcome: FinishTaskRunInput }): void {
	assertNodeWritesEnabled();
	withNodeUnitOfWork((unit) => {
		unit.taskRuns.finish({
			id: input.runId, status: input.outcome.status, result: input.outcome.result,
			error: input.outcome.error, exitCode: input.outcome.exitCode,
		});
	});
}

function openDatabase(readOnly: boolean): DatabaseSync {
	if (!existsSync(databasePath)) throw new Error(`Aether database not found: ${databasePath}`);
	const db = new DatabaseSync(databasePath, { readOnly });
	db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
	if (readOnly) db.exec("PRAGMA query_only = ON;");
	return db;
}

function jsonValue(value: unknown): unknown {
	if (typeof value !== "string") return value ?? null;
	try { return JSON.parse(value) as unknown; } catch { return null; }
}

function taskFromRow(row: Record<string, unknown>): Record<string, unknown> {
	return TaskSchema.parse({
		...row, schedule: jsonValue(row.schedule), steps: jsonValue(row.steps),
		revision: Number(row.revision), epoch: Number(row.epoch),
	});
}

export function listTasks(): { tasks: Record<string, unknown>[]; runs: Record<string, unknown>[] } {
	const db = openDatabase(true);
	try {
		const tasks = (db.prepare(`SELECT t.id, t.title, t.prompt, t.cwd, t.schedule, t.status,
			t.next_run_at AS nextRunAt, t.created_at AS createdAt, t.updated_at AS updatedAt, t.model, t.steps,t.goal_id AS goalId,g.title AS goalTitle,t.revision,t.epoch
			FROM tasks t LEFT JOIN personal_goals g ON g.id=t.goal_id ORDER BY t.created_at DESC`).all() as Record<string, unknown>[]).map(taskFromRow);
		const runs = db.prepare(`SELECT id, task_id AS taskId, status, trigger, created_at AS createdAt,
			started_at AS startedAt, finished_at AS finishedAt, exit_code AS exitCode, result, error, attempt,revision,epoch,
			resume_from_run_id AS resumeFromRunId,total_tokens_used AS totalTokensUsed,total_tool_calls_used AS totalToolCallsUsed,
			max_total_tokens AS maxTotalTokens,max_tool_calls AS maxToolCalls,max_duration_ms AS maxDurationMs,limit_reason AS limitReason,
			usage_recorded AS usageRecorded,max_memory_mb AS maxMemoryMb,peak_rss_bytes AS peakRssBytes,
			max_cpu_seconds AS maxCpuSeconds,total_cpu_millis_used AS totalCpuMillisUsed
			FROM task_runs ORDER BY created_at DESC`).all() as Record<string, unknown>[];
		for (const run of runs) {
			for (const key of ["revision", "epoch", "totalTokensUsed", "totalToolCallsUsed", "maxTotalTokens", "maxToolCalls", "maxDurationMs", "maxMemoryMb", "peakRssBytes", "maxCpuSeconds", "totalCpuMillisUsed"]) run[key] = Number(run[key]);
			run.usageRecorded = Boolean(run.usageRecorded);
			// Pi executes task runs inside the single Node daemon process. Expose its PID
			// while the run is live; completed history must not imply a live process.
			if (run.status === "running") run.pid = process.pid;
			RunSchema.parse(run);
		}
		return { tasks, runs };
	} finally { db.close(); }
}

export function createTask(input: TaskInput): Record<string, unknown> {
	assertNodeWritesEnabled();
	if (!input || typeof input !== "object") throw new Error("Missing task input");
	input = TaskInputSchema.parse(input);
	const title = typeof input.title === "string" && input.title.trim() ? input.title.trim() : "Untitled Task";
	const prompt = typeof input.prompt === "string" ? input.prompt : "";
	const schedule = input.schedule ?? { kind: "once", runAt: "" };
	if (schedule === null || typeof schedule !== "object" || Array.isArray(schedule)) throw new Error("Invalid task schedule");
	const scheduleObject = schedule as Record<string, unknown>;
	const nextRunAt = nextTaskRun(schedule);
	if (scheduleObject.kind === "once" && !nextRunAt) throw new Error("One-time tasks require a future runAt timestamp");
	if (scheduleObject.kind === "cron" && !nextRunAt) throw new Error("Invalid cron expression; use five fields: minute hour day month weekday");
	const id = `task-${randomUUID()}`;
	const now = new Date().toISOString();
	const db = openDatabase(false);
	try {
		if (input.goalId) {
			const goal = db.prepare("SELECT id FROM personal_goals WHERE id=?").get(input.goalId);
			if (!goal) throw new Error(`Personal goal not found: ${input.goalId}`);
		}
		db.prepare(`INSERT INTO tasks (id,title,prompt,cwd,schedule,status,next_run_at,created_at,updated_at,model,steps,goal_id,revision,epoch)
			VALUES (?,?,?,?,?,'active',?,?,?,?,?,?,1,?)`).run(
			id, title, prompt, input.cwd ?? null, JSON.stringify(schedule), nextRunAt, now, now,
			input.model ?? null, input.steps === undefined ? null : JSON.stringify(input.steps), input.goalId ?? null, getDaemonEpoch(),
		);
	} finally { db.close(); }
	return { ...TaskSchema.parse({ id, title, prompt, cwd: input.cwd ?? null, schedule, status: "active", nextRunAt, createdAt: now, updatedAt: now, model: input.model ?? null, steps: input.steps ?? null, goalId: input.goalId ?? null, revision: 1, epoch: getDaemonEpoch() }), taskId: id };
}

export function setTaskPaused(taskId: string, paused: boolean): Record<string, unknown> | null {
	assertNodeWritesEnabled();
	if (!taskId) throw new Error("Missing taskId");
	const db = openDatabase(false);
	try {
		db.prepare("UPDATE tasks SET status = ?, revision=revision+1, updated_at = ? WHERE id = ?").run(paused ? "paused" : "active", new Date().toISOString(), taskId);
		const row = db.prepare(`SELECT t.id,t.title,t.prompt,t.cwd,t.schedule,t.status,t.next_run_at AS nextRunAt,
			t.created_at AS createdAt,t.updated_at AS updatedAt,t.model,t.steps,t.goal_id AS goalId,g.title AS goalTitle,t.revision,t.epoch FROM tasks t LEFT JOIN personal_goals g ON g.id=t.goal_id WHERE t.id = ?`).get(taskId) as Record<string, unknown> | undefined;
		return row ? taskFromRow(row) : null;
	} finally { db.close(); }
}

export function getTask(taskId: string): Record<string, unknown> | null {
	const db = openDatabase(true);
	try {
		const row = db.prepare(`SELECT t.id,t.title,t.prompt,t.cwd,t.schedule,t.status,t.next_run_at AS nextRunAt,
			t.created_at AS createdAt,t.updated_at AS updatedAt,t.model,t.steps,t.goal_id AS goalId,g.title AS goalTitle,t.revision,t.epoch FROM tasks t LEFT JOIN personal_goals g ON g.id=t.goal_id WHERE t.id = ?`).get(taskId) as Record<string, unknown> | undefined;
		return row ? taskFromRow(row) : null;
	} finally { db.close(); }
}

export function listDueTasks(now = new Date()): Record<string, unknown>[] {
	const db = openDatabase(true);
	try {
		return (db.prepare(`SELECT t.id,t.title,t.prompt,t.cwd,t.schedule,t.status,t.next_run_at AS nextRunAt,
			t.created_at AS createdAt,t.updated_at AS updatedAt,t.model,t.steps,t.goal_id AS goalId,g.title AS goalTitle,t.revision,t.epoch FROM tasks t LEFT JOIN personal_goals g ON g.id=t.goal_id
			WHERE t.status = 'active' AND t.next_run_at IS NOT NULL AND t.next_run_at <= ? ORDER BY t.next_run_at ASC`).all(now.toISOString()) as Record<string, unknown>[]).map(taskFromRow);
	} finally { db.close(); }
}

export function recoverInterruptedTaskRuns(now = new Date()): number {
	assertNodeWritesEnabled();
	const db = openDatabase(false);
	try {
		db.exec("BEGIN IMMEDIATE");
		try {
			const rows = db.prepare("SELECT id,task_id AS taskId,trigger FROM task_runs WHERE status='running'").all() as Array<{ id: string; taskId: string; trigger: string }>;
			const nowText = now.toISOString();
			for (const run of rows) {
				db.prepare(`UPDATE task_runs SET status='interrupted',revision=revision+1,error='Node daemon exited while task was running',exit_code=-2,finished_at=? WHERE id=? AND status='running'`).run(nowText, run.id);
				// Older workers issued mandates without the Task Step identity. Their isolated
				// worktree and issuance time still identify actions belonging to this run.
				const workerRow = run.trigger === "superagent"
					? db.prepare("SELECT snapshot_json AS snapshot FROM superagent_worker_runs WHERE task_id=?").get(run.taskId.slice("ticket-".length)) as { snapshot: string } | undefined
					: undefined;
				const legacyWorker = jsonValue(workerRow?.snapshot) as { worktreePath?: unknown; sessionId?: unknown } | null;
				let legacyWorkspaceRoot = typeof legacyWorker?.worktreePath === "string" ? legacyWorker.worktreePath : null;
				const legacySessionId = typeof legacyWorker?.sessionId === "string" ? legacyWorker.sessionId : null;
				if (legacyWorkspaceRoot) {
					try { legacyWorkspaceRoot = realpathSync(legacyWorkspaceRoot); }
					catch { /* a removed worktree can still match the persisted authorization path */ }
				}
				const activeSteps = db.prepare("SELECT id,started_at AS startedAt FROM task_step_runs WHERE run_id=? AND status='running'").all(run.id) as Array<{ id: string; startedAt: string | null }>;
				for (const step of activeSteps) {
					const evidence = Number((db.prepare(`SELECT COUNT(*) AS count FROM action_authorizations aa
						JOIN execution_mandates m ON m.id=aa.mandate_id
						WHERE aa.capability IN ('workspace.write','shell.execute','extension.invoke','mcp.invoke') AND aa.state != 'denied'
						AND (aa.capability!='mcp.invoke' OR aa.state IN ('approved','succeeded','failed') OR EXISTS (
							SELECT 1 FROM security_audit audit WHERE audit.resource_id=aa.id AND audit.event_type='action.approved'))
						AND (m.session_id=? OR (m.workspace_root=? AND m.issued_at>=?
							AND ((m.session_id IS NULL AND m.source='managed_execution')
								OR (m.session_id=? AND m.source='autopilot_verification'))))`)
						.get(step.id, legacyWorkspaceRoot, step.startedAt, legacySessionId) as { count: number }).count);
					const status = evidence > 0 ? "needs_review" : "interrupted";
					const error = evidence > 0
						? `Daemon stopped during this step after ${evidence} workspace, shell, extension, or MCP authorization record(s). Inspect the workspace and Action Ledger before retrying.`
						: "Daemon stopped during this step; the Action Ledger shows no workspace write, shell action, extension invocation, or approved MCP action. The step can be reviewed before retrying.";
					db.prepare("UPDATE task_step_runs SET status=?,exit_code=-2,error=?,finished_at=? WHERE id=? AND status='running'").run(status, error, nowText, step.id);
				}
				if (run.trigger === "scheduled") {
					db.prepare("UPDATE tasks SET status='paused',revision=revision+1,updated_at=? WHERE id=? AND status='active'").run(nowText, run.taskId);
				} else if (run.trigger === "superagent") {
					db.prepare("UPDATE tasks SET status='completed',next_run_at=NULL,revision=revision+1,updated_at=? WHERE id=? AND status='active'").run(nowText, run.taskId);
				}
			}
			db.exec("COMMIT");
			return rows.length;
		} catch (error) { db.exec("ROLLBACK"); throw error; }
	} finally { db.close(); }
}

/** Advance a due task slot once it has been claimed by the daemon scheduler. */
export function advanceTaskSchedule(taskId: string, from = new Date()): string | null {
	assertNodeWritesEnabled();
	const db = openDatabase(false);
	try {
		const row = db.prepare("SELECT schedule FROM tasks WHERE id = ?").get(taskId) as { schedule?: string } | undefined;
		if (!row) return null;
		const schedule = jsonValue(row.schedule) as Record<string, unknown> | null;
		if (schedule?.kind === "once") {
			db.prepare("UPDATE tasks SET status = 'completed', next_run_at = NULL, revision=revision+1, updated_at = ? WHERE id = ? AND status = 'active'").run(from.toISOString(), taskId);
			return null;
		}
		const next = nextTaskRun(schedule, from);
		db.prepare("UPDATE tasks SET next_run_at = ?, revision=revision+1, updated_at = ? WHERE id = ? AND status = 'active'").run(next, from.toISOString(), taskId);
		return next;
	} finally { db.close(); }
}

/** Atomically persists a Pi manual run; an already running task is coalesced. */
/**
 * Runs left `queued` when the daemon stopped before claiming them (crash between admission and
 * dispatch). Without this they sat in the queue forever: `claimTaskRun` reported them as existing
 * rather than new, and the scheduler only started workers for new runs.
 */
export function listQueuedTaskRuns(): Array<{ taskId: string; runId: string; trigger: string }> {
	const db = openDatabase(true);
	try {
		return (db.prepare("SELECT task_id AS taskId,id AS runId,trigger FROM task_runs WHERE status='queued' ORDER BY created_at ASC").all() as Array<{ taskId: string; runId: string; trigger: string }>);
	} finally { db.close(); }
}

export function claimTaskRun(taskId: string, trigger = "manual"): { run: Record<string, unknown>; isNew: boolean; claimedFromQueue: boolean } {
	assertNodeWritesEnabled();
	if (!taskId) throw new Error("Missing taskId");
	if (trigger !== "manual" && trigger !== "scheduled" && trigger !== "superagent") throw new Error("Invalid task run trigger");
	const db = openDatabase(false);
	try {
		db.exec("BEGIN IMMEDIATE");
		try {
			const task = db.prepare("SELECT status FROM tasks WHERE id = ?").get(taskId) as { status: string } | undefined;
			if (!task) throw new Error(`Task not found: ${taskId}`);
			if (task.status !== "active") throw new Error("Task is paused");
			assertTaskReviewsResolved(db, taskId);
			const existing = db.prepare(`SELECT id,task_id AS taskId,status,trigger,created_at AS createdAt,
				started_at AS startedAt,finished_at AS finishedAt,exit_code AS exitCode,result,error,attempt,revision,epoch,
				resume_from_run_id AS resumeFromRunId
				FROM task_runs WHERE task_id = ? AND status IN ('queued','running') ORDER BY created_at ASC LIMIT 1`).get(taskId) as ({ id: string; status: string } & Record<string, unknown>) | undefined;
			const now = new Date().toISOString();
			if (existing?.status === "queued") {
				const claimed = db.prepare("UPDATE task_runs SET status='running',started_at=?,revision=revision+1 WHERE id=? AND status='queued' AND epoch=?")
					.run(now, existing.id, getDaemonEpoch());
				if (Number(claimed.changes) !== 1) throw new Error(`Task Run was claimed by another worker: ${String(existing.id)}`);
				const run = db.prepare(`SELECT id,task_id AS taskId,status,trigger,created_at AS createdAt,started_at AS startedAt,
					finished_at AS finishedAt,exit_code AS exitCode,result,error,attempt,revision,epoch,
					resume_from_run_id AS resumeFromRunId FROM task_runs WHERE id=?`).get(existing.id) as Record<string, unknown>;
				db.exec("COMMIT"); return { run, isNew: true, claimedFromQueue: true };
			}
			if (existing) { db.exec("COMMIT"); return { run: existing, isNew: false, claimedFromQueue: false }; }
			const id = `run-${randomUUID()}`;
			db.prepare(`INSERT INTO task_runs (id,task_id,status,trigger,created_at,started_at,finished_at,exit_code,result,error,attempt,revision,epoch)
				VALUES (?, ?, 'running', ?, ?, ?, NULL, NULL, NULL, NULL, 1, 1, ?)`).run(id, taskId, trigger, now, now, getDaemonEpoch());
			const run = db.prepare(`SELECT id,task_id AS taskId,status,trigger,created_at AS createdAt,
				started_at AS startedAt,finished_at AS finishedAt,exit_code AS exitCode,result,error,attempt,revision,epoch,
				resume_from_run_id AS resumeFromRunId
				FROM task_runs WHERE id = ?`).get(id) as Record<string, unknown>;
			db.exec("COMMIT");
			return { run, isNew: true, claimedFromQueue: true };
		} catch (error) {
			db.exec("ROLLBACK");
			throw error;
		}
	} finally { db.close(); }
}

export function createTaskRun(taskId: string, trigger = "manual"): Record<string, unknown> {
	return claimTaskRun(taskId, trigger).run;
}

/** Start an idempotent continuation from the latest persisted step checkpoint. */
export function claimTaskResume(runId: string, prepareTicketResume?: (db: DatabaseSync, task: Record<string, unknown>, run: Record<string, unknown>) => void): { task: Record<string, unknown>; run: Record<string, unknown>; isNew: boolean } {
	assertNodeWritesEnabled();
	if (!runId) throw new Error("Missing interrupted runId");
	const db = openDatabase(false);
	try {
		db.exec("BEGIN IMMEDIATE");
		try {
			const source = db.prepare("SELECT id,task_id AS taskId,status,attempt FROM task_runs WHERE id=?").get(runId) as
				| { id: string; taskId: string; status: string; attempt: number | null }
				| undefined;
			if (!source) throw new Error(`Task run not found: ${runId}`);
			if (source.status !== "interrupted") throw new Error("Only an interrupted task run can be resumed");
			const taskRow = db.prepare(`SELECT t.id,t.title,t.prompt,t.cwd,t.schedule,t.status,t.next_run_at AS nextRunAt,
				t.created_at AS createdAt,t.updated_at AS updatedAt,t.model,t.steps,t.goal_id AS goalId,g.title AS goalTitle,t.revision,t.epoch FROM tasks t LEFT JOIN personal_goals g ON g.id=t.goal_id WHERE t.id=?`).get(source.taskId) as Record<string, unknown> | undefined;
			if (!taskRow) throw new Error(`Task not found: ${source.taskId}`);
			const task = taskFromRow(taskRow);
			const isTicket = (task.schedule as { kind?: string })?.kind === "ticket";
			if (taskRow.status === "completed" && !isTicket) throw new Error("A completed task cannot be resumed");
			assertTaskReviewsResolved(db, source.taskId);
			if (isTicket && !prepareTicketResume) throw new Error("Ticket recovery requires its Worker admission transaction");
			const priorContinuation = db.prepare("SELECT id,status FROM task_runs WHERE resume_from_run_id=? ORDER BY created_at DESC LIMIT 1").get(runId) as { id: string; status: string } | undefined;
			if (priorContinuation?.status === "queued" || priorContinuation?.status === "running") {
				const activeRun = db.prepare(`SELECT id,task_id AS taskId,status,trigger,created_at AS createdAt,started_at AS startedAt,
					finished_at AS finishedAt,exit_code AS exitCode,result,error,attempt,revision,epoch,
					resume_from_run_id AS resumeFromRunId FROM task_runs WHERE id=?`).get(priorContinuation.id) as Record<string, unknown>;
				db.exec("COMMIT");
				return { task: taskFromRow(taskRow), run: activeRun, isNew: false };
			}
			if (priorContinuation) throw new Error(`Run ${runId} already has a continuation; resume the latest interrupted run instead`);
			const active = db.prepare("SELECT id FROM task_runs WHERE task_id=? AND status IN ('queued','running') LIMIT 1").get(source.taskId) as { id: string } | undefined;
			if (active) throw new Error(`Task already has an active run: ${active.id}`);
			const now = new Date().toISOString();
			if (taskRow.status !== "active") {
				db.prepare("UPDATE tasks SET status='active',revision=revision+1,updated_at=? WHERE id=?").run(now, source.taskId);
				task.status = "active";
				task.revision = Number(task.revision) + 1;
				task.updatedAt = now;
			}
			const nextId = `run-${randomUUID()}`;
			db.prepare(`INSERT INTO task_runs(id,task_id,status,trigger,created_at,started_at,attempt,revision,epoch,resume_from_run_id)
				VALUES(?,?,?,?,?,?,?,1,?,?)`).run(nextId, source.taskId, isTicket ? "queued" : "running", isTicket ? "superagent" : "manual", now, isTicket ? null : now, (source.attempt ?? 1) + 1, getDaemonEpoch(), runId);
			const run = db.prepare(`SELECT id,task_id AS taskId,status,trigger,created_at AS createdAt,started_at AS startedAt,
				finished_at AS finishedAt,exit_code AS exitCode,result,error,attempt,revision,epoch,
				resume_from_run_id AS resumeFromRunId FROM task_runs WHERE id=?`).get(nextId) as Record<string, unknown>;
			if (isTicket) prepareTicketResume!(db, task, run);
			db.exec("COMMIT");
			return { task, run, isNew: true };
		} catch (error) { db.exec("ROLLBACK"); throw error; }
	} finally { db.close(); }
}

export function finishTaskRun(runId: string, outcome: FinishTaskRunInput): Record<string, unknown> | null {
	assertNodeWritesEnabled();
	if (!runId) throw new Error("Missing runId");
	const status = RunStatusSchema.parse(outcome.status) as FinishTaskRunInput["status"];
	return withNodeUnitOfWork((unit) => unit.taskRuns.finish({
		id: runId, status, result: outcome.result, error: outcome.error, exitCode: outcome.exitCode,
		limitReason: outcome.limitReason,
	}));
}

export function cancelTaskRun(runId: string): Record<string, unknown> | null {
	assertNodeWritesEnabled();
	if (!runId) throw new Error("Missing runId");
	const db = openDatabase(false);
	try {
		db.exec("BEGIN IMMEDIATE");
		const now = new Date().toISOString();
		db.prepare(`UPDATE task_runs SET status = 'cancelled', revision=revision+1, exit_code = -1, finished_at = ?
			WHERE id = ? AND status IN ('queued','running')`).run(now, runId);
		db.prepare(`UPDATE task_step_runs SET status='cancelled',exit_code=-1,error='Task run cancelled by user',finished_at=?
			WHERE run_id=? AND status='running' AND EXISTS (SELECT 1 FROM task_runs WHERE id=? AND status='cancelled')`).run(now, runId, runId);
		const run = db.prepare(`SELECT id,task_id AS taskId,status,trigger,created_at AS createdAt,
			started_at AS startedAt,finished_at AS finishedAt,exit_code AS exitCode,result,error,attempt,revision,epoch,
			resume_from_run_id AS resumeFromRunId,total_tokens_used AS totalTokensUsed,total_tool_calls_used AS totalToolCallsUsed,
			max_total_tokens AS maxTotalTokens,max_tool_calls AS maxToolCalls,max_duration_ms AS maxDurationMs,limit_reason AS limitReason,
			usage_recorded AS usageRecorded
			FROM task_runs WHERE id = ?`).get(runId) as Record<string, unknown> | undefined ?? null;
		if (run) run.usageRecorded = Boolean(run.usageRecorded);
		db.exec("COMMIT");
		return run;
	} catch (error) {
		db.exec("ROLLBACK");
		throw error;
	} finally { db.close(); }
}

export function deleteTask(taskId: string): boolean {
	assertNodeWritesEnabled();
	if (!taskId) return false;
	const db = openDatabase(false);
	try { return db.prepare("DELETE FROM tasks WHERE id = ?").run(taskId).changes > 0; }
	finally { db.close(); }
}

export function listStepRuns(runId: string): { stepRuns: Record<string, unknown>[] } {
	return { stepRuns: getTaskStepCheckpointLineage(runId).map(({ resultMessages: _resultMessages, ...step }) => step) };
}

/** Read each step's latest durable checkpoint through a chain of resumed runs. */
export function getTaskStepCheckpointLineage(runId: string, connection?: DatabaseSync): Array<{ id: string; runId: string; stepId: string; status: string; startedAt: string | null; finishedAt: string | null; exitCode: number | null; error: string | null; resultMessages: unknown[] }> {
	const db = connection ?? openDatabase(true);
	try {
		const chain: string[] = [];
		let current: string | null = runId;
		for (let depth = 0; current && depth < 50; depth += 1) {
			chain.push(current);
			const parent = db.prepare("SELECT resume_from_run_id AS resumeFromRunId FROM task_runs WHERE id=?").get(current) as { resumeFromRunId: string | null } | undefined;
			if (!parent) throw new Error(`Task run not found: ${current}`);
			current = parent.resumeFromRunId;
		}
		if (current) throw new Error("Task resume lineage exceeds 50 runs");
		const latest = new Map<string, { id: string; runId: string; stepId: string; status: string; startedAt: string | null; finishedAt: string | null; exitCode: number | null; error: string | null; resultMessages: unknown[] }>();
		for (const ancestor of chain.reverse()) {
			const rows = db.prepare(`SELECT id,run_id AS runId,step_id AS stepId,status,started_at AS startedAt,
				finished_at AS finishedAt,exit_code AS exitCode,error,result_json AS resultJson FROM task_step_runs
				WHERE run_id=? ORDER BY started_at,id`).all(ancestor) as Array<{ id: string; runId: string; stepId: string; status: string; startedAt: string | null; finishedAt: string | null; exitCode: number | null; error: string | null; resultJson: string | null }>;
			for (const row of rows) {
				let resultMessages: unknown[] = [];
				if (row.resultJson) {
					try { const parsed = JSON.parse(row.resultJson) as unknown; if (Array.isArray(parsed)) resultMessages = parsed; }
					catch { /* corrupted optional context does not invalidate the step-state record */ }
				}
				latest.set(row.stepId, { id: row.id, runId: row.runId, stepId: row.stepId, status: row.status, startedAt: row.startedAt, finishedAt: row.finishedAt, exitCode: row.exitCode, error: row.error, resultMessages });
			}
		}
		return [...latest.values()];
	} finally { if (!connection) db.close(); }
}

/** Record a user's explicit verification or retry decision after an interrupted step. */
export function resolveTaskStepReview(stepRunId: string, resolution: "completed" | "retry", note = ""): Record<string, unknown> {
	assertNodeWritesEnabled();
	if (!stepRunId) throw new Error("Missing stepRunId");
	if (resolution !== "completed" && resolution !== "retry") throw new Error("Invalid task step recovery resolution");
	const db = openDatabase(false);
	const now = new Date().toISOString();
	const reviewNote = note.trim().slice(0, 1000);
	try {
		db.exec("BEGIN IMMEDIATE");
		const step = db.prepare(`SELECT s.id,s.run_id AS runId,s.step_id AS stepId,s.status,r.task_id AS taskId,r.status AS runStatus
			FROM task_step_runs s JOIN task_runs r ON r.id=s.run_id WHERE s.id=?`).get(stepRunId) as
			| { id: string; runId: string; stepId: string; status: string; taskId: string; runStatus: string }
			| undefined;
		if (!step) throw new Error(`Task step run not found: ${stepRunId}`);
		if (step.status !== "needs_review" || step.runStatus !== "interrupted") throw new Error("Only an interrupted step awaiting side-effect review can be resolved");
		const status = resolution === "completed" ? "succeeded" : "retry_approved";
		const error = resolution === "completed"
			? `User verified this step's side effects at ${now}; resume will skip it.${reviewNote ? ` Note: ${reviewNote}` : ""}`
			: `User reviewed the workspace and Action Ledger at ${now}; resume will retry this step.${reviewNote ? ` Note: ${reviewNote}` : ""}`;
		const resultMessages = resolution === "completed"
			? JSON.stringify([{ role: "user", content: `Recovery checkpoint: the user verified step '${step.stepId}' completed.${reviewNote ? ` Note: ${reviewNote}` : ""}`, timestamp: Date.now() }])
			: null;
		db.prepare("UPDATE task_step_runs SET status=?,exit_code=?,error=?,result_json=COALESCE(?,result_json) WHERE id=? AND status='needs_review'")
			.run(status, resolution === "completed" ? 0 : -2, error, resultMessages, stepRunId);
		createSqliteUnitOfWork(db).runtimeOutbox.append({
			id: randomUUID(), topic: "task.step.review_resolved", aggregateId: step.taskId,
			dedupeKey: `task-step-review-resolved:${stepRunId}`,
			payloadJson: JSON.stringify({ stepRunId, runId: step.runId, taskId: step.taskId, stepId: step.stepId, resolution, reviewedAt: now, note: reviewNote }),
			createdAt: now,
		});
		db.exec("COMMIT");
		return { stepRunId, taskId: step.taskId, runId: step.runId, stepId: step.stepId, status, resolution, reviewedAt: now, note: reviewNote };
	} catch (error) {
		try { db.exec("ROLLBACK"); } catch { /* transaction may already be closed */ }
		throw error;
	} finally { db.close(); }
}

export function createStepRun(runId: string, stepId: string): string {
	assertNodeWritesEnabled();
	if (!runId || !stepId) throw new Error("Missing runId or stepId");
	const db = openDatabase(false);
	try {
		const id = `sr-${randomUUID()}`;
		const now = new Date().toISOString();
		const result = db.prepare(`INSERT INTO task_step_runs (id,run_id,step_id,status,started_at)
			SELECT ?,?,?,'running',? WHERE EXISTS (SELECT 1 FROM task_runs WHERE id = ? AND status = 'running')`)
			.run(id, runId, stepId, now, runId);
		if (result.changes === 0) throw new Error(`Task run is no longer running: ${runId}`);
		return id;
	} finally { db.close(); }
}

export function finishStepRun(stepRunId: string, status: "succeeded" | "failed" | "cancelled", error?: string, resultMessages?: unknown[]): void {
	assertNodeWritesEnabled();
	if (!stepRunId) throw new Error("Missing stepRunId");
	const resultJson = resultMessages === undefined ? null : JSON.stringify(resultMessages);
	if (resultJson && Buffer.byteLength(resultJson) > 2 * 1024 * 1024) throw new Error("Task step checkpoint exceeds 2 MiB");
	const db = openDatabase(false);
	try {
		db.prepare(`UPDATE task_step_runs SET status = ?, exit_code = ?, error = ?, result_json = COALESCE(?,result_json), finished_at = ?
			WHERE id = ? AND status = 'running' AND EXISTS (
				SELECT 1 FROM task_runs WHERE task_runs.id = task_step_runs.run_id AND task_runs.status = 'running'
			)`).run(status, status === "succeeded" ? 0 : status === "cancelled" ? -1 : 1, error ?? null, resultJson, new Date().toISOString(), stepRunId);
	} finally { db.close(); }
}

export async function readRunLog(runId: string, stream: string): Promise<string> {
	if (!/^[A-Za-z0-9._-]{1,128}$/.test(runId)) throw new Error("Invalid runId");
	if (stream !== "stdout" && stream !== "stderr") throw new Error("Invalid stream");
	const runDir = join(dataDir, "runs");
	for (const path of [join(runDir, `${runId}.${stream}.log`), join(runDir, `${runId}.log`)]) {
		try { return await readFile(path, "utf8"); }
		catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
	}
	const db = openDatabase(true);
	try {
		const run = db.prepare("SELECT status, result, error FROM task_runs WHERE id = ?").get(runId) as { status: string; result?: string; error?: string } | undefined;
		if (!run) return "";
		if (stream === "stderr") return run.error ?? "";
		return run.result ?? run.error ?? `[Task Run: ${runId} | Status: ${run.status}]`;
	} finally { db.close(); }
}
