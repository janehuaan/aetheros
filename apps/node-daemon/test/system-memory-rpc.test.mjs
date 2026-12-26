import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { connect } from "node:net";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "vitest";
import { trackSpawnedDaemon } from "./helpers/isolated-daemon.mjs";

function request(socketPath, payload) {
	return new Promise((resolve, reject) => {
		const socket = connect(socketPath);
		let buffer = "";
		socket.setTimeout(5000, () => socket.destroy(new Error("Isolated memory RPC timed out")));
		socket.on("connect", () => socket.write(`${JSON.stringify({ id: randomUUID(), ...payload })}\n`));
		socket.on("data", (chunk) => {
			buffer += chunk.toString("utf8");
			const newline = buffer.indexOf("\n");
			if (newline < 0) return;
			socket.destroy();
			try { resolve(JSON.parse(buffer.slice(0, newline))); } catch (error) { reject(error); }
		});
		socket.on("error", reject);
		socket.on("close", () => reject(new Error("Isolated memory RPC connection closed")));
	});
}

async function waitFor(check) {
	const deadline = Date.now() + 10_000;
	while (Date.now() < deadline) {
		const result = await check();
		if (result) return result;
		await new Promise((resolve) => setTimeout(resolve, 40));
	}
	throw new Error("Timed out waiting for the isolated memory diagnostic");
}

