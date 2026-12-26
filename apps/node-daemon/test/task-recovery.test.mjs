import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { test } from "vitest";

test("interrupted scheduled runs pause replay and classify in-flight steps from the Action Ledger", async () => {
	const isolatedData = await mkdtemp(join(tmpdir(), "aether-task-recovery-test-"));
	process.env.AETHER_DIR = join(isolatedData, "data");
	try {
		const [{ initializeNodeDatabase }, tasks] = await Promise.all([
			import("../dist/database.js"),
			import("../dist/task-ops.js"),
		]);
		await initializeNodeDatabase();
		const db = new DatabaseSync(join(process.env.AETHER_DIR, "aether.db"));
		const now = new Date().toISOString();
		const taskId = "task-recovery-fixture";
		const runId = "run-recovery-fixture";
		const ticketTaskId = "ticket-00000000-0000-4000-8000-000000000010";
		const ticketRunId = "run-ticket-recovery-fixture";
		const effectedStepId = "step-with-action-ledger";
		const retryStepId = "step-retry-ledger";
		const cleanStepId = "step-without-action-ledger";
		const mandateId = randomUUID();
		const retryMandateId = randomUUID();
		const principalId = randomUUID();
		const legacyCases = [
			{ name: "legacy-worker", capability: "workspace.write", source: "managed_execution", expected: "needs_review" },
			{ name: "legacy-verification", capability: "shell.execute", source: "autopilot_verification", expected: "needs_review" },
			{ name: "legacy-earlier-run", capability: "workspace.write", source: "managed_execution", expected: "interrupted" },
			{ name: "legacy-denied", capability: "workspace.write", source: "managed_execution", expected: "interrupted" },
			{ name: "extension", capability: "extension.invoke", source: "superagent_worker", expected: "needs_review" },
			{ name: "mcp", capability: "mcp.invoke", source: "superagent_worker", expected: "needs_review" },
			{ name: "mcp-pending", capability: "mcp.invoke", source: "superagent_worker", expected: "interrupted" },
		];
		const canonicalWorkspace = await realpath(isolatedData);
		try {
			db.prepare(`INSERT INTO tasks(id,title,prompt,cwd,schedule,status,next_run_at,created_at,updated_at,model,steps)
				VALUES(?,?,?,?,?,'active',?,?,?,?,?)`).run(taskId, "Recovery fixture", "do work", isolatedData, JSON.stringify({ kind: "cron", expression: "* * * * *" }), now, now, now, null, JSON.stringify([{ id: "change", prompt: "change" }]));
			db.prepare(`INSERT INTO tasks(id,title,prompt,cwd,schedule,status,next_run_at,created_at,updated_at,model,steps)
				VALUES(?,?,?,?,?,'active',?,?,?,?,?)`).run(ticketTaskId, "Ticket Runtime fixture", "do ticket work", isolatedData, JSON.stringify({ kind: "ticket" }), now, now, now, null, JSON.stringify([{ id: "superagent-worker", prompt: "do ticket work" }]));
			db.prepare("INSERT INTO task_runs(id,task_id,status,trigger,created_at,started_at,attempt) VALUES(?,?,'running','scheduled',?,?,1)").run(runId, taskId, now, now);
			db.prepare("INSERT INTO task_runs(id,task_id,status,trigger,created_at,started_at,attempt) VALUES(?,?,'running','superagent',?,?,1)").run(ticketRunId, ticketTaskId, now, now);
			db.prepare("INSERT INTO task_step_runs(id,run_id,step_id,status,started_at) VALUES(?,?,?,'running',?),(?,?,?,'running',?),(?,?,?,'running',?)")
				.run(effectedStepId, runId, "change", now, retryStepId, runId, "verify-config", now, cleanStepId, runId, "final-check", now);
			db.prepare("INSERT INTO task_step_runs(id,run_id,step_id,status,started_at) VALUES(?,?,?,'running',?)").run("ticket-step-fixture", ticketRunId, "superagent-worker", now);
			db.prepare("INSERT INTO security_principals(id,kind,owner_id,created_at) VALUES(?,'agent','local-user',?)").run(principalId, now);
			db.prepare(`INSERT INTO execution_mandates(id,principal_id,owner_id,session_id,source,objective_digest,workspace_root,state,issued_at,expires_at)
				VALUES(?,?,'local-user',?,'scheduled_task','digest',?,'active',?,?)`).run(mandateId, principalId, effectedStepId, isolatedData, now, new Date(Date.now() + 60_000).toISOString());
			db.prepare(`INSERT INTO action_authorizations(id,mandate_id,capability,action,resource,arguments_digest,state,decision_reason,policy_revision,requested_at,decided_at,completed_at)
				VALUES(?,?,'workspace.write','write_file',?,'digest','succeeded','allowed',1,?,?,?)`).run(randomUUID(), mandateId, isolatedData, now, now, now);
			db.prepare(`INSERT INTO execution_mandates(id,principal_id,owner_id,session_id,source,objective_digest,workspace_root,state,issued_at,expires_at)
				VALUES(?,?,'local-user',?,'scheduled_task','digest',?,'active',?,?)`).run(retryMandateId, principalId, retryStepId, isolatedData, now, new Date(Date.now() + 60_000).toISOString());
			db.prepare(`INSERT INTO action_authorizations(id,mandate_id,capability,action,resource,arguments_digest,state,decision_reason,policy_revision,requested_at,decided_at,completed_at)
				VALUES(?,?,'shell.execute','execute_command',?,'digest','succeeded','allowed',1,?,?,?)`).run(randomUUID(), retryMandateId, isolatedData, now, now, now);
			for (const fixture of legacyCases) {
				const fixtureWorkspace = join(canonicalWorkspace, fixture.name);
				await mkdir(fixtureWorkspace);
				const workerSessionId = `session-${fixture.name}`;
				const fixtureMandateId = randomUUID();
				const issuedAt = fixture.name === "legacy-earlier-run" ? new Date(Date.parse(now) - 60_000).toISOString() : now;
				const sessionId = fixture.source === "autopilot_verification" ? workerSessionId : fixture.source === "superagent_worker" ? `step-${fixture.name}` : null;
				db.prepare(`INSERT INTO tasks(id,title,prompt,cwd,schedule,status,created_at,updated_at,steps)
					VALUES(?,?,?,?,?,'active',?,?,?)`).run(`ticket-${fixture.name}`, fixture.name, "fixture", isolatedData, JSON.stringify({ kind: "ticket" }), now, now, JSON.stringify([{ id: "superagent-worker", prompt: "fixture" }]));
				db.prepare("INSERT INTO task_runs(id,task_id,status,trigger,created_at,started_at,attempt) VALUES(?,?,'running','superagent',?,?,1)")
					.run(`run-${fixture.name}`, `ticket-${fixture.name}`, now, now);
				db.prepare("INSERT INTO task_step_runs(id,run_id,step_id,status,started_at) VALUES(?,?,'superagent-worker','running',?)")
					.run(`step-${fixture.name}`, `run-${fixture.name}`, now);
				db.prepare("INSERT INTO superagent_worker_runs(task_id,status,snapshot_json,created_at,updated_at) VALUES(?,'executing',?,?,?)")
					.run(fixture.name, JSON.stringify({ worktreePath: join(isolatedData, fixture.name), sessionId: workerSessionId }), now, now);
				db.prepare(`INSERT INTO execution_mandates(id,principal_id,owner_id,session_id,source,objective_digest,workspace_root,state,issued_at,expires_at)
					VALUES(?,?,'local-user',?,?,'digest',?,'active',?,?)`).run(fixtureMandateId, principalId, sessionId, fixture.source, fixtureWorkspace, issuedAt, new Date(Date.parse(now) + 60_000).toISOString());
				db.prepare(`INSERT INTO action_authorizations(id,mandate_id,capability,action,resource,arguments_digest,state,decision_reason,policy_revision,requested_at)
					VALUES(?,?,?,'fixture',?,'digest',?,'fixture',1,?)`).run(randomUUID(), fixtureMandateId, fixture.capability, fixtureWorkspace, fixture.name === "legacy-denied" ? "denied" : fixture.name === "mcp-pending" ? "authorized" : "succeeded", issuedAt);
			}
		} finally { db.close(); }

		assert.equal(tasks.recoverInterruptedTaskRuns(new Date("2026-11-10T00:01:00.000Z")), 2 + legacyCases.length);
		const recoveredDb = new DatabaseSync(join(process.env.AETHER_DIR, "aether.db"), { readOnly: true });
		try {
			assert.equal(recoveredDb.prepare("SELECT status FROM tasks WHERE id=?").get(taskId).status, "paused");
			assert.equal(recoveredDb.prepare("SELECT status FROM task_runs WHERE id=?").get(runId).status, "interrupted");
			assert.equal(recoveredDb.prepare("SELECT status FROM task_step_runs WHERE id=?").get(effectedStepId).status, "needs_review");
			assert.equal(recoveredDb.prepare("SELECT status FROM task_step_runs WHERE id=?").get(cleanStepId).status, "interrupted");
			assert.equal(recoveredDb.prepare("SELECT status FROM task_runs WHERE id=?").get(ticketRunId).status, "interrupted");
			assert.equal(recoveredDb.prepare("SELECT status FROM tasks WHERE id=?").get(ticketTaskId).status, "completed", "an interrupted Ticket closes its linked Task Runtime Task");
			for (const fixture of legacyCases) {
				assert.equal(recoveredDb.prepare("SELECT status FROM task_step_runs WHERE id=?").get(`step-${fixture.name}`).status, fixture.expected, fixture.name);
			}
		} finally { recoveredDb.close(); }

		const { prepareTicketTaskRecovery } = await import("../dist/autopilot-ops.js");
		assert.throws(() => tasks.claimTaskResume(ticketRunId, prepareTicketTaskRecovery), /Worker checkpoint is missing/);
		const rollbackDb = new DatabaseSync(join(process.env.AETHER_DIR, "aether.db"), { readOnly: true });
		try {
			assert.equal(rollbackDb.prepare("SELECT status FROM tasks WHERE id=?").get(ticketTaskId).status, "completed");
			assert.equal(rollbackDb.prepare("SELECT COUNT(*) AS count FROM task_runs WHERE resume_from_run_id=?").get(ticketRunId).count, 0, "failed Worker recovery admission rolls back the Task Run and Task state together");
		} finally { rollbackDb.close(); }

		tasks.setTaskPaused(taskId, false);
		assert.throws(() => tasks.claimTaskResume(runId), /unresolved side-effect review/, "resume is blocked until every uncertain step is reviewed");
		const completedReview = tasks.resolveTaskStepReview(effectedStepId, "completed", "change is already present");
		assert.equal(completedReview.status, "succeeded");
		const retryReview = tasks.resolveTaskStepReview(retryStepId, "retry", "configuration change was incomplete");
		assert.equal(retryReview.status, "retry_approved");
		const resumed = tasks.claimTaskResume(runId);
		assert.equal(resumed.isNew, true);
		assert.equal(resumed.run.resumeFromRunId, runId);
		const checkpoints = new Map(tasks.getTaskStepCheckpointLineage(runId).map((step) => [step.stepId, step.status]));
		assert.equal(checkpoints.get("change"), "succeeded", "user-verified work is skipped on resume");
		assert.equal(checkpoints.get("verify-config"), "retry_approved", "the explicitly retried step resumes from its checkpoint");
		assert.equal(checkpoints.get("final-check"), "interrupted", "steps after the crash remain eligible to run");
		const resumedStatuses = new Map(tasks.listStepRuns(resumed.run.id).stepRuns.map((step) => [step.stepId, step.status]));
		assert.deepEqual(Object.fromEntries(resumedStatuses), { change: "succeeded", "verify-config": "retry_approved", "final-check": "interrupted" }, "the UI sees checkpointed statuses through the resume lineage");
		const cancelledStepId = tasks.createStepRun(resumed.run.id, "cancel-fixture");
		assert.equal(tasks.cancelTaskRun(resumed.run.id).status, "cancelled");
		assert.equal(tasks.listStepRuns(resumed.run.id).stepRuns.find((step) => step.id === cancelledStepId).status, "cancelled");
	} finally {
		delete process.env.AETHER_DIR;
		await rm(isolatedData, { recursive: true, force: true });
	}
});

