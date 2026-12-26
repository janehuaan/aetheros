import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { KERNEL_PROTOCOL_VERSION } from "./kernel-runtime.js";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));

function readVersion(path: string, name: string): number {
	const match = new RegExp(`export const ${name}\\s*=\\s*(\\d+)`).exec(readFileSync(path, "utf8"));
	if (!match) throw new Error(`missing ${name} in ${path}`);
	return Number(match[1]);
}

describe("kernel wire protocol version", () => {
	it("keeps the daemon, desktop shell, and staging script in sync", () => {
		expect(readVersion(join(repoRoot, "apps/node-daemon/src/protocol.ts"), "PROTOCOL_VERSION")).toBe(KERNEL_PROTOCOL_VERSION);
		expect(readVersion(join(repoRoot, "apps/desktop/scripts/kernel-staging.mjs"), "KERNEL_PROTOCOL_VERSION")).toBe(KERNEL_PROTOCOL_VERSION);
	});
});
