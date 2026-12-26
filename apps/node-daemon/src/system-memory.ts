import { freemem, platform, totalmem } from "node:os";
import { execFileBounded } from "./bounded-io.js";
import { SystemMemorySnapshotSchema, type SystemMemorySnapshot } from "./contracts.js";

export const SYSTEM_MEMORY_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** Read the same bounded host measurement for sensors and explicit Agent requests. */
export async function readSystemMemory(signal?: AbortSignal): Promise<SystemMemorySnapshot> {
	signal?.throwIfAborted();
	const totalBytes = totalmem();
	const freePercent = totalBytes > 0 ? Math.max(0, Math.min(100, freemem() / totalBytes * 100)) : 0;
	let measurement: Pick<SystemMemorySnapshot, "totalBytes" | "freePercent" | "source"> = { totalBytes, freePercent, source: "os_memory" };
	if (platform() === "darwin") {
		try {
			const result = await execFileBounded("/usr/bin/memory_pressure", ["-Q"], { timeout: 1500, maxBuffer: 16 * 1024, windowsHide: true, signal });
			const total = /The system has\s+(\d+)\s*\(/i.exec(result.stdout);
			const free = /System-wide memory free percentage:\s*([\d.]+)%/i.exec(result.stdout);
			const reportedTotal = total ? Number(total[1]) : totalBytes;
			const reportedFree = free ? Number(free[1]) : NaN;
			if (Number.isFinite(reportedFree) && reportedFree >= 0 && reportedFree <= 100) {
				measurement = { totalBytes: Number.isFinite(reportedTotal) && reportedTotal > 0 ? reportedTotal : totalBytes, freePercent: reportedFree, source: "macos_memory_pressure" };
			}
		} catch { signal?.throwIfAborted(); }
	}
	signal?.throwIfAborted();
	return SystemMemorySnapshotSchema.parse({ ...measurement, platform: platform(), observedAt: new Date().toISOString() });
}
