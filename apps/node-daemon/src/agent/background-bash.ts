import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { dataDir } from "../paths.js";

/**
 * Long commands used to occupy the whole turn: `yarn test` or a build could burn 7 minutes with no
 * progress reaching the user. Backgrounding them lets the model keep answering while the work runs,
 * and `bash_status` reports the tail when it is polled.
 *
 * A job is deliberately detached from the turn's abort signal: stopping the conversation must not
 * silently kill a build the user still wants. Jobs are bounded by count and age, and are reaped
 * with the daemon.
 */

const MAX_JOBS = 32;
const JOB_TTL_MS = 30 * 60_000;
const STATUS_TAIL_BYTES = 8_000;

type Job = {
	id: string;
	command: string;
	cwd: string;
	pid: number | null;
	state: "running" | "done" | "failed";
	exitCode: number | null;
	error?: string;
	logPath: string;
	startedAt: number;
	finishedAt?: number;
};

const jobs = new Map<string, Job>();

function jobsDir(): string {
	return join(dataDir, "agent", "background-bash");
}

function pruneJobs(): void {
	const now = Date.now();
	for (const [id, job] of jobs) {
		if (job.state !== "running" && now - (job.finishedAt ?? job.startedAt) > JOB_TTL_MS) {
			jobs.delete(id);
			void rm(job.logPath, { force: true }).catch(() => undefined);
		}
	}
	while (jobs.size > MAX_JOBS) {
		const oldest = [...jobs.values()].sort((a, b) => a.startedAt - b.startedAt)[0];
		if (!oldest || oldest.state === "running") break;
		jobs.delete(oldest.id);
		void rm(oldest.logPath, { force: true }).catch(() => undefined);
	}
}

function tailOf(logPath: string, bytes = STATUS_TAIL_BYTES): Promise<string> {
	return readFile(logPath, "utf8").then((text) => {
		if (text.length <= bytes) return text;
		return `…${text.slice(-bytes)}`;
	}, () => "");
}

/** Start a command that outlives the current turn. Returns the job id immediately. */
export async function startBackgroundCommand(input: {
	command: string;
	cwd: string;
	signal?: AbortSignal;
	onStarted?: (job: Job) => void;
}): Promise<Job> {
	pruneJobs();
	const id = randomUUID();
	const logPath = join(jobsDir(), `${id}.log`);
	const job: Job = {
		id, command: input.command, cwd: input.cwd, pid: null, state: "running",
		exitCode: null, logPath, startedAt: Date.now(),
	};
	jobs.set(id, job);
	await mkdir(jobsDir(), { recursive: true, mode: 0o700 });
	const child = spawn("/bin/sh", ["-lc", input.command], {
			cwd: input.cwd,
			detached: true,
			stdio: ["ignore", "pipe", "pipe"],
			env: { ...process.env, TERM: "dumb" },
		});
		job.pid = child.pid ?? null;
		input.onStarted?.(job);
		const chunks: Buffer[] = [];
		const capture = (chunk: Buffer) => {
			if (chunks.length < 64) chunks.push(chunk);
			else chunks.shift()?.length && void writeFile(logPath, Buffer.concat(chunks), { mode: 0o600 }).catch(() => undefined);
		};
		child.stdout?.on("data", capture);
		child.stderr?.on("data", capture);
		// Keep the log growing on disk, not only in memory.
		const mirror = (chunk: Buffer) => void writeFile(logPath, chunk, { flag: "a", mode: 0o600 }).catch(() => undefined);
		child.stdout?.on("data", mirror);
		child.stderr?.on("data", mirror);
	child.on("error", (error) => finishJob(job, "failed", null, error instanceof Error ? error.message : String(error)));
	child.on("close", (code) => finishJob(job, code === 0 ? "done" : "failed", code, code === 0 ? undefined : `Command exited with code ${code ?? "unknown"}`));
	return job;
}

function finishJob(job: Job, state: "done" | "failed", exitCode: number | null, error?: string): void {
	if (job.state !== "running") return;
	job.state = state;
	job.exitCode = exitCode;
	job.error = error;
	job.finishedAt = Date.now();
}

/** Poll one job: state, exit code, pid and the tail of its output. */
export async function getBackgroundCommand(jobId: string): Promise<Record<string, unknown> | undefined> {
	const job = jobs.get(jobId);
	if (!job) return undefined;
	return {
		id: job.id,
		state: job.state,
		...(job.pid !== null ? { pid: job.pid } : {}),
		...(job.exitCode !== null ? { exitCode: job.exitCode } : {}),
		...(job.error ? { error: job.error } : {}),
		startedAt: job.startedAt,
		command: job.command,
		output: await tailOf(job.logPath),
	};
}

/** List recent jobs so the model can find an id it did not keep. */
export function listBackgroundCommands(limit = 8): Array<Record<string, unknown>> {
	pruneJobs();
	return [...jobs.values()].sort((a, b) => b.startedAt - a.startedAt).slice(0, limit).map((job) => ({
		id: job.id, state: job.state, command: job.command,
		...(job.exitCode !== null ? { exitCode: job.exitCode } : {}),
		startedAt: job.startedAt,
	}));
}

/** Test hook: forget every job. */
export function clearBackgroundCommands(): void {
	for (const job of jobs.values()) void rm(job.logPath, { force: true }).catch(() => undefined);
	jobs.clear();
}

export async function stopBackgroundCommand(jobId: string, signal: string = "SIGTERM"): Promise<boolean> {
	const job = jobs.get(jobId);
	if (!job || job.state !== "running" || job.pid === null) return false;
	const killSignal = signal.startsWith("SIG") ? signal : `SIG${signal}`;
	try { process.kill(-job.pid, killSignal as NodeJS.Signals); } catch { try { process.kill(job.pid, killSignal as NodeJS.Signals); } catch { return false; } }
	return true;
}

/** Fingerprint a command so identical reruns are recognisable in the log listing. */
export function commandDigest(command: string): string {
	return createHash("sha256").update(command).digest("hex").slice(0, 12);
}
