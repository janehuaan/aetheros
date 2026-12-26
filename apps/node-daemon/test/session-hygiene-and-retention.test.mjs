import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, vi } from "vitest";

test("session hygiene persists titles, touches updatedAt, backfills unnamed journals, and prunes stale swarm rows", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-session-hygiene-"));
	const workspace = join(isolated, "workspace");
	const dataDir = join(isolated, "data");
	await mkdir(workspace, { recursive: true });
	await mkdir(join(dataDir, "sessions"), { recursive: true });
	process.env.AETHER_DIR = dataDir;
	process.env.AETHER_NODE_WRITES = "1";
	vi.resetModules();

	try {
		const sessions = await import("../dist/sessions.js");
		const journal = await import("../dist/journal.js");

		const chat = await sessions.createSession({ cwd: workspace, mode: "chat" });
		const legacyChat = await sessions.createSession({ cwd: workspace, mode: "chat" });
		const swarmStale = await sessions.createSession({ cwd: workspace, mode: "code", name: "swarm · scout" });
		const swarmActive = await sessions.createSession({ cwd: workspace, mode: "code", name: "swarm · worker-1", ephemeral: true });

		// 1. touchSession persists initial title when unnamed, refreshes updatedAt, and respects user renames
		await new Promise((r) => setTimeout(r, 10));
		const firstTouch = await sessions.touchSession(chat.sessionId, {
			name: sessions.deriveSessionTitleFromPrompt("帮我优化后端延迟并修复测试"),
			onlyIfUnnamed: true,
		});
		assert.equal(firstTouch.renamed, true);
		assert.equal(firstTouch.session.name, "帮我优化后端延迟并修复测试");
		assert.ok(firstTouch.session.updatedAt > chat.updatedAt);

		const secondTouch = await sessions.touchSession(chat.sessionId, {
			name: "第二轮消息不应覆盖已有标题",
			onlyIfUnnamed: true,
		});
		assert.equal(secondTouch.renamed, false);
		assert.equal(secondTouch.session.name, "帮我优化后端延迟并修复测试");

		// 2. Backfill unnamed legacy session from its .jsonl first user message
		const legacyFile = join(dataDir, "sessions", `${legacyChat.sessionId}.jsonl`);
		await writeFile(
			legacyFile,
			`${JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: "重构顶部栏和分镜布局" }] } })}\n`,
			"utf8",
		);
		const futureTime = new Date(Date.now() + 60_000);
		await utimes(legacyFile, futureTime, futureTime);

		const hydrated = await sessions.backfillUnnamedSessionTitles(journal.readSessionTitleSeed);
		assert.equal(hydrated, 1);

		// 3. Prune stale ephemeral swarm records while keeping active ones and user chats
		const pruned = await sessions.pruneStaleEphemeralSessions(new Set([swarmActive.sessionId]));
		assert.equal(pruned, 1);

		const remaining = await sessions.listSessions();
		const byId = new Map(remaining.map((s) => [s.sessionId, s]));
		assert.equal(byId.has(swarmStale.sessionId), false);
		assert.equal(byId.has(swarmActive.sessionId), true);
		assert.equal(byId.get(legacyChat.sessionId)?.name, "重构顶部栏和分镜布局");
		assert.ok((byId.get(legacyChat.sessionId)?.updatedAt ?? "") > legacyChat.createdAt);
	} finally {
		await rm(isolated, { recursive: true, force: true });
	}
});

test("pruneTraceDirectory enforces count and byte caps while preserving marker files", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-trace-prune-"));
	try {
		const { pruneTraceDirectory } = await import("../dist/provider-stream-trace.js");
		await writeFile(join(isolated, "ENABLED"), "", "utf8");
		await writeFile(join(isolated, "enabled.json"), '{"pid":1}\n', "utf8");

		const baseMs = Date.now() - 100_000;
		for (let i = 0; i < 6; i += 1) {
			const file = join(isolated, `2026-11-27T00-00-0${i}-000Z-a${i}.sse`);
			await writeFile(file, "x".repeat(400), "utf8");
			const t = new Date(baseMs + i * 1000);
			await utimes(file, t, t);
		}

		const res = await pruneTraceDirectory(isolated, { maxFiles: 3, maxBytes: 10_000 });
		assert.equal(res.removedFiles, 3);
		const left = (await readdir(isolated)).sort();
		assert.ok(left.includes("ENABLED"));
		assert.ok(left.includes("enabled.json"));
		const keptTraces = left.filter((n) => n.endsWith(".sse"));
		assert.equal(keptTraces.length, 3);
		assert.ok(keptTraces.every((n) => n.includes("-03-") || n.includes("-04-") || n.includes("-05-")));
	} finally {
		await rm(isolated, { recursive: true, force: true });
	}
});

