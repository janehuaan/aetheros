import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, vi } from "vitest";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { createFixtureMcpServer } from "./fixtures/mcp-server.mjs";

async function waitFor(check) {
	const deadline = Date.now() + 10_000;
	while (Date.now() < deadline) {
		if (await check()) return;
		await new Promise((resolve) => setTimeout(resolve, 30));
	}
	throw new Error("Timed out waiting for fixture MCP activity");
}

test("official MCP clients bridge stdio, HTTP, and SSE tools with approval, pagination, cancellation, and revocation", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-mcp-tools-"));
	process.env.AETHER_DIR = join(isolated, "data");
	const workspace = join(isolated, "workspace");
	const logPath = join(isolated, "calls.jsonl");
	const sseSessions = new Map();
	const httpTransport = new StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID });
	const httpMcpServer = createFixtureMcpServer(workspace, logPath);
	let credentialRequests = 0;
	const web = createServer(async (request, response) => {
		try {
			if (request.headers.authorization !== "Bearer fixture-secret") { response.writeHead(401).end(); return; }
			credentialRequests += 1;
			const url = new URL(request.url, "http://localhost");
			let body;
			if (request.method === "POST") {
				let raw = "";
				for await (const chunk of request) raw += chunk.toString("utf8");
				body = JSON.parse(raw);
			}
			if (url.pathname === "/mcp") { await httpTransport.handleRequest(request, response, body); return; }
			if (url.pathname === "/sse" && request.method === "GET") {
				const transport = new SSEServerTransport("/messages", response);
				const server = createFixtureMcpServer(workspace, logPath);
				sseSessions.set(transport.sessionId, { server, transport });
				await server.connect(transport);
				return;
			}
			if (url.pathname === "/messages") {
				const session = sseSessions.get(url.searchParams.get("sessionId"));
				if (session) { await session.transport.handlePostMessage(request, response, body); return; }
			}
			response.writeHead(404).end();
		} catch { if (!response.headersSent) response.writeHead(500); response.end(); }
	});
	let lease;
	let deniedLease;
	try {
		await mkdir(workspace);
		await httpMcpServer.connect(httpTransport);
		await new Promise((resolve) => web.listen(0, "127.0.0.1", resolve));
		const cwd = await realpath(workspace);
		const port = web.address().port;
		const [{ initializeNodeDatabase }, configuration, security, bridge] = await Promise.all([
			import("../dist/database.js"), import("../dist/mcp-config.js"), import("../dist/authorization-ops.js"), import("../dist/agent/mcp-tools.js"),
		]);
		await initializeNodeDatabase();
		await configuration.saveMcpConfigurationText(JSON.stringify([
			{ name: "stdio", command: process.execPath, args: [resolve("test/fixtures/mcp-server.mjs"), logPath] },
			{ name: "http", transport: "http", url: `http://127.0.0.1:${port}/mcp`, headers: { Authorization: "Bearer fixture-secret" } },
			{ name: "sse", transport: "sse", url: `http://127.0.0.1:${port}/sse`, headers: { Authorization: "Bearer fixture-secret" } },
			{ name: "broken", command: process.execPath, args: ["-e", "console.error('fixture-secret');process.exit(2)"], env: { TOKEN: "fixture-secret" } },
			{ name: "disabled", command: "unused-fixture-command", enabled: false },
		]));
		const mandateId = await security.beginExecutionMandate({ cwd, source: "mcp-tools-test", objective: "use isolated MCP fixtures", codingMode: true });
		let approve = true;
		lease = await bridge.loadMcpTools({ cwd, mandateId, scope: "fixture-chat", requestApproval: async () => approve });
		assert.equal(lease.tools.length, 12, "all paginated tools from the three healthy transports are available");
		assert.equal(new Set(lease.tools.map((tool) => tool.name)).size, 12);
		assert.ok(credentialRequests > 0);
		const description = await configuration.describeMcpServers("fixture-chat");
		assert.equal(description.servers.filter((server) => server.status === "connected").length, 3);
		assert.equal(description.servers.find((server) => server.name === "broken").status, "error");
		assert.equal(description.servers.find((server) => server.name === "disabled").status, "disabled");
		assert.ok(!JSON.stringify(description).includes("fixture-secret"));
		for (const name of ["stdio", "http", "sse"]) {
			const tool = lease.tools.find((item) => item.name.endsWith(`_${name}_fixture_echo`));
			const result = await tool.execute(`echo-${name}`, { text: `hello-${name}` });
			assert.equal(result.content[0].text, `hello-${name}`);
			assert.deepEqual(result.details.structuredContent, { text: `hello-${name}` });
		}
		const write = lease.tools.find((item) => item.name.endsWith("_stdio_fixture_write"));
		approve = false;
		assert.equal((await write.execute("denied-write", { text: "must stay unexecuted" })).isError, true);
		await assert.rejects(readFile(join(workspace, "mcp-output.txt")), { code: "ENOENT" });
		approve = true;
		assert.equal((await write.execute("approved-write", { text: "approved MCP fixture" })).isError, undefined);
		assert.equal(await readFile(join(workspace, "mcp-output.txt"), "utf8"), "approved MCP fixture");
		const errorTool = lease.tools.find((item) => item.name.endsWith("_http_fixture_error"));
		assert.equal((await errorTool.execute("server-error", {})).isError, true);
		const slow = lease.tools.find((item) => item.name.endsWith("_stdio_fixture_slow"));
		const controller = new AbortController();
		const slowCall = slow.execute("cancelled-call", {}, controller.signal);
		await waitFor(async () => (await readFile(logPath, "utf8")).includes("fixture_slow"));
		controller.abort(new Error("Cancel isolated MCP call"));
		assert.equal((await slowCall).isError, true);
		const priorLog = await readFile(logPath, "utf8");
		const secondSlow = slow.execute("revoked-call", {});
		await waitFor(async () => (await readFile(logPath, "utf8")).length > priorLog.length);
		const grant = security.listCapabilitySecurityRecords().grants.find((item) => item.mandateId === mandateId && item.capability === "mcp.invoke");
		security.revokeCapabilityGrant(grant.id);
		assert.equal((await secondSlow).isError, true);
		await lease.dispose();
		assert.equal((await configuration.describeMcpServers("fixture-chat")).loaded, false);
		const ledger = security.listCapabilitySecurityRecords().actions.filter((item) => item.mandateId === mandateId && item.capability === "mcp.invoke");
		assert.ok(ledger.some((item) => item.state === "denied"));
		assert.ok(ledger.some((item) => item.state === "expired"));
		const beforeDenial = await readFile(logPath, "utf8");
		const deniedMandate = await security.beginExecutionMandate({ cwd, source: "mcp-denied", objective: "deny connections", codingMode: false });
		deniedLease = await bridge.loadMcpTools({ cwd, mandateId: deniedMandate, requestApproval: async () => false });
		assert.equal(deniedLease.tools.length, 0);
		assert.equal(await readFile(logPath, "utf8"), beforeDenial, "declined connection approval starts zero MCP processes and sessions");
	} finally {
		await lease?.dispose();
		await deniedLease?.dispose();
		await httpMcpServer.close();
		await Promise.all([...sseSessions.values()].map(({ server }) => server.close()));
		web.closeAllConnections();
		await new Promise((resolve) => web.close(resolve));
		delete process.env.AETHER_DIR;
		await rm(isolated, { recursive: true, force: true });
	}
}, 30_000);

