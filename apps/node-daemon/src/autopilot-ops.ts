import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { existsSync, realpathSync } from "node:fs";
import { getDaemonEpoch } from "./database.js";
import { assertNodeWritesEnabled, dataDir, databasePath } from "./paths.js";
import { claimTaskResume, claimTaskRun, createStepRun, enqueueTicketTaskRuntimeRun, ensureTicketTaskRuntime, finishStepRun, finishTicketTaskRuntime, getTask as getTaskRuntime, getTaskStepCheckpointLineage, ticketRuntimeTaskId } from "./task-ops.js";
import { createFilesystemCapabilityTools, executeGatedCommand } from "./agent/capability-gateway.js";
import { runPiTurn } from "./agent/pi.js";
import { beginExecutionMandate, closeExecutionMandate, registerMandateRevocationHandler } from "./authorization-ops.js";
import { appendAgentMessage, readAgentHistory } from "./journal.js";
import { createSuperagentSupervisor, getWorkerProfile, listSuperagentWorkerRuns, loadSuperagentWorkerRun, resolveWorkerIterationLimit, saveSuperagentWorkerRun, updateWorkTicket, writeSuperagentWorkerRun, type SupervisorLane, type WorkerProfileId } from "@aether/superagent";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { getConfiguredWorkerProfile } from "./worker-profile-config.js";

type AutoPilotStep = { id: string; name: string; status: "pending" | "running" | "passed" | "failed" | "skipped"; detail?: string; startedAt?: string; finishedAt?: string; error?: string };
type AutoPilotTask = {
	taskId: string; cwd: string; prompt: string; worktreePath: string; branch: string; baseBranch: string;
	profileId: WorkerProfileId;
	status: string; currentIteration: number; maxIterations: number; steps: AutoPilotStep[]; logs: string[];
	totalTokensUsed: number; totalToolCalls: number; maxTotalTokens: number; maxTotalToolCalls: number; deadlineAt: string;
	queueLane?: SupervisorLane; worktreeReady?: boolean;
	discoveredIssues: Array<{ dimension: "test" | "typecheck" | "lint" | "build"; command: string; exitCode: number; output: string; summary: string }>;
	testCommand?: string; changedFiles?: string[]; diff?: string; totalIssuesResolved?: number;
	sessionId: string; createdAt: string; updatedAt: string; error?: string; summary?: string;
	pendingInstructions?: Array<{ inputId: string; text: string }>;
	followUpResults?: Array<{ inputId: string; result: string }>;
	recovery?: { completed: boolean; note?: string };
};

const taskDir = join(dataDir, "autopilot", "tasks");
const worktreeDir = join(dataDir, "autopilot", "worktrees");
const active = new Map<string, AbortController>();
const activeTasks = new Map<string, AutoPilotTask>();
const MAX_LOGS = 1200;
const MAX_DIFF = 512 * 1024;

const supervisor = createSuperagentSupervisor({
	normalConcurrency: 3,
	humanConcurrency: 1,
	run: async (taskId) => {
		const task = await load(taskId);
		if (task?.status === "queued") {
			const runtimeTaskId = ticketRuntimeTaskId(taskId);
			if (!getTaskRuntime(runtimeTaskId)) { await runAutoPilot(task, new AbortController()); return; }
			const claimed = claimTaskRun(runtimeTaskId, "superagent");
			if (!claimed.isNew) return;
			const runtimeRunId = String(claimed.run.id);
			const stepRunId = createStepRun(runtimeRunId, "superagent-worker");
			const controller = new AbortController();
			let outcome: "succeeded" | "failed" | "cancelled" = "failed";
			let message = "SuperAgent worker ended without a terminal state.";
			try {
				await runAutoPilot(task, controller, stepRunId);
				const completed = await load(taskId);
				if (completed?.status === "ready_for_review") { outcome = "succeeded"; message = completed.summary ?? "SuperAgent worker completed and is ready for review."; }
				else if (completed?.status === "cancelled") { outcome = "cancelled"; message = completed.error ?? "SuperAgent worker was cancelled."; }
				else message = completed?.error ?? `SuperAgent worker ended in ${completed?.status ?? "unknown"}.`;
				finishStepRun(stepRunId, outcome === "succeeded" ? "succeeded" : outcome === "cancelled" ? "cancelled" : "failed", outcome === "succeeded" ? undefined : message);
				finishTicketTaskRuntime({ taskId: runtimeTaskId, runId: runtimeRunId, outcome: { status: outcome, ...(outcome === "succeeded" ? { result: message } : { error: message }), exitCode: outcome === "succeeded" ? 0 : outcome === "cancelled" ? -1 : 1 } });
			} catch (error) {
				message = error instanceof Error ? error.message : String(error);
				finishStepRun(stepRunId, "failed", message);
				finishTicketTaskRuntime({ taskId: runtimeTaskId, runId: runtimeRunId, outcome: { status: "failed", error: message, exitCode: 1 } });
				throw error;
			}
		}
	},
	onError: (taskId, error) => console.error(`[superagent-supervisor] ${taskId} failed to start: ${error instanceof Error ? error.message : String(error)}`),
});