test("pruneMaintenanceTables trims stale audit/outbox/trace/auth rows while preserving live state, and semantic status reports real vector count", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-db-prune-"));
	const dataDir = join(isolated, "data");
	await mkdir(dataDir, { recursive: true });
	process.env.AETHER_DIR = dataDir;
	process.env.AETHER_NODE_WRITES = "1";
	vi.resetModules();

	try {
		const database = await import("../dist/database.js");
		const semantic = await import("../dist/semantic-memory.js");
		const paths = await import("../dist/paths.js");
		await database.initializeNodeDatabase();

		const db = new DatabaseSync(paths.databasePath);
		const oldIso = new Date(Date.now() - 40 * 86_400_000).toISOString();
		const freshIso = new Date().toISOString();
		try {
			// Seed old & fresh security_audit rows
			db.prepare("INSERT INTO security_audit(id, actor_id, event_type, created_at) VALUES(?,?,?,?)").run("a-old", "sys", "test", oldIso);
			db.prepare("INSERT INTO security_audit(id, actor_id, event_type, created_at) VALUES(?,?,?,?)").run("a-new", "sys", "test", freshIso);

			// Seed delivered old outbox + undelivered old outbox (undelivered must NEVER be deleted)
			db.prepare("INSERT INTO runtime_outbox(id, topic, aggregate_id, dedupe_key, payload_json, created_at, delivered_at) VALUES(?,?,?,?,?,?,?)")
				.run("o-old-del", "t", "agg", "k1", "{}", oldIso, oldIso);
			db.prepare("INSERT INTO runtime_outbox(id, topic, aggregate_id, dedupe_key, payload_json, created_at, delivered_at) VALUES(?,?,?,?,?,?,?)")
				.run("o-old-pending", "t", "agg", "k2", "{}", oldIso, null);

			// Seed conversation_trace_events
			db.prepare("INSERT INTO conversation_trace_events(id, session_id, sequence, event_type, summary, created_at) VALUES(?,?,?,?,?,?)")
				.run("t-old", "s1", 1, "turn", "old", oldIso);
			db.prepare("INSERT INTO conversation_trace_events(id, session_id, sequence, event_type, summary, created_at) VALUES(?,?,?,?,?,?)")
				.run("t-new", "s1", 2, "turn", "new", freshIso);

			// Seed active vs completed mandate + action_authorizations + approval requests
			db.prepare("INSERT INTO security_principals(id, kind, created_at) VALUES('p1','agent',?)").run(oldIso);
			db.prepare("INSERT INTO execution_mandates(id, principal_id, owner_id, source, objective_digest, workspace_root, state, issued_at, expires_at) VALUES('m-done','p1','u1','chat','d','/tmp','completed',?,?)").run(oldIso, oldIso);
			db.prepare("INSERT INTO execution_mandates(id, principal_id, owner_id, source, objective_digest, workspace_root, state, issued_at, expires_at) VALUES('m-active','p1','u1','chat','d','/tmp','active',?,?)").run(oldIso, freshIso);

			db.prepare("INSERT INTO action_authorizations(id, mandate_id, capability, action, resource, arguments_digest, state, decision_reason, policy_revision, requested_at) VALUES('aa-old','m-done','fs','read','/a','d','succeeded','ok',1,?)").run(oldIso);
			db.prepare("INSERT INTO action_authorizations(id, mandate_id, capability, action, resource, arguments_digest, state, decision_reason, policy_revision, requested_at) VALUES('aa-active','m-active','fs','read','/a','d','succeeded','ok',1,?)").run(oldIso);
			db.prepare("INSERT INTO security_approval_requests(id, action_authorization_id, session_id, tool_name, prompt_digest, risk_score, state, requested_at, expires_at) VALUES('ap-old','aa-old','s1','bash','d',0.5,'approved',?,?)").run(oldIso, oldIso);

			// Seed 2 memory_vectors rows for current INDEX_VERSION
			db.prepare("INSERT INTO memory_vectors(memory_id, version, model, vector) VALUES('m1','v1',?,'[]')").run(semantic.INDEX_VERSION);
			db.prepare("INSERT INTO memory_vectors(memory_id, version, model, vector) VALUES('m2','v1',?,'[]')").run(semantic.INDEX_VERSION);
		} finally {
			db.close();
		}

		// Rollback mirrors follow their authorization: the pruned one is removed, the live one stays.
		await mkdir(join(dataDir, "file-snapshots", "aa-old"), { recursive: true });
		await writeFile(join(dataDir, "file-snapshots", "aa-old", "old.txt"), "old");
		await mkdir(join(dataDir, "file-snapshots", "aa-active"), { recursive: true });
		await writeFile(join(dataDir, "file-snapshots", "aa-active", "mirror.txt"), "live");

		const report = database.pruneMaintenanceTables();
		assert.equal(report.securityAudit, 1);
		assert.equal(report.deliveredOutbox, 1);
		assert.equal(report.conversationTraces, 1);
		assert.equal(report.approvalRequests, 1);
		assert.equal(report.actionAuthorizations, 1);
		assert.equal(report.approvalSnapshots, 1);
		assert.deepEqual((await readdir(join(dataDir, "file-snapshots"))).sort(), ["aa-active"]);

		const verifyDb = new DatabaseSync(paths.databasePath, { readOnly: true });
		try {
			assert.equal(verifyDb.prepare("SELECT COUNT(*) AS c FROM security_audit").get().c, 1);
			assert.equal(verifyDb.prepare("SELECT COUNT(*) AS c FROM runtime_outbox WHERE id='o-old-pending'").get().c, 1);
			assert.equal(verifyDb.prepare("SELECT COUNT(*) AS c FROM action_authorizations WHERE id='aa-active'").get().c, 1);
		} finally {
			verifyDb.close();
		}

		const status = semantic.getSemanticMemoryStatus();
		assert.equal(status.modelName, semantic.EMBEDDING_MODEL_NAME);
		assert.equal(status.vectorCount, 2);
	} finally {
		await rm(isolated, { recursive: true, force: true });
	}
});

