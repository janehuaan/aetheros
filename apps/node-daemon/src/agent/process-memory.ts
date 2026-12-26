import { spawn, type ChildProcess } from "node:child_process";
import { readFile } from "node:fs/promises";
import { execFileBounded } from "../bounded-io.js";

export type ProcessMemoryEntry = { pid: number; parentPid: number; rssBytes: number };
export type ProcessUsageEntry = ProcessMemoryEntry & { processGroupId: number | null; cpuSeconds: number };

function parseCpuDuration(value: string): number | null {
	const text = value.trim();
	const dayParts = text.split("-");
	const clock = dayParts.at(-1) ?? "";
	const parts = clock.split(":").map(Number);
	if (!parts.length || parts.some((part) => !Number.isFinite(part) || part < 0)) return null;
	const seconds = parts.pop()!;
	const minutes = parts.pop() ?? 0;
	const hours = parts.pop() ?? 0;
	const days = dayParts.length > 1 ? Number(dayParts[0]) : 0;
	if (!Number.isFinite(days) || days < 0 || parts.length) return null;
	return days * 86400 + hours * 3600 + minutes * 60 + seconds;
}

/** Parse process RSS and cumulative CPU time from ps or Windows CIM snapshots. */
export function parseProcessUsageTable(output: string, rssUnitBytes = 1024): ProcessUsageEntry[] {
	const entries: ProcessUsageEntry[] = [];
	for (const line of output.replace(/^\uFEFF/, "").split("\n")) {
		const win = /^\s*(\d+),(\d+),(\d+),(\d+),(\d+)\s*$/.exec(line);
		if (win) {
			const [pid, parentPid, rssBytes, kernelTicks, userTicks] = win.slice(1).map(Number);
			if (pid > 0 && parentPid >= 0 && Number.isSafeInteger(rssBytes) && Number.isSafeInteger(kernelTicks) && Number.isSafeInteger(userTicks)) {
				entries.push({ pid, parentPid, processGroupId: null, rssBytes, cpuSeconds: (kernelTicks + userTicks) / 10_000_000 });
			}
			continue;
		}
		const row = /^\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)[,\s]+(\d+)[,\s]+([\d:.+-]+)\s*$/.exec(line);
		if (!row) continue;
		const [, pidText, parentText, groupText, rssText, cpuText] = row;
		const pid = Number(pidText); const parentPid = Number(parentText); const processGroupId = Number(groupText); const rssBytes = Number(rssText) * rssUnitBytes; const cpuSeconds = parseCpuDuration(cpuText);
		if (pid > 0 && parentPid >= 0 && Number.isSafeInteger(rssBytes) && rssBytes >= 0 && cpuSeconds !== null) entries.push({ pid, parentPid, processGroupId: processGroupId > 0 ? processGroupId : null, rssBytes, cpuSeconds });
	}
	return entries;
}

/** Accumulate per-process CPU counters so short-lived descendants remain accounted after exit. */
export class ProcessTreeCpuTracker {
	private readonly previous = new Map<number, number>();
	private readonly retiredSeconds = new Map<number, number>();
	private readonly parent = new Map<number, number>();
	private total = 0;

	sample(rootPid: number, entries: ProcessUsageEntry[]): number | null {
		if (!Number.isSafeInteger(rootPid) || rootPid <= 0) return null;
		const byPid = new Map(entries.map((entry) => [entry.pid, entry]));
		const root = byPid.get(rootPid);
		if (!root) return null;
		const children = new Map<number, number[]>();
		for (const entry of entries) {
			const list = children.get(entry.parentPid) ?? [];
			list.push(entry.pid); children.set(entry.parentPid, list);
		}
		const descendants = new Set<number>();
		const visit = (pid: number) => {
			if (descendants.has(pid)) return;
			descendants.add(pid);
			for (const child of children.get(pid) ?? []) visit(child);
		};
		visit(rootPid);
		if (root.processGroupId !== null) for (const entry of entries) if (entry.processGroupId === root.processGroupId) descendants.add(entry.pid);
		for (const pid of descendants) {
			const entry = byPid.get(pid)!;
			this.parent.set(pid, entry.parentPid);
			const old = this.previous.get(pid);
			if (old !== undefined && entry.cpuSeconds + 0.01 < old) {
				this.retiredSeconds.set(pid, (this.retiredSeconds.get(pid) ?? 0) + old);
				this.previous.set(pid, entry.cpuSeconds);
			} else this.previous.set(pid, Math.max(old ?? 0, entry.cpuSeconds));
		}
		this.total = [...this.previous.values()].reduce((sum, value) => sum + value, 0) + [...this.retiredSeconds.values()].reduce((sum, value) => sum + value, 0);
		return this.total;
	}
}