export function stopAutoPilotTask(taskId: string, expectedRunId?: string): boolean {
	if (expectedRunId) {
		const db = openWorkerDatabase(true);
		try {
			const assignment = db.prepare("SELECT task_run_id AS runId FROM work_assignments WHERE ticket_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1").get(taskId) as { runId?: string } | undefined;
			if (assignment?.runId !== expectedRunId) return false;
		} finally { db.close(); }
	}
	const controller = active.get(taskId);
	if (controller) { controller.abort(new Error("Stopped by user")); return true; }
	if (!supervisor.cancel(taskId)) return false;
	void load(taskId).then(async (task) => {
		if (!task) return;
		task.status = "cancelled";
		task.error = "Stopped before a worker slot became available.";
		pushLog(task, task.error);
		await persist(task);
	}).catch((error) => console.error(`[superagent-supervisor] could not persist queued cancellation: ${error instanceof Error ? error.message : String(error)}`));
	return true;
}

async function enqueueAutoPilot(task: AutoPilotTask, lane: SupervisorLane = "normal"): Promise<void> {
	ensureTicketTaskRuntime({ ticketId: task.taskId, title: task.prompt.split(/\r?\n/u)[0]?.slice(0, 180) || "SuperAgent task", prompt: task.prompt, cwd: task.cwd, createdAt: task.createdAt });
	task.status = "queued";
	task.queueLane = lane;
	await persist(task);
	if (!supervisor.enqueue(task.taskId, lane)) throw new Error(`Auto-Pilot task is already queued or running: ${task.taskId}`);
}

/** Prepare the Worker, Ticket, and assignment in the Task Runtime's recovery transaction. */
export function prepareTicketTaskRecovery(db: DatabaseSync, taskRecord: Record<string, unknown>, run: Record<string, unknown>): void {
	const ticketId = String(taskRecord.id).slice("ticket-".length);
	const task = loadSuperagentWorkerRun(db, ticketId) as AutoPilotTask | null;
	if (!task) throw new Error(`Worker checkpoint is missing for Ticket ${ticketId}`);
	const assignment = db.prepare("SELECT id,profile_id AS profileId FROM work_assignments WHERE ticket_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1").get(ticketId) as { id: string; profileId: WorkerProfileId } | undefined;
	if (!assignment) throw new Error(`Worker assignment is missing for Ticket ${ticketId}`);
	if (active.has(ticketId)) throw new Error("Auto-Pilot task is already running");
	if (task.status === "merged" || task.status === "discarded") throw new Error(`Cannot resume Auto-Pilot task in state ${task.status}`);
	if (task.worktreeReady) {
		if (realpathSync(requireGit(task.worktreePath, ["rev-parse", "--show-toplevel"])) !== realpathSync(task.worktreePath)
			|| realpathSync(task.worktreePath) === realpathSync(task.cwd)) throw new Error("Worker recovery requires the original isolated worktree");
		if (requireGit(task.worktreePath, ["branch", "--show-current"]) !== task.branch) throw new Error("Worker worktree is on a different branch");
	}
	const checkpoint = typeof run.resumeFromRunId === "string"
		? getTaskStepCheckpointLineage(run.resumeFromRunId, db).find((step) => step.stepId === "superagent-worker")
		: undefined;
	const completed = checkpoint?.status === "succeeded";
	const profile = getWorkerProfile(assignment.profileId);
	task.profileId = profile.id;
	task.currentIteration ??= 0;
	task.maxIterations ??= profile.maxIterations;
	task.totalTokensUsed ??= 0;
	task.totalToolCalls ??= 0;
	task.maxTotalTokens ??= profile.maxTotalTokens;
	task.maxTotalToolCalls ??= profile.maxTotalToolCalls;
	if (!completed && task.currentIteration >= profile.maxIterations) throw new Error(`${profile.label} iteration limit reached`);
	if (!completed && (task.totalTokensUsed >= task.maxTotalTokens || task.totalToolCalls >= task.maxTotalToolCalls)) throw new Error("Worker execution budget is exhausted");
	const now = new Date().toISOString();
	task.recovery = { completed, ...(checkpoint?.error ? { note: checkpoint.error } : {}) };
	task.maxIterations = Math.min(profile.maxIterations, Math.max(task.maxIterations, task.currentIteration + 1));
	task.deadlineAt = new Date(Date.now() + profile.maxDurationMs).toISOString();
	task.status = "queued";
	task.queueLane = "human";
	task.updatedAt = now;
	delete task.error;
	pushLog(task, completed ? "Queued finalization of the user-verified Worker checkpoint." : "Queued recovery in the original isolated worktree with the saved Pi history.");
	writeSuperagentWorkerRun(db, task);
	if (!updateWorkTicket(db, { id: ticketId, state: "open", assignmentState: "queued", updatedAt: now, allowReopen: true, recoverPriorEpoch: true })) throw new Error("Ticket changed before Worker recovery admission");
	db.prepare("UPDATE work_assignments SET state='queued',task_id=?,task_run_id=?,updated_at=? WHERE id=?")
		.run(taskRecord.id as string, run.id as string, now, assignment.id);
	db.prepare("DELETE FROM key_values WHERE key=?").run(`superagent:error:${ticketId}`);
}

