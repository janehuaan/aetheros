import { recordMemoryRevision, normalizeMemoryAttribution, type MemoryAttribution } from "./memory-governance.js";
import { indexMemoryVector } from "./semantic-memory.js";
import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import { assertNodeWritesEnabled, databasePath } from "./paths.js";

function read<T>(query: (db: DatabaseSync) => T): T {
	if (!existsSync(databasePath)) throw new Error(`Aether database not found: ${databasePath}`);
	const db = new DatabaseSync(databasePath, { readOnly: true });
	try {
		db.exec("PRAGMA query_only = ON; PRAGMA busy_timeout = 5000;");
		return query(db);
	} finally {
		db.close();
	}
}

function write<T>(query: (db: DatabaseSync) => T): T {
	assertNodeWritesEnabled();
	if (!existsSync(databasePath)) throw new Error(`Aether database not found: ${databasePath}`);
	const db = new DatabaseSync(databasePath);
	try { db.exec("PRAGMA busy_timeout = 5000;"); return query(db); }
	finally { db.close(); }
}

function decodeJsonArray(value: unknown): unknown[] {
	if (typeof value !== "string") return [];
	try {
		const parsed: unknown = JSON.parse(value);
		return Array.isArray(parsed) ? parsed : [];
	} catch {
		return [];
	}
}

function decodeJson(value: unknown): unknown {
	if (typeof value !== "string") return null;
	try { return JSON.parse(value) as unknown; } catch { return null; }
}

export function listTasks(): { task: Record<string, unknown>; runs: Record<string, unknown>[] }[] {
	return read((db) => {
		const tasks = db.prepare(
			"SELECT id, title, prompt, cwd, schedule, status, next_run_at AS nextRunAt, created_at AS createdAt, updated_at AS updatedAt, model, steps FROM tasks ORDER BY created_at DESC",
		).all() as Record<string, unknown>[];
		const runsForTask = db.prepare(`SELECT id, task_id AS taskId, status, trigger,
			created_at AS createdAt, started_at AS startedAt, finished_at AS finishedAt,
			exit_code AS exitCode, result, error, attempt FROM task_runs
			WHERE task_id = ? ORDER BY created_at DESC`);
		return tasks.map((task) => ({
			task: { ...task, schedule: decodeJson(task.schedule), steps: decodeJson(task.steps) },
			runs: runsForTask.all(String(task.id)) as Record<string, unknown>[],
		}));
	});
}

export function listPersonalGoals(status?: string, limit = 50): Record<string, unknown>[] {
	const boundedLimit = Math.max(0, Math.min(500, Math.trunc(limit)));
	return read((db) => {
		const sql = `SELECT id, title, description, status, priority, source, progress,
			constraints, success_criteria AS successCriteria,
			active_session_id AS activeSessionId, created_at AS createdAt,
			updated_at AS updatedAt, deadline
			FROM personal_goals ${status ? "WHERE status = ?" : ""}
			ORDER BY priority DESC, updated_at DESC LIMIT ?`;
		const rows = (status
			? db.prepare(sql).all(status, boundedLimit)
			: db.prepare(sql).all(boundedLimit)) as Record<string, unknown>[];
		return rows.map((row) => ({
			...row,
			constraints: decodeJsonArray(row.constraints),
			successCriteria: decodeJsonArray(row.successCriteria),
		}));
	});
}