/** Parse the compact `pid ppid rss` format emitted by ps or the Windows sampler. */
export function parseProcessMemoryTable(output: string, rssUnitBytes = 1024): ProcessMemoryEntry[] {
	const entries: ProcessMemoryEntry[] = [];
	for (const line of output.replace(/^\uFEFF/, "").split("\n")) {
		const match = /^\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)\s*$/.exec(line);
		if (!match) continue;
		const pid = Number(match[1]); const parentPid = Number(match[2]); const rssBytes = Number(match[3]) * rssUnitBytes;
		if (pid > 0 && parentPid >= 0 && Number.isSafeInteger(rssBytes) && rssBytes >= 0) entries.push({ pid, parentPid, rssBytes });
	}
	return entries;
}

/** Sum a process and all descendants from one OS process-table snapshot. */
export function sumProcessTreeRssBytes(rootPid: number, entries: ProcessMemoryEntry[]): number | null {
	if (!Number.isSafeInteger(rootPid) || rootPid <= 0) return null;
	const byPid = new Map(entries.map((entry) => [entry.pid, entry]));
	if (!byPid.has(rootPid)) return null;
	const children = new Map<number, number[]>();
	for (const entry of entries) {
		const siblings = children.get(entry.parentPid) ?? [];
		siblings.push(entry.pid);
		children.set(entry.parentPid, siblings);
	}
	const seen = new Set<number>();
	const visit = (pid: number): number => {
		if (seen.has(pid)) return 0;
		seen.add(pid);
		return (byPid.get(pid)?.rssBytes ?? 0) + (children.get(pid) ?? []).reduce((sum, childPid) => sum + visit(childPid), 0);
	};
	return visit(rootPid);
}

