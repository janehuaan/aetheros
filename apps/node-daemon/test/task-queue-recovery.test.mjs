import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

// paths.ts resolves AETHER_DIR when this module is first imported, so the sandbox must
// be chosen before the import rather than switched between tests in one file.
const isolatedData = await mkdtemp(join(tmpdir(), "aether-task-queue-recovery-"));
process.env.AETHER_DIR = join(isolatedData, "data");

test("a run left queued by a crashed daemon is claimable and listed for startup recovery", async () => {
	const [{ initializeNodeDatabase }, tasks] = await Promise.all([
		import("../dist/database.js"),
		import("../dist/task-ops.js"),
	]);
	await initializeNodeDatabase();
	const db = new DatabaseSync(join(process.env.AETHER_DIR, "aether.db"));
	const now = new Date().toISOString();
	const taskId = "task-queue-fixture";
	db.prepare(`INSERT INTO tasks(id,title,prompt,cwd,schedule,status,next_run_at,created_at,updated_at,model,steps)
		VALUES(?,?,?,?,?,'active',?,?,?,?,?)`).run(taskId, "Queue fixture", "do it", isolatedData, JSON.stringify({ kind: "cron", expression: "* * * * *" }), new Date(Date.now() - 60_000).toISOString(), now, now, null, JSON.stringify([{ id: "change", prompt: "change" }]));
	db.prepare("INSERT INTO task_runs(id,task_id,status,trigger,created_at,started_at,attempt) VALUES(?,?,'queued','scheduled',?,NULL,1)").run("run-queue-fixture", taskId, now);
	db.close();

	const queued = tasks.listQueuedTaskRuns();
	assert.equal(queued.length, 1);
	assert.equal(queued[0].taskId, taskId);
	assert.equal(queued[0].trigger, "scheduled");

	// Claiming a queued run must report it as claimed from the queue so the scheduler starts a
	// worker for it; reporting only "isNew" left such a run unexecuted forever.
	const first = tasks.claimTaskRun(taskId, "scheduled");
	assert.equal(first.claimedFromQueue, true);
	assert.equal(first.run.status, "running");
	const second = tasks.claimTaskRun(taskId, "scheduled");
	assert.equal(second.claimedFromQueue, false, "an already-running run is not claimed again");
	assert.equal(second.run.status, "running");
});
