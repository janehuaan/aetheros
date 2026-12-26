import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

test("a command task runs in its working directory and captures stdout", async () => {
	const { runTaskShellCommand } = await import("../dist/task-command.js");
	const dir = await mkdtemp(join(tmpdir(), "aether-task-command-"));
	try {
		const stdoutPath = join(dir, "stdout.log");
		const stderrPath = join(dir, "stderr.log");
		const result = await runTaskShellCommand({
			command: "echo hello-from-task && pwd",
			cwd: dir,
			stdoutPath,
			stderrPath,
			signal: new AbortController().signal,
			timeoutMs: 5_000,
		});
		assert.equal(result.exitCode, 0);
		assert.match(result.output, /hello-from-task/);
		assert.ok(result.output.includes(dir.split("/").at(-1)));
		assert.match(await readFile(stdoutPath, "utf8"), /hello-from-task/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("a failing command reports its exit code and stderr", async () => {
	const { runTaskShellCommand } = await import("../dist/task-command.js");
	const dir = await mkdtemp(join(tmpdir(), "aether-task-command-"));
	try {
		const stdoutPath = join(dir, "stdout.log");
		const stderrPath = join(dir, "stderr.log");
		const result = await runTaskShellCommand({
			command: "echo partial && echo oops >&2 && exit 3",
			cwd: dir,
			stdoutPath,
			stderrPath,
			signal: new AbortController().signal,
			timeoutMs: 5_000,
		});
		assert.equal(result.exitCode, 3);
		assert.match(result.output, /partial/);
		assert.match(await readFile(stderrPath, "utf8"), /oops/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("aborting cancels a running command task", async () => {
	const { runTaskShellCommand } = await import("../dist/task-command.js");
	const dir = await mkdtemp(join(tmpdir(), "aether-task-command-"));
	try {
		const controller = new AbortController();
		const pending = runTaskShellCommand({
			command: "sleep 30",
			cwd: dir,
			stdoutPath: join(dir, "stdout.log"),
			stderrPath: join(dir, "stderr.log"),
			signal: controller.signal,
			timeoutMs: 60_000,
		});
		setTimeout(() => controller.abort(new Error("cancelled by test")), 100);
		await assert.rejects(pending, /cancelled by test/);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
