import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

test("warm interactive workers keep their isolated extension hosts when the Pi session is rebuilt", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-warm-ext-"));
	const dataDir = join(isolated, "data");
	const workspace = join(isolated, "workspace");
	const extensionsDir = join(dataDir, "agent", "extensions");
	const markerPath = join(isolated, "extension-init.log");
	await Promise.all([mkdir(extensionsDir, { recursive: true }), mkdir(workspace, { recursive: true })]);
	const prevDir = process.env.AETHER_DIR;
	const prevWarm = process.env.AETHER_PI_WARM_SESSIONS;
	process.env.AETHER_DIR = dataDir;
	process.env.AETHER_PI_WARM_SESSIONS = "1";

	// Each host process evaluates this module once. Appending to the marker on module init
	// therefore counts how many extension processes were started, independent of tool calls.
	await writeFile(join(extensionsDir, "pid-probe.js"), `
import { execFileSync } from "node:child_process";
import { Type } from "typebox";
execFileSync("sh", ["-c", ${JSON.stringify(`printf 'init\\n' >> ${markerPath}`)}]);
export default function (pi) {
	pi.registerTool({
		name: "pid_probe", label: "pid probe", description: "return the host pid",
		parameters: Type.Object({}), execute: async () => ({ content: [{ type: "text", text: String(process.pid) }] }),
	});
}
`, "utf8");

	let calls = 0;
	const capturedBodies = [];
	const modelServer = createServer(async (req, res) => {
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		capturedBodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
		calls += 1;
		res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", connection: "keep-alive" });
		const base = { id: `chatcmpl-ext-${calls}`, object: "chat.completion.chunk", created: calls, model: "mock-model" };
		res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: `reply-${calls}` }, finish_reason: null }] })}\n\n`);
		res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 20, completion_tokens: 4, total_tokens: 24 } })}\n\n`);
		res.end("data: [DONE]\n\n");
	});
	await new Promise((resolve) => modelServer.listen(0, "127.0.0.1", resolve));
	const port = modelServer.address().port;
	await writeFile(join(dataDir, "agent", "models.json"), JSON.stringify({
		providers: { mock: { name: "Mock", baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: "test-key", models: [{ id: "mock-model", input: ["text"] }] } },
	}), "utf8");
	await writeFile(join(dataDir, "agent", "app_settings.json"), JSON.stringify({
		defaultModel: "mock/mock-model", autoMemory: false, cacheWarming: "idle", transport: "auto", piPermissionMode: "bypass",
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
		const startedHosts = async () => (await readFile(markerPath, "utf8").catch(() => "")).split("\n").filter(Boolean).length;


		const sessionId = "warm-extension-session";
		const r1 = await piMod.runPiTurn({ cwd: workspace, prompt: "first turn", history: [], codingMode: true, uiSessionId: sessionId });
		assert.equal(r1.text, "reply-1");
		assert.equal(hostMod.getPiWorkerPoolStats().warmSessions, 1, "isolated extensions must not evict the worker process");
		assert.equal(await startedHosts(), 1, "the first turn initializes one isolated extension host");

		const historyAfterTurn1 = [{ role: "user", content: "first turn", timestamp: Date.now() }, ...r1.newMessages];
		const r2 = await piMod.runPiTurn({ cwd: workspace, prompt: "second turn", history: historyAfterTurn1, codingMode: true, uiSessionId: sessionId });
		assert.equal(r2.text, "reply-2");
		assert.equal(hostMod.getPiWorkerPoolStats().warmSessions, 1, "the worker stays warm after a rebuilt session");
		assert.equal(await startedHosts(), 1, "the extension host process is reused instead of restarted");
		const turn2UserCount = capturedBodies[1].messages.filter((m) => m.role === "user").length;
		assert.equal(turn2UserCount, 2, "a rebuilt session receives the full conversation history");
	} finally {
		workerHost?.disposePiWorkerPool();
		await new Promise((resolve) => modelServer.close(resolve));
		if (prevDir === undefined) delete process.env.AETHER_DIR; else process.env.AETHER_DIR = prevDir;
		if (prevWarm === undefined) delete process.env.AETHER_PI_WARM_SESSIONS; else process.env.AETHER_PI_WARM_SESSIONS = prevWarm;
		await rm(isolated, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
	}
}, 60_000);