export function listPersonalMemories(options: {
	category?: string;
	minImportance?: number;
	limit?: number;
	offset?: number;
} = {}): { memories: Record<string, unknown>[]; total: number; offset: number } {
	const category = options.category ?? null;
	const minImportance = Number.isFinite(options.minImportance) ? options.minImportance! : 0;
	const limit = Math.max(0, Math.min(500, Math.trunc(options.limit ?? 50)));
	const offset = Math.max(0, Math.trunc(options.offset ?? 0));
	return read((db) => {
		const where = `(? IS NULL OR category = ?) AND importance >= ?
			AND (expires_at IS NULL OR expires_at >= strftime('%Y-%m-%dT%H:%M:%fZ'))`;
		const totalRow = db.prepare(`SELECT COUNT(*) AS total FROM personal_memories WHERE ${where}`)
			.get(category, category, minImportance) as { total: number };
		const rows = db.prepare(`SELECT id, category, content, source, confidence, importance,
			access_count AS accessCount, created_at AS createdAt, updated_at AS updatedAt,
			last_accessed_at AS lastAccessedAt, expires_at AS expiresAt, tags,
			related_entities AS relatedEntities FROM personal_memories WHERE ${where}
			ORDER BY importance DESC, updated_at DESC, id ASC LIMIT ? OFFSET ?`)
			.all(category, category, minImportance, limit, offset) as Record<string, unknown>[];
		return {
			memories: rows.map((row) => ({
				...row,
				tags: decodeJsonArray(row.tags),
				relatedEntities: decodeJsonArray(row.relatedEntities),
			})),
			total: totalRow.total,
			offset,
		};
	});
}

export function listMemoryEntries(cwd: string, scope: string): Record<string, unknown>[] {
	return read((db) => db.prepare(`SELECT id, cwd, scope, entry_type AS type, key, value, body,
		created_at AS createdAt, updated_at AS updatedAt
		FROM memory_entries WHERE cwd = ? AND scope = ? ORDER BY updated_at DESC`)
		.all(cwd, scope) as Record<string, unknown>[]);
}

export function listActionCards(status?: string, limit = 50): { cards: Record<string, unknown>[] } {
	const boundedLimit = Math.max(0, Math.min(500, Math.trunc(limit)));
	return read((db) => {
		const rows = db.prepare(`SELECT c.id, c.title, c.summary, c.action_type AS actionType,
			c.payload, c.status, c.created_at AS createdAt, e.status AS executionStatus,
			e.started_at AS startedAt, e.finished_at AS finishedAt, e.result, e.error,
			e.tokens_used AS tokensUsed, e.duration_ms AS durationMs
			FROM action_cards c LEFT JOIN action_card_executions e ON e.card_id = c.id
			${status ? "WHERE c.status = ?" : ""}
			ORDER BY COALESCE(e.finished_at, e.started_at, c.created_at) DESC, c.id LIMIT ?`)
			.all(...(status ? [status, boundedLimit] : [boundedLimit])) as Record<string, unknown>[];
		return { cards: rows.map((row) => ({ ...row, payload: decodeJson(row.payload) })) };
	});
}

export function ensureGoalActionCards(goals: Record<string, unknown>[]): void {
	const now = new Date().toISOString();
	write((db) => {
		const insert = db.prepare("INSERT OR IGNORE INTO action_cards(id, title, summary, action_type, payload, status, created_at) VALUES(?, ?, ?, 'resume_goal', ?, 'open', ?)");
		for (const goal of goals) {
			const id = typeof goal.id === "string" ? goal.id : "";
			if (!id) continue;
			const title = String(goal.title ?? "");
			insert.run(`card-goal-${id}`, `推进目标：${title}`, typeof goal.description === "string" ? goal.description : "点击一键在会话中继续推进此目标", JSON.stringify({ goalId: id, title }), now);
		}
	});
}

export function deletePersonalMemory(id: string): boolean {
	return write((db) => db.prepare("DELETE FROM personal_memories WHERE id = ?").run(id).changes > 0);
}

