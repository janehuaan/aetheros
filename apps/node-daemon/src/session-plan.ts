import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { assertNodeWritesEnabled, dataDir } from "./paths.js";

export const SESSION_PLAN_ID = /^[A-Za-z0-9._-]{1,128}$/;
export const MAX_PLAN_STEPS = 8;

export type SessionPlanStatus = "pending" | "in_progress" | "completed";

export type SessionPlanStep = {
	content: string;
	status: SessionPlanStatus;
	activeForm?: string;
	level?: 0 | 1;
	result?: string;
};

export type SessionPlan = {
	updatedAt: string;
	sessionId: string;
	goal: string;
	successCriteria: string;
	explanation?: string;
	todos: SessionPlanStep[];
};

export type UpdatePlanInput = {
	steps: Array<{ title: string; status: SessionPlanStatus }>;
	explanation?: string;
};

function defaultRoot(): string {
	return process.env.AETHER_DIR?.trim() || dataDir;
}

function planDir(root = defaultRoot()): string {
	return join(root, "plans");
}

export function sessionPlanPath(sessionId: string, root = defaultRoot()): string {
	if (!SESSION_PLAN_ID.test(sessionId)) throw new Error("invalid session id for plan board");
	return join(planDir(root), `${sessionId}.json`);
}

function clip(value: unknown, max: number): string {
	return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function asStatus(value: unknown): SessionPlanStatus | undefined {
	return value === "pending" || value === "in_progress" || value === "completed" ? value : undefined;
}

function normalizePlan(raw: unknown, sessionId: string): SessionPlan | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const source = raw as Record<string, unknown>;
	const todos = Array.isArray(source.todos) ? source.todos.flatMap((item) => {
		if (!item || typeof item !== "object" || Array.isArray(item)) return [];
		const step = item as Record<string, unknown>;
		const content = clip(step.content ?? step.title, 200);
		const status = asStatus(step.status) ?? "pending";
		if (!content) return [];
		return [{
			content,
			status,
			...(clip(step.activeForm, 80) ? { activeForm: clip(step.activeForm, 80) } : {}),
			...(step.level === 1 ? { level: 1 as const } : { level: 0 as const }),
			...(clip(step.result, 300) ? { result: clip(step.result, 300) } : {}),
		}];
	}) : Array.isArray(source.steps) ? source.steps.flatMap((item) => {
		if (!item || typeof item !== "object" || Array.isArray(item)) return [];
		const step = item as Record<string, unknown>;
		const content = clip(step.title ?? step.content, 200);
		const status = asStatus(step.status) ?? "pending";
		if (!content) return [];
		return [{ content, status, level: 0 as const }];
	}) : [];
	const explanation = clip(source.explanation, 300);
	const goal = clip(source.goal, 300) || explanation || todos[0]?.content || "";
	const successCriteria = clip(source.successCriteria, 400) || "All plan steps are completed.";
	if (!goal || todos.length === 0) return undefined;
	return {
		updatedAt: typeof source.updatedAt === "string" ? source.updatedAt : new Date().toISOString(),
		sessionId,
		goal,
		successCriteria,
		...(explanation ? { explanation } : {}),
		todos: todos.slice(0, MAX_PLAN_STEPS),
	};
}

