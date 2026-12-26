import { existsSync, watch, type FSWatcher } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir, platform } from "node:os";
import { basename, join } from "node:path";
import { execFileBounded } from "./bounded-io.js";

export type ProcessMemoryEntry = {
	name: string;
	pid: number;
	rssMb: number;
	processCount: number;
};

export type DiskUsageSnapshot = {
	totalGb: number;
	availableGb: number;
	usedPercent: number;
	mountPoint: string;
	observedAt: string;
};

export type BatteryStatusSnapshot = {
	hasBattery: boolean;
	percent: number | null;
	charging: boolean;
	powerSource: "ac" | "battery" | "unknown";
	observedAt: string;
};

export type RecentDownloadFile = {
	name: string;
	path: string;
	sizeBytes: number;
	modifiedAt: string;
};

export type FrontmostAppSnapshot = {
	appName: string;
	observedAt: string;
};

export const HOST_RESOURCE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const ACTIVE_CONTEXT_RETENTION_MS = 24 * 60 * 60 * 1000;

export function extractAppNameFromCommand(commandPath: string): string {
	const trimmed = commandPath.trim();
	if (!trimmed) return "unknown";
	const appMatch = /([^/]+)\.app(?:\/|$)/i.exec(trimmed);
	if (appMatch?.[1]) {
		return appMatch[1].replace(/\s+Helper(?:\s*\([^)]+\))?$/i, "").trim() || appMatch[1];
	}
	return basename(trimmed) || trimmed;
}

export function parsePsMemoryOutput(stdout: string, limit = 5): ProcessMemoryEntry[] {
	const byApp = new Map<string, { pid: number; maxPidRssKb: number; totalRssKb: number; count: number }>();
	for (const rawLine of stdout.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line) continue;
		const match = /^(\d+)\s+(\d+)\s+(.+)$/.exec(line);
		if (!match) continue;
		const pid = Number(match[1]);
		const rssKb = Number(match[2]);
		if (!Number.isFinite(pid) || !Number.isFinite(rssKb) || rssKb <= 0) continue;
		const name = extractAppNameFromCommand(match[3]);
		const existing = byApp.get(name);
		if (!existing) {
			byApp.set(name, { pid, maxPidRssKb: rssKb, totalRssKb: rssKb, count: 1 });
		} else {
			existing.totalRssKb += rssKb;
			existing.count += 1;
			if (rssKb > existing.maxPidRssKb) {
				existing.maxPidRssKb = rssKb;
				existing.pid = pid;
			}
		}
	}
	return [...byApp.entries()]
		.map(([name, info]) => ({
			name,
			pid: info.pid,
			rssMb: Math.round(info.totalRssKb / 1024),
			processCount: info.count,
		}))
		.filter((item) => item.rssMb > 0)
		.sort((a, b) => b.rssMb - a.rssMb)
		.slice(0, Math.max(1, Math.min(20, limit)));
}

export async function readTopMemoryProcesses(limit = 5, signal?: AbortSignal): Promise<ProcessMemoryEntry[]> {
	signal?.throwIfAborted();
	if (platform() === "win32") return [];
	try {
		const { stdout } = await execFileBounded("/bin/ps", ["-axo", "pid=,rss=,comm="], {
			timeout: 2000,
			maxBuffer: 512 * 1024,
			windowsHide: true,
			signal,
		});
		return parsePsMemoryOutput(stdout, limit);
	} catch {
		signal?.throwIfAborted();
		return [];
	}
}

export function parseDfKilobytesOutput(stdout: string, observedAt = new Date().toISOString()): DiskUsageSnapshot | null {
	const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
	const dataLine = lines.at(-1);
	if (!dataLine) return null;
	// macOS df -k columns: Filesystem 1024-blocks Used Available Capacity iused ifree %iused Mounted on
	const parts = dataLine.trim().split(/\s+/);
	if (parts.length < 6) return null;
	const totalKb = Number(parts[1]);
	const availableKb = Number(parts[3]);
	const capacityMatch = /^(\d+)%$/.exec(parts[4]);
	const mountPoint = parts.slice(parts.length >= 9 ? 8 : 5).join(" ") || "/";
	if (!Number.isFinite(totalKb) || totalKb <= 0 || !Number.isFinite(availableKb) || availableKb < 0) return null;
	const usedPercent = capacityMatch
		? Math.max(0, Math.min(100, Number(capacityMatch[1])))
		: Math.max(0, Math.min(100, Math.round(((totalKb - availableKb) / totalKb) * 100)));
	return {
		totalGb: Math.round((totalKb / (1024 * 1024)) * 10) / 10,
		availableGb: Math.round((availableKb / (1024 * 1024)) * 10) / 10,
		usedPercent,
		mountPoint,
		observedAt,
	};
}

export async function readDiskUsage(targetPath = homedir(), signal?: AbortSignal): Promise<DiskUsageSnapshot | null> {
	signal?.throwIfAborted();
	if (platform() === "win32") return null;
	try {
		const { stdout } = await execFileBounded("/bin/df", ["-k", targetPath], {
			timeout: 1500,
			maxBuffer: 16 * 1024,
			windowsHide: true,
			signal,
		});
		return parseDfKilobytesOutput(stdout);
	} catch {
		signal?.throwIfAborted();
		return null;
	}
}

