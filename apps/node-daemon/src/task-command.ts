import { spawn } from "node:child_process";
import { appendFile } from "node:fs/promises";

export type TaskCommandResult = { exitCode: number; output: string };

/**
 * Run a scheduled task's `schedule.action === "command"` shell command.
 *
 * Scheduled automations that do not need a model (for example a Python tracker script) run as a
 * plain child process, so a daily check costs no tokens and no Pi turn. Output is appended to the
 * task run's stdout/stderr logs and the tail is returned for the run result.
 */
export function runTaskShellCommand(options: {
	command: string;
	cwd: string;
	stdoutPath: string;
	stderrPath: string;
	signal: AbortSignal;
	timeoutMs: number;
}): Promise<TaskCommandResult> {
	const { command, cwd, stdoutPath, stderrPath, signal, timeoutMs } = options;
	return new Promise((resolve, reject) => {
		if (signal.aborted) {
			reject(signal.reason instanceof Error ? signal.reason : new Error("Task run cancelled"));
			return;
		}
		const child = spawn("/bin/bash", ["-lc", command], { cwd, env: process.env, stdio: ["ignore", "pipe", "pipe"] });
		const limit = 32_000;
		let output = "";
		let timedOut = false;
		const collect = (chunk: Buffer) => {
			if (output.length >= limit) return;
			output += chunk.toString("utf8").slice(0, limit - output.length);
		};
		child.stdout?.on("data", (chunk: Buffer) => {
			collect(chunk);
			void appendFile(stdoutPath, chunk, { mode: 0o600 }).catch(() => undefined);
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			void appendFile(stderrPath, chunk, { mode: 0o600 }).catch(() => undefined);
		});
		const kill = () => {
			if (child.exitCode !== null) return;
			child.kill("SIGTERM");
			const force = setTimeout(() => {
				if (child.exitCode === null) child.kill("SIGKILL");
			}, 3_000);
			force.unref();
		};
		const timer = setTimeout(() => {
			timedOut = true;
			kill();
		}, Math.max(1_000, timeoutMs));
		const onAbort = () => kill();
		signal.addEventListener("abort", onAbort, { once: true });
		const cleanup = () => {
			clearTimeout(timer);
			signal.removeEventListener("abort", onAbort);
		};
		child.on("error", (error) => {
			cleanup();
			reject(error);
		});
		child.on("close", (code, sig) => {
			cleanup();
			if (signal.aborted) {
				reject(signal.reason instanceof Error ? signal.reason : new Error("Task run cancelled"));
				return;
			}
			if (timedOut) {
				resolve({ exitCode: 124, output: `${output.trim()}${output ? "\n" : ""}Command timed out after ${timeoutMs}ms`.trim() });
				return;
			}
			resolve({ exitCode: code ?? (sig ? 1 : 0), output: output.trim() });
		});
	});
}
