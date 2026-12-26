import { randomUUID } from "node:crypto";
import { WorkTicketAdmissionSchema, WorkerRouteDecisionSchema, type WorkerProfileId } from "./contracts.js";
import type { SuperagentAdmissionContext, SuperagentRepositoryPort } from "./repository-port.js";

export type SuperagentWorkerSnapshot = {
	status: string;
	logs: string[];
	summary?: string;
	branch?: string;
	worktreePath?: string;
	error?: string;
	followUpResults?: Array<{ inputId: string; result: string }>;
};
export type SuperagentApplicationPorts = {
	databasePath: string;
	assertWritesEnabled(): void;
	exists(path: string): boolean;
	repository: SuperagentRepositoryPort;
	worker: {
		start(input: { taskId: string; cwd: string; prompt: string; maxIterations?: number; profileId: string }): Promise<unknown>;
		getStatus(taskId: string): Promise<{ task: SuperagentWorkerSnapshot | null }>;
		queueFollowUp(taskId: string, inputId: string, text: string): Promise<void>;
		stop(taskId: string): boolean;
	};
	router: { route(input: { cwd: string; text: string }): Promise<{ profileId: WorkerProfileId; reason: string }> };
};

export function createSuperagentApplication(ports: SuperagentApplicationPorts) {
const { databasePath } = ports;
const assertNodeWritesEnabled = ports.assertWritesEnabled;
const existsSync = ports.exists;
const repository = ports.repository;
const startAutoPilot = ports.worker.start;
const getAutoPilotStatus = ports.worker.getStatus;
const queueAutoPilotFollowup = ports.worker.queueFollowUp;
const stopAutoPilotTask = ports.worker.stop;
const monitoredTickets = new Set<string>();
function json(value: unknown): unknown {
	if (typeof value !== "string") return value ?? null;
	try { return JSON.parse(value) as unknown; } catch { return null; }
}

function listSuperagentNotifications(after = 0, threadId?: string): { notifications: Record<string, unknown>[] } {
	return { notifications: repository.listNotifications(after, threadId) };
}

function listSuperagentTickets(state?: string): { tickets: Record<string, unknown>[] } {
	return { tickets: repository.listTickets(state) };
}

function listSuperagentEvaluations(): { evaluations: Record<string, unknown>[] } {
	return {
		evaluations: repository.listEvaluations().map((entry) => {
			const policy = json(entry.policyJson) as { title?: string; text?: string; verification?: Record<string, boolean> } | null;
			return {
				...entry,
				// Flattened for the review card: the UI should not have to parse JSON to decide whether
				// a candidate is verifiable, and the three recorded facts are the decision.
				title: typeof policy?.title === "string" ? policy.title : null,
				text: typeof policy?.text === "string" ? policy.text : null,
				verification: policy?.verification ?? null,
			};
		}),
	};
}

/** Promote an inferred candidate; the repository enforces the stored verification facts. */
function promoteSuperagentEvaluation(evaluationId: string): { accepted: true; ticket: { id: string; title: string }; assignmentId: string } {
	assertNodeWritesEnabled();
	const assignmentId = `asg-${randomUUID()}`;
	const result = repository.promoteCandidate(evaluationId, {
		ticketId: `cand-${randomUUID()}`,
		assignmentId,
		profileId: "coding",
		createdAt: new Date().toISOString(),
	});
	// Without the monitor the queued assignment would sit untouched until the next daemon restart
	// swept it via recoverQueuedSuperagentTickets — the same treatment every other ticket path gets.
	ensureTicketMonitor(result.ticket.id, assignmentId);
	return { accepted: true, ticket: result.ticket, assignmentId };
}

/** Admit a local explicit request and execute it in an isolated Pi worktree. */
	async function submitSuperagentTicket(conversationId: string, text: string, cwd: string, triggerOrProfile?: SuperagentAdmissionContext["triggerContext"] | string, requestedProfileId = "auto"): Promise<{ accepted: true; duplicate?: boolean; ticket: { id: string; title: string }; profileId: WorkerProfileId; routeReason?: string; candidate?: boolean }> {
	assertNodeWritesEnabled();
	const triggerContext = typeof triggerOrProfile === "object" && triggerOrProfile !== null ? triggerOrProfile as SuperagentAdmissionContext["triggerContext"] : undefined;
	const requested = typeof triggerOrProfile === "string" ? triggerOrProfile : requestedProfileId;
	const input = WorkTicketAdmissionSchema.parse({ conversationId, text, cwd, profileId: "coding" });
	const body = input.text;
	const workspacePath = input.cwd;
	if (triggerContext && !/^[0-9a-f-]{36}$/i.test(triggerContext.firingId)) throw new Error("invalid runtime trigger firing id");
	if (!existsSync(workspacePath)) throw new Error("请先打开一个 Git 项目工作区");
	if (!existsSync(databasePath)) throw new Error(`Aether database not found: ${databasePath}`);
	const ticketId = triggerContext?.firingId ?? randomUUID();
	const existing = repository.getTicket(ticketId);
	if (existing) return { accepted: true, duplicate: true, ticket: { id: existing.id, title: existing.title }, profileId: WorkerRouteDecisionSchema.shape.profileId.parse(existing.profileId) };
	const routed = requested === "auto"
		? WorkerRouteDecisionSchema.parse(await ports.router.route({ cwd: workspacePath, text: body }))
		: { profileId: WorkTicketAdmissionSchema.parse({ conversationId, text: body, cwd: workspacePath, profileId: requested }).profileId, reason: "Worker profile explicitly selected." };
	const admission = WorkTicketAdmissionSchema.parse({ conversationId, text: body, cwd: workspacePath, profileId: routed.profileId });
	const threadId = admission.conversationId;
	const triggerId = ticketId;
	const assignmentId = randomUUID();
	const now = new Date().toISOString();
	const title = body.split(/\r?\n/)[0]!.trim().slice(0, 180) || "SuperAgent task";
	// The two-level gate only for triggers whose event actor cannot be verified: their payload is
	// data that claims to be a task, and it becomes an inferred candidate instead of a ticket.
	// A trigger sourced from the local user's own configured rules carries that user's intent and
	// admits directly. Nothing starts until the candidate is promoted.
	if (triggerContext && triggerContext.actorVerified === false) {
		const candidateResult = repository.admitCandidate({
			id: ticketId, source: `runtime_trigger:${triggerContext.sourceTopic}`, threadId, cwd: workspacePath,
			title, text: body, profileId: admission.profileId,
			verification: { actorVerified: false, threadOwned: true, noSelfAssertedInstructions: true },
			createdAt: now,
		});
		if (candidateResult.duplicate) return { accepted: true, duplicate: true, ticket: { id: ticketId, title }, profileId: routed.profileId };
		// Nothing is queued, nothing runs, until a person verifies it.
		return { accepted: true, ticket: { id: ticketId, title }, profileId: routed.profileId, candidate: true as const, ...(requested === "auto" ? { routeReason: routed.reason } : {}) };
	}
	const admissionResult = repository.admitTicket({ ticketId, assignmentId, threadId, text: body, cwd: workspacePath, title, profileId: admission.profileId, route: { requested: requested === "coding" || requested === "review" ? requested : "auto", reason: routed.reason }, triggerContext, createdAt: now });
	if (admissionResult.duplicate) return { accepted: true, duplicate: true, ticket: admissionResult.ticket, profileId: routed.profileId, ...(requested === "auto" ? { routeReason: routed.reason } : {}) };
	try {
		await startAutoPilot({ taskId: ticketId, cwd: workspacePath, prompt: body, profileId: admission.profileId });
		ensureTicketMonitor(ticketId, assignmentId);
	} catch (error) {
		finishSuperagentTicket(ticketId, assignmentId, "failed", error instanceof Error ? error.message : String(error));
	}
	return { accepted: true, ticket: { id: ticketId, title }, profileId: admission.profileId, ...(requested === "auto" ? { routeReason: routed.reason } : {}) };
}

function finishSuperagentTicket(ticketId: string, assignmentId: string, status: "ended" | "failed", message: string, recoverPriorEpoch = false): void {
	if (!existsSync(databasePath)) return;
	try { repository.finishTicket({ ticketId, assignmentId, status, message, updatedAt: new Date().toISOString(), recoverPriorEpoch }); }
	catch { /* the monitor is best-effort; durable queue recovery handles the next daemon start */ }
}

function ensureTicketMonitor(ticketId: string, assignmentId: string): void {
	if (monitoredTickets.has(ticketId)) return;
	monitoredTickets.add(ticketId);
	void monitorSuperagentTicket(ticketId, assignmentId).finally(() => monitoredTickets.delete(ticketId));
}

async function monitorSuperagentTicket(ticketId: string, assignmentId: string): Promise<void> {
	for (;;) {
		await new Promise((resolve) => setTimeout(resolve, 1000));
		if (!existsSync(databasePath)) return;
		if (repository.isTicketStopped(ticketId)) return;
		let task;
		try { ({ task } = await getAutoPilotStatus(ticketId)); }
		catch (error) { finishSuperagentTicket(ticketId, assignmentId, "failed", error instanceof Error ? error.message : String(error)); return; }
		if (!task) { finishSuperagentTicket(ticketId, assignmentId, "failed", "Pi work item disappeared before completion."); return; }
		if (task.followUpResults?.length) {
			repository.completeInputs(task.followUpResults);
		}
		const progress = task.status === "queued" ? "排队中" : task.status === "creating_worktree" ? "准备工作区" : task.status === "testing" ? "验证" : task.status === "planning" ? "制定计划" : "执行任务";
		if (["queued", "planning", "creating_worktree", "executing", "testing", "diagnosing", "finalizing"].includes(task.status)) {
			const now = new Date().toISOString();
			repository.updateWorkerProgress({ ticketId, assignmentId, phase: progress, message: task.logs.at(-1) ?? "Pi 正在执行任务", status: task.status === "queued" ? "queued" : "running", updatedAt: now });
			continue;
		}
		if (task.status === "ready_for_review") {
			const queued = repository.countPendingInputs(ticketId);
			if (queued) { await new Promise((resolve) => setTimeout(resolve, 300)); continue; }
			finishSuperagentTicket(ticketId, assignmentId, "ended", `${task.summary ?? "Pi completed the request."}\n\nChanges are preserved in isolated branch ${task.branch} (${task.worktreePath}) for review.`);
			return;
		}
		finishSuperagentTicket(ticketId, assignmentId, "failed", task.error ?? `Pi work item ended with state ${task.status}.`);
		return;
	}
}

function recoverInterruptedSuperagentTickets(): number {
	if (!existsSync(databasePath)) return 0;
	const rows = repository.listInterruptedTickets();
	for (const row of rows) finishSuperagentTicket(row.ticketId, row.assignmentId, "failed", "Node daemon restarted before this Pi worker completed. The isolated worktree is preserved for review.", true);
	return rows.length;
}

/** Resume durable queued admissions after the process-local worker queue is rebuilt. */
async function recoverQueuedSuperagentTickets(): Promise<number> {
	if (!existsSync(databasePath)) return 0;
	const rows = repository.listQueuedTickets();
	let recovered = 0;
	for (const row of rows) {
		try {
			const mandate = json(row.mandate) as { scope?: unknown } | null;
			if (!row.cwd || typeof mandate?.scope !== "string") throw new Error("Queued ticket is missing its workspace or mandate scope.");
			repository.markQueuedTicketRecovered(row.ticketId, new Date().toISOString());
			await startAutoPilot({ taskId: row.ticketId, cwd: row.cwd, prompt: mandate.scope, profileId: row.profileId ?? "coding" });
			ensureTicketMonitor(row.ticketId, row.assignmentId);
			recovered += 1;
		} catch (error) {
			finishSuperagentTicket(row.ticketId, row.assignmentId, "failed", error instanceof Error ? error.message : String(error));
		}
	}
	return recovered;
}

function reviewSuperagentEvaluation(id: string, dismiss = false): { success: boolean } {
	return { success: repository.reviewEvaluation(id, dismiss) };
}

function acknowledgeSuperagentNotification(sequence: number, threadId: string): { acknowledged: boolean } {
	return { acknowledged: repository.acknowledgeNotification(sequence, threadId) };
}

function manageSuperagentInput(ticketId: string, inputId: string, text: string): { accepted: boolean; duplicate: boolean } {
	assertNodeWritesEnabled();
	const body = text.trim();
	if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(inputId) || !body || Buffer.byteLength(body) > 32_000) throw new Error("invalid input id or text");
	return repository.manageInput({ ticketId, inputId, body, createdAt: new Date().toISOString() });
}