test("a desktop prompt reads actual host memory through Pi and carries fresh World Model evidence into the next provider call", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-memory-rpc-"));
	const dataDir = join(isolated, "data");
	const workspace = join(isolated, "workspace");
	const socketPath = join(isolated, "node.sock");
	const providerRequests = [];
	const server = createServer(async (incoming, response) => {
		let raw = "";
		for await (const chunk of incoming) raw += chunk.toString("utf8");
		providerRequests.push(JSON.parse(raw));
		response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
		const base = { id: "chatcmpl-system-memory", object: "chat.completion.chunk", created: 1, model: "system-memory-model" };
		const first = providerRequests.length === 1;
		const delta = first
			? { role: "assistant", tool_calls: [{ index: 0, id: "call_system_memory", type: "function", function: { name: "system_memory_status", arguments: "{}" } }] }
			: { role: "assistant", content: "Read the current host memory sample and retained its observation evidence." };
		response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
		response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: first ? "tool_calls" : "stop" }], usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } })}\n\n`);
		response.end("data: [DONE]\n\n");
	});
	let daemon;
	let stderr = "";
	const query = (sql, ...args) => {
		const db = new DatabaseSync(join(dataDir, "aether.db"), { readOnly: true });
		try { db.exec("PRAGMA busy_timeout=5000"); return db.prepare(sql).get(...args); }
		finally { db.close(); }
	};
	try {
		await Promise.all([mkdir(join(dataDir, "agent"), { recursive: true }), mkdir(workspace)]);
		await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
		await writeFile(join(dataDir, "agent", "models.json"), JSON.stringify({ providers: {
			mock: { name: "Mock", baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: "test-key", models: [{ id: "system-memory-model" }] },
		} }));
		await writeFile(join(dataDir, "agent", "app_settings.json"), JSON.stringify({ defaultModel: "mock/system-memory-model" }));
		daemon = trackSpawnedDaemon(spawn(process.execPath, [join(process.cwd(), "dist", "index.js")], {
			cwd: process.cwd(),
			env: { ...process.env, HOME: isolated, AETHER_DIR: dataDir, AETHER_SOCKET_PATH: socketPath },
			stdio: ["ignore", "ignore", "pipe"],
		}))
		daemon.stderr.on("data", (chunk) => { stderr = `${stderr}${chunk.toString("utf8")}`.slice(-4000); });
		await waitFor(async () => {
			if (daemon.exitCode !== null || daemon.signalCode !== null) throw new Error(`Isolated daemon exited: ${stderr}`);
			try { return (await request(socketPath, { type: "health" })).ok; } catch { return false; }
		});
		await waitFor(() => query("SELECT id FROM world_observations WHERE source='system-memory-sensor' LIMIT 1"));
		const created = await request(socketPath, { type: "create_session", cwd: workspace, mode: "chat" });
		assert.equal(created.ok, true, created.error);
		const sessionId = created.data.sessionId;
		const capabilities = await request(socketPath, { type: "app", op: { name: "get_conversation_capabilities", instanceId: sessionId } });
		assert.equal(capabilities.ok, true, capabilities.error);
		assert.ok(capabilities.data.tools.some((tool) => tool.name === "system_memory_status" && tool.active));
		const submissionId = randomUUID();
		const submitted = await request(socketPath, { type: "rpc", sessionId, command: { type: "prompt", submissionId, message: "Read the current host memory measurements and report the observation reference." } });
		assert.equal(submitted.ok, true, submitted.error);
		await waitFor(() => query("SELECT status FROM conversation_submissions WHERE session_id=? AND submission_id=?", sessionId, submissionId)?.status === "succeeded");
		assert.equal(providerRequests.length, 2);
		assert.ok(providerRequests[0].tools.some((tool) => tool.function.name === "system_memory_status"), "the normal Pi session must expose the guarded host tool");
		const toolMessage = providerRequests[1].messages.find((message) => message.role === "tool" && message.tool_call_id === "call_system_memory");
		assert.ok(toolMessage, "Pi forwards the real OS tool result into the next provider request");
		const sample = JSON.parse(toolMessage.content);
		const { SystemMemorySnapshotSchema } = await import("../dist/contracts.js");
		const { observationId, ...measurement } = sample;
		assert.equal(SystemMemorySnapshotSchema.safeParse(measurement).success, true);
		assert.equal(measurement.platform, process.platform);
		assert.ok(measurement.totalBytes > 0);
		assert.ok(measurement.freePercent >= 0 && measurement.freePercent <= 100);
		const observation = query("SELECT source,payload_json AS payload,authorization_scope AS scope FROM world_observations WHERE id=?", observationId);
		assert.equal(observation.source, "system-memory-tool");
		assert.equal(observation.scope, "local_system:memory");
		assert.equal(JSON.parse(observation.payload).attributes.freePercent, measurement.freePercent);
		const action = query(`SELECT a.capability,a.state,a.resource,m.workspace_root AS workspaceRoot,m.state AS mandateState
			FROM action_authorizations a JOIN execution_mandates m ON m.id=a.mandate_id
			WHERE m.session_id=? AND a.action='tool:system_memory_status'`, sessionId);
		assert.equal(action.capability, "system.memory.read");
		assert.equal(action.state, "succeeded");
		assert.equal(action.mandateState, "completed");
		assert.equal(action.resource, action.workspaceRoot);
		const systemContext = providerRequests[1].messages.find((message) => message.role === "system").content;
		assert.equal(systemContext, providerRequests[0].messages.find((message) => message.role === "system").content, "fresh tool evidence travels in tool results without invalidating the cached system prefix");
		const runtimeSnapshot = providerRequests[0].messages.find((message) => message.role === "user").content;
		assert.match(JSON.stringify(runtimeSnapshot), /aether_runtime_context/);
		assert.deepEqual(providerRequests[1].messages.find((message) => message.role === "user").content, runtimeSnapshot, "the runtime snapshot remains stable within this turn");
		const journal = await readFile(join(dataDir, "sessions", `${sessionId}.jsonl`), "utf8");
		assert.match(journal, /system_memory_status/);
		assert.ok(journal.includes(observationId));
	} catch (error) {
		throw new Error(`${error instanceof Error ? error.stack : error}\nIsolated daemon logs:\n${stderr}`);
	} finally {
		if (daemon && daemon.exitCode === null && daemon.signalCode === null) {
			const exited = once(daemon, "exit");
			daemon.kill("SIGKILL");
			await exited;
		}
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
		await rm(isolated, { recursive: true, force: true });
	}
}, 30_000);
