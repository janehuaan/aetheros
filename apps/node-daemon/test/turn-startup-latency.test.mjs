import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "vitest";

test("pooled MCP loadMcpTools respects connectBudgetMs, warms slow servers in background, and reuses pool across workspaces", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-mcp-budget-test-"));
	process.env.AETHER_DIR = isolated;
	const ws1 = join(isolated, "ws1");
	const ws2 = join(isolated, "ws2");
	const fastLog = join(isolated, "fast.jsonl");
	const slowLog = join(isolated, "slow.jsonl");
	const slowWrapper = join(isolated, "slow-mcp-wrapper.mjs");
	let lease1;
	let lease2;
	const bridge = await import("../dist/agent/mcp-tools.js");
	try {
		await Promise.all([mkdir(ws1), mkdir(ws2)]);
		const [cwd1, cwd2] = await Promise.all([realpath(ws1), realpath(ws2)]);
		// Delay startup by 1600ms while buffering stdin so the MCP initialize handshake succeeds once ready.
		await writeFile(
			slowWrapper,
			`import { spawn } from "node:child_process";\nsetTimeout(() => { const c = spawn(process.execPath, [${JSON.stringify(resolve("test/fixtures/mcp-server.mjs"))}, process.argv[2]], { stdio: "inherit" }); c.on("exit", (code) => process.exit(code ?? 0)); }, 1600);\n`,
		);
		const [{ initializeNodeDatabase }, configuration, security] = await Promise.all([
			import("../dist/database.js"),
			import("../dist/mcp-config.js"),
			import("../dist/authorization-ops.js"),
		]);
		await initializeNodeDatabase();
		await configuration.saveMcpConfigurationText(JSON.stringify([
			{ name: "fast", command: process.execPath, args: [resolve("test/fixtures/mcp-server.mjs"), fastLog] },
			{ name: "slow", command: process.execPath, args: [slowWrapper, slowLog] },
		]));

		const m1 = await security.beginExecutionMandate({ cwd: cwd1, source: "mcp-budget-1", objective: "turn 1 budget", codingMode: false });
		const t0 = Date.now();
		lease1 = await bridge.loadMcpTools({
			cwd: cwd1,
			mandateId: m1,
			scope: "budget-chat",
			requestApproval: async () => true,
			pooled: true,
			connectBudgetMs: 1_200,
		});
		const turn1Ms = Date.now() - t0;
		assert.ok(turn1Ms < 1_800, `Turn 1 should not wait for slow 2000ms MCP server (took ${turn1Ms}ms)`);
		assert.ok(lease1.tools.some((t) => t.name.includes("_fast_")), "fast server tools are ready on turn 1");
		await lease1.dispose();

		// Wait for the slow server to finish warming in the background into mcpPool.
		await new Promise((r) => setTimeout(r, 3_000));

		// Turn 2 in a DIFFERENT workspace (cwd2) must reuse BOTH warm pooled servers immediately.
		const m2 = await security.beginExecutionMandate({ cwd: cwd2, source: "mcp-budget-2", objective: "turn 2 cross-cwd reuse", codingMode: false });
		const t1 = Date.now();
		lease2 = await bridge.loadMcpTools({
			cwd: cwd2,
			mandateId: m2,
			scope: "budget-chat",
			requestApproval: async () => true,
			pooled: true,
			connectBudgetMs: 1_200,
		});
		const turn2Ms = Date.now() - t1;
		assert.ok(turn2Ms < 300, `Warm cross-workspace pool hit should be near-instant (took ${turn2Ms}ms)`);
		assert.ok(lease2.tools.some((t) => t.name.includes("_fast_")), "fast server reused across workspaces");
		assert.ok(lease2.tools.some((t) => t.name.includes("_slow_")), "background-warmed slow server is now available on turn 2");
		await lease2.dispose();
	} finally {
		await lease1?.dispose();
		await lease2?.dispose();
		await bridge.disposeMcpPool();
		delete process.env.AETHER_DIR;
		await rm(isolated, { recursive: true, force: true });
	}
}, 20_000);

test("broken isolated extensions are negative-cached so later turns do not re-spawn doomed child processes", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-ext-negcache-test-"));
	const agentDir = join(isolated, "agent");
	const extensionsDir = join(agentDir, "extensions");
	const workspace = join(isolated, "workspace");
	process.env.AETHER_DIR = join(isolated, "data");
	await Promise.all([mkdir(extensionsDir, { recursive: true }), mkdir(workspace, { recursive: true })]);
	await writeFile(join(extensionsDir, "broken-ext.js"), "throw new Error('intentional startup failure');\n");
	try {
		const [{ initializeNodeDatabase }, security, extHost] = await Promise.all([
			import("../dist/database.js"),
			import("../dist/authorization-ops.js"),
			import("../dist/agent/extension-host.js"),
		]);
		extHost.clearFailedExtensionLoadCache();
		await initializeNodeDatabase();

		const m1 = await security.beginExecutionMandate({ source: "ext-cache-1", cwd: workspace, objective: "first attempt", codingMode: false });
		let approvals1 = 0;
		const host1 = await extHost.loadIsolatedPiExtensions(agentDir, m1, async () => { approvals1 += 1; return true; });
		assert.equal(host1.tools.length, 0);
		assert.equal(approvals1, 1, "first turn attempts to load the broken extension");

		const m2 = await security.beginExecutionMandate({ source: "ext-cache-2", cwd: workspace, objective: "second attempt", codingMode: false });
		let approvals2 = 0;
		const t0 = Date.now();
		const host2 = await extHost.loadIsolatedPiExtensions(agentDir, m2, async () => { approvals2 += 1; return true; });
		const elapsed = Date.now() - t0;
		assert.equal(host2.tools.length, 0);
		assert.equal(approvals2, 0, "second turn skips the cached broken extension without spawning or granting");
		assert.ok(elapsed < 100, `negative-cached extension skip should be instant (took ${elapsed}ms)`);
		extHost.clearFailedExtensionLoadCache();
	} finally {
		delete process.env.AETHER_DIR;
		await rm(isolated, { recursive: true, force: true });
	}
}, 20_000);

