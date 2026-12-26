import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { connect } from "node:net";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "vitest";
import { trackSpawnedDaemon } from "./helpers/isolated-daemon.mjs";

function request(socketPath, payload) {
	return new Promise((resolve, reject) => {
		const socket = connect(socketPath);
		let buffer = "";
		socket.setTimeout(5000, () => socket.destroy(new Error("Isolated MCP RPC timed out")));
		socket.on("connect", () => socket.write(`${JSON.stringify({ id: randomUUID(), ...payload })}\n`));
		socket.on("data", (chunk) => {
			buffer += chunk.toString("utf8");
			const newline = buffer.indexOf("\n");
			if (newline < 0) return;
			socket.destroy();
			try { resolve(JSON.parse(buffer.slice(0, newline))); } catch (error) { reject(error); }
		});
		socket.on("error", reject);
		socket.on("close", () => reject(new Error("Isolated MCP RPC connection closed")));
	});
}

async function waitFor(check) {
	const deadline = Date.now() + 20_000;
	while (Date.now() < deadline) {
		const value = await check();
		if (value) return value;
		await new Promise((resolve) => setTimeout(resolve, 30));
	}
	throw new Error("Timed out waiting for isolated MCP activity");
}

test("desktop MCP configuration and prompt RPC use persisted approvals and execute the SDK tool once", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-mcp-rpc-"));
	const dataDir = join(isolated, "data");
	const workspace = join(isolated, "workspace");
	const socketPath = join(isolated, "node.sock");
	const logPath = join(isolated, "mcp-calls.jsonl");
	let modelCalls = 0;
	const modelServer = createServer(async (incoming, response) => {
		let raw = "";
		for await (const chunk of incoming) raw += chunk.toString("utf8");
		const body = JSON.parse(raw);
		modelCalls += 1;
		const mcpTool = body.tools?.find((tool) => tool.function.name.endsWith("_fixture_write"));
		const userTurns = body.messages.filter((message) => message.role === "user").length;
		const callId = `call_mcp_write_${userTurns}`;
		const hasResult = body.messages.some((message) => message.role === "tool" && message.tool_call_id === callId);
		const call = Boolean(mcpTool) && !hasResult;
		const delta = call
			? { role: "assistant", tool_calls: [{ index: 0, id: callId, type: "function", function: { name: mcpTool.function.name, arguments: JSON.stringify({ text: "written through the approved MCP tool", path: "mcp-output.txt" }) } }] }
			: { role: "assistant", content: hasResult ? "MCP write completed." : "MCP connection was declined." };
		response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
		const base = { id: "chatcmpl-mcp-fixture", object: "chat.completion.chunk", created: 1, model: "mcp-fixture-model" };
		response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
		response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: call ? "tool_calls" : "stop" }], usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } })}\n\n`);
		response.end("data: [DONE]\n\n");
	});
	let daemon;
	let subscription;
	let stderr = "";
	const events = [];
	const app = (name, args = {}) => request(socketPath, { type: "app", op: { name, ...args } });
	const query = (sql, ...args) => {
		const db = new DatabaseSync(join(dataDir, "aether.db"), { readOnly: true });
		try { db.exec("PRAGMA busy_timeout=5000"); return db.prepare(sql).get(...args); }
		finally { db.close(); }
	};
	try {
		await Promise.all([mkdir(join(dataDir, "agent"), { recursive: true }), mkdir(workspace)]);
		await new Promise((resolve) => modelServer.listen(0, "127.0.0.1", resolve));
		await writeFile(join(dataDir, "agent", "models.json"), JSON.stringify({ providers: {
			mock: { name: "Mock", baseUrl: `http://127.0.0.1:${modelServer.address().port}/v1`, apiKey: "test-key", models: [{ id: "mcp-fixture-model" }] },
		} }));
		await writeFile(join(dataDir, "agent", "app_settings.json"), JSON.stringify({ defaultModel: "mock/mcp-fixture-model", autoMemory: false, jev: { defenseMode: "confirm_all" } }));
		daemon = trackSpawnedDaemon(spawn(process.execPath, [join(process.cwd(), "dist", "index.js")], {
			cwd: process.cwd(), env: { ...process.env, HOME: isolated, AETHER_DIR: dataDir, AETHER_SOCKET_PATH: socketPath },
			stdio: ["ignore", "ignore", "pipe"],
		}))
		daemon.stderr.on("data", (chunk) => { stderr = `${stderr}${chunk.toString("utf8")}`.slice(-4000); });
		await waitFor(async () => {
			if (daemon.exitCode !== null || daemon.signalCode !== null) throw new Error(`Isolated daemon exited: ${stderr}`);
			try { return (await request(socketPath, { type: "health" })).ok; } catch { return false; }
		});
		assert.equal((await app("get_mcp_config")).data.content, "[]\n");
		const content = JSON.stringify([{ name: "fixture", command: process.execPath, args: [resolve("test/fixtures/mcp-server.mjs"), logPath], env: { MCP_FIXTURE_SECRET: "rpc-fixture-secret" } }]);
		const saved = await app("save_mcp_config", { content });
		assert.equal(saved.ok, true, saved.error);
		assert.equal(saved.data.mcp.servers[0].status, "configured");
		assert.equal((await app("save_mcp_config", { content: "invalid JSON" })).ok, false);
		assert.equal((await app("get_mcp_config")).data.content, content);
		await assert.rejects(readFile(logPath), { code: "ENOENT" });
		const created = await request(socketPath, { type: "create_session", cwd: workspace, mode: "chat" });
		assert.equal(created.ok, true, created.error);
		const sessionId = created.data.sessionId;
		subscription = connect(socketPath);
		await once(subscription, "connect");
		let buffer = "";
		subscription.on("data", (chunk) => {
			buffer += chunk.toString("utf8");
			for (;;) {
				const newline = buffer.indexOf("\n");
				if (newline < 0) break;
				const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
				events.push(JSON.parse(line));
			}
		});
		subscription.write(`${JSON.stringify({ id: "subscribe", type: "subscribe", sessionId })}\n`);
		await waitFor(() => events.find((event) => event.id === "subscribe" && event.ok));
		const prompt = (submissionId, message) => request(socketPath, { type: "rpc", sessionId, command: { type: "prompt", submissionId, message } });
		const approve = (event, approved) => app("jev_respond_confirmation", { sessionId, requestId: event.event.requestId, approved });
		const firstId = randomUUID();
		assert.equal((await prompt(firstId, "Use the configured MCP tool.")).ok, true);
		const deniedConnection = await waitFor(() => events.find((event) => event.event?.type === "jev_confirmation_requested"));
		assert.equal((await approve(deniedConnection, false)).data.accepted, true);
		await waitFor(() => query("SELECT status FROM conversation_submissions WHERE session_id=? AND submission_id=?", sessionId, firstId)?.status === "succeeded");
		await assert.rejects(readFile(logPath), { code: "ENOENT" });
		const offset = events.length;
		const secondId = randomUUID();
		assert.equal((await prompt(secondId, "Write the isolated report using MCP.")).ok, true);
		const connection = await waitFor(() => events.slice(offset).find((event) => event.event?.type === "jev_confirmation_requested"));
		assert.equal((await approve(connection, true)).data.accepted, true);
		const invocation = await waitFor(() => events.slice(offset).find((event) => event.event?.type === "jev_confirmation_requested" && event.event.requestId !== connection.event.requestId));
		await assert.rejects(readFile(join(workspace, "mcp-output.txt")), { code: "ENOENT" });
		const live = await app("get_conversation_capabilities", { instanceId: sessionId });
		assert.equal(live.data.mcp.servers[0].status, "connected");
		assert.equal(live.data.mcp.servers[0].toolCount, 4);
		assert.equal((await approve(invocation, true)).data.accepted, true);
		await waitFor(() => query("SELECT status FROM conversation_submissions WHERE session_id=? AND submission_id=?", sessionId, secondId)?.status === "succeeded");
		assert.equal(await readFile(join(workspace, "mcp-output.txt"), "utf8"), "written through the approved MCP tool");
		const replay = await prompt(secondId, "Write the isolated report using MCP.");
		assert.equal(replay.data.status, "already_completed");
		assert.equal(modelCalls, 3);
		const calls = (await readFile(logPath, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
		assert.equal(calls.filter((entry) => entry.event === "start").length, 1);
		assert.equal(calls.filter((entry) => entry.tool === "fixture_write").length, 1);
		const completed = await app("get_conversation_capabilities", { instanceId: sessionId });
		assert.equal(completed.data.mcp.servers[0].status, "connected");
		assert.ok(!JSON.stringify(completed.data).includes("rpc-fixture-secret"));
		assert.equal(query("SELECT COUNT(*) AS count FROM action_authorizations WHERE capability='mcp.invoke' AND state='succeeded'").count, 2);
		assert.equal(query("SELECT COUNT(*) AS count FROM action_authorizations WHERE capability='mcp.invoke' AND state='denied'").count, 1);
		assert.equal(query("SELECT COUNT(*) AS count FROM security_approval_requests WHERE state='approved'").count, 2);
		const cancelOffset = events.length;
		assert.equal((await prompt(randomUUID(), "Prepare another MCP operation.")).ok, true);
		await waitFor(() => events.slice(cancelOffset).find((event) => event.event?.type === "jev_confirmation_requested"));
		await request(socketPath, { type: "rpc", sessionId, command: { type: "abort" } });
		await waitFor(() => query("SELECT COUNT(*) AS count FROM security_approval_requests WHERE state='pending'").count === 0);
		assert.equal(modelCalls, 3, "aborting MCP startup prevents another model request");
		assert.equal((await readFile(logPath, "utf8")).trim().split("\n").filter((line) => JSON.parse(line).event === "start").length, 1);
		await app("update_app_settings", { jev: { defenseMode: "bypass" } });
		const automaticSession = (await request(socketPath, { type: "create_session", cwd: workspace, mode: "chat" })).data.sessionId;
		const subscribeId = randomUUID();
		subscription.write(`${JSON.stringify({ id: subscribeId, type: "subscribe", sessionId: automaticSession })}\n`);
		await waitFor(() => events.some((event) => event.id === subscribeId && event.ok));
		const automaticOffset = events.length;
		const automaticId = randomUUID();
		await request(socketPath, { type: "rpc", sessionId: automaticSession, command: { type: "prompt", submissionId: automaticId, message: "Use the project MCP tool without a dialog." } });
		await waitFor(() => query("SELECT status FROM conversation_submissions WHERE session_id=? AND submission_id=?", automaticSession, automaticId)?.status === "succeeded");
		assert.equal(events.slice(automaticOffset).filter((event) => event.event?.type === "jev_confirmation_requested").length, 0, "0.6 MCP connections and project writes are low risk");
		assert.equal(modelCalls, 5);
		assert.equal((await readFile(logPath, "utf8")).trim().split("\n").filter((line) => JSON.parse(line).tool === "fixture_write").length, 2);
	} catch (error) {
		throw new Error(`${error instanceof Error ? error.stack : error}\nIsolated daemon logs:\n${stderr}`);
	} finally {
		subscription?.destroy();
		if (daemon && daemon.exitCode === null && daemon.signalCode === null) { const exited = once(daemon, "exit"); daemon.kill("SIGKILL"); await exited; }
		modelServer.closeAllConnections();
		await new Promise((resolve) => modelServer.close(resolve));
		await rm(isolated, { recursive: true, force: true });
	}
}, 70_000);