export async function readSessionPlan(sessionId: string, root = defaultRoot()): Promise<SessionPlan | undefined> {
	if (!SESSION_PLAN_ID.test(sessionId)) return undefined;
	try {
		return normalizePlan(JSON.parse(await readFile(sessionPlanPath(sessionId, root), "utf8")), sessionId);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

export async function writeSessionPlan(plan: SessionPlan, root = defaultRoot()): Promise<SessionPlan> {
	assertNodeWritesEnabled();
	const normalized = normalizePlan(plan, plan.sessionId);
	if (!normalized) throw new Error("session plan requires a goal and at least one step");
	await mkdir(planDir(root), { recursive: true, mode: 0o700 });
	const target = sessionPlanPath(normalized.sessionId, root);
	const temporary = `${target}.${process.pid}.tmp`;
	const next = { ...normalized, updatedAt: new Date().toISOString() };
	try {
		await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
		await rename(temporary, target);
	} catch (error) {
		await rm(temporary, { force: true }).catch(() => undefined);
		throw error;
	}
	return next;
}

export async function deleteSessionPlan(sessionId: string, root = defaultRoot()): Promise<void> {
	if (!SESSION_PLAN_ID.test(sessionId)) return;
	assertNodeWritesEnabled();
	await rm(sessionPlanPath(sessionId, root), { force: true });
}

function currentStepIndex(plan: SessionPlan): number {
	const active = plan.todos.findIndex((step) => step.status === "in_progress");
	if (active >= 0) return active;
	const pending = plan.todos.findIndex((step) => step.status === "pending");
	return pending >= 0 ? pending : plan.todos.length - 1;
}

export function formatSessionPlanBody(plan: SessionPlan | undefined): string {
	if (!plan) {
		return [
			"No active session plan.",
			"Before multi-step work or any file edit, call update_plan with ordered steps and mark the current step in_progress.",
			"Simple one-shot questions may skip the plan. File edits may not.",
		].join("\n");
	}
	const current = currentStepIndex(plan);
	return [
		"Session plan for this turn. Treat it as the working memory for goal, progress, and next step.",
		`Goal: ${plan.goal}`,
		`Done when: ${plan.successCriteria}`,
		`Current step: ${current + 1}. ${plan.todos[current]?.content ?? ""}`,
		"Steps:",
		...plan.todos.map((step, index) => {
			const mark = step.status === "completed" ? "completed" : step.status === "in_progress" ? "in_progress" : "pending";
			return `${index + 1}. [${mark}] ${step.content}`;
		}),
		"After each step, call update_plan again with the full step list. If the user changes the goal, rewrite the plan before continuing.",
	].join("\n");
}

export function formatSessionPlanContext(plan: SessionPlan | undefined): string {
	return `<aether_plan>\n${formatSessionPlanBody(plan)}\n</aether_plan>`;
}

export function planToUiPayload(plan: SessionPlan): { steps: Array<{ title: string; status: SessionPlanStatus }>; explanation?: string; updatedAt: number } {
	return {
		steps: plan.todos.map((step) => ({ title: step.content, status: step.status })),
		...(plan.explanation ? { explanation: plan.explanation } : {}),
		updatedAt: Date.parse(plan.updatedAt) || Date.now(),
	};
}

export async function saveSessionPlanFromUpdate(sessionId: string, input: UpdatePlanInput, root = defaultRoot()): Promise<SessionPlan> {
	const steps = (input.steps ?? []).map((step) => ({
		content: clip(step.title, 200),
		status: asStatus(step.status) ?? "pending",
		level: 0 as const,
	})).filter((step) => step.content);
	if (steps.length === 0) throw new Error("Plan requires at least one step.");
	if (steps.length > MAX_PLAN_STEPS) throw new Error(`Plan allows at most ${MAX_PLAN_STEPS} steps.`);
	if (!steps.some((step) => step.status === "in_progress") && steps.some((step) => step.status === "pending")) {
		const firstPending = steps.find((step) => step.status === "pending");
		if (firstPending) firstPending.status = "in_progress";
	}
	const explanation = clip(input.explanation, 300);
	const current = steps.find((step) => step.status === "in_progress") ?? steps.find((step) => step.status === "pending") ?? steps[0]!;
	return writeSessionPlan({
		updatedAt: new Date().toISOString(),
		sessionId,
		goal: explanation || current.content,
		successCriteria: explanation || "All plan steps are completed.",
		...(explanation ? { explanation } : {}),
		todos: steps,
	}, root);
}

export function planRequiredForTool(toolName: string): boolean {
	return toolName === "write" || toolName === "edit";
}