/** Queue a conversation-bound follow-up and dispatch it into the Pi worker. */
async function enqueueSuperagentFollowUp(ticketId: string, conversationId: string, inputId: string, text: string): Promise<Record<string, unknown>> {
	assertNodeWritesEnabled();
	const body = text.trim();
	if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(inputId) || !body || Buffer.byteLength(body) > 32_000) throw new Error("追问内容不能为空、不能超过 32000 字节，且需提供有效的 inputId");
	const admission = repository.admitFollowUp({ ticketId, conversationId, inputId, body, createdAt: new Date().toISOString() });
	const response: Record<string, unknown> = { accepted: true, duplicate: admission.duplicate, inputId, ticketId, input: admission.input };
	if (admission.duplicate && admission.input.state !== "pending") return response;
	try {
		await queueAutoPilotFollowup(ticketId, inputId, body);
		const taskStatus = (await getAutoPilotStatus(ticketId)).task?.status;
		const queued = taskStatus === "queued";
		const assignmentId = repository.markFollowUpDispatched({ ticketId, inputId, queued, updatedAt: new Date().toISOString() });
		if (assignmentId) ensureTicketMonitor(ticketId, assignmentId);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		repository.failFollowUp(inputId, message);
		return { ...response, accepted: false, input: { id: inputId, ticket_id: ticketId, body, state: "failed", result: message } };
	}
	return { ...response, input: repository.getInput(inputId) };
}

function closeSuperagentTicket(ticketId: string): { success: boolean } {
	assertNodeWritesEnabled();
	return { success: repository.closeTicket(ticketId, new Date().toISOString()) };
}

function stopSuperagentTicket(ticketId: string): { success: boolean; ticketId: string } {
	assertNodeWritesEnabled();
	const changed = repository.stopTicket(ticketId, new Date().toISOString());
	if (changed) stopAutoPilotTask(ticketId);
	return { success: changed, ticketId };
}

return {
	listSuperagentNotifications, listSuperagentTickets, listSuperagentEvaluations,
	submitSuperagentTicket, recoverInterruptedSuperagentTickets, recoverQueuedSuperagentTickets,
	reviewSuperagentEvaluation, acknowledgeSuperagentNotification, manageSuperagentInput,
	enqueueSuperagentFollowUp, closeSuperagentTicket, stopSuperagentTicket,
	promoteSuperagentEvaluation,
	ensureTicketMonitor,
};
}