/** Rebuild the process-local queue after the durable admission has committed. */
export function dispatchTicketTaskRun(run: Record<string, unknown>): { ticketId: string; assignmentId: string } {
	const ticketId = String(run.taskId).slice("ticket-".length);
	const db = openWorkerDatabase(true);
	let assignment: { id: string } | undefined;
	try { assignment = db.prepare("SELECT id FROM work_assignments WHERE ticket_id=? AND task_run_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1").get(ticketId, run.id as string) as { id: string } | undefined; }
	finally { db.close(); }
	if (!assignment) throw new Error(`Worker assignment is missing for Task Run ${String(run.id)}`);
	if (run.status === "queued") {
		supervisor.enqueue(ticketId, "human");
		supervisor.pump();
	}
	return { ticketId, assignmentId: assignment.id };
}

/** The desktop's Run action uses the same Worker queue and recovery rules as resume. */
export function queueTicketTaskRun(taskRecord: Record<string, unknown>): Record<string, unknown> {
	assertNodeWritesEnabled();
	const db = openWorkerDatabase();
	try {
		const latest = db.prepare("SELECT id,status FROM task_runs WHERE task_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1").get(taskRecord.id as string) as { id: string; status: string } | undefined;
		if (latest?.status === "interrupted") return claimTaskResume(latest.id, prepareTicketTaskRecovery).run;
		db.exec("BEGIN IMMEDIATE");
		try {
			const existing = db.prepare("SELECT id FROM task_runs WHERE task_id=? AND status IN ('queued','running') LIMIT 1").get(taskRecord.id as string);
			const runtime = enqueueTicketTaskRuntimeRun(db, { ticketId: String(taskRecord.id).slice("ticket-".length), createdAt: new Date().toISOString(), epoch: getDaemonEpoch() });
			const run = db.prepare(`SELECT id,task_id AS taskId,status,trigger,resume_from_run_id AS resumeFromRunId,
				created_at AS createdAt,started_at AS startedAt,finished_at AS finishedAt,exit_code AS exitCode,
				result,error,attempt,revision,epoch FROM task_runs WHERE id=?`).get(runtime.runId) as Record<string, unknown>;
			if (!existing) prepareTicketTaskRecovery(db, taskRecord, run);
			db.exec("COMMIT");
			return run;
		} catch (error) { db.exec("ROLLBACK"); throw error; }
	} finally { db.close(); }
}

function git(cwd: string, args: string[], timeout = 30_000): { ok: boolean; stdout: string; stderr: string } {
	const result = spawnSync("git", args, { cwd, encoding: "utf8", timeout, maxBuffer: 16 * 1024 * 1024, windowsHide: true });
	return { ok: !result.error && result.status === 0, stdout: result.stdout ?? "", stderr: result.error?.message ?? result.stderr ?? "" };
}
function requireGit(cwd: string, args: string[]): string {
	const result = git(cwd, args);
	if (!result.ok) throw new Error(result.stderr.trim() || `git ${args.join(" ")} failed`);
	return result.stdout.trim();
}
function validId(value: unknown): value is string { return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value); }
function pushLog(task: AutoPilotTask, text: string): void {
	for (const line of text.split(/\r?\n/)) {
		if (!line) continue;
		task.logs.push(line.slice(0, 2000));
	}
	if (task.logs.length > MAX_LOGS) task.logs.splice(0, task.logs.length - MAX_LOGS);
}
function openWorkerDatabase(readOnly = false): DatabaseSync {
	const db = new DatabaseSync(databasePath, { readOnly });
	db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
	return db;
}
let publishAutoPilotTask: ((task: AutoPilotTask) => void) | undefined;

export function setAutoPilotTaskPublisher(publish: (task: AutoPilotTask) => void): void {
	publishAutoPilotTask = publish;
}

