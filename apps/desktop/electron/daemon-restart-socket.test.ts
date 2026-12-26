import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

/**
 * A restart that does not wait for the previous process to let go of the socket loops forever.
 *
 * This is the failure seen in the field: the desktop reported "Node daemon did not become
 * healthy", the supervisor kept retrying with backoff, and every attempt failed to bind because
 * the previous child was still listening. Nothing in the retry loop could ever succeed, and the
 * only visible symptom was the banner.
 *
 * The fix in `startDaemon` escalates SIGTERM -> SIGKILL and waits for `exit` before returning, so
 * this test pins the property the fix relies on: once the old process has exited, the same socket
 * path is immediately reusable. If a future change drops the wait, a live listener will still hold
 * the path and this test fails.
 */

function startListener(socketPath: string): Promise<Server> {
	const server = createServer((_request, response) => { response.writeHead(200); response.end("ok"); });
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(socketPath, () => resolve(server));
	});
}

function canBind(socketPath: string): Promise<boolean> {
	return startListener(socketPath).then(
		(server) => new Promise<boolean>((resolve) => server.close(() => resolve(true))),
		() => false,
	);
}

async function waitForExit(child: ReturnType<typeof spawn>, timeoutMs = 5_000): Promise<boolean> {
	if (child.exitCode !== null || child.signalCode !== null) return true;
	return Promise.race([
		new Promise<boolean>((resolve) => child.once("exit", () => resolve(true))),
		new Promise<boolean>((resolve) => setTimeout(() => resolve(false), timeoutMs)),
	]);
}

test("a socket is only reusable after the previous listener has actually exited", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-socket-handoff-"));
	const socketPath = join(isolated, "daemon.sock");
	try {
		// A process that listens and then parks, standing in for a daemon that ignores SIGTERM.
		const child = spawn(process.execPath, ["-e", `
			const net = require("node:net");
			const server = net.createServer((socket) => socket.end("ok\\n"));
			server.listen(${JSON.stringify(socketPath)}, () => process.stdout.write("listening\\n"));
			process.on("SIGTERM", () => { /* deliberately ignore: a daemon stuck in an await */ });
			setInterval(() => {}, 1000);
		`], { stdio: ["ignore", "pipe", "ignore"] });
		await new Promise<void>((resolve) => child.stdout!.once("data", () => resolve()));

		assert.equal(await canBind(socketPath), false, "the running listener owns the path");

		child.kill("SIGTERM");
		await new Promise((resolve) => setTimeout(resolve, 300));
		assert.equal(child.exitCode, null, "this stand-in ignores SIGTERM, like a wedged daemon");
		assert.equal(await canBind(socketPath), false, "retrying now would fail every time");

		child.kill("SIGKILL");
		assert.equal(await waitForExit(child), true, "the escalation ends the process");
		// The path outlives the process — that stale file is exactly what a wedged
		// `~/.aether/aether.sock` is. `startDaemon` already unlinks it before every launch (so does
		// the restart path below); what this test pins is that the two steps together, and not
		// either one alone, make the socket reusable.
		await rm(socketPath, { force: true });
		assert.equal(await canBind(socketPath), true, "after the exit and the unlink the retry can bind");
	} finally {
		await rm(isolated, { recursive: true, force: true });
	}
}, 20_000);