export function upsertPersonalMemory(memory: Record<string, unknown>): { success: true; id: string } {
	const id = typeof memory.id === "string" ? memory.id : "";
	const category = typeof memory.category === "string" ? memory.category : "";
	const content = typeof memory.content === "string" ? memory.content : "";
	if (!id || !category || !content) throw new Error("memory requires id, category, and content");
	const now = new Date().toISOString();
	write((db) => {
		db.exec("BEGIN IMMEDIATE");
		try {
			const previous=db.prepare("SELECT content,category,updated_at AS updatedAt,revision_number AS revisionNumber FROM personal_memories WHERE id=?").get(id) as {content:string;category:string;updatedAt:string;revisionNumber:number}|undefined;
			const attribution:MemoryAttribution={type:typeof memory.attributionType==="string"?memory.attributionType:"manual_edit",scope:typeof memory.attributionScope==="string"?memory.attributionScope:"global",scopeId:typeof memory.attributionScopeId==="string"?memory.attributionScopeId:undefined,evidence:Array.isArray(memory.evidence)?memory.evidence:["explicit_user_edit"]};
			const revisionNumber=(previous?.revisionNumber??0)+1;
			if(previous && previous.content!==content) recordMemoryRevision(db,{id,cwd:"",scope:"user",key:previous.category,value:previous.content,body:null,updatedAt:previous.updatedAt,revisionNumber:previous.revisionNumber,attribution});
			const meta=normalizeMemoryAttribution(attribution);
			db.prepare(`INSERT INTO personal_memories(id, category, content, source, confidence, importance, access_count, created_at, updated_at, last_accessed_at, expires_at, tags, related_entities,revision_number,attribution_type,attribution_scope,attribution_scope_id,evidence_json)
		VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET category=excluded.category, content=excluded.content, source=excluded.source, confidence=excluded.confidence, importance=excluded.importance, access_count=excluded.access_count, updated_at=excluded.updated_at, last_accessed_at=excluded.last_accessed_at, expires_at=excluded.expires_at, tags=excluded.tags, related_entities=excluded.related_entities,revision_number=excluded.revision_number,attribution_type=excluded.attribution_type,attribution_scope=excluded.attribution_scope,attribution_scope_id=excluded.attribution_scope_id,evidence_json=excluded.evidence_json`).run(
		id, category, content, typeof memory.source === "string" ? memory.source : "user", numberOr(memory.confidence, 1), numberOr(memory.importance, 0.5), Math.max(0, Math.trunc(numberOr(memory.accessCount, 0))), typeof memory.createdAt === "string" ? memory.createdAt : now, now, typeof memory.lastAccessedAt === "string" ? memory.lastAccessedAt : null, typeof memory.expiresAt === "string" ? memory.expiresAt : null, JSON.stringify(stringArray(memory.tags)), JSON.stringify(stringArray(memory.relatedEntities)),revisionNumber,meta.type,meta.scope,meta.scopeId,meta.evidenceJson);
			db.exec("COMMIT");
		} catch(error) { db.exec("ROLLBACK"); throw error; }
	});
	void indexMemoryVector(id, content, { allowDownload: false }).catch(() => false);
	return { success: true, id };
}

export function deletePersonalGoal(id: string): boolean {
	return write((db) => db.prepare("DELETE FROM personal_goals WHERE id = ?").run(id).changes > 0);
}

const PERSONAL_GOAL_STATUSES = ["draft", "active", "blocked", "waiting", "completed", "cancelled", "archived"] as const;
type PersonalGoalStatus = typeof PERSONAL_GOAL_STATUSES[number];
const PERSONAL_GOAL_TRANSITIONS: Record<PersonalGoalStatus, readonly PersonalGoalStatus[]> = {
	draft: ["active", "cancelled"],
	active: ["blocked", "waiting", "completed", "cancelled"],
	blocked: ["active", "waiting", "cancelled"],
	waiting: ["active", "blocked", "cancelled"],
	completed: ["active", "archived"],
	cancelled: ["active", "archived"],
	archived: ["active"],
};

function parsePersonalGoalStatus(value: unknown): PersonalGoalStatus {
	if (typeof value !== "string" || !PERSONAL_GOAL_STATUSES.includes(value as PersonalGoalStatus)) {
		throw new Error(`invalid personal goal status: ${String(value)}`);
	}
	return value as PersonalGoalStatus;
}

function assertPersonalGoalTransition(from: PersonalGoalStatus, to: PersonalGoalStatus): void {
	if (from !== to && !PERSONAL_GOAL_TRANSITIONS[from].includes(to)) {
		throw new Error(`invalid personal goal transition: ${from} -> ${to}`);
	}
}

function parsePersonalGoalProgress(value: unknown): number {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
		throw new Error("personal goal progress must be a finite number between 0 and 1");
	}
	return value;
}

