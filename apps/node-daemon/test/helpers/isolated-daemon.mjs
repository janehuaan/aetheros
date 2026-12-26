import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import { connect } from "node:net";

/**
 * Spawn an isolated Node daemon and guarantee it is gone when the test ends.
 *
 * A `finally` block is not enough. Vitest can be interrupted (Ctrl+C, a watchdog, a crash) and the
 * block never runs; the daemon is then reparented to `launchd` and keeps running for hours against
 * a temp directory that the next test run no longer knows about. Ten such orphans accumulated
 * before anyone noticed.
 *
 * So cleanup is registered twice: in the returned handle, and on the process itself. Killing twice
 * is harmless, and the process-level hook covers the path that has no `finally`.
 */

const liveDaemons = new Set();
const liveDirs = new Set();

function forceKill(child) {
	if (!child || child.exitCode !== null || child.signalCode !== null) return;
	try { child.kill("SIGKILL"); } catch { /* already gone */ }
}

/** Registered once per process; covers SIGINT/SIGTERM and the normal exit path. */
let hooksRegistered = false;
function registerExitHooks() {
	if (hooksRegistered) return;
	hooksRegistered = true;
	const killAll = () => {
		for (const child of liveDaemons) forceKill(child);
		liveDaemons.clear();
		// `rmSync` is the only option here: the exit hook cannot await.
		for (const dir of liveDirs) {
			try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
		}
		liveDirs.clear();
	};
	process.on("exit", killAll);
	for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
		process.on(signal, () => {
			killAll();
			// Re-raise so the signal still terminates the run with its usual status.
			process.exit(signal === "SIGINT" ? 130 : signal === "SIGHUP" ? 129 : 143);
		});
	}
}

function request(socketPath, payload) {
	return new Promise((resolve, reject) => {
		const socket = connect(socketPath);
		let text = "";
		socket.on("connect", () => socket.write(`${JSON.stringify(payload)}\n`));
		socket.on("data", (chunk) => {
			text += chunk.toString("utf8");
			const newline = text.indexOf("\n");
			if (newline < 0) return;
			socket.destroy();
			try { resolve(JSON.parse(text.slice(0, newline))); } catch (error) { reject(error); }
		});
		socket.on("error", reject);
	});
}

async function waitFor(check, timeoutMs = 30_000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const value = await check();
		if (value) return value;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	throw new Error("timed out waiting for isolated Node daemon");
}

/**
 * Register an already-spawned daemon so the process exit hooks kill it if the test never reaches
 * its own cleanup. Returns the same child, so call sites stay unchanged.
 */
export function trackSpawnedDaemon(child) {
	registerExitHooks();
	if (child?.pid) liveDaemons.add(child);
	child?.once?.("exit", () => liveDaemons.delete(child));
	return child;
}

/**
 * @param {{ isolated: string, dataDir: string, socketPath: string, env?: Record<string, string> }} options
 * @returns {{ daemon: import("node:child_process").ChildProcess, request: Function, waitFor: Function, dispose: Function }}
 */
export function startIsolatedDaemon({ isolated, dataDir, socketPath, env }) {
	registerExitHooks();
	const daemon = spawn(process.execPath, ["dist/index.js"], {
		cwd: process.cwd(),
		env: { ...process.env, HOME: isolated, AETHER_DIR: dataDir, AETHER_SOCKET_PATH: socketPath, ...env },
		stdio: ["ignore", "ignore", "pipe"],
	});
	liveDaemons.add(daemon);
	liveDirs.add(isolated);
	let stderr = "";
	daemon.stderr?.on("data", (chunk) => { stderr = `${stderr}${chunk.toString("utf8")}`.slice(-8000); });
	daemon.once("exit", () => liveDaemons.delete(daemon));

	let disposed = false;
	async function dispose() {
		if (disposed) return;
		disposed = true;
		liveDaemons.delete(daemon);
		liveDirs.delete(isolated);
		if (daemon.exitCode !== null || daemon.signalCode !== null) {
			await rm(isolated, { recursive: true, force: true });
			return;
		}
		const exited = new Promise((resolve) => daemon.once("exit", resolve));
		daemon.kill("SIGTERM");
		// A daemon that ignores SIGTERM (stuck in an await) must not outlive the test.
		const timer = setTimeout(() => forceKill(daemon), 5_000);
		await exited;
		clearTimeout(timer);
		await rm(isolated, { recursive: true, force: true });
	}

	return {
		daemon,
		stderr: () => stderr,
		request: (payload) => request(socketPath, payload),
		waitFor,
		dispose,
	};
}