async function readProcessMemoryTable(): Promise<ProcessMemoryEntry[]> {
	if (process.platform === "win32") {
		const script = "$ErrorActionPreference='Stop'; Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,WorkingSetSize | ForEach-Object { '{0},{1},{2}' -f $_.ProcessId,$_.ParentProcessId,$_.WorkingSetSize }";
		const { stdout } = await execFileBounded("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], { timeout: 5_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true });
		return parseProcessMemoryTable(stdout, 1);
	}
	const { stdout } = await execFileBounded("ps", ["-axo", "pid=,ppid=,rss="], { timeout: 1_500, maxBuffer: 8 * 1024 * 1024 });
	return parseProcessMemoryTable(stdout);
}

async function readProcessUsageTable(): Promise<ProcessUsageEntry[]> {
	if (process.platform === "win32") {
		const script = "$ErrorActionPreference='Stop'; Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,WorkingSetSize,KernelModeTime,UserModeTime | ForEach-Object { '{0},{1},{2},{3},{4}' -f $_.ProcessId,$_.ParentProcessId,$_.WorkingSetSize,$_.KernelModeTime,$_.UserModeTime }";
		const { stdout } = await execFileBounded("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], { timeout: 5_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true });
		return parseProcessUsageTable(stdout, 1);
	}
	const { stdout } = await execFileBounded("ps", ["-axo", "pid=,ppid=,pgid=,rss=,time="], { timeout: 1_500, maxBuffer: 8 * 1024 * 1024 });
	return parseProcessUsageTable(stdout);
}

/** Terminate an isolated process and its descendants on every supported OS. */
export function signalProcessTree(child: Pick<ChildProcess, "pid" | "kill">, signal: NodeJS.Signals): void {
	if (!child.pid) return;
	if (process.platform === "win32") {
		try {
			const killer = spawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
			killer.on("error", () => { try { child.kill("SIGKILL"); } catch { /* best-effort fallback */ } });
		} catch { try { child.kill("SIGKILL"); } catch { /* best-effort fallback */ } }
		return;
	}
	try { process.kill(-child.pid, signal); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
			try { child.kill(signal); } catch { /* process already exited */ }
		}
	}
}

/** Read a child process' resident set size without invoking a shell. */
export async function readProcessRssBytes(pid: number): Promise<number | null> {
	if (!Number.isSafeInteger(pid) || pid <= 0) return null;
	if (process.platform === "linux") {
		try {
			const statm = await readFile(`/proc/${pid}/statm`, "utf8");
			const residentPages = Number(statm.trim().split(/\s+/)[1]);
			return Number.isFinite(residentPages) && residentPages >= 0 ? residentPages * 4096 : null;
		} catch { return null; }
	}
	if (process.platform === "win32") {
		try { return (await readProcessMemoryTable()).find((entry) => entry.pid === pid)?.rssBytes ?? null; }
		catch { return null; }
	}
	try {
		const { stdout } = await execFileBounded("ps", ["-o", "rss=", "-p", String(pid)], { timeout: 1_000, maxBuffer: 1024 });
		const kibibytes = Number(stdout.trim());
		return Number.isFinite(kibibytes) && kibibytes >= 0 ? kibibytes * 1024 : null;
	} catch { return null; }
}

/** Read the combined RSS of a process and all current descendants. */
export async function readProcessTreeRssBytes(rootPid: number): Promise<number | null> {
	if (!Number.isSafeInteger(rootPid) || rootPid <= 0) return null;
	try { return sumProcessTreeRssBytes(rootPid, await readProcessMemoryTable()); }
	catch { return null; }
}

/** Read cumulative CPU time used by a process tree since the worker started. */
export async function readProcessTreeCpuSeconds(rootPid: number, tracker = new ProcessTreeCpuTracker()): Promise<number | null> {
	if (!Number.isSafeInteger(rootPid) || rootPid <= 0) return null;
	try { return tracker.sample(rootPid, await readProcessUsageTable()); }
	catch { return null; }
}

/** Enforce a cumulative CPU-time budget, including currently visible descendants. */
export function enforceProcessTreeCpuLimit(input: {
	pid: number;
	maxCpuSeconds: number;
	intervalMs?: number;
	readCpu?: (pid: number) => Promise<number | null>;
	onSample?: (cpuSeconds: number) => void;
	onLimit: (cpuSeconds: number) => void;
	maxReadFailures?: number;
	onMonitorError?: (error: Error) => void;
}): () => void {
	const intervalMs = Math.max(250, Math.trunc(input.intervalMs ?? 1_000));
	const maxReadFailures = Math.max(1, Math.trunc(input.maxReadFailures ?? 4));
	let stopped = false; let checking = false; let failures = 0;
	let peakCpuSeconds = 0;
	const tracker = new ProcessTreeCpuTracker();
	const timer = setInterval(() => {
		if (stopped || checking) return;
		checking = true;
		void (input.readCpu ?? ((pid) => readProcessTreeCpuSeconds(pid, tracker)))(input.pid).then((cpu) => {
			if (stopped) return;
			if (cpu === null) {
				if (++failures >= maxReadFailures) { stopped = true; clearInterval(timer); input.onMonitorError?.(new Error("Could not sample isolated process-tree CPU time")); }
				return;
			}
			failures = 0; peakCpuSeconds = Math.max(peakCpuSeconds, cpu); input.onSample?.(peakCpuSeconds);
			if (peakCpuSeconds > input.maxCpuSeconds) { stopped = true; clearInterval(timer); input.onLimit(peakCpuSeconds); }
		}).catch((error) => {
			if (++failures >= maxReadFailures && !stopped) { stopped = true; clearInterval(timer); input.onMonitorError?.(error instanceof Error ? error : new Error(String(error))); }
		}).finally(() => { checking = false; });
	}, intervalMs);
	timer.unref();
	return () => { stopped = true; clearInterval(timer); };
}

/**
 * Poll an isolated worker's OS-reported RSS and terminate it once it crosses
 * the hard worker budget. This must only be used for a child process: a V8 heap
 * limit cannot enforce a process RSS boundary.
 */
export function enforceProcessRssLimit(input: {
	pid: number;
	limitBytes: number;
	intervalMs?: number;
	readRss?: (pid: number) => Promise<number | null>;
	onLimit: (rssBytes: number) => void;
	onSample?: (rssBytes: number) => void;
	maxReadFailures?: number;
	onMonitorError?: (error: Error) => void;
}): () => void {
	const intervalMs = Math.max(50, Math.trunc(input.intervalMs ?? 250));
	const maxReadFailures = Math.max(1, Math.trunc(input.maxReadFailures ?? 4));
	let stopped = false;
	let checking = false;
	let consecutiveReadFailures = 0;
	const timer = setInterval(() => {
		if (stopped || checking) return;
		checking = true;
		const failClosed = (error: Error) => {
			consecutiveReadFailures++;
			if (consecutiveReadFailures < maxReadFailures || stopped) return;
			stopped = true;
			clearInterval(timer);
			input.onMonitorError?.(error);
		};
		void (input.readRss ?? readProcessRssBytes)(input.pid).then((rss) => {
			if (stopped) return;
			if (rss === null) { failClosed(new Error("Could not sample isolated process RSS")); return; }
			consecutiveReadFailures = 0;
			input.onSample?.(rss);
			if (rss > input.limitBytes) {
				stopped = true;
				clearInterval(timer);
				input.onLimit(rss);
			}
		}).catch((error) => { failClosed(error instanceof Error ? error : new Error(String(error))); })
			.finally(() => { checking = false; });
	}, intervalMs);
	timer.unref();
	return () => { stopped = true; clearInterval(timer); };
}

/** Enforce the worker RSS ceiling across its shell/compiler descendants too. */
export function enforceProcessTreeRssLimit(input: {
	pid: number;
	limitBytes: number;
	intervalMs?: number;
	readRss?: (pid: number) => Promise<number | null>;
	onLimit: (rssBytes: number) => void;
	onSample?: (rssBytes: number) => void;
	maxReadFailures?: number;
	onMonitorError?: (error: Error) => void;
}): () => void {
	return enforceProcessRssLimit({ ...input, readRss: input.readRss ?? readProcessTreeRssBytes });
}
