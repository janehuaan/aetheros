import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

test("a background command outlives the turn and reports its tail", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-background-bash-"));
	process.env.AETHER_DIR = join(isolated, "data");
	try {
		const { startBackgroundCommand, getBackgroundCommand, stopBackgroundCommand } = await import("../dist/agent/background-bash.js");
		const job = await startBackgroundCommand({ command: "echo background-job-line-1; echo background-job-line-2", cwd: isolated });
		assert.equal(job.state, "running");
		const deadline = Date.now() + 10_000;
		let status;
		do {
			status = await getBackgroundCommand(job.id);
			if (status?.state === "done" || status?.state === "failed") break;
			await new Promise((resolve) => setTimeout(resolve, 50));
		} while (Date.now() < deadline);
		assert.equal(status.state, "done");
		assert.equal(status.exitCode, 0);
		assert.match(status.output, /background-job-line-2/);
		assert.equal(await stopBackgroundCommand(job.id), false, "a finished job cannot be stopped");
	} finally {
		delete process.env.AETHER_DIR;
		await rm(isolated, { recursive: true, force: true });
	}
});

test("background jobs are bounded and listed", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-background-bash-2-"));
	process.env.AETHER_DIR = join(isolated, "data");
	try {
		const { startBackgroundCommand, listBackgroundCommands, clearBackgroundCommands, getBackgroundCommand, stopBackgroundCommand } = await import("../dist/agent/background-bash.js");
		const job = await startBackgroundCommand({ command: "sleep 30", cwd: isolated });
		const listed = listBackgroundCommands(8);
		assert.equal(listed[0].id, job.id);
		assert.equal(listed[0].state, "running");
		const unknown = await getBackgroundCommand("not-a-job");
		assert.equal(unknown, undefined);
		assert.equal(await stopBackgroundCommand(job.id), true);
		clearBackgroundCommands();
	} finally {
		delete process.env.AETHER_DIR;
		await rm(isolated, { recursive: true, force: true });
	}
});