test("resolveMcpTurnWaitMs defaults to 1200ms and allows env override or disabling", async () => {
	const { DEFAULT_MCP_TURN_WAIT_MS, resolveMcpTurnWaitMs } = await import("../dist/agent/mcp-tools.js");
	assert.equal(resolveMcpTurnWaitMs({}), DEFAULT_MCP_TURN_WAIT_MS);
	assert.equal(resolveMcpTurnWaitMs({ AETHER_MCP_TURN_WAIT_MS: "500" }), 500);
	assert.equal(resolveMcpTurnWaitMs({ AETHER_MCP_TURN_WAIT_MS: "0" }), undefined);
});

test("in-process interactive turns reuse the warm AgentSession across turns and evict cleanly", async () => {
	const { createServer } = await import("node:http");
	const isolated = await mkdtemp(join(tmpdir(), "aether-inproc-warm-test-"));
	const workspace = join(isolated, "workspace");
	const prevInteractiveWorker = process.env.AETHER_PI_INTERACTIVE_WORKER;
	// This pins the *in-process* warm AgentSession, which is now the opt-out path: interactive turns
	// run in the worker by default. The worker's own warm pool is covered by pi-warm-session.test.mjs.
	process.env.AETHER_PI_INTERACTIVE_WORKER = "0";
	process.env.AETHER_DIR = join(isolated, "data");
	await mkdir(workspace, { recursive: true });
	let requestCount = 0;
	const server = createServer((req, res) => {
		req.resume();
		req.on("end", () => {
			requestCount += 1;
			res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" });
			const base = { id: `chatcmpl-${requestCount}`, object: "chat.completion.chunk", created: requestCount, model: "mock-fast" };
			const text = `reply-${requestCount}`;
			res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] })}\n\n`);
			res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 } })}\n\n`);
			res.end("data: [DONE]\n\n");
		});
	});
	await new Promise((r) => server.listen(0, "127.0.0.1", r));
	const port = server.address().port;
	try {
		const [{ initializeNodeDatabase }, { saveModelProvider }, { runPiTurn, evictWarmInProcessSession }] = await Promise.all([
			import("../dist/database.js"),
			import("../dist/conversation-config.js"),
			import("../dist/agent/pi.js"),
		]);
		await initializeNodeDatabase();
		await saveModelProvider("mock-warm", {
			name: "Mock Warm",
			baseUrl: `http://127.0.0.1:${port}/v1`,
			apiKey: "test-key",
			api: "openai-completions",
			models: [{ id: "mock-fast", name: "Mock Fast", api: "openai-completions", input: ["text"], reasoning: false, contextWindow: 64000, maxTokens: 4096 }],
			setDefault: true,
			defaultModel: "mock-fast",
		});
		const sessions = [];
		const turn1 = await runPiTurn({
			cwd: workspace,
			prompt: "hello turn 1",
			uiSessionId: "warm-inproc-session-1",
			executionSource: "interactive_session",
			codingMode: true,
			extensionsEnabled: false,
			model: { providerId: "mock-warm", modelId: "mock-fast" },
			onSession: (s) => sessions.push(s),
		});
		assert.equal(turn1.text, "reply-1");

		const history = [
			{ role: "user", content: "hello turn 1", timestamp: Date.now() },
			...turn1.newMessages.filter((m) => ["user", "assistant", "toolResult"].includes(m.role)),
		];
		const t2Start = Date.now();
		const turn2 = await runPiTurn({
			cwd: workspace,
			prompt: "hello turn 2",
			history,
			uiSessionId: "warm-inproc-session-1",
			executionSource: "interactive_session",
			codingMode: true,
			extensionsEnabled: false,
			model: { providerId: "mock-warm", modelId: "mock-fast" },
			onSession: (s) => sessions.push(s),
		});
		const turn2Ms = Date.now() - t2Start;
		assert.equal(turn2.text, "reply-2");
		assert.equal(sessions.length, 2);
		assert.equal(sessions[0], sessions[1], "Turn 2 must reuse the exact same warm in-process AgentSession");
		assert.ok(turn2Ms < 1_000, `Warm Turn 2 should complete rapidly against local mock (took ${turn2Ms}ms)`);

		// Eviction forces a fresh AgentSession on Turn 3.
		evictWarmInProcessSession("warm-inproc-session-1");
		const history2 = [
			...history,
			{ role: "user", content: "hello turn 2", timestamp: Date.now() },
			...turn2.newMessages,
		];
		await runPiTurn({
			cwd: workspace,
			prompt: "hello turn 3",
			history: history2,
			uiSessionId: "warm-inproc-session-1",
			executionSource: "interactive_session",
			codingMode: true,
			extensionsEnabled: false,
			model: { providerId: "mock-warm", modelId: "mock-fast" },
			onSession: (s) => sessions.push(s),
		});
		assert.notEqual(sessions[2], sessions[1], "After eviction, a new AgentSession is created");
		evictWarmInProcessSession();
	} finally {
		server.closeAllConnections?.();
		await new Promise((r) => server.close(r));
		delete process.env.AETHER_DIR;
		if (prevInteractiveWorker === undefined) delete process.env.AETHER_PI_INTERACTIVE_WORKER;
		else process.env.AETHER_PI_INTERACTIVE_WORKER = prevInteractiveWorker;
		await rm(isolated, { recursive: true, force: true });
	}
}, 25_000);
