import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "vitest";

test("Node database migrations adopt legacy tables, add revision/epoch, and advance daemon epoch atomically", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-migration-test-"));
	process.env.AETHER_DIR = join(isolated, "data");
	try {
		const database = await import("../dist/database.js");
		const paths = await import("../dist/paths.js");
		await import("node:fs/promises").then(({ mkdir }) => mkdir(join(isolated, "data"), { recursive: true }));
		const version13 = new DatabaseSync(paths.databasePath);
		version13.exec(`CREATE TABLE tasks (
			id TEXT PRIMARY KEY, title TEXT NOT NULL, prompt TEXT NOT NULL, cwd TEXT,
			schedule TEXT NOT NULL, status TEXT NOT NULL, next_run_at TEXT,
			created_at TEXT NOT NULL, updated_at TEXT NOT NULL
		);
		CREATE TABLE crew_members (
			thread_id TEXT NOT NULL, session_id TEXT NOT NULL, label TEXT NOT NULL, joined_at TEXT NOT NULL,
			PRIMARY KEY(thread_id, session_id)
		);`);
		version13.close();

		await database.initializeNodeDatabase();
		assert.equal(database.getDaemonEpoch(), 1);
		let migrated = new DatabaseSync(paths.databasePath, { readOnly: true });
		assert.equal(Number(migrated.prepare("PRAGMA user_version").get().user_version), 29);
		assert.deepEqual(migrated.prepare("SELECT version,name FROM schema_migrations ORDER BY version").all().map((row) => ({ ...row })), [
			{ version: 1, name: "node-daemon-baseline" },
			{ version: 2, name: "core-revision-epoch" },
			{ version: 3, name: "runtime-inbox" },
			{ version: 4, name: "superagent-worker-runs" },
			{ version: 5, name: "superagent-worker-profiles" },
			{ version: 6, name: "security-mandate-grant-inheritance" },
			{ version: 7, name: "runtime-inbox-results" },
			{ version: 8, name: "ticket-task-runtime-link" },
			{ version: 9, name: "world-model-retention-policies" },
			{ version: 10, name: "task-step-checkpoint-resume" },
			{ version: 11, name: "conversation-submission-idempotency" },
			{ version: 12, name: "gateway-execution-results" },
			{ version: 13, name: "remembered-tool-approvals" },
			{ version: 14, name: "memory-governance-vectors-and-calendar" },
			{ version: 15, name: "task-goal-association" },
			{ version: 16, name: "memory-attribution-and-evidence" },
			{ version: 17, name: "task-run-resource-budgets" },
			{ version: 18, name: "task-run-memory-budgets" },
			{ version: 19, name: "task-run-cpu-budgets" },
			{ version: 20, name: "named-worker-profile-principals" },
			{ version: 21, name: "task-run-event-trace" },
			{ version: 22, name: "conversation-event-trace" },
			{ version: 23, name: "mem-engine-graph-and-evolution" },
			{ version: 24, name: "extension-grant-per-scope" },
			{ version: 25, name: "memory-schema-v2" },
			{ version: 26, name: "file_approval_content_snapshot" },
			{ version: 27, name: "approval_consumption_and_remember_ttl" },
			{ version: 28, name: "durable_approval_inbox" },
			{ version: 29, name: "approval_resume_reusable" },
		]);
		assert.ok(migrated.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='task_run_events'").get());
		assert.ok(migrated.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='conversation_trace_events'").get());
		assert.ok(migrated.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='memory_entities'").get());
		assert.ok(migrated.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='memory_edges'").get());
		assert.ok(migrated.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='memory_evolution_log'").get());
		assert.ok(migrated.prepare("PRAGMA table_info(security_principals)").all().some((column) => column.name === "display_name"));
		assert.ok(migrated.prepare("PRAGMA table_info(tasks)").all().some((column) => column.name === "goal_id"));
		assert.ok(migrated.prepare("PRAGMA table_info(conversation_submissions)").all().some((column) => column.name === "payload_digest"));
		assert.ok(migrated.prepare("PRAGMA table_info(task_runs)").all().some((column) => column.name === "resume_from_run_id"));
		assert.ok(migrated.prepare("PRAGMA table_info(task_runs)").all().some((column) => column.name === "total_tokens_used"));
		assert.ok(migrated.prepare("PRAGMA table_info(task_runs)").all().some((column) => column.name === "limit_reason"));
		assert.ok(migrated.prepare("PRAGMA table_info(task_runs)").all().some((column) => column.name === "usage_recorded"));
		assert.ok(migrated.prepare("PRAGMA table_info(task_runs)").all().some((column) => column.name === "max_memory_mb"));
		assert.ok(migrated.prepare("PRAGMA table_info(task_runs)").all().some((column) => column.name === "peak_rss_bytes"));
		assert.ok(migrated.prepare("PRAGMA table_info(task_runs)").all().some((column) => column.name === "max_cpu_seconds"));
		assert.ok(migrated.prepare("PRAGMA table_info(task_runs)").all().some((column) => column.name === "total_cpu_millis_used"));
		assert.ok(migrated.prepare("PRAGMA table_info(task_step_runs)").all().some((column) => column.name === "result_json"));
		assert.ok(migrated.prepare("PRAGMA table_info(runtime_inbox)").all().some((column) => column.name === "processed_at"));
		assert.ok(migrated.prepare("PRAGMA table_info(runtime_inbox)").all().some((column) => column.name === "result_json"));
		assert.ok(migrated.prepare("PRAGMA table_info(superagent_worker_runs)").all().some((column) => column.name === "snapshot_json"));
		assert.ok(migrated.prepare("PRAGMA table_info(work_assignments)").all().some((column) => column.name === "profile_id"));
		assert.ok(migrated.prepare("PRAGMA table_info(work_assignments)").all().some((column) => column.name === "task_id"));
		assert.ok(migrated.prepare("PRAGMA table_info(work_assignments)").all().some((column) => column.name === "task_run_id"));
		assert.ok(migrated.prepare("PRAGMA table_info(execution_mandates)").all().some((column) => column.name === "parent_mandate_id"));
		assert.ok(migrated.prepare("PRAGMA table_info(capability_grants)").all().some((column) => column.name === "inherited_from_grant_id"));
		for (const table of ["tasks", "task_runs", "work_tickets", "execution_mandates", "runtime_outbox"]) {
			const columns = migrated.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name);
			assert.ok(columns.includes("revision"), `${table} has revision`);
			assert.ok(columns.includes("epoch"), `${table} has epoch`);
		}
		assert.deepEqual(migrated.prepare("PRAGMA foreign_key_check").all(), []);
		migrated.close();

		await database.initializeNodeDatabase();
		assert.equal(database.getDaemonEpoch(), 2);
		migrated = new DatabaseSync(paths.databasePath, { readOnly: true });
		assert.equal(migrated.prepare("SELECT COUNT(*) AS count FROM schema_migrations").get().count, 29);
		migrated.close();

		const version19 = new DatabaseSync(paths.databasePath);
		version19.exec("ALTER TABLE security_principals DROP COLUMN display_name; DELETE FROM schema_migrations WHERE version>=20; PRAGMA user_version=19;");
		version19.prepare("INSERT OR IGNORE INTO security_principals(id,kind,owner_id,created_at) VALUES('pi-worker','agent','local-user',?)").run(new Date().toISOString());
		version19.close();
		await database.initializeNodeDatabase();
		const upgradedPrincipals = new DatabaseSync(paths.databasePath, { readOnly: true });
		assert.equal(Number(upgradedPrincipals.prepare("PRAGMA user_version").get().user_version), 29);
		assert.equal(upgradedPrincipals.prepare("SELECT display_name AS displayName FROM security_principals WHERE id='pi-worker'").get().displayName, "Pi Worker");
		upgradedPrincipals.close();

		const upgradeSource = new DatabaseSync(paths.databasePath);
		upgradeSource.exec(`DROP TABLE memory_agent_grants; DROP TABLE memory_access;
			DROP TABLE memory_vectors; DROP TABLE memory_revisions; DROP TABLE calendar_events;
			DELETE FROM schema_migrations WHERE version>=14; PRAGMA user_version=13;`);
		upgradeSource.prepare("INSERT INTO memory_entries(id,cwd,scope,entry_type,key,value,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)")
			.run("preserved-memory",isolated,"project","note","upgrade","keep this memory","2026-01-01","2026-01-01");
		upgradeSource.close();
		await database.initializeNodeDatabase();
		const upgraded = new DatabaseSync(paths.databasePath, { readOnly: true });
		for (const table of ["memory_access","memory_agent_grants","memory_vectors","memory_revisions","calendar_events"]) {
			assert.ok(upgraded.prepare("SELECT name FROM sqlite_master WHERE name=?").get(table));
		}
		assert.equal(upgraded.prepare("SELECT value FROM memory_entries WHERE id='preserved-memory'").get().value,"keep this memory");
		upgraded.close();
	} finally {
		delete process.env.AETHER_DIR;
		await rm(isolated, { recursive: true, force: true });
	}
});