async function persist(task: AutoPilotTask): Promise<void> {
	task.updatedAt = new Date().toISOString();
	const db = openWorkerDatabase();
	try { saveSuperagentWorkerRun(db, task); } finally { db.close(); }
	publishAutoPilotTask?.(task);
}
async function load(taskId: string): Promise<AutoPilotTask | null> {
	if (!validId(taskId)) throw new Error("taskId must be a UUID");
	const db = openWorkerDatabase(true);
	try {
		const task = loadSuperagentWorkerRun(db, taskId) as AutoPilotTask | null;
		if (task && task.taskId !== taskId) throw new Error("Worker run identity does not match its key");
		return task;
	} finally { db.close(); }
}
function setStep(task: AutoPilotTask, id: string, status: AutoPilotStep["status"], detail?: string, error?: string): void {
	let step = task.steps.find((item) => item.id === id);
	if (!step) { step = { id, name: id === "plan" ? "Planning" : id === "implement" ? "Implementation" : "Verification", status: "pending" }; task.steps.push(step); }
	step.status = status;
	if (detail !== undefined) step.detail = detail;
	if (error !== undefined) step.error = error;
	if (status === "running") step.startedAt = new Date().toISOString();
	if (["passed", "failed", "skipped"].includes(status)) step.finishedAt = new Date().toISOString();
}
async function refreshDiff(task: AutoPilotTask): Promise<void> {
	const staged = git(task.worktreePath, ["add", "-A"]);
	if (!staged.ok) throw new Error(`Unable to stage isolated worktree changes: ${staged.stderr.trim()}`);
	const changed = requireGit(task.worktreePath, ["diff", "--cached", "--name-only", "-z", task.baseBranch, "--"]);
	task.changedFiles = changed.split("\0").filter(Boolean);
	const diff = git(task.worktreePath, ["diff", "--cached", "--no-ext-diff", "--unified=3", task.baseBranch]);
	task.diff = diff.stdout.slice(0, MAX_DIFF);
}
async function commitWorktree(task: AutoPilotTask): Promise<void> {
	await refreshDiff(task);
	if (!requireGit(task.worktreePath, ["diff", "--cached", "--name-only", "-z"])) return;
	const commit = git(task.worktreePath, ["-c", "user.name=AetherOS", "-c", "user.email=aetheros@localhost", "-c", "core.hooksPath=/dev/null", "commit", "-m", `Auto-Pilot: ${task.prompt.slice(0, 64).replace(/[\r\n]/g, " ")}`]);
	if (!commit.ok) throw new Error(`Unable to commit isolated worktree result: ${commit.stderr.trim()}`);
	pushLog(task, commit.stdout.trim() || "Committed isolated worktree result.");
}
function autoTestCommand(cwd: string): string | undefined {
	try {
		const pkg = JSON.parse(requireGit(cwd, ["show", "HEAD:package.json"])) as { scripts?: Record<string, unknown> };
		if (typeof pkg.scripts?.test !== "string" || !pkg.scripts.test.trim()) return undefined;
		const manager = ["pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb"].find((file) => git(cwd, ["ls-files", "--error-unmatch", file]).ok);
		if (manager === "pnpm-lock.yaml") return "pnpm test";
		if (manager === "yarn.lock") return "yarn test";
		if (manager?.startsWith("bun.lock")) return "bun test";
		return "npm test";
	} catch { return undefined; }
}
function excerpt(text: string): string { return text.length <= 24000 ? text : `${text.slice(0, 12000)}\n… omitted …\n${text.slice(-12000)}`; }

/** Install the repo's dependencies into a fresh worktree so the turn does not
 *  spend its budget on environment setup. Best-effort: a failed install leaves
 *  the turn to install lazily rather than blocking the dispatch. */
async function installWorktreeDeps(worktreePath: string): Promise<void> {
	try {
		const pkg = JSON.parse(requireGit(worktreePath, ["show", "HEAD:package.json"])) as { packageManager?: string };
		if (pkg.packageManager === "yarn@1" || existsSync(join(worktreePath, "yarn.lock"))) {
			const result = git(worktreePath, ["yarn", "install", "--frozen-lockfile", "--silent"], 300_000);
			if (result.ok) return;
		}
	} catch { /* fall through to lazy install in the turn */ }
}

export async function startAutoPilot(input: Record<string, unknown>): Promise<AutoPilotTask> {
	assertNodeWritesEnabled();
	const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
	if (!prompt || Buffer.byteLength(prompt) > 32_000) throw new Error("prompt must be non-empty and at most 32000 bytes");
	const cwd = resolve(typeof input.cwd === "string" && input.cwd.trim() ? input.cwd : process.cwd());
	const profile = await getConfiguredWorkerProfile(input.profileId ?? "coding");
	const repoRoot = requireGit(cwd, ["rev-parse", "--show-toplevel"]);
	const baseBranch = requireGit(repoRoot, ["branch", "--show-current"]) || requireGit(repoRoot, ["rev-parse", "--short", "HEAD"]);
	const taskId = validId(input.taskId) ? input.taskId : randomUUID();
	const existing = await load(taskId);
	if (existing) {
		if (existing.status === "queued") {
			const queued = supervisor.enqueue(taskId, existing.queueLane ?? "normal");
			if (!queued && !active.has(taskId)) supervisor.pump();
		}
		return existing;
	}
	const branch = `aether-autopilot/${taskId}`;
	await mkdir(worktreeDir, { recursive: true, mode: 0o700 });
	if (git(repoRoot, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]).ok) throw new Error(`Auto-Pilot branch already exists: ${branch}`);
	const now = new Date().toISOString();
	// Pre-provision the worktree OUTSIDE the turn budget: creating it and
	// installing dependencies inside runAutoPilot ate the whole turn (an
	// observed run spent 900s in setup with only 4 tool calls done).
	const worktreePath = join(worktreeDir, taskId);
	await mkdir(worktreeDir, { recursive: true, mode: 0o700 });
	const created = git(repoRoot, ["worktree", "add", "-b", `aether-autopilot/${taskId}`, worktreePath, baseBranch], 60_000);
	if (!created.ok) throw new Error(`Unable to create isolated Git worktree: ${created.stderr.trim()}`);
	await installWorktreeDeps(worktreePath);
	const task: AutoPilotTask = {
		taskId, cwd: repoRoot, prompt, worktreePath, branch: `aether-autopilot/${taskId}`, baseBranch, status: "queued", currentIteration: 0, worktreeReady: true,
		profileId: profile.id, maxIterations: resolveWorkerIterationLimit(input.maxIterations, profile), totalTokensUsed: 0, totalToolCalls: 0,
		maxTotalTokens: profile.maxTotalTokens, maxTotalToolCalls: profile.maxTotalToolCalls, deadlineAt: new Date(Date.now() + profile.maxDurationMs).toISOString(), queueLane: "normal", steps: [
			{ id: "plan", name: "Planning", status: "pending" },
			{ id: "implement", name: profile.id === "review" ? "Read-only review" : "Implementation", status: "pending" },
			{ id: "test", name: "Verification", status: "pending" },
		],
		testCommand: !profile.verification ? undefined : typeof input.testCommand === "string" && input.testCommand.trim() ? input.testCommand.trim().slice(0, 2000) : autoTestCommand(repoRoot),
		discoveredIssues: [], totalIssuesResolved: 0, diff: "", changedFiles: [], sessionId: randomUUID(), logs: [`Queued from ${baseBranch}; isolated worktree will be created when a worker slot is available.`], createdAt: now, updatedAt: now,
	};
	await enqueueAutoPilot(task, "normal");
	return task;
}

