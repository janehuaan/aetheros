import { DatabaseSync } from "node:sqlite";
import { assertNodeWritesEnabled, databasePath } from "./paths.js";
import { enqueueTicketTaskRuntimeRun, insertTicketTaskRuntime, ticketRuntimeTaskId } from "./task-ops.js";
import { assertRuntimeTriggerAdmission } from "./trigger-ops.js";
import {
	acknowledgeSuperagentNotification,
	listSuperagentEvaluations,
	listSuperagentNotifications,
	listSuperagentTickets,
	reviewSuperagentEvaluation,
	updateWorkTicket,
	type SuperagentAdmissionContext,
	type SuperagentQueuedTicket,
	type SuperagentRepositoryPort,
	admitSuperagentCandidate,
	promoteSuperagentCandidate,
} from "@aether/superagent";

function open(readOnly = false): DatabaseSync {
	const db = readOnly ? new DatabaseSync(databasePath, { readOnly: true }) : new DatabaseSync(databasePath);
	db.exec("PRAGMA busy_timeout = 5000;");
	if (readOnly) db.exec("PRAGMA query_only = ON;");
	else db.exec("PRAGMA foreign_keys = ON;");
	return db;
}

function daemonEpoch(db: DatabaseSync): number {
	const value = (db.prepare("SELECT value FROM runtime_metadata WHERE key='daemon_epoch'").get() as { value?: string } | undefined)?.value;
	const epoch = Number(value);
	if (!Number.isSafeInteger(epoch) || epoch < 1) throw new Error("Daemon epoch is missing or invalid");
	return epoch;
}

