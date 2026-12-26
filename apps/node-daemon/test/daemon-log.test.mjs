import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

const root = mkdtempSync(join(tmpdir(), "aether-daemon-log-"));
process.env.AETHER_DIR = join(root, "data");

const { daemonLogPath, logDaemonEvent } = await import("../dist/daemon-log.js");

describe("daemon log", () => {
	it("writes one timestamped line per event under the data directory", () => {
		expect(daemonLogPath()).toBe(join(root, "data", "logs", "daemon.log"));
		logDaemonEvent("error", "uncaughtException: boom");
		logDaemonEvent("info", "daemon starting");
		const lines = readFileSync(daemonLogPath(), "utf8").trim().split("\n");
		expect(lines).toHaveLength(2);
		expect(lines[0]).toMatch(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z ERROR uncaughtException: boom$/);
		expect(lines[1]).toContain("INFO daemon starting");
	});

	it("keeps multi-line stacks as one readable record", () => {
		logDaemonEvent("error", "Error: x\n    at foo (bar.js:1:1)");
		const text = readFileSync(daemonLogPath(), "utf8");
		expect(text).toContain("at foo (bar.js:1:1)");
	});
});