async function runAutoPilot(task: AutoPilotTask, controller: AbortController, stepRunId?: string): Promise<void> {
	if (active.has(task.taskId)) return;
	const profile = await getConfiguredWorkerProfile(task.profileId ?? "coding");
	active.set(task.taskId, controller);
	activeTasks.set(task.taskId, task);
	const recovery = task.recovery;
	delete task.recovery;
	try {
		if (!task.worktreeReady) {
			task.status = "creating_worktree";
			pushLog(task, `Creating isolated worktree ${task.worktreePath}.`);
			await persist(task);
			const created = git(task.cwd, ["worktree", "add", "-b", task.branch, task.worktreePath, task.baseBranch], 60_000);
			if (!created.ok) throw new Error(`Unable to create isolated Git worktree: ${created.stderr.trim()}`);
			task.worktreeReady = true;
		}
		task.status = "planning";
		setStep(task, "plan", "passed", `Base branch: ${task.baseBranch}`);
		setStep(task, "implement", "running", `${profile.label} worker is running in the isolated worktree.`);
		let history: AgentMessage[] = await readAgentHistory(task.sessionId);
		let lastSummary = recovery?.completed ? "The user verified the interrupted Worker step completed. Its isolated worktree is preserved for review." : "";
		const firstIteration = recovery?.completed ? task.maxIterations + 1 : task.currentIteration + 1;
		for (let iteration = firstIteration; iteration <= task.maxIterations; iteration += 1) {
			if (controller.signal.aborted) throw controller.signal.reason ?? new Error("Auto-Pilot cancelled");
			const remainingMs = Date.parse(task.deadlineAt) - Date.now();
			const remainingTokens = task.maxTotalTokens - task.totalTokensUsed;
			const remainingToolCalls = task.maxTotalToolCalls - task.totalToolCalls;
			if (remainingMs <= 0) throw new Error(`Auto-Pilot exceeded its ${Math.round(profile.maxDurationMs / 60_000)} minute time budget`);
			if (remainingTokens <= 0) throw new Error(`Auto-Pilot exceeded its ${task.maxTotalTokens}-token budget`);
			if (remainingToolCalls <= 0) throw new Error(`Auto-Pilot exceeded its ${task.maxTotalToolCalls}-tool-call budget`);
			task.currentIteration = iteration;
			task.status = iteration === 1 ? "executing" : "diagnosing";
			await persist(task);
			const previousIssue = task.discoveredIssues.at(-1);
			const followUps = task.pendingInstructions?.splice(0) ?? [];
			const isRecoveryIteration = Boolean(recovery) && iteration === firstIteration;
			const instruction = isRecoveryIteration
				? `${profile.instruction}\n\nResume the original request using the saved Pi history and this isolated worktree. Inspect the current files and completed tool results before continuing.\n\nORIGINAL REQUEST:\n${task.prompt}\n\nRECOVERY REVIEW:\n${recovery?.note ?? "The interrupted step has no unresolved side-effect review."}\n\nPENDING INSTRUCTIONS:\n${followUps.map((item) => item.text).join("\n")}`
				: followUps.length
				? `${profile.instruction}\n\nContinue the user's original request in the isolated Git worktree.\n\nORIGINAL REQUEST:\n${task.prompt}\n\nFOLLOW-UP INSTRUCTIONS:\n${followUps.map((item) => `- ${item.text}`).join("\n")}`
				: iteration === 1
				? `${profile.instruction}\n\nREQUEST:\n${task.prompt}`
				: `The previous verification failed. Diagnose and fix the failure in this isolated worktree, then summarize the repair. Do not merge or modify the base checkout.\n\nREQUEST:\n${task.prompt}\n\nFAILED VERIFICATION:\nCommand: ${previousIssue?.command}\nExit code: ${previousIssue?.exitCode}\nOutput:\n${excerpt(previousIssue?.output ?? "")}`;
			const tools = await createFilesystemCapabilityTools(task.worktreePath);
			let runUsage = { toolCalls: 0, totalTokens: 0, elapsedMs: 0 };
			const checkpointUsage = { toolCalls: 0, totalTokens: 0 };
			let result: Awaited<ReturnType<typeof runPiTurn>>;
			const previousDiffDigest = task.diff ? createHash("sha256").update(task.diff).digest("hex") : createHash("sha256").update("").digest("hex");
			const userMessage: AgentMessage = { role: "user", content: instruction, timestamp: Date.now() };
			await appendAgentMessage(task.sessionId, userMessage);
			try { result = await runPiTurn({ cwd: task.worktreePath, prompt: instruction, tools, codingMode: profile.codingMode, extensionsEnabled: profile.allowExtensions, history, signal: controller.signal,
				workerProfileId: profile.id, workerProfileName: profile.label,
				authorizationSessionId: stepRunId ?? task.sessionId, executionSource: "superagent_worker",
				onCheckpointMessage: async (message) => {
					if (message.role === "assistant") {
						const tokens = message.usage.totalTokens;
						const toolCalls = message.content.filter((part) => part.type === "toolCall").length;
						checkpointUsage.totalTokens += tokens;
						checkpointUsage.toolCalls += toolCalls;
						task.totalTokensUsed += tokens;
						task.totalToolCalls += toolCalls;
						await persist(task);
					}
					if (message.role !== "system") await appendAgentMessage(task.sessionId, message);
				},
				budget: { maxDurationMs: Math.min(15 * 60 * 1000, remainingMs), maxToolCalls: remainingToolCalls, maxTotalTokens: remainingTokens, maxRepeatedToolCalls: 3 },
				onUsage: (usage) => { runUsage = usage; }, onEvent: (event) => {
				const value = event as unknown as Record<string, unknown>;
				if (typeof value.type === "string" && value.type.includes("tool")) pushLog(task, `[Pi] ${value.type}${typeof value.toolName === "string" ? ` ${value.toolName}` : ""}`);
			} }); }
			finally {
				task.totalTokensUsed += Math.max(0, runUsage.totalTokens - checkpointUsage.totalTokens);
				task.totalToolCalls += Math.max(0, runUsage.toolCalls - checkpointUsage.toolCalls);
				await persist(task);
			}
			lastSummary = result.text.trim();
			if (previousIssue && profile.codingMode && followUps.length === 0 && !isRecoveryIteration) {
				await refreshDiff(task);
				const currentDiffDigest = task.diff ? createHash("sha256").update(task.diff).digest("hex") : createHash("sha256").update("").digest("hex");
				if (currentDiffDigest === previousDiffDigest) {
					const reason = `Auto-Pilot stopped after diagnostic iteration ${iteration}: the verification failure remained and the isolated worktree diff made no progress.`;
					pushLog(task, reason);
					throw new Error(reason);
				}
			}
			for (const followUp of followUps) {
				task.followUpResults ??= [];
				task.followUpResults.push({ inputId: followUp.inputId, result: lastSummary || "Pi processed the follow-up." });
			}
			pushLog(task, lastSummary || `Pi completed iteration ${iteration}.`);
			history = [...history, userMessage, ...result.newMessages];
			if (!profile.verification || !task.testCommand) {
				setStep(task, "test", "skipped", profile.verification ? "No explicit or automatically detected test command." : "This Worker Profile does not run shell commands or automated verification.");
				if (profile.codingMode) await refreshDiff(task);
				if (task.pendingInstructions?.length) continue;
				break;
			}
			task.status = "testing";
			setStep(task, "test", "running", `Running ${task.testCommand}`);
			await persist(task);
			try {
				const mandateId = await beginExecutionMandate({ sessionId: stepRunId ?? task.sessionId, source: "autopilot_verification", cwd: task.worktreePath, objective: task.testCommand, codingMode: true });
				let verificationOutcome: "completed" | "failed" | "cancelled" = "failed";
				let result: Awaited<ReturnType<typeof executeGatedCommand>>;
				const unregisterRevocation = registerMandateRevocationHandler(mandateId, () => controller.abort(new Error("Capability grant revoked")));
				try {
					result = await executeGatedCommand(task.worktreePath, task.testCommand, { timeoutSeconds: 600, signal: controller.signal, mandateId });
					verificationOutcome = result.exitCode === 0 ? "completed" : "failed";
				} catch (error) {
					if (controller.signal.aborted) verificationOutcome = "cancelled";
					throw error;
				} finally { unregisterRevocation(); closeExecutionMandate(mandateId, verificationOutcome); }
				pushLog(task, result.output);
				if (result.exitCode === 0) {
					if (task.discoveredIssues.length) task.totalIssuesResolved = Number(task.totalIssuesResolved ?? 0) + task.discoveredIssues.length;
					task.discoveredIssues = [];
					setStep(task, "test", "passed", `Verification passed: ${task.testCommand}`);
					await refreshDiff(task);
					if (task.pendingInstructions?.length) continue;
					break;
				}
				const output = excerpt(result.output);
				task.discoveredIssues.push({ dimension: "test", command: task.testCommand, exitCode: result.exitCode ?? 1, output, summary: output.split(/\r?\n/).filter(Boolean).slice(-4).join("\n") || "Verification command failed." });
				setStep(task, "test", "failed", `Verification failed with exit code ${result.exitCode}.`, output.slice(-2000));
				await refreshDiff(task);
			} catch (error) {
				const output = error instanceof Error ? error.message : String(error);
				task.discoveredIssues.push({ dimension: "test", command: task.testCommand, exitCode: 1, output, summary: output.slice(-500) });
				setStep(task, "test", "failed", "Verification was blocked or failed.", output.slice(-2000));
				await refreshDiff(task);
			}
		}
		if (recovery?.completed) {
			if (profile.codingMode) await refreshDiff(task);
			setStep(task, "test", "passed", "The user verified the interrupted Worker step, including its side effects.");
		}
		if (profile.codingMode && !recovery?.completed && (!task.changedFiles || task.changedFiles.length === 0) && task.discoveredIssues.length === 0) {
			throw new Error("Auto-Pilot could not verify implementation progress: the coding worker produced no workspace changes and no verification issue was resolved.");
		}
		task.status = "finalizing";
		await persist(task);
		if (profile.codingMode) await commitWorktree(task);
		task.summary = lastSummary;
		task.status = "ready_for_review";
		setStep(task, "implement", "passed", profile.id === "review" ? "Read-only review report is ready; the worker made no file changes." : "Implementation is ready for review in the isolated branch.");
		pushLog(task, profile.id === "review" ? "Read-only review finished; no files were changed." : "Auto-Pilot finished; review the diff before merging.");
	} catch (error) {
		task.status = controller.signal.aborted ? "cancelled" : "failed";
		task.error = error instanceof Error ? error.message : String(error);
		pushLog(task, `Auto-Pilot failed: ${task.error}`);
		const running = task.steps.find((step) => step.status === "running");
		if (running) setStep(task, running.id, "failed", running.detail, task.error);
		if (profile.codingMode) try { await refreshDiff(task); } catch { /* retain the last durable snapshot */ }
	} finally {
		await persist(task).catch(() => undefined);
		active.delete(task.taskId);
		activeTasks.delete(task.taskId);
	}
}