/** Node host's SQLite adapter for the SuperAgent repository port. */
export function createSuperagentSqliteRepository(): SuperagentRepositoryPort {
	return {
		listNotifications(after = 0, threadId) {
			const db = open(true);
			try { return listSuperagentNotifications(db, after, threadId); } finally { db.close(); }
		},
		listTickets(state) {
			const db = open(true);
			try { return listSuperagentTickets(db, state); } finally { db.close(); }
		},
		getTicket(ticketId) {
			const db = open(true);
			try {
				return db.prepare(`SELECT t.id,t.title,a.profile_id AS profileId FROM work_tickets t
					LEFT JOIN work_assignments a ON a.ticket_id=t.id WHERE t.id=? ORDER BY a.created_at DESC LIMIT 1`).get(ticketId) as
					{ id: string; title: string; profileId: string } | undefined;
			} finally { db.close(); }
		},
		listEvaluations() {
			const db = open(true);
			try { return listSuperagentEvaluations(db); } finally { db.close(); }
		},
		admitTicket(input: SuperagentAdmissionContext) {
			assertNodeWritesEnabled();
			const db = open();
			const source = input.triggerContext ? "runtime_trigger" : "desktop";
			const trigger = {
				id: input.ticketId, source, thread: input.threadId, actor: "local-user", body: input.text,
				addressedToAgent: true, actorIsBot: false,
				...(input.triggerContext ? { firingId: input.triggerContext.firingId, ruleId: input.triggerContext.ruleId, sourceEventId: input.triggerContext.sourceEventId } : {}),
			};
			const mandate = {
				source, trigger_id: input.ticketId, actor: "local-user", scope: input.text, policy_revision: 1,
				matched_rules: input.triggerContext ? [input.triggerContext.ruleId] : [],
			};
			try {
				db.exec("BEGIN IMMEDIATE");
				try {
					const existing = db.prepare("SELECT id,title FROM work_tickets WHERE id=?").get(input.ticketId) as { id: string; title: string } | undefined;
					if (existing) {
						db.exec("COMMIT");
						return { duplicate: true, ticket: { id: existing.id, title: existing.title } };
					}
					const triggerRuleRevision = input.triggerContext ? assertRuntimeTriggerAdmission(db, input.triggerContext) : undefined;
					db.prepare("INSERT INTO work_triggers(id,source,thread_id,actor,payload,admission,received_at) VALUES(?,?,?,?,?,?,?)")
						.run(input.ticketId, source, input.threadId, "local-user", JSON.stringify(trigger), JSON.stringify({ kind: input.triggerContext ? "runtime_trigger" : "explicit", policyRevision: 1, cwd: input.cwd, profileId: input.profileId, ...(input.route ? { route: input.route } : {}), ...(input.triggerContext ? { ruleId: input.triggerContext.ruleId, ruleRevision: triggerRuleRevision, firingId: input.triggerContext.firingId, sourceEventId: input.triggerContext.sourceEventId } : {}) }), input.createdAt);
					db.prepare(`INSERT INTO work_tickets(id,trigger_id,source,thread_id,title,mandate_json,state,assignment_state,cwd,session_id,created_at,updated_at,epoch)
						VALUES(?,?,?,?,?,?,'open','queued',?,?,?,?,?)`)
						.run(input.ticketId, input.ticketId, "desktop", input.threadId, input.title, JSON.stringify(mandate), input.cwd, `superagent-worker-${input.ticketId}`, input.createdAt, input.createdAt, daemonEpoch(db));
					// The journal of where a ticket came from. `work_ticket_origins` records the workspace
					// (repository) that owns the ticket; `work_input_origins` is reserved for follow-up
					// inputs, which are the only rows `work_inputs` ever holds — the initial submission
					// lives in the trigger payload, so there is no input row to reference here.
					db.prepare("INSERT OR IGNORE INTO work_ticket_origins(ticket_id,repository) VALUES(?,?)").run(input.ticketId, input.cwd);
					const runtime = insertTicketTaskRuntime(db, { ticketId: input.ticketId, title: input.title, prompt: input.text, cwd: input.cwd, createdAt: input.createdAt, epoch: daemonEpoch(db) });
					db.prepare(`INSERT INTO work_assignments(id,ticket_id,executor,profile_id,session_id,cwd,state,created_at,updated_at,task_id,task_run_id)
						VALUES(?,?,'pi',?,?,?,'queued',?,?,?,?)`)
						.run(input.assignmentId, input.ticketId, input.profileId, `superagent-worker-${input.ticketId}`, input.cwd, input.createdAt, input.createdAt, runtime.taskId, runtime.runId);
					const triggerAdmission = db.prepare("SELECT admission FROM work_triggers WHERE id=?").get(input.ticketId) as { admission: string };
					const admissionJson = JSON.parse(triggerAdmission.admission) as Record<string, unknown>;
					db.prepare("UPDATE work_triggers SET admission=? WHERE id=?").run(JSON.stringify({ ...admissionJson, taskId: runtime.taskId, taskRunId: runtime.runId }), input.ticketId);
					db.prepare("INSERT INTO key_values(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at")
						.run(`superagent:progress:${input.ticketId}`, JSON.stringify({ phase: "排队中", message: "任务已进入 Pi worker 队列", status: "queued", updatedAt: input.createdAt }), input.createdAt);
					db.exec("COMMIT");
					return { duplicate: false, ticket: { id: input.ticketId, title: input.title } };
				} catch (error) { try { db.exec("ROLLBACK"); } catch { /* already rolled back */ } throw error; }
			} finally { db.close(); }
		},
		listInterruptedTickets() {
			const db = open(true);
			try {
				return db.prepare(`SELECT t.id AS ticketId,a.id AS assignmentId FROM work_tickets t
					JOIN work_assignments a ON a.ticket_id=t.id WHERE t.source='desktop' AND t.state='open'
					AND t.assignment_state='running' AND a.executor='pi' AND a.state='running'`).all() as Array<{ ticketId: string; assignmentId: string }>;
			} finally { db.close(); }
		},
		listQueuedTickets() {
			const db = open(true);
			try {
				return db.prepare(`SELECT t.id AS ticketId,a.id AS assignmentId,t.cwd AS cwd,t.thread_id AS threadId,
					t.mandate_json AS mandate,a.profile_id AS profileId FROM work_tickets t
					JOIN work_assignments a ON a.ticket_id=t.id WHERE t.source='desktop' AND t.state='open'
					AND t.assignment_state='queued' AND a.executor='pi' AND a.state='queued'`).all() as SuperagentQueuedTicket[];
			} finally { db.close(); }
		},
		reviewEvaluation(id, dismiss = false) {
			assertNodeWritesEnabled();
			const db = open();
			try { db.exec("BEGIN IMMEDIATE"); const changed = reviewSuperagentEvaluation(db, id, dismiss); db.exec("COMMIT"); return changed; }
			catch (error) { try { db.exec("ROLLBACK"); } catch { /* already rolled back */ } throw error; }
			finally { db.close(); }
		},
		admitCandidate(candidate) {
			assertNodeWritesEnabled();
			const db = open();
			try {
				db.exec("BEGIN IMMEDIATE");
				const result = admitSuperagentCandidate(db, candidate);
				db.prepare("INSERT INTO work_effects(kind,target,state,due_at) VALUES('eval',?,'pending',0) ON CONFLICT(kind,target) DO NOTHING").run(result.evaluationId);
				db.exec("COMMIT"); return result;
			}
			catch (error) { try { db.exec("ROLLBACK"); } catch { /* already closed */ } throw error; }
			finally { db.close(); }
		},
		promoteCandidate(id, admission) {
			assertNodeWritesEnabled();
			const db = open();
			try {
				db.exec("BEGIN IMMEDIATE");
				promoteSuperagentCandidate(db, id, admission);
				// The ticket write happens on THIS connection, inside THIS transaction. Reusing
				// `admitTicket` here would deadlock: it opens a second connection and starts its own
				// BEGIN IMMEDIATE while this transaction still holds the write lock.
				const evaluation = db.prepare("SELECT thread_id AS threadId,policy_json AS policyJson,policy_revision AS policyRevision,source FROM work_evaluations WHERE id=?").get(id) as { threadId: string; policyJson: string; policyRevision: number; source: string };
				const payload = JSON.parse(evaluation.policyJson) as { text: string; title: string; profileId: string; cwd: string; matchedRules?: string[] };
				// The mandate distinguishes a human-verified promotion from a bare runtime trigger, and
				// carries the evaluation's own policy revision and rule provenance so the admission can
				// be audited back to the rule that produced the candidate.
				const mandate = {
					source: "promoted_candidate", trigger_id: id, actor: "local-user", scope: payload.text,
					policy_revision: evaluation.policyRevision, matched_rules: payload.matchedRules ?? [],
					promoted_from_source: evaluation.source,
				};
				db.prepare(`INSERT INTO work_tickets(id,trigger_id,source,thread_id,title,mandate_json,state,assignment_state,cwd,session_id,created_at,updated_at,epoch)
					VALUES(?,?,?,?,?,?,'open','queued',?,?,?,?,?)`)
					.run(admission.ticketId, id, "promoted_candidate", evaluation.threadId, payload.title, JSON.stringify(mandate), payload.cwd, `superagent-worker-${admission.ticketId}`, admission.createdAt, admission.createdAt, daemonEpoch(db));
				const runtime = insertTicketTaskRuntime(db, { ticketId: admission.ticketId, title: payload.title, prompt: payload.text, cwd: payload.cwd, createdAt: admission.createdAt, epoch: daemonEpoch(db) });
				db.prepare(`INSERT INTO work_assignments(id,ticket_id,executor,profile_id,session_id,cwd,state,created_at,updated_at,task_id,task_run_id)
					VALUES(?,?,'pi',?,?,?,'queued',?,?,?,?)`)
					.run(admission.assignmentId, admission.ticketId, payload.profileId, `superagent-worker-${admission.ticketId}`, payload.cwd, admission.createdAt, admission.createdAt, runtime.taskId, runtime.runId);
				db.prepare("INSERT INTO key_values(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at")
					.run(`superagent:progress:${admission.ticketId}`, JSON.stringify({ phase: "排队中", message: "已核验的候选工单进入队列", status: "queued", updatedAt: admission.createdAt }), admission.createdAt);
				db.exec("COMMIT"); return { duplicate: false, ticket: { id: admission.ticketId, title: payload.title } };
			}
			catch (error) { try { db.exec("ROLLBACK"); } catch { /* already closed */ } throw error; }
			finally { db.close(); }
		},
		acknowledgeNotification(sequence, threadId) {
			assertNodeWritesEnabled();
			const db = open();
			try { db.exec("BEGIN IMMEDIATE"); const changed = acknowledgeSuperagentNotification(db, sequence, threadId); db.exec("COMMIT"); return changed; }
			catch (error) { try { db.exec("ROLLBACK"); } catch { /* already rolled back */ } throw error; }
			finally { db.close(); }
		},
		finishTicket(input) {
			assertNodeWritesEnabled();
			const db = open();
			try {
				db.exec("BEGIN IMMEDIATE");
				const ticket = db.prepare("SELECT state FROM work_tickets WHERE id=?").get(input.ticketId) as { state?: string } | undefined;
				if (ticket?.state === "stopped") { db.exec("COMMIT"); return; }
				const status = input.status;
				if (!updateWorkTicket(db, { id: input.ticketId, state: status === "failed" ? "waiting_for_person" : "ended", assignmentState: status, updatedAt: input.updatedAt, recoverPriorEpoch: input.recoverPriorEpoch })) { db.exec("ROLLBACK"); return; }
				db.prepare("UPDATE work_assignments SET state=?,report=?,updated_at=? WHERE id=?").run(status, input.message, input.updatedAt, input.assignmentId);
				db.prepare("UPDATE work_effects SET state='done' WHERE kind='ticket' AND target=?").run(input.ticketId);
				if (status === "failed") db.prepare("UPDATE work_inputs SET state='failed',result=? WHERE ticket_id=? AND state IN ('pending','dispatching')").run(input.message, input.ticketId);
				const outcome = status === "failed" ? "failed" : "completed";
				const payload = JSON.stringify({ status: outcome, summary: input.message, question: null });
				db.prepare("INSERT INTO work_reports(assignment_id,ticket_id,state,summary,question,payload,updated_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(assignment_id) DO UPDATE SET state=excluded.state,summary=excluded.summary,payload=excluded.payload,updated_at=excluded.updated_at")
					.run(input.assignmentId, input.ticketId, status, input.message, null, payload, input.updatedAt);
				db.prepare("INSERT INTO key_values(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at")
					.run(`superagent:progress:${input.ticketId}`, JSON.stringify({ phase: status === "failed" ? "执行失败" : "完成", message: input.message, status: outcome, updatedAt: input.updatedAt }), input.updatedAt);
				if (status === "failed") db.prepare("INSERT INTO key_values(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at").run(`superagent:error:${input.ticketId}`, input.message, input.updatedAt);
				const runtimeTaskId = ticketRuntimeTaskId(input.ticketId);
				const queuedRun = db.prepare("SELECT id FROM task_runs WHERE task_id=? AND status='queued' ORDER BY created_at DESC LIMIT 1").get(runtimeTaskId) as { id: string } | undefined;
				if (queuedRun) db.prepare(`UPDATE task_runs SET status=?,result=?,error=?,exit_code=?,finished_at=?,revision=revision+1 WHERE id=? AND status='queued'`)
					.run(status === "failed" ? "failed" : "succeeded", status === "failed" ? null : input.message, status === "failed" ? input.message : null, status === "failed" ? 1 : 0, input.updatedAt, queuedRun.id);
				db.prepare("UPDATE tasks SET status='completed',next_run_at=NULL,revision=revision+1,updated_at=? WHERE id=? AND status='active'").run(input.updatedAt, runtimeTaskId);
				db.exec("COMMIT");
			} catch (error) { try { db.exec("ROLLBACK"); } catch { /* already closed */ } throw error; }
			finally { db.close(); }
		},
		isTicketStopped(ticketId) {
			const db = open(true);
			try { return (db.prepare("SELECT state FROM work_tickets WHERE id=?").get(ticketId) as { state?: string } | undefined)?.state === "stopped"; }
			finally { db.close(); }
		},
		completeInputs(results) {
			if (!results.length) return;
			assertNodeWritesEnabled();
			const db = open();
			try { db.exec("BEGIN IMMEDIATE"); const update = db.prepare("UPDATE work_inputs SET state='completed',result=? WHERE id=? AND state IN ('pending','dispatching')"); for (const item of results) update.run(item.result, item.inputId); db.exec("COMMIT"); }
			catch (error) { try { db.exec("ROLLBACK"); } catch { /* already closed */ } throw error; }
			finally { db.close(); }
		},
		updateWorkerProgress(input) {
			assertNodeWritesEnabled();
			const db = open();
			try {
				db.exec("BEGIN IMMEDIATE");
				if (input.status === "running") {
					const ticket = db.prepare("SELECT assignment_state AS assignmentState FROM work_tickets WHERE id=?").get(input.ticketId) as { assignmentState?: string } | undefined;
					if (ticket?.assignmentState === "queued") updateWorkTicket(db, { id: input.ticketId, assignmentState: "running", updatedAt: input.updatedAt });
					db.prepare("UPDATE work_assignments SET state='running',updated_at=? WHERE id=? AND state='queued'").run(input.updatedAt, input.assignmentId);
				}
				db.prepare("INSERT INTO key_values(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at").run(`superagent:progress:${input.ticketId}`, JSON.stringify({ phase: input.phase, message: input.message, status: input.status, updatedAt: input.updatedAt }), input.updatedAt);
				db.exec("COMMIT");
			} catch (error) { try { db.exec("ROLLBACK"); } catch { /* already closed */ } throw error; }
			finally { db.close(); }
		},
		countPendingInputs(ticketId) {
			const db = open(true);
			try { return Number((db.prepare("SELECT COUNT(*) AS count FROM work_inputs WHERE ticket_id=? AND state IN ('pending','dispatching')").get(ticketId) as { count?: number } | undefined)?.count ?? 0); }
			finally { db.close(); }
		},
		markQueuedTicketRecovered(ticketId, updatedAt) {
			assertNodeWritesEnabled(); const db = open();
			try { updateWorkTicket(db, { id: ticketId, assignmentState: "queued", updatedAt, recoverPriorEpoch: true }); } finally { db.close(); }
		},
		manageInput(input) {
			assertNodeWritesEnabled(); const db = open();
			try {
				db.exec("BEGIN IMMEDIATE");
				const existing = db.prepare("SELECT ticket_id AS ticketId, body FROM work_inputs WHERE id=?").get(input.inputId) as { ticketId: string; body: string } | undefined;
				if (existing) { if (existing.ticketId !== input.ticketId || existing.body !== input.body) throw new Error("input id conflict"); db.exec("COMMIT"); return { accepted: true, duplicate: true }; }
				const allowed = db.prepare("SELECT EXISTS(SELECT 1 FROM work_tickets WHERE id=? AND state!='stopped') AND (SELECT COUNT(*) FROM work_inputs WHERE ticket_id=? AND state IN ('pending','dispatching')) < 8 AS allowed").get(input.ticketId, input.ticketId) as { allowed: number };
				if (!allowed.allowed) throw new Error("ticket is closed or input queue is full");
				db.prepare("INSERT INTO work_inputs(id,ticket_id,body,state,created_at) VALUES(?,?,?,'pending',?)").run(input.inputId, input.ticketId, input.body, input.createdAt); db.exec("COMMIT"); return { accepted: true, duplicate: false };
			} catch (error) { try { db.exec("ROLLBACK"); } catch { /* already closed */ } throw error; } finally { db.close(); }
		},
		admitFollowUp(input) {
			assertNodeWritesEnabled(); const db = open();
			try {
				db.exec("BEGIN IMMEDIATE");
				const owned = db.prepare("SELECT 1 FROM work_tickets WHERE id=? AND source='desktop' AND thread_id=? AND state!='stopped'").get(input.ticketId, input.conversationId);
				if (!owned) throw new Error("工单不存在、已停止或不属于当前会话");
				const existing = db.prepare("SELECT ticket_id AS ticketId,body FROM work_inputs WHERE id=?").get(input.inputId) as { ticketId: string; body: string } | undefined;
				let duplicate = false;
				if (existing) { if (existing.ticketId !== input.ticketId || existing.body !== input.body) throw new Error("追问标识已被其他请求使用"); duplicate = true; }
				else { const pending = db.prepare("SELECT COUNT(*) AS count FROM work_inputs WHERE ticket_id=? AND state IN ('pending','dispatching')").get(input.ticketId) as { count: number }; if (pending.count >= 8) throw new Error("该工单的追问队列已满，请等待执行或停止任务"); db.prepare("INSERT INTO work_inputs(id,ticket_id,body,state,created_at) VALUES(?,?,?,'pending',?)").run(input.inputId, input.ticketId, input.body, input.createdAt); }
				const record = db.prepare("SELECT id,ticket_id,body,state,result,created_at FROM work_inputs WHERE id=?").get(input.inputId) as import("@aether/superagent").SuperagentInputRecord;
				db.exec("COMMIT"); return { duplicate, input: record };
			} catch (error) { try { db.exec("ROLLBACK"); } catch { /* already closed */ } throw error; } finally { db.close(); }
		},
		markFollowUpDispatched(input) {
			assertNodeWritesEnabled(); const db = open();
			try {
				db.exec("BEGIN IMMEDIATE"); db.prepare("UPDATE work_inputs SET state='dispatching' WHERE id=? AND state='pending'").run(input.inputId);
				if (!updateWorkTicket(db, { id: input.ticketId, state: "open", assignmentState: input.queued ? "queued" : "running", updatedAt: input.updatedAt, allowReopen: true })) throw new Error("工单状态已变化，请刷新后重试");
				const runtime = enqueueTicketTaskRuntimeRun(db, { ticketId: input.ticketId, createdAt: input.updatedAt, epoch: daemonEpoch(db) });
				db.prepare("UPDATE work_assignments SET state=?,task_id=?,task_run_id=?,updated_at=? WHERE ticket_id=? AND id=(SELECT id FROM work_assignments WHERE ticket_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1)").run(input.queued ? "queued" : "running", runtime.taskId, runtime.runId, input.updatedAt, input.ticketId, input.ticketId);
				const assignment = db.prepare("SELECT id FROM work_assignments WHERE ticket_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1").get(input.ticketId) as { id?: string } | undefined;
				db.exec("COMMIT"); return assignment?.id ?? null;
			} catch (error) { try { db.exec("ROLLBACK"); } catch { /* already closed */ } throw error; } finally { db.close(); }
		},
		failFollowUp(inputId, message) {
			assertNodeWritesEnabled(); const db = open(); try { db.prepare("UPDATE work_inputs SET state='failed',result=? WHERE id=? AND state IN ('pending','dispatching')").run(message, inputId); } finally { db.close(); }
		},
		getInput(inputId) {
			const db = open(true); try { return db.prepare("SELECT id,ticket_id,body,state,result,created_at FROM work_inputs WHERE id=?").get(inputId) as import("@aether/superagent").SuperagentInputRecord | undefined; } finally { db.close(); }
		},
		closeTicket(ticketId, updatedAt) {
			assertNodeWritesEnabled(); const db = open();
			try { db.exec("BEGIN IMMEDIATE"); const ticket = db.prepare("SELECT state,assignment_state AS assignmentState FROM work_tickets WHERE id=? AND state!='stopped' AND assignment_state NOT IN ('pending','dispatching','running') AND NOT EXISTS(SELECT 1 FROM work_inputs WHERE ticket_id=? AND state IN ('pending','dispatching'))").get(ticketId, ticketId); const changed = ticket ? updateWorkTicket(db, { id: ticketId, state: "ended", assignmentState: "ended", updatedAt }) : false; db.exec("COMMIT"); return changed; }
			catch (error) { try { db.exec("ROLLBACK"); } catch { /* already closed */ } throw error; } finally { db.close(); }
		},
		stopTicket(ticketId, updatedAt) {
			assertNodeWritesEnabled(); const db = open();
			try {
				db.exec("BEGIN IMMEDIATE");
				const ticket = db.prepare("SELECT state FROM work_tickets WHERE id=? AND state!='stopped'").get(ticketId);
				const changed = ticket ? updateWorkTicket(db, { id: ticketId, state: "stopped", assignmentState: "stopped", updatedAt }) : false;
				if (changed) {
					db.prepare("UPDATE work_inputs SET state='stopped' WHERE ticket_id=? AND state IN ('pending','dispatching')").run(ticketId);
					db.prepare("UPDATE work_assignments SET state='stopped',updated_at=? WHERE ticket_id=? AND state IN ('pending','dispatching','running')").run(updatedAt, ticketId);
					const runtimeTaskId = ticketRuntimeTaskId(ticketId);
					db.prepare("UPDATE task_runs SET status='cancelled',error='Ticket stopped by user',exit_code=-1,finished_at=?,revision=revision+1 WHERE task_id=? AND status='queued'").run(updatedAt, runtimeTaskId);
					db.prepare("UPDATE tasks SET status='completed',next_run_at=NULL,revision=revision+1,updated_at=? WHERE id=? AND status='active'").run(updatedAt, runtimeTaskId);
					db.prepare("INSERT INTO key_values(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at").run(`superagent:progress:${ticketId}`, JSON.stringify({ phase: "已停止", message: "任务已停止", status: "stopped", updatedAt }), updatedAt);
				}
				db.exec("COMMIT"); return changed;
			}
			catch (error) { try { db.exec("ROLLBACK"); } catch { /* already closed */ } throw error; } finally { db.close(); }
		},
	};
}