test("forkJournalAtEntry branches cleanly inclusively and exclusively without mutating the source journal", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-fork-journal-"));
	const dataDir = join(isolated, "data");
	await mkdir(join(dataDir, "sessions"), { recursive: true });
	process.env.AETHER_DIR = dataDir;
	process.env.AETHER_NODE_WRITES = "1";
	vi.resetModules();

	try {
		const journal = await import("../dist/journal.js");
		await journal.appendAgentMessage("src-1", { role: "user", content: "第一轮提问", timestamp: 1000 });
		await journal.appendAgentMessage("src-1", { role: "assistant", content: "第一轮回答", timestamp: 2000 });
		await journal.appendAgentMessage("src-1", { role: "user", content: "第二轮提问", timestamp: 3000 });
		await journal.appendAgentMessage("src-1", { role: "assistant", content: "第二轮回答", timestamp: 4000 });

		const conv = await journal.getConversation("src-1");
		const msgs = conv.messages;
		assert.equal(msgs.length, 4);
		const firstAsstId = msgs[1].entryId;
		const secondUserId = msgs[2].entryId;

		// Inclusive fork after turn 1 assistant -> keeps 2 messages
		const res1 = await journal.forkJournalAtEntry("src-1", "fork-after-1", { upToEntryId: firstAsstId });
		assert.equal(res1.copiedEntries, 2);
		const fork1 = await journal.readAgentHistory("fork-after-1");
		assert.equal(fork1.length, 2);
		assert.equal(fork1[1].content, "第一轮回答");

		// Exclusive fork at turn 2 user (edit & branch) -> keeps 2 messages preceding turn 2 user
		const res2 = await journal.forkJournalAtEntry("src-1", "fork-edit-2", {
			upToEntryId: secondUserId,
			excludeTarget: true,
		});
		assert.equal(res2.copiedEntries, 2);
		const fork2 = await journal.readAgentHistory("fork-edit-2");
		assert.equal(fork2.length, 2);
		assert.equal(fork2[1].content, "第一轮回答");

		// Original source journal remains untouched with all 4 messages
		const orig = await journal.readAgentHistory("src-1");
		assert.equal(orig.length, 4);
	} finally {
		await rm(isolated, { recursive: true, force: true });
	}
});