export async function queueAutoPilotFollowup(taskId: string, inputId: string, text: string): Promise<void> {
	assertNodeWritesEnabled();
	const body = text.trim();
	if (!validId(taskId) || !validId(inputId) || !body || Buffer.byteLength(body) > 32_000) throw new Error("invalid Auto-Pilot follow-up");
	const current = activeTasks.get(taskId);
	if (active.has(taskId) && (!current || current.status === "finalizing" || current.status === "ready_for_review")) {
		for (let attempt = 0; attempt < 120 && active.has(taskId); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 100));
	}
	const task = activeTasks.get(taskId) ?? await load(taskId);
	if (!task) throw new Error("Auto-Pilot task not found");
	if (task.followUpResults?.some((item) => item.inputId === inputId) || task.pendingInstructions?.some((item) => item.inputId === inputId)) return;
	if (!active.has(taskId) && task.status !== "ready_for_review" && task.status !== "queued") throw new Error(`Cannot follow up Auto-Pilot task in state ${task.status}`);
	const profile = await getConfiguredWorkerProfile(task.profileId ?? "coding");
	if (task.currentIteration + (task.pendingInstructions?.length ?? 0) >= profile.maxIterations) throw new Error(`${profile.label} follow-up iteration limit reached`);
	task.pendingInstructions ??= [];
	task.pendingInstructions.push({ inputId, text: body });
	task.maxIterations = Math.min(profile.maxIterations, Math.max(task.maxIterations, task.currentIteration) + 1);
	if (!active.has(taskId)) {
		setStep(task, "implement", "pending", "Pi will handle the queued follow-up when a human-work slot is available.");
		setStep(task, "test", "pending", "Waiting for follow-up verification.");
		if (task.status === "queued") supervisor.cancel(taskId);
		await enqueueAutoPilot(task, "human");
	} else {
		await persist(task);
	}
}