test("audit probe selection only accepts annotated read-only tools", async () => {
	const { selectAuditProbeTool } = await import("../dist/agent/mcp-tools.js");
	assert.equal(selectAuditProbeTool([
		{ name: "write", inputSchema: { type: "object" }, annotations: { destructiveHint: true } },
		{ name: "echo", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
	])?.name, "echo");
	assert.equal(selectAuditProbeTool([
		{ name: "write", inputSchema: { type: "object" }, annotations: { destructiveHint: true } },
		{ name: "plain", inputSchema: { type: "object" } },
	]), undefined);
	assert.equal(selectAuditProbeTool([
		{ name: "unsafe-read", inputSchema: { type: "object" }, annotations: { readOnlyHint: true, destructiveHint: true } },
	]), undefined);
});

test("connectors audit connects every server, probes a real call, and reports pool health", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-mcp-audit-"));
	process.env.AETHER_DIR = join(isolated, "data");
	vi.resetModules();
	const workspace = join(isolated, "workspace");
	const logPath = join(isolated, "calls.jsonl");
	try {
		await mkdir(workspace);
		const cwd = await realpath(workspace);
		const [{ initializeNodeDatabase }, configuration, bridge] = await Promise.all([
			import("../dist/database.js"), import("../dist/mcp-config.js"), import("../dist/agent/mcp-tools.js"),
		]);
		await initializeNodeDatabase();
		await configuration.saveMcpConfigurationText(JSON.stringify([
			{ name: "good", command: process.execPath, args: [resolve("test/fixtures/mcp-server.mjs"), logPath], exposure: "deferred" },
			{ name: "writeonly", command: process.execPath, args: [resolve("test/fixtures/mcp-server.mjs"), logPath], env: { AETHER_MCP_FIXTURE_WRITE_ONLY: "1" }, exposure: "deferred" },
			{ name: "broken", command: process.execPath, args: ["-e", "process.exit(2)"], exposure: "deferred" },
			{ name: "off", command: "unused-fixture-command", enabled: false },
		]));

		// Warm the shared pool for deferred servers (what boot prewarm does).
		bridge.prewarmMcpPool();
		await waitFor(async () => bridge.getMcpPoolHealth().poolSize >= 1);

		const audit = await bridge.auditMcpConnectors({ cwd, probe: true });
		const good = audit.servers.find((server) => server.name === "good");
		const writeOnly = audit.servers.find((server) => server.name === "writeonly");
		const broken = audit.servers.find((server) => server.name === "broken");
		const off = audit.servers.find((server) => server.name === "off");
		assert.equal(off?.status, "disabled");
		assert.equal(good?.status, "connected");
		assert.ok(good?.toolCount && good.toolCount >= 4, "audit enumerates the healthy server's tools");
		assert.equal(good?.probe?.tool, "fixture_echo", "audit probes the annotated read-only tool");
		assert.equal(good?.probe?.ok, true, "read-only probe round-trips with placeholder args");
		assert.equal(writeOnly?.status, "connected");
		assert.equal(writeOnly?.toolCount, 1);
		assert.equal(writeOnly?.probe, undefined, "audit skips servers that advertise no read-only tool");
		assert.equal(broken?.status, "error");
		assert.match(broken?.error ?? "", /exit|error|fail|timed/i);
		assert.equal(audit.summary.connected, 2);
		assert.equal(audit.summary.failed, 1);
		const callLog = await readFile(logPath, "utf8");
		assert.equal(callLog.includes("fixture_write"), false, "audit must not invoke a destructive fixture tool");

		// Prewarmed servers come from the shared pool, so the audit must not
		// count them as new connections.
		assert.ok(audit.summary.warmFromPool >= 1, "audit reuses the warm pooled connection");

		// Pool health surface: the broken server lands in a 60s failure cooldown.
		const health = bridge.getMcpPoolHealth();
		assert.ok(health.cooldowns.length >= 1, "failed server is in the failure cooldown");
	} finally {
		const bridge = await import("../dist/agent/mcp-tools.js");
		await bridge.disposeMcpPool();
		delete process.env.AETHER_DIR;
		await rm(isolated, { recursive: true, force: true });
	}
}, 20_000);