export function upsertPersonalGoal(goal: Record<string, unknown>): { success: true; id: string } {
	const id = typeof goal.id === "string" ? goal.id : "";
	const title = typeof goal.title === "string" ? goal.title : "";
	if (!id || !title) throw new Error("goal requires id and title");
	const status = parsePersonalGoalStatus(goal.status ?? "draft");
	const progress = parsePersonalGoalProgress(goal.progress ?? 0);
	if (progress >= 1 && !["completed", "cancelled", "archived"].includes(status)) {
		throw new Error("100% personal goal progress requires a completed status");
	}
	if (status === "completed" && progress < 1) throw new Error("a completed personal goal must have 100% progress");
	const now = new Date().toISOString();
	write((db) => {
		db.exec("BEGIN IMMEDIATE");
		try {
			const existing = db.prepare("SELECT status FROM personal_goals WHERE id = ?").get(id) as { status: string } | undefined;
			if (existing) assertPersonalGoalTransition(parsePersonalGoalStatus(existing.status), status);
			db.prepare(`INSERT INTO personal_goals(id, title, description, status, priority, source, progress, constraints, success_criteria, active_session_id, created_at, updated_at, deadline)
		VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET title=excluded.title, description=excluded.description, status=excluded.status, priority=excluded.priority, source=excluded.source, progress=excluded.progress, constraints=excluded.constraints, success_criteria=excluded.success_criteria, active_session_id=excluded.active_session_id, updated_at=excluded.updated_at, deadline=excluded.deadline`).run(
				id, title, typeof goal.description === "string" ? goal.description : null, status, Math.trunc(numberOr(goal.priority, 1)), typeof goal.source === "string" ? goal.source : "user", progress, JSON.stringify(stringArray(goal.constraints)), JSON.stringify(stringArray(goal.successCriteria)), typeof goal.activeSessionId === "string" ? goal.activeSessionId : null, typeof goal.createdAt === "string" ? goal.createdAt : now, typeof goal.updatedAt === "string" ? goal.updatedAt : now, typeof goal.deadline === "string" ? goal.deadline : null);
			db.exec("COMMIT");
		} catch (error) { db.exec("ROLLBACK"); throw error; }
	});
	return { success: true, id };
}

export function updatePersonalGoalProgress(id: string, progress: number, status?: string): boolean {
	const nextProgress = parsePersonalGoalProgress(progress);
	const now = new Date().toISOString();
	return write((db) => {
		db.exec("BEGIN IMMEDIATE");
		try {
			const existing = db.prepare("SELECT status FROM personal_goals WHERE id = ?").get(id) as { status: string } | undefined;
			if (!existing) { db.exec("ROLLBACK"); return false; }
			const currentStatus = parsePersonalGoalStatus(existing.status);
			if (currentStatus === "draft" || currentStatus === "cancelled" || currentStatus === "archived") {
				throw new Error(`cannot change progress while a personal goal is ${currentStatus}`);
			}
			const nextStatus = nextProgress >= 1 ? "completed" : status ? parsePersonalGoalStatus(status) : currentStatus === "completed" ? "active" : currentStatus;
			assertPersonalGoalTransition(currentStatus, nextStatus);
			if (nextStatus === "completed" && nextProgress < 1) throw new Error("a completed personal goal must have 100% progress");
			const changed = db.prepare("UPDATE personal_goals SET progress = ?, status = ?, updated_at = ? WHERE id = ?").run(nextProgress, nextStatus, now, id).changes > 0;
			db.exec("COMMIT");
			return changed;
		} catch (error) { db.exec("ROLLBACK"); throw error; }
	});
}

export function dismissActionCard(id: string): boolean {
	return write((db) => db.prepare("UPDATE action_cards SET status = 'dismissed' WHERE id = ? AND status = 'open'").run(id).changes > 0);
}

