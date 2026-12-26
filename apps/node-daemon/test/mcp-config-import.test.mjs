import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

test("servers registered by Pi's CLI in agent/mcp.json are adopted into mcp_servers.json exactly once", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-mcp-import-"));
	process.env.AETHER_DIR = join(isolated, "data");
	try {
		const config = await import("../dist/mcp-config.js");
		const agentDir = join(isolated, "data", "agent");
		await mkdir(agentDir, { recursive: true });
		const piContent = JSON.stringify({ mcpServers: { rea: { type: "stdio", command: process.execPath, args: ["rea.mjs", "mcp"] } } });
		await writeFile(join(agentDir, "mcp.json"), piContent);
		await config.saveMcpConfigurationText(JSON.stringify({ mcpServers: { existing: { transport: "stdio", command: process.execPath } } }));

		const first = await config.importPiMcpConfiguration();
		assert.deepEqual(first.imported, ["rea"]);
		assert.deepEqual(first.diagnostics, []);
		const merged = await config.readMcpConfiguration();
		assert.deepEqual(merged.servers.map((server) => server.config.name).sort(), ["existing", "rea"]);
		const rea = merged.servers.find((server) => server.config.name === "rea");
		assert.equal(rea.config.transport, "stdio");
		assert.deepEqual(rea.config.args, ["rea.mjs", "mcp"]);

		// Idempotent: a second start adopts nothing and keeps the already configured entry.
		const second = await config.importPiMcpConfiguration();
		assert.deepEqual(second.imported, []);
		assert.equal((await config.readMcpConfiguration()).servers.length, 2);

		// Pi's file stays the CLI's own; the daemon only reads it.
		assert.equal(await readFile(join(agentDir, "mcp.json"), "utf8"), piContent);
	} finally {
		delete process.env.AETHER_DIR;
		await rm(isolated, { recursive: true, force: true });
	}
});