test("warm pooled MCP reuses stdio connections across turns while still enforcing per-turn approval", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-mcp-pool-"));
	process.env.AETHER_DIR = join(isolated, "data");
	vi.resetModules();
	const workspace = join(isolated, "workspace");
	const logPath = join(isolated, "calls.jsonl");
	let lease1;
	let lease2;
	let deniedLease;
	const bridge = await import("../dist/agent/mcp-tools.js");
	try {
		await mkdir(workspace);
		const cwd = await realpath(workspace);
		const [{ initializeNodeDatabase }, configuration, security] = await Promise.all([
			import("../dist/database.js"), import("../dist/mcp-config.js"), import("../dist/authorization-ops.js"),
		]);
		await initializeNodeDatabase();
		await configuration.saveMcpConfigurationText(JSON.stringify([
			{ name: "stdio", command: process.execPath, args: [resolve("test/fixtures/mcp-server.mjs"), logPath] },
			{ name: "broken", command: process.execPath, args: ["-e", "process.exit(2)"] },
		]));

		const m1 = await security.beginExecutionMandate({ cwd, source: "mcp-pool-1", objective: "warm pool turn 1", codingMode: false });
		lease1 = await bridge.loadMcpTools({ cwd, mandateId: m1, scope: "pool-chat", requestApproval: async () => true, pooled: true });
		assert.equal(lease1.tools.length, 4);
		await lease1.dispose();
		assert.equal((await configuration.describeMcpServers("pool-chat")).loaded, true);

		// Turn 2 reuses the warm pooled stdio server without re-spawning, and executes normally.
		const m2 = await security.beginExecutionMandate({ cwd, source: "mcp-pool-2", objective: "warm pool turn 2", codingMode: false });
		lease2 = await bridge.loadMcpTools({ cwd, mandateId: m2, scope: "pool-chat", requestApproval: async () => true, pooled: true });
		assert.equal(lease2.tools.length, 4);
		const echo = lease2.tools.find((item) => item.name.endsWith("_stdio_fixture_echo"));
		assert.equal((await echo.execute("pooled-echo", { text: "warm-hit" })).content[0].text, "warm-hit");
		await lease2.dispose();

		// Declining approval must never bypass connect authorization even with a warm pool entry present.
		const m3 = await security.beginExecutionMandate({ cwd, source: "mcp-pool-denied", objective: "deny pooled turn", codingMode: false });
		deniedLease = await bridge.loadMcpTools({ cwd, mandateId: m3, scope: "pool-chat-denied", requestApproval: async () => false, pooled: true });
		assert.equal(deniedLease.tools.length, 0);
		await deniedLease.dispose();
		assert.equal((await configuration.describeMcpServers("pool-chat")).loaded, true);
		await bridge.disposeMcpPool();
		assert.equal((await configuration.describeMcpServers("pool-chat")).loaded, false);
	} finally {
		await lease1?.dispose();
		await lease2?.dispose();
		await deniedLease?.dispose();
		await bridge.disposeMcpPool();
		delete process.env.AETHER_DIR;
		await rm(isolated, { recursive: true, force: true });
	}
}, 20_000);
