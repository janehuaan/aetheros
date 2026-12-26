import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";

import { dataDir } from "./paths.js";

/**
 * A file the daemon can write to when it has no terminal.
 *
 * The desktop spawns the daemon with `stdio: "inherit"`, so when AetherOS is started from Finder
 * every crash message went to /dev/null and a SIGABRT left only an .ips with no reason. Anything
 * that can take the process down has to be written here instead.
 */
const LOG_DIR = join(dataDir, "logs");
const LOG_PATH = join(LOG_DIR, "daemon.log");
const MAX_BYTES = 4 * 1024 * 1024;

export function daemonLogPath(): string {
	return LOG_PATH;
}

/** Append one line, rotating once the file outgrows a few megabytes. Never throws. */
export function logDaemonEvent(level: "info" | "warn" | "error", message: string): void {
	const line = `${new Date().toISOString()} ${level.toUpperCase()} ${message}\n`;
	try {
		mkdirSync(LOG_DIR, { recursive: true, mode: 0o700 });
		try {
			if (statSync(LOG_PATH).size > MAX_BYTES) renameSync(LOG_PATH, `${LOG_PATH}.1`);
		} catch {
			// First write: nothing to rotate yet.
		}
		appendFileSync(LOG_PATH, line, { encoding: "utf8", mode: 0o600 });
	} catch {
		// Logging must never be the reason the daemon dies.
	}
}