export async function getAutoPilotStatus(taskId: unknown): Promise<{ task: AutoPilotTask | null }> {
	return { task: await load(taskId as string) };
}

export async function continueAutoPilot(taskId: unknown, additionalIterations: unknown): Promise<AutoPilotTask> {
	assertNodeWritesEnabled();
	const task = await load(taskId as string);
	if (!task) throw new Error("Auto-Pilot task not found");
	if (task.status !== "ready_for_review") throw new Error(`Cannot continue Auto-Pilot task in state ${task.status}`);
	if (active.has(task.taskId)) throw new Error("Auto-Pilot task is already running");
	const profile = await getConfiguredWorkerProfile(task.profileId ?? "coding");
	if (task.currentIteration >= profile.maxIterations) throw new Error(`${profile.label} iteration limit reached`);
	const extra = typeof additionalIterations === "number" && Number.isFinite(additionalIterations) ? Math.max(1, Math.min(5, Math.trunc(additionalIterations))) : 3;
	task.maxIterations = Math.min(task.currentIteration + extra, profile.maxIterations);
	setStep(task, "implement", "pending", "Pi will continue the repair loop when a human-work slot is available.");
	setStep(task, "test", "pending", "Waiting for the next verification run.");
	await enqueueAutoPilot(task, "human");
	return task;
}

/** Requeue only tasks that had not entered the Pi execution phase before daemon exit. */
export async function recoverQueuedAutoPilotTasks(): Promise<number> {
	assertNodeWritesEnabled();
	const db = openWorkerDatabase(true);
	let tasks: AutoPilotTask[];
	try { tasks = listSuperagentWorkerRuns(db, ["queued", "creating_worktree"]) as AutoPilotTask[]; }
	finally { db.close(); }
	let recovered = 0;
	for (const task of tasks) {
		if (task.status === "creating_worktree") {
			task.worktreeReady = git(task.worktreePath, ["rev-parse", "--show-toplevel"]).ok;
			pushLog(task, task.worktreeReady ? "Recovered the created worktree after daemon restart." : "Resuming worktree creation after daemon restart.");
		}
		task.status = "queued";
		await enqueueAutoPilot(task, task.queueLane ?? "normal");
		recovered += 1;
	}
	return recovered;
}

