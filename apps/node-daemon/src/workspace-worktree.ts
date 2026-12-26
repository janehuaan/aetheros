import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";

import { dataDir } from "./paths.js";

/**
 * Per-conversation Git worktrees.
 *
 * Two conversations that share one checkout race on the same files, the same `dist/`, and the same
 * index — a build started by one agent hands the other a half-written tree. A worktree gives each
 * conversation its own branch, its own working files and its own build output, while the commits
 * stay in one repository that can be reviewed and merged deliberately.
 *
 * Swarm lanes already do this for their workers (`swarm-worktree.ts`). This is the same idea for
 * ordinary conversations, with an index that is global rather than per coordinator so the UI can
 * list every isolated checkout the user has open.
 */

export type WorkspaceWorktree = {
	id: string;
	/** Absolute path of the repository the worktree was branched from. */
	repo: string;
	path: string;
	branch: string;
	startPoint: string;
	createdAt: string;
	sessionId?: string;
	/** Uncommitted files, commits ahead of the fork point, and line churn. */
	dirty: number;
	ahead: number;
	insertions: number;
	deletions: number;
	missing: boolean;
};

type WorktreeRecord = {
	id: string;
	repo: string;
	path: string;
	branch: string;
	startPoint: string;
	createdAt: string;
	sessionId?: string;
};

const indexPath = () => join(dataDir, "worktrees", "index.json");

function git(cwd: string, args: string[], timeout = 60_000): { ok: boolean; stdout: string; stderr: string } {
	const result = spawnSync("git", args, { cwd, encoding: "utf8", timeout, maxBuffer: 16 * 1024 * 1024, windowsHide: true });
	return { ok: !result.error && result.status === 0, stdout: result.stdout ?? "", stderr: result.error?.message ?? result.stderr ?? "" };
}

function slug(value: string): string {
	return value.trim().replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "worktree";
}

async function readIndex(): Promise<Record<string, WorktreeRecord>> {
	try {
		const parsed: unknown = JSON.parse(await readFile(indexPath(), "utf8"));
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, WorktreeRecord>;
	} catch { /* nothing isolated yet */ }
	return {};
}

async function writeIndex(index: Record<string, WorktreeRecord>): Promise<void> {
	await mkdir(join(dataDir, "worktrees"), { recursive: true, mode: 0o700 });
	await writeFile(indexPath(), `${JSON.stringify(index, null, 2)}\n`, "utf8");
}

function describe(record: WorktreeRecord): WorkspaceWorktree {
	if (!existsSync(record.path)) {
		return { ...record, dirty: 0, ahead: 0, insertions: 0, deletions: 0, missing: true };
	}
	const dirty = git(record.path, ["status", "--porcelain"]).stdout.split("\n").filter(Boolean).length;
	let insertions = 0;
	let deletions = 0;
	for (const line of git(record.path, ["diff", "--numstat", record.startPoint, "--"]).stdout.split("\n")) {
		const [added, removed] = line.split("\t");
		if (!added || !removed) continue;
		insertions += Number(added) || 0;
		deletions += Number(removed) || 0;
	}
	const ahead = Number(git(record.path, ["rev-list", "--count", `${record.startPoint}..HEAD`]).stdout.trim() || "0");
	return { ...record, dirty, ahead: Number.isFinite(ahead) ? ahead : 0, insertions, deletions, missing: false };
}

/** Absolute path of the repository root, or undefined when the directory is not a Git checkout. */
export function repositoryRoot(cwd: string): string | undefined {
	if (!cwd || !existsSync(cwd)) return undefined;
	if (git(cwd, ["rev-parse", "--is-inside-work-tree"]).stdout.trim() !== "true") return undefined;
	return git(cwd, ["rev-parse", "--show-toplevel"]).stdout.trim() || undefined;
}

/**
 * Create (or reuse) an isolated checkout of `cwd` for one conversation.
 *
 * Idempotent by `id`: a conversation that reconnects after a daemon restart gets the worktree it
 * already had, with its commits and uncommitted edits intact.
 */
