import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, vi } from "vitest";

test("workspace sensor records active-session state changes without repeating identical snapshots", async () => {
	const isolatedData = await mkdtemp(join(tmpdir(), "aether-world-sensor-test-"));
	const dataDir = join(isolatedData, "data");
	const workspace = join(isolatedData, "workspace");
	const previousHome = process.env.HOME;
	process.env.AETHER_DIR = dataDir;
	process.env.HOME = isolatedData;
	try {
		await Promise.all([mkdir(dataDir, { recursive: true }), mkdir(workspace)]);
		const [{ initializeNodeDatabase }, world, sensor] = await Promise.all([
			import("../dist/database.js"),
			import("../dist/world-model-ops.js"),
			import("../dist/world-sensors.js"),
		]);
		await initializeNodeDatabase();
		const timestamp = new Date().toISOString();
		const sessionsPath = join(dataDir, "instances.json");
		const activeSessionIds = new Set();
		await writeFile(sessionsPath, JSON.stringify([{ sessionId: "test-session", cwd: workspace, mode: "code", running: false, dispatching: false, createdAt: timestamp, updatedAt: timestamp }]));
		await sensor.refreshWorldSensorsNow((sessionId) => activeSessionIds.has(sessionId));
		const entityId = world.worldEntityIdFor("workspace_path", workspace);
		const first = world.getWorldEntity(entityId);
		assert.equal(first.entityType, "workspace");
		assert.equal(first.attributes.find((item) => item.attribute === "activeSessionCount").value, 0);
		const systemMemory = world.getWorldEntity(world.worldEntityIdFor("system_resource", "system_memory"));
		assert.equal(systemMemory.entityType, "system_memory");
		assert.ok(systemMemory.attributes.find((item) => item.attribute === "totalBytes").value > 0);
		assert.ok(systemMemory.attributes.find((item) => item.attribute === "freePercent").value >= 0);
		assert.ok(systemMemory.attributes.find((item) => item.attribute === "freePercent").value <= 100);

		activeSessionIds.add("test-session");
		await sensor.refreshWorldSensorsNow((sessionId) => activeSessionIds.has(sessionId));
		const active = world.getWorldEntity(entityId);
		assert.equal(active.attributes.find((item) => item.attribute === "activeSessionCount").value, 1);
		assert.deepEqual(active.relations.map((item) => [item.predicate, item.objectType, item.assertion]), [["has_active_session", "agent_session", "asserted"]]);

		await sensor.refreshWorldSensorsNow((sessionId) => activeSessionIds.has(sessionId));
		assert.equal(world.listWorldObservations({ entityId }).length, 2);
		assert.equal(world.getWorldEntity(entityId).relations.length, 1);

		activeSessionIds.delete("test-session");
		await sensor.refreshWorldSensorsNow((sessionId) => activeSessionIds.has(sessionId));
		assert.equal(world.listWorldObservations({ entityId }).length, 3);
		assert.equal(world.getWorldEntity(entityId).attributes.find((item) => item.attribute === "activeSessionCount").value, 0);
		assert.equal(world.getWorldEntity(entityId).relations[0].assertion, "retracted");

		await sensor.refreshWorldSensorsNow((sessionId) => activeSessionIds.has(sessionId));
		assert.equal(world.listWorldObservations({ entityId }).length, 3);
	} finally {
		delete process.env.AETHER_DIR;
		if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
		await rm(isolatedData, { recursive: true, force: true });
	}
}, 30_000);

test("workspace sensor marks trigger-origin work once, then releases later observations", async () => {
	const isolatedData = await mkdtemp(join(tmpdir(), "aether-trigger-sensor-test-"));
	const dataDir = join(isolatedData, "data");
	const workspace = join(isolatedData, "workspace");
	const previousHome = process.env.HOME;
	process.env.AETHER_DIR = dataDir;
	process.env.HOME = isolatedData;
	try {
		vi.resetModules();
		await Promise.all([mkdir(dataDir, { recursive: true }), mkdir(workspace)]);
		const [{ initializeNodeDatabase }, paths, world, sensor] = await Promise.all([
			import("../dist/database.js"), import("../dist/paths.js"), import("../dist/world-model-ops.js"), import("../dist/world-sensors.js"),
		]);
		await initializeNodeDatabase();
		const now = new Date().toISOString();
		await writeFile(join(dataDir, "instances.json"), JSON.stringify([{ sessionId: "trigger-session", cwd: workspace, mode: "code", running: false, dispatching: false, createdAt: now, updatedAt: now }]));
		const db = new DatabaseSync(paths.databasePath);
		db.prepare("INSERT INTO work_triggers(id,source,thread_id,actor,payload,admission,received_at) VALUES(?,?,?,?,?,?,?)")
			.run("trigger-ticket", "runtime_trigger", "thread", "local-user", "{}", "{}", now);
		db.prepare(`INSERT INTO work_tickets(id,trigger_id,source,thread_id,title,mandate_json,state,assignment_state,cwd,session_id,created_at,updated_at)
			VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run("trigger-ticket", "trigger-ticket", "runtime_trigger", "thread", "Automated run", "{}", "open", "running", workspace, "trigger-session", now, now);
		db.prepare(`INSERT INTO work_assignments(id,ticket_id,executor,session_id,cwd,state,created_at,updated_at)
			VALUES(?,?,?,?,?,?,?,?)`).run("trigger-assignment", "trigger-ticket", "pi", "trigger-session", workspace, "running", now, now);
		db.close();
		await sensor.refreshWorldSensorsNow(() => false);
		const entityId = world.worldEntityIdFor("workspace_path", workspace);
		let attributes = world.getWorldEntity(entityId).attributes;
		assert.equal(attributes.find((item) => item.attribute === "triggerDepth").value, 1);
		const updatedAt = new Date().toISOString();
		const finished = new DatabaseSync(paths.databasePath);
		finished.prepare("UPDATE work_assignments SET state='succeeded',updated_at=? WHERE id=?").run(updatedAt, "trigger-assignment");
		finished.close();
		await new Promise((resolve) => setTimeout(resolve, 5));
		await sensor.refreshWorldSensorsNow(() => false);
		attributes = world.getWorldEntity(entityId).attributes;
		assert.equal(attributes.find((item) => item.attribute === "triggerDepth").value, 1, "the completion observation remains part of its originating automatic run");
		assert.equal(attributes.find((item) => item.attribute === "triggerDepthWatermark").value, updatedAt);
		await new Promise((resolve) => setTimeout(resolve, 5));
		await sensor.refreshWorldSensorsNow(() => false);
		attributes = world.getWorldEntity(entityId).attributes;
		assert.equal(attributes.find((item) => item.attribute === "triggerDepth").value, 0, "a later independent observation clears the active trigger-depth marker");
	} finally {
		delete process.env.AETHER_DIR;
		if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
		await rm(isolatedData, { recursive: true, force: true });
	}
}, 30_000);