export function upsertProactiveActionCard(input: {
	id: string;
	title: string;
	summary: string;
	actionType: string;
	payload: Record<string, unknown>;
	cooldownMs?: number;
}): boolean {
	const now = new Date().toISOString();
	const cooldownMs = input.cooldownMs ?? 6 * 60 * 60 * 1000;
	return write((db) => {
		const existing = db.prepare("SELECT status, created_at AS createdAt FROM action_cards WHERE id = ?").get(input.id) as { status?: string; createdAt?: string } | undefined;
		if (existing) {
			if (existing.status === "open" || existing.status === "running") {
				db.prepare("UPDATE action_cards SET title = ?, summary = ?, payload = ? WHERE id = ? AND status = 'open'")
					.run(input.title, input.summary, JSON.stringify(input.payload), input.id);
				return false;
			}
			const ageMs = existing.createdAt ? Date.now() - Date.parse(existing.createdAt) : Number.POSITIVE_INFINITY;
			if (Number.isFinite(ageMs) && ageMs < cooldownMs) return false;
			db.prepare("DELETE FROM action_card_executions WHERE card_id = ?").run(input.id);
			db.prepare("UPDATE action_cards SET title = ?, summary = ?, action_type = ?, payload = ?, status = 'open', created_at = ? WHERE id = ?")
				.run(input.title, input.summary, input.actionType, JSON.stringify(input.payload), now, input.id);
			return true;
		}
		db.prepare("INSERT OR IGNORE INTO action_cards(id, title, summary, action_type, payload, status, created_at) VALUES(?, ?, ?, ?, ?, 'open', ?)")
			.run(input.id, input.title, input.summary, input.actionType, JSON.stringify(input.payload), now);
		return true;
	});
}

/** Keep only the newest open card per evolution rule; older daily duplicates are noise. */
export function closeSupersededEvolutionCards(): number {
	return write((db) => {
		const result = db.prepare(`
			WITH ranked AS (
				SELECT id, ROW_NUMBER() OVER (
					PARTITION BY json_extract(payload, '$.proposal.rule')
					ORDER BY created_at DESC, id DESC
				) AS rowNumber
				FROM action_cards
				WHERE action_type = 'evolution_proposal' AND status = 'open'
			)
			UPDATE action_cards SET status = 'dismissed'
			WHERE id IN (SELECT id FROM ranked WHERE rowNumber > 1)
		`).run();
		return Number(result.changes ?? 0);
	});
}

export function claimActionCardExecution(id: string, startedAt: string): boolean {
	return write((db) => {
		db.exec("BEGIN IMMEDIATE");
		try {
			const changed = db.prepare("UPDATE action_cards SET status = 'running' WHERE id = ? AND status = 'open'").run(id).changes;
			if (changed !== 1) { db.exec("ROLLBACK"); return false; }
			db.prepare("INSERT INTO action_card_executions(card_id, status, started_at) VALUES(?, 'running', ?)").run(id, startedAt);
			db.exec("COMMIT");
			return true;
		} catch (error) { db.exec("ROLLBACK"); throw error; }
	});
}

export function getActionCard(id: string): Record<string, unknown> | null {
	return read((db) => {
		const row = db.prepare("SELECT id, title, summary, action_type AS actionType, payload, status, created_at AS createdAt FROM action_cards WHERE id = ?").get(id) as Record<string, unknown> | undefined;
		return row ? { ...row, payload: decodeJson(row.payload) } : null;
	});
}

export function finishActionCardExecution(id: string, success: boolean, result: string | null, error: string | null, tokensUsed: number, durationMs: number, finishedAt: string): boolean {
	return write((db) => {
		db.exec("BEGIN IMMEDIATE");
		try {
			const changed = db.prepare(`UPDATE action_card_executions SET status = ?, finished_at = ?, result = ?, error = ?, tokens_used = ?, duration_ms = ? WHERE card_id = ? AND status = 'running'`)
				.run(success ? "succeeded" : "failed", finishedAt, result, error, Math.max(0, Math.trunc(tokensUsed)), durationMs, id).changes;
			if (changed !== 1) { db.exec("ROLLBACK"); return false; }
			db.prepare("UPDATE action_cards SET status = ? WHERE id = ? AND status = 'running'").run(success ? "acted" : "failed", id);
			db.exec("COMMIT");
			return true;
		} catch (cause) { db.exec("ROLLBACK"); throw cause; }
	});
}

function numberOr(value: unknown, fallback: number): number { return typeof value === "number" && Number.isFinite(value) ? value : fallback; }
function stringArray(value: unknown): string[] { return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []; }