export function parsePmsetBatteryOutput(stdout: string, observedAt = new Date().toISOString()): BatteryStatusSnapshot {
	const powerSource = /'AC Power'/i.test(stdout)
		? "ac"
		: /'Battery Power'/i.test(stdout)
			? "battery"
			: "unknown";
	const pctMatch = /(\d+)%/.exec(stdout);
	const hasBattery = pctMatch !== null || /InternalBattery/i.test(stdout);
	const percent = pctMatch ? Math.max(0, Math.min(100, Number(pctMatch[1]))) : null;
	const charging = /\bcharging\b/i.test(stdout) && !/\bnot charging\b/i.test(stdout) && !/\bdischarging\b/i.test(stdout);
	return { hasBattery, percent, charging, powerSource, observedAt };
}

export async function readBatteryStatus(signal?: AbortSignal): Promise<BatteryStatusSnapshot | null> {
	signal?.throwIfAborted();
	if (platform() !== "darwin") return null;
	try {
		const { stdout } = await execFileBounded("/usr/bin/pmset", ["-g", "batt"], {
			timeout: 1500,
			maxBuffer: 16 * 1024,
			windowsHide: true,
			signal,
		});
		return parsePmsetBatteryOutput(stdout);
	} catch {
		signal?.throwIfAborted();
		return null;
	}
}

export async function readFrontmostApp(signal?: AbortSignal): Promise<FrontmostAppSnapshot | null> {
	signal?.throwIfAborted();
	if (platform() !== "darwin") return null;
	try {
		const frontResult = await execFileBounded("/usr/bin/lsappinfo", ["front"], {
			timeout: 1200,
			maxBuffer: 8 * 1024,
			windowsHide: true,
			signal,
		});
		const asn = frontResult.stdout.trim();
		if (!asn) return null;
		const infoResult = await execFileBounded("/usr/bin/lsappinfo", ["info", "-only", "name", asn], {
			timeout: 1200,
			maxBuffer: 8 * 1024,
			windowsHide: true,
			signal,
		});
		const nameMatch = /"LSDisplayName"\s*=\s*"([^"]+)"/.exec(infoResult.stdout);
		const appName = nameMatch?.[1]?.trim();
		if (!appName) return null;
		return { appName, observedAt: new Date().toISOString() };
	} catch {
		signal?.throwIfAborted();
		return null;
	}
}

const IGNORED_DOWNLOAD_SUFFIXES = [".crdownload", ".download", ".part", ".tmp"];
const DOWNLOADS_SCAN_TIMEOUT_MS = 2_000;
const MAX_DOWNLOAD_ENTRIES = 500;
/**
 * A pending macOS privacy prompt or an unresponsive mount can make readdir/stat
 * never settle. A sensor must not wedge the daemon forever, and abandoning the
 * request on every poll would leak one libuv thread each time, so after a single
 * timeout we stop scanning Downloads for the lifetime of the process.
 */
let downloadsScanDisabled = false;

export async function readRecentDownloads(limit = 5, downloadsDir = join(homedir(), "Downloads")): Promise<RecentDownloadFile[]> {
	if (downloadsScanDisabled || !existsSync(downloadsDir)) return [];
	let timer: NodeJS.Timeout | undefined;
	const deadline = new Promise<"timeout">((resolve) => {
		timer = setTimeout(() => resolve("timeout"), DOWNLOADS_SCAN_TIMEOUT_MS);
		timer.unref();
	});
	const scan = (async (): Promise<RecentDownloadFile[]> => {
		try {
			const entries = await readdir(downloadsDir, { withFileTypes: true });
			const candidates: RecentDownloadFile[] = [];
			for (const entry of entries.slice(0, MAX_DOWNLOAD_ENTRIES)) {
				if (!entry.name || entry.name.startsWith(".")) continue;
				const lower = entry.name.toLowerCase();
				if (IGNORED_DOWNLOAD_SUFFIXES.some((suffix) => lower.endsWith(suffix))) continue;
				const fullPath = join(downloadsDir, entry.name);
				try {
					const info = await stat(fullPath);
					if (!info.isFile() && !info.isDirectory()) continue;
					candidates.push({
						name: entry.name,
						path: fullPath,
						sizeBytes: info.isFile() ? info.size : 0,
						modifiedAt: info.mtime.toISOString(),
					});
				} catch {
					// Ignore transient/vanished files during scan.
				}
			}
			return candidates
				.sort((a, b) => (b.modifiedAt > a.modifiedAt ? 1 : b.modifiedAt < a.modifiedAt ? -1 : 0))
				.slice(0, Math.max(1, Math.min(20, limit)));
		} catch {
			return [];
		}
	})();
	try {
		const result = await Promise.race([scan, deadline]);
		if (result === "timeout") {
			downloadsScanDisabled = true;
			console.error(`[macos-sensors] Downloads scan timed out after ${DOWNLOADS_SCAN_TIMEOUT_MS}ms; sensor disabled until restart (check Files-and-Folders permission or mount)`);
			return [];
		}
		return result;
	} finally {
		if (timer) clearTimeout(timer);
	}
}

export function watchDownloadsDirectory(
	onChange: () => void,
	downloadsDir = join(homedir(), "Downloads"),
	debounceMs = 1500,
): () => void {
	if (!existsSync(downloadsDir)) return () => {};
	let watcher: FSWatcher | undefined;
	let debounceTimer: NodeJS.Timeout | undefined;
	try {
		watcher = watch(downloadsDir, { persistent: false }, (_eventType, filename) => {
			if (typeof filename === "string" && filename.startsWith(".")) return;
			if (debounceTimer) clearTimeout(debounceTimer);
			debounceTimer = setTimeout(() => {
				debounceTimer = undefined;
				onChange();
			}, debounceMs);
			debounceTimer.unref();
		});
		watcher.on("error", () => {
			// Directory may become unavailable; keep daemon resilient.
		});
	} catch {
		return () => {};
	}
	return () => {
		if (debounceTimer) clearTimeout(debounceTimer);
		watcher?.close();
	};
}