export async function mergeAutoPilot(taskId: unknown): Promise<{ success: boolean; error?: string }> {
	assertNodeWritesEnabled();
	const task = await load(taskId as string);
	if (!task) return { success: false, error: "Auto-Pilot task not found" };
	if (task.status !== "ready_for_review") return { success: false, error: `Task is not ready to merge (${task.status})` };
	if (!task.changedFiles?.length) return { success: false, error: "Auto-Pilot produced no changes" };
	const branch = requireGit(task.cwd, ["branch", "--show-current"]);
	if (branch !== task.baseBranch) return { success: false, error: `Base workspace switched branches (${branch}); return to ${task.baseBranch} before merging.` };
	const dirty = requireGit(task.cwd, ["status", "--porcelain=v1"]);
	if (dirty) return { success: false, error: "Base workspace has local changes. Commit or stash them before merging the isolated Auto-Pilot branch." };
	const merged = git(task.cwd, ["merge", "--no-ff", "--no-edit", task.branch], 60_000);
	if (!merged.ok) {
		git(task.cwd, ["merge", "--abort"]);
		return { success: false, error: merged.stderr.trim() || "Git merge failed; merge was aborted." };
	}
	task.status = "merged";
	task.summary = `${String(task.summary ?? "")}\nMerged ${task.branch} into ${task.baseBranch}.`.trim();
	pushLog(task, merged.stdout.trim() || `Merged ${task.branch} into ${task.baseBranch}.`);
	await persist(task);
	return { success: true };
}

export async function discardAutoPilot(taskId: unknown): Promise<{ success: boolean; error?: string }> {
	assertNodeWritesEnabled();
	const task = await load(taskId as string);
	if (!task) return { success: false, error: "Auto-Pilot task not found" };
	if (active.has(task.taskId)) return { success: false, error: "Stop or wait for the active Auto-Pilot run before discarding it" };
	if (task.status === "merged") return { success: false, error: "Merged Auto-Pilot work cannot be discarded" };
	const removed = git(task.cwd, ["worktree", "remove", "--force", task.worktreePath], 60_000);
	if (!removed.ok) return { success: false, error: removed.stderr.trim() || "Unable to remove Auto-Pilot worktree" };
	git(task.cwd, ["branch", "-D", task.branch]);
	task.status = "discarded";
	pushLog(task, "Discarded the isolated worktree and branch.");
	await persist(task);
	return { success: true };
}

export async function recoverAutoPilotTasks(): Promise<number> {
	assertNodeWritesEnabled();
	await importLegacyAutoPilotTasks();
	const db = openWorkerDatabase(true);
	let tasks: AutoPilotTask[];
	try { tasks = listSuperagentWorkerRuns(db, ["planning", "executing", "testing", "diagnosing", "finalizing"]) as AutoPilotTask[]; }
	finally { db.close(); }
	let recovered = 0;
	for (const task of tasks) {
		let checkpointTokens = 0;
		let checkpointToolCalls = 0;
		for (const message of await readAgentHistory(task.sessionId)) {
			if (message.role !== "assistant") continue;
			const tokens = message.usage?.totalTokens ?? 0;
			checkpointTokens += Number.isFinite(tokens) ? Math.max(0, tokens) : 0;
			checkpointToolCalls += Array.isArray(message.content) ? message.content.filter((part) => part.type === "toolCall").length : 0;
		}
		task.totalTokensUsed = Math.max(task.totalTokensUsed ?? 0, checkpointTokens);
		task.totalToolCalls = Math.max(task.totalToolCalls ?? 0, checkpointToolCalls);
		task.status = "failed"; task.error = "Auto-Pilot was interrupted when the Node daemon stopped.";
		pushLog(task, task.error); await persist(task); recovered += 1;
	}
	return recovered;
}

/** Import pre-SQLite snapshots once, leaving the original JSON files untouched as a recovery backup. */
async function importLegacyAutoPilotTasks(): Promise<void> {
	const db = openWorkerDatabase();
	try {
		if (db.prepare("SELECT 1 FROM runtime_metadata WHERE key='legacy_autopilot_json_imported'").get()) return;
		const files = await readdir(taskDir).catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return [];
			throw error;
		});
		for (const name of files.filter((entry) => entry.endsWith(".json"))) {
			const taskId = name.slice(0, -5);
			if (!validId(taskId)) continue;
			try {
				const task = JSON.parse(await readFile(join(taskDir, name), "utf8")) as AutoPilotTask;
				if (task.taskId !== taskId || !validId(task.taskId)) continue;
				if (!loadSuperagentWorkerRun(db, taskId)) saveSuperagentWorkerRun(db, task);
			} catch (error) {
				console.warn(`[superagent-worker] skipped legacy snapshot ${name}: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		db.prepare("INSERT OR REPLACE INTO runtime_metadata(key,value,updated_at) VALUES('legacy_autopilot_json_imported','1',?)").run(new Date().toISOString());
	} finally { db.close(); }
}
