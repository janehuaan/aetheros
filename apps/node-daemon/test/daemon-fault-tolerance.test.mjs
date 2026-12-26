import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { test } from "vitest";

import { startIsolatedDaemon } from "./helpers/isolated-daemon.mjs";

/**
 * 2026-12-05 21:52: a synchronous throw inside a stream callback reached Node's default handler,
 * the daemon aborted with SIGABRT, every in-flight turn died and the desktop spawns us with
 * inherited stdio, so the reason was written to /dev/null. The daemon must survive one fault and
 * leave the reason on disk.
 */
async function bootFaultyDaemon(fault) {
	const isolated = await mkdtemp(join(tmpdir(), `aether-fault-${fault}-`));
	const dataDir = join(isolated, "data");
	const socketPath = join(isolated, "node.sock");
	await mkdir(join(dataDir, "agent"), { recursive: true });
	await writeFile(join(dataDir, "agent", "models.json"), JSON.stringify({ providers: {} }));
	await writeFile(join(dataDir, "agent", "app_settings.json"), JSON.stringify({ autoMemory: false }));
	const node = startIsolatedDaemon({ isolated, dataDir, socketPath, env: { AETHER_DAEMON_FAULT_INJECT: fault } });
	const logPath = join(dataDir, "logs", "daemon.log");
	await node.waitFor(async () => {
		if (node.daemon.exitCode !== null) throw new Error(`daemon exited early: ${node.stderr()}`);
		try { return await node.request({ type: "health", id: "boot" }); } catch { return undefined; }
	});
	return { node, logPath };
}

test("an uncaught exception is logged and the daemon keeps serving", async () => {
	const { node, logPath } = await bootFaultyDaemon("uncaught");
	try {
		const logged = await node.waitFor(async () => {
			const text = await readFile(logPath, "utf8").catch(() => "");
			return text.includes("uncaughtException: Error: injected uncaught fault") ? text : undefined;
		});
		assert.match(logged, /at .*index\.js/);
		const health = await node.request({ type: "health", id: "after-fault" });
		assert.equal(health.ok, true, health.error);
		assert.equal(node.daemon.exitCode, null, "daemon must still be running");
	} finally {
		await node.dispose();
	}
});

test("an unhandled rejection is logged without interrupting the daemon", async () => {
	const { node, logPath } = await bootFaultyDaemon("rejection");
	try {
		await node.waitFor(async () => {
			const text = await readFile(logPath, "utf8").catch(() => "");
			return text.includes("unhandledRejection: Error: injected rejection fault") ? true : undefined;
		});
		const health = await node.request({ type: "health", id: "after-rejection" });
		assert.equal(health.ok, true, health.error);
		assert.equal(node.daemon.exitCode, null);
	} finally {
		await node.dispose();
	}
});
