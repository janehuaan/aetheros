import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

const root = mkdtempSync(join(tmpdir(), "aether-workspace-worktree-"));
process.env.AETHER_DIR = join(root, "data");

const { createWorkspaceWorktree, listWorkspaceWorktrees, mergeWorkspaceWorktree, removeWorkspaceWorktree, repositoryRoot } = await import(
	"../dist/workspace-worktree.js"
);

function git(cwd, args) {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/** A real repository with one commit: `git worktree add` needs a start point. */
function seedRepo(name) {
	const repo = join(root, name);
	execFileSync("mkdir", ["-p", repo]);
	git(repo, ["init", "-q"]);
	writeFileSync(join(repo, "README.md"), "# demo\n");
	git(repo, ["add", "-A"]);
	git(repo, ["-c", "user.name=test", "-c", "user.email=test@localhost", "commit", "-qm", "init"]);
	return repo;
}

describe("per-conversation worktrees", () => {
	it("gives each conversation its own branch and working files", async () => {
		const repo = seedRepo("repo-a");
		const first = await createWorkspaceWorktree({ cwd: repo, name: "agent-1" });
		const second = await createWorkspaceWorktree({ cwd: repo, name: "agent-2" });

		expect(first.worktree.path).not.toBe(second.worktree.path);
		expect(first.worktree.branch).toBe("aether/agent-1");
		expect(first.worktree.branch).not.toBe(second.worktree.branch);
		expect(existsSync(join(first.worktree.path, "README.md"))).toBe(true);

		// The whole point: an edit in one checkout must not appear in the other.
		writeFileSync(join(first.worktree.path, "README.md"), "# changed by agent 1\n");
		expect(readFileSync(join(second.worktree.path, "README.md"), "utf8")).toBe("# demo\n");
		expect(readFileSync(join(repo, "README.md"), "utf8")).toBe("# demo\n");

		const listed = await listWorkspaceWorktrees({ repo });
		expect(listed.map((entry) => entry.id).sort()).toEqual(["agent-1", "agent-2"]);
		expect(listed.find((entry) => entry.id === "agent-1").dirty).toBe(1);
	});

	it("reuses the worktree a conversation already owns", async () => {
		const repo = seedRepo("repo-b");
		const created = await createWorkspaceWorktree({ cwd: repo, name: "reuse-me" });
		writeFileSync(join(created.worktree.path, "work.txt"), "keep\n");
		const again = await createWorkspaceWorktree({ cwd: repo, name: "reuse-me" });
		expect(again.reused).toBe(true);
		expect(again.worktree.path).toBe(created.worktree.path);
		expect(existsSync(join(again.worktree.path, "work.txt"))).toBe(true);
	});

	it("refuses to delete uncommitted work unless forced", async () => {
		const repo = seedRepo("repo-c");
		const created = await createWorkspaceWorktree({ cwd: repo, name: "dirty" });
		writeFileSync(join(created.worktree.path, "draft.txt"), "unsaved\n");

		const refused = await removeWorkspaceWorktree({ id: "dirty" });
		expect(refused.removed).toBe(false);
		expect(existsSync(join(created.worktree.path, "draft.txt"))).toBe(true);

		const forced = await removeWorkspaceWorktree({ id: "dirty", force: true });
		expect(forced.removed).toBe(true);
		expect(existsSync(created.worktree.path)).toBe(false);
		expect((await listWorkspaceWorktrees({ repo })).length).toBe(0);
	});

	it("merges a finished checkout back into the branch it forked from", async () => {
		const repo = seedRepo("repo-d");
		const created = await createWorkspaceWorktree({ cwd: repo, name: "feature" });
		writeFileSync(join(created.worktree.path, "feature.txt"), "done\n");

		const merged = await mergeWorkspaceWorktree({ id: "feature" });
		expect(merged.merged).toBe(true);
		expect(existsSync(join(repo, "feature.txt"))).toBe(true);
		expect(readFileSync(join(repo, "feature.txt"), "utf8")).toBe("done\n");
	});

	it("reports a directory that is not a Git checkout instead of pretending", async () => {
		const plain = join(root, "plain");
		execFileSync("mkdir", ["-p", plain]);
		expect(repositoryRoot(plain)).toBeUndefined();
		await expect(createWorkspaceWorktree({ cwd: plain, name: "nope" })).rejects.toThrow(/不是一个 Git 仓库/);
	});
});
