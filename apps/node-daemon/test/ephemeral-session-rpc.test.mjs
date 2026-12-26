import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";
import { startIsolatedDaemon } from "./helpers/isolated-daemon.mjs";

test("perception sessions are created, hidden from every chat list, and destroyed on demand", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-ephemeral-session-"));
	const dataDir = join(isolated, "data");
	const workspace = join(isolated, "workspace");
	const socketPath = join(isolated, "node.sock");
	await Promise.all([mkdir(join(dataDir, "agent"), { recursive: true }), mkdir(workspace, { recursive: true })]);
	await writeFile(join(dataDir, "agent", "models.json"), JSON.stringify({ providers: {} }));
	await writeFile(join(dataDir, "agent", "app_settings.json"), JSON.stringify({ autoMemory: false }));
	const node = startIsolatedDaemon({ isolated, dataDir, socketPath });
	const { request } = node;
	try {
		await node.waitFor(async () => {
			if (node.daemon.exitCode !== null) throw new Error(`Node daemon exited early: ${node.stderr()}`);
			try { return await request({ type: "health", id: "health" }); } catch { return undefined; }
		});

		const created = await request({
			type: "create_session", id: "create-perception", cwd: workspace, mode: "chat", name: "感知会话", ephemeral: true,
		});
		assert.equal(created.ok, true, created.error);
		const perceptionId = created.data.sessionId;
		// The daemon must return the row itself: ephemeral sessions are filtered from `list_sessions`,
		// so a caller that only receives an ID can never look its own perception session up again.
		assert.equal(created.data.session?.ephemeral, true, "create_session must return the ephemeral row");
		assert.equal(created.data.session?.sessionId, perceptionId);

		const firstList = await request({ type: "list_sessions", id: "list-1" });
		assert.equal(firstList.ok, true, firstList.error);
		assert.equal(
			firstList.data.sessions.some((session) => session.sessionId === perceptionId),
			false,
			"a perception session must never appear in the chat list",
		);
		const health = await request({ type: "health", id: "health-2" });
		assert.equal(health.data.sessionCount, 0, "a perception session must not inflate the session count");

		const persistent = await request({
			type: "create_session", id: "create-chat", cwd: workspace, mode: "chat", name: "真实会话",
		});
		assert.equal(persistent.ok, true, persistent.error);
		assert.notEqual(persistent.data.session?.ephemeral, true, "a normal conversation stays visible");
		const secondList = await request({ type: "list_sessions", id: "list-2" });
		assert.equal(
			secondList.data.sessions.filter((session) => session.sessionId === persistent.data.sessionId).length,
			1,
			"a normal conversation is listed once",
		);
		assert.equal(
			secondList.data.sessions.some((session) => session.sessionId === perceptionId),
			false,
			"creating a normal conversation does not expose the perception session",
		);

		const deleted = await request({ type: "delete_session", id: "delete-perception", sessionId: perceptionId });
		assert.equal(deleted.ok, true, deleted.error);
		assert.equal(deleted.data.deleted, true);
		const instances = JSON.parse(await readFile(join(dataDir, "instances.json"), "utf8"));
		assert.equal(
			instances.some((session) => session.sessionId === perceptionId),
			false,
			"destroying a perception session removes its metadata",
		);
		assert.equal(
			instances.some((session) => session.sessionId === persistent.data.sessionId),
			true,
			"destroying a perception session leaves real conversations alone",
		);

		const again = await request({ type: "delete_session", id: "delete-perception-again", sessionId: perceptionId });
		assert.equal(again.ok, true, again.error);
		assert.equal(again.data.deleted, false, "a repeated teardown is a no-op");
	} finally {
		await node.dispose();
	}
});
