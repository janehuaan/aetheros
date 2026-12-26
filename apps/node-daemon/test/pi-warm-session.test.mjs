import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

test("warm interactive Pi sessions reuse the live AgentSession across turns, rotate mandates, and surface real provider errors", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-warm-session-"));
	const dataDir = join(isolated, "data");
	const workspace = join(isolated, "workspace");
	await Promise.all([mkdir(join(dataDir, "agent"), { recursive: true }), mkdir(workspace, { recursive: true })]);
	const prevDir = process.env.AETHER_DIR;
	const prevWarm = process.env.AETHER_PI_WARM_SESSIONS;
	// Interactive turns run in the worker by default; this test pins that the warm pool actually
	// reuses the process and its Pi session across turns. `AETHER_PI_WARM_SESSIONS=1` stands in for
	// `enablePiWorkerPool()`, which a real daemon calls at startup and this test never boots.
	process.env.AETHER_DIR = dataDir;
	process.env.AETHER_PI_WARM_SESSIONS = "1";

	let calls = 0;
	let failNext = false;
	const capturedBodies = [];
	const modelServer = createServer(async (req, res) => {
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		capturedBodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
		calls += 1;
		if (failNext) {
			res.writeHead(400, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: { message: "Fixture provider rejected warm turn" } }));
			return;
		}
		res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", connection: "keep-alive" });
		const base = { id: `chatcmpl-warm-${calls}`, object: "chat.completion.chunk", created: calls, model: "mock-model" };
		res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: `reply-${calls}` }, finish_reason: null }] })}\n\n`);
		res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 20 * calls, completion_tokens: 4, total_tokens: 24 * calls } })}\n\n`);
		res.end("data: [DONE]\n\n");
	});
	await new Promise((resolve) => modelServer.listen(0, "127.0.0.1", resolve));
	const port = modelServer.address().port;

	await writeFile(join(dataDir, "agent", "models.json"), JSON.stringify({
		providers: {
			mock: {
				name: "Mock",
				baseUrl: `http://127.0.0.1:${port}/v1`,
				apiKey: "test-key",
				models: [{ id: "mock-model", input: ["text"] }],
			},
		},
	}), "utf8");
	await writeFile(join(dataDir, "agent", "app_settings.json"), JSON.stringify({
		defaultModel: "mock/mock-model",
		autoMemory: false,
		cacheWarming: "idle",
		transport: "auto",
	}), "utf8");

	let workerHost;
	try {
		const [{ initializeNodeDatabase }, piMod, hostMod] = await Promise.all([
			import("../dist/database.js"),
			import("../dist/agent/pi.js"),
			import("../dist/agent/pi-worker-host.js"),
		]);
		workerHost = hostMod;
		await initializeNodeDatabase();

		const sessionId = "warm-session-e2e-1";
		const mandates = [];

		// Turn 1: boots a fresh interactive session and parks it warm
		const r1 = await piMod.runPiTurn({
			cwd: workspace,
			prompt: "first turn question",
			history: [],
			codingMode: true,
			uiSessionId: sessionId,
			onMandateReady: (id) => mandates.push(id),
		});
		assert.equal(r1.text, "reply-1");
		assert.equal(hostMod.getPiWorkerPoolStats().warmSessions, 1, "interactive turn must park 1 warm session");

		// Turn 2: reuses the parked warm AgentSession with a brand-new mandate
		const historyAfterTurn1 = [
			{ role: "user", content: "first turn question", timestamp: Date.now() },
			...r1.newMessages,
		];
		const r2 = await piMod.runPiTurn({
			cwd: workspace,
			prompt: "second turn follow-up",
			history: historyAfterTurn1,
			codingMode: true,
			uiSessionId: sessionId,
			onMandateReady: (id) => mandates.push(id),
		});
		assert.equal(r2.text, "reply-2");
		assert.equal(hostMod.getPiWorkerPoolStats().warmSessions, 1, "warm session stays parked after turn 2");
		assert.equal(mandates.length, 2);
		assert.notEqual(mandates[0], mandates[1], "each turn must rotate to a fresh execution mandate");
		assert.equal(calls, 2);
		// Second provider call must include the full accumulated conversation from the live session
		const turn2UserCount = capturedBodies[1].messages.filter((m) => m.role === "user").length;
		const turn2AsstCount = capturedBodies[1].messages.filter((m) => m.role === "assistant").length;
		assert.equal(turn2UserCount, 2);
		assert.equal(turn2AsstCount, 1);

		// Turn 3: provider 400 error must surface the exact upstream error (not mandate revocation) and evict warm session
		failNext = true;
		const historyAfterTurn2 = [
			...historyAfterTurn1,
			{ role: "user", content: "second turn follow-up", timestamp: Date.now() },
			...r2.newMessages,
		];
		await assert.rejects(
			() => piMod.runPiTurn({
				cwd: workspace,
				prompt: "third turn failing",
				history: historyAfterTurn2,
				codingMode: true,
				uiSessionId: sessionId,
			}),
			/Fixture provider rejected warm turn/,
		);
		assert.equal(hostMod.getPiWorkerPoolStats().warmSessions, 0, "failed turn must evict the warm session");
	} finally {
		workerHost?.disposePiWorkerPool();
		await new Promise((resolve) => modelServer.close(resolve));
		if (prevDir === undefined) delete process.env.AETHER_DIR;
		else process.env.AETHER_DIR = prevDir;
		if (prevWarm === undefined) delete process.env.AETHER_PI_WARM_SESSIONS;
		else process.env.AETHER_PI_WARM_SESSIONS = prevWarm;
		await rm(isolated, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
}, 30_000);
