/**
 * Live registry for /btw side agents and writable worktree tasks. The tree is
 * intentionally in-memory (a running process owns it); the durable result still
 * lives in the conversation journal / Auto-Pilot task files.
 */

export type SubagentNode = {
	id: string;
	parentId: string | null;
	kind: "task" | "tool" | "message" | "step";
	title: string;
	detail?: string;
	status: "running" | "done" | "failed";
	isError?: boolean;
	at: number;
};

export type SubagentTask = {
	id: string;
	parentId: string | null;
	kind: "readonly" | "write" | "swarm";
	title: string;
	sessionId?: string;
	status: "running" | "done" | "failed";
	startedAt: number;
	finishedAt?: number;
	summary?: string;
	nodes: SubagentNode[];
};

const tasks = new Map<string, SubagentTask>();
let publisher: ((task: SubagentTask) => void) | undefined;
const MAX_TASKS = 50;

export function setSubagentPublisher(fn: ((task: SubagentTask) => void) | undefined): void {
	publisher = fn;
}

function publish(task: SubagentTask): void {
	try { publisher?.(task); } catch { /* observability must not break the task */ }
}

export function createSubagent(input: {
	id: string;
	parentId?: string | null;
	kind: SubagentTask["kind"];
	title: string;
	sessionId?: string;
}): SubagentTask {
	const task: SubagentTask = {
		id: input.id,
		parentId: input.parentId ?? null,
		kind: input.kind,
		title: input.title.slice(0, 200),
		sessionId: input.sessionId,
		status: "running",
		startedAt: Date.now(),
		nodes: [{ id: input.id, parentId: null, kind: "task", title: input.title.slice(0, 200), status: "running", at: Date.now() }],
	};
	tasks.set(task.id, task);
	if (tasks.size > MAX_TASKS) {
		for (const [id, old] of tasks) {
			if (old.status !== "running") { tasks.delete(id); if (tasks.size <= MAX_TASKS) break; }
		}
	}
	publish(task);
	return task;
}

export function addSubagentNode(taskId: string, node: Omit<SubagentNode, "id" | "parentId" | "at"> & { id?: string; parentId?: string | null; at?: number }): void {
	const task = tasks.get(taskId);
	if (!task) return;
	const entry: SubagentNode = {
		id: node.id ?? `${taskId}-n${task.nodes.length}`,
		parentId: node.parentId ?? task.id,
		kind: node.kind,
		title: node.title.slice(0, 300),
		...(node.detail ? { detail: node.detail.slice(0, 2400) } : {}),
		status: node.status,
		...(node.isError ? { isError: true } : {}),
		at: node.at ?? Date.now(),
	};
	task.nodes.push(entry);
	if (task.nodes.length > 200) task.nodes.splice(1, task.nodes.length - 200);
	publish(task);
}

export function updateSubagent(taskId: string, patch: Partial<Pick<SubagentTask, "status" | "summary" | "finishedAt">>): void {
	const task = tasks.get(taskId);
	if (!task) return;
	Object.assign(task, patch);
	const root = task.nodes[0];
	if (root) Object.assign(root, { status: patch.status ?? root.status, ...(patch.summary ? { detail: patch.summary.slice(0, 2400) } : {}) });
	publish(task);
}

export function getSubagentTree(): SubagentTask[] {
	return [...tasks.values()].sort((a, b) => b.startedAt - a.startedAt);
}