export async function createWorkspaceWorktree(input: {
	cwd: string;
	name?: string;
	sessionId?: string;
	baseBranch?: string;
}): Promise<{ worktree: WorkspaceWorktree; reused: boolean; setupHint?: string }> {
	const repo = repositoryRoot(input.cwd);
	if (!repo) throw new Error(`不是一个 Git 仓库，无法隔离：${input.cwd}`);

	const id = slug(input.name || input.sessionId || `wt-${Date.now().toString(36)}`);
	const index = await readIndex();
	const existing = index[id];
	if (existing && existsSync(existing.path)) return { worktree: describe(existing), reused: true };

	const startPoint = input.baseBranch
		|| git(repo, ["branch", "--show-current"]).stdout.trim()
		|| git(repo, ["rev-parse", "HEAD"]).stdout.trim();
	if (!startPoint) throw new Error("无法确定工作区的 Git 起点");

	const branch = `aether/${id}`;
	const path = join(dataDir, "worktrees", `${basename(repo)}-${id}`);
	await mkdir(join(dataDir, "worktrees"), { recursive: true, mode: 0o700 });
	if (existsSync(path)) await rm(path, { recursive: true, force: true });

	const hasBranch = git(repo, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]).ok;
	const created = hasBranch
		? git(repo, ["worktree", "add", path, branch], 180_000)
		: git(repo, ["worktree", "add", "-b", branch, path, startPoint], 180_000);
	if (!created.ok) throw new Error(`无法创建隔离 worktree：${created.stderr.trim() || created.stdout.trim()}`);

	const record: WorktreeRecord = {
		id, repo, path, branch, startPoint,
		createdAt: existing?.createdAt ?? new Date().toISOString(),
		...(input.sessionId ? { sessionId: input.sessionId } : {}),
	};
	index[id] = record;
	await writeIndex(index);
	return {
		worktree: describe(record),
		reused: false,
		// A worktree has no node_modules of its own, and symlinking the original's would make the
		// workspace packages resolve back to the original checkout — exactly what we are isolating.
		setupHint: "新 worktree 没有 node_modules，首次构建前需要在里面跑一次依赖安装（例如 yarn install）。",
	};
}

/** Every isolated checkout, newest first, with the churn that tells the user which one holds work. */
export async function listWorkspaceWorktrees(filter: { repo?: string } = {}): Promise<WorkspaceWorktree[]> {
	const index = await readIndex();
	const repo = filter.repo ? repositoryRoot(filter.repo) ?? filter.repo : undefined;
	return Object.values(index)
		.filter((record) => !repo || record.repo === repo)
		.map(describe)
		.sort((left, right) => right.createdAt.localeCompare(left.createdAt));
}

/**
 * Remove one isolated checkout. Uncommitted work is refused unless `force`, because discarding it
 * silently is exactly the kind of data loss a worktree is supposed to prevent.
 */
export async function removeWorkspaceWorktree(input: { id: string; force?: boolean; deleteBranch?: boolean }): Promise<{ removed: boolean; message: string }> {
	const index = await readIndex();
	const record = index[input.id];
	if (!record) return { removed: false, message: `没有这个 worktree：${input.id}` };
	if (existsSync(record.path)) {
		const dirty = git(record.path, ["status", "--porcelain"]).stdout.trim();
		if (dirty && !input.force) {
			return { removed: false, message: `worktree 还有未提交的改动，未删除：${record.path}` };
		}
		git(record.repo, ["worktree", "remove", ...(input.force ? ["--force"] : []), record.path], 180_000);
	}
	if (existsSync(record.path)) await rm(record.path, { recursive: true, force: true });
	git(record.repo, ["worktree", "prune"]);
	if (input.deleteBranch !== false) git(record.repo, ["branch", "-D", record.branch]);
	delete index[input.id];
	await writeIndex(index);
	return { removed: true, message: `已删除 ${record.branch}（${record.path}）` };
}

/** Merge one isolated checkout back into the branch it forked from. Conflicts are reported, never forced. */
export async function mergeWorkspaceWorktree(input: { id: string }): Promise<{ merged: boolean; message: string }> {
	const record = (await readIndex())[input.id];
	if (!record) return { merged: false, message: `没有这个 worktree：${input.id}` };
	if (!existsSync(record.path)) return { merged: false, message: `worktree 目录已不存在：${record.path}` };
	git(record.path, ["add", "-A"]);
	if (git(record.path, ["diff", "--cached", "--name-only"]).stdout.trim()) {
		const commit = git(record.path, ["-c", "user.name=AetherOS", "-c", "user.email=aetheros@localhost", "-c", "core.hooksPath=/dev/null", "commit", "-m", `aether: ${record.id} checkpoint`]);
		if (!commit.ok) return { merged: false, message: `无法提交 worktree 的改动：${commit.stderr.trim()}` };
	}
	const merge = git(record.repo, ["-c", "user.name=AetherOS", "-c", "user.email=aetheros@localhost", "merge", "--no-ff", "--no-edit", record.branch], 180_000);
	if (!merge.ok) {
		git(record.repo, ["merge", "--abort"]);
		return { merged: false, message: `合并 ${record.branch} 失败（原工作区可能有未提交改动或冲突）：${merge.stderr.trim() || merge.stdout.trim()}` };
	}
	const head = git(record.repo, ["rev-parse", "--short", "HEAD"]).stdout.trim();
	return { merged: true, message: `已合并 ${record.branch} → ${head}` };
}
