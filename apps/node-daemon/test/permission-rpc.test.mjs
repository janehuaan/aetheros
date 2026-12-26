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
		socket.setTimeout(15000, () => socket.destroy(new Error("Permission fixture IPC timed out")));
		socket.on("connect", () => socket.write(`${JSON.stringify({ id: randomUUID(), ...payload })}\n`));
		socket.on("data", (chunk) => {
			buffer += chunk.toString();
			const newline = buffer.indexOf("\n");
			if (newline < 0) return;
			socket.destroy();
			try { resolve(JSON.parse(buffer.slice(0, newline))); } catch (error) { reject(error); }
		});
		socket.on("error", reject);
	});
}

async function waitFor(check, timeoutMs = 15000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const value = await check();
		if (value) return value;
		await new Promise((resolve) => setTimeout(resolve, 30));
	}
	throw new Error("Timed out waiting for isolated permission fixture");
}

test("Pi defaults to bypass and always-allow decisions survive restart without crossing workspaces", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-permission-rpc-"));
	const dataDir = join(isolated, "data");
	const workspace = join(isolated, "workspace");
	const other = join(isolated, "other");
	const socketPath = join(isolated, "daemon.sock");
	let daemon;
	let subscription;
	let stderr = "";
	const events = [];
	const provider = createServer(async (incoming, response) => {
		let raw = "";
		for await (const chunk of incoming) raw += chunk.toString();
		const body = JSON.parse(raw);
		const userIndex = body.messages.findLastIndex((message) => message.role === "user");
		const content = body.messages[userIndex].content;
		const prompt = (typeof content === "string" ? content : content.filter((part) => part.type === "text").map((part) => part.text).join("\n")).split(/\n*<aether_runtime_context>/)[0];
		const invoked = body.messages.slice(userIndex + 1).some((message) => message.role === "tool");
		const isGatewayRead = prompt.includes("gateway card fixture") || prompt.includes("gateway dispatch fixture");
		const tool = isGatewayRead
			? body.tools.find((candidate) => candidate.function.name === "workspace_read_file")
			: body.tools.find((candidate) => candidate.function.name === "write");
		const path = prompt.includes("system configuration") ? join(isolated, ".zshrc") : prompt.includes("outside") ? join(other, "outside.txt") : join(prompt.includes("other") ? other : workspace, ".zshrc");
		const delta = isGatewayRead
			? invoked ? { role: "assistant", content: prompt.includes("gateway dispatch fixture") ? "Gateway read-only dispatch verified its file." : "Gateway read-only action card verified its file." }
				: { role: "assistant", tool_calls: [{ index: 0, id: `call_${randomUUID()}`, type: "function", function: { name: tool.function.name, arguments: JSON.stringify({ path: "known.txt" }) } }] }
			: invoked ? { role: "assistant", content: "Fixture operation finished." }
				: { role: "assistant", tool_calls: [{ index: 0, id: `call_${randomUUID()}`, type: "function", function: { name: tool.function.name, arguments: JSON.stringify({ path, content: prompt }) } }] };
		response.writeHead(200, { "content-type": "text/event-stream" });
		const base = { id: "chatcmpl-permission", object: "chat.completion.chunk", created: 1, model: "fixture" };
		response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
		response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: invoked ? "stop" : "tool_calls" }], usage: { prompt_tokens: 80, completion_tokens: 20, total_tokens: 100 } })}\n\n`);
		response.end("data: [DONE]\n\n");
	});
	const app = (name, args = {}) => request(socketPath, { type: "app", op: { name, ...args } });
	const query = async (sql, ...args) => {
		// The daemon commits with SQLite's rollback journal, so a read issued right
		// after a board event can still race the writer's exclusive lock. Retry the
		// open+read instead of racing a single 5s busy_timeout.
		const deadline = Date.now() + 10000;
		for (;;) {
			const db = new DatabaseSync(join(dataDir, "aether.db"), { readOnly: true });
			try { db.exec("PRAGMA busy_timeout=5000"); return db.prepare(sql).get(...args); }
			catch (error) {
				if (!/database is locked/.test(error?.message ?? "") || Date.now() > deadline) throw error;
			} finally { db.close(); }
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
	};
	const start = async () => {
		daemon = trackSpawnedDaemon(spawn(process.execPath, [join(process.cwd(), "dist", "index.js")], {
			env: { ...process.env, HOME: isolated, AETHER_DIR: dataDir, AETHER_SOCKET_PATH: socketPath }, stdio: ["ignore", "ignore", "pipe"],
		}))
		daemon.stderr.on("data", (chunk) => { stderr = `${stderr}${chunk.toString()}`.slice(-4000); });
		await waitFor(async () => {
			if (daemon.exitCode !== null || daemon.signalCode !== null) throw new Error(stderr);
			try { return (await request(socketPath, { type: "health" })).ok; } catch { return false; }
		});
		const subscriptionId = randomUUID();
		subscription = connect(socketPath);
		let buffer = "";
		subscription.on("connect", () => subscription.write(`${JSON.stringify({ id: subscriptionId, type: "subscribe", sessionId: "*" })}\n`));
		subscription.on("data", (chunk) => {
			buffer += chunk.toString();
			for (;;) {
				const newline = buffer.indexOf("\n");
				if (newline < 0) break;
				events.push(JSON.parse(buffer.slice(0, newline)));
				buffer = buffer.slice(newline + 1);
			}
		});
		await waitFor(() => events.some((event) => event.id === subscriptionId && event.ok));
	};
	const prompt = async (sessionId, message) => {
		const subscribeId = randomUUID();
		subscription.write(`${JSON.stringify({ id: subscribeId, type: "subscribe", sessionId })}\n`);
		await waitFor(() => events.some((event) => event.id === subscribeId && event.ok));
		const id = randomUUID();
		const accepted = await request(socketPath, { type: "rpc", sessionId, command: { type: "prompt", message, submissionId: id } });
		assert.equal(accepted.ok, true, accepted.error);
		return id;
	};
	const complete = (sessionId, id) => waitFor(async () => (await query("SELECT status FROM conversation_submissions WHERE session_id=? AND submission_id=?", sessionId, id))?.status === "succeeded");
	try {
		await Promise.all([mkdir(join(dataDir, "agent"), { recursive: true }), mkdir(workspace), mkdir(other)]);
		await writeFile(join(workspace, "known.txt"), "gateway fixture file contents\n");
		await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
		await writeFile(join(dataDir, "agent", "models.json"), JSON.stringify({ providers: { mock: { name: "Fixture", baseUrl: `http://127.0.0.1:${provider.address().port}/v1`, apiKey: "fixture-key", models: [{ id: "fixture" }] } } }));
		await writeFile(join(dataDir, "agent", "app_settings.json"), JSON.stringify({ defaultModel: "mock/fixture", autoMemory: false, jev: { defenseMode: "confirm_all" }, approval: { ttlMs: 60_000 } }));
		await start();
		const created = await request(socketPath, { type: "create_session", cwd: workspace, mode: "code" });
		assert.equal(created.ok, true, created.error);
		const sessionId = created.data.sessionId;
		const offset = events.length;
		const first = await prompt(sessionId, "first high-risk fixture");
		const approval = await waitFor(() => events.slice(offset).find((event) => event.event?.type === "jev_confirmation_requested"));
		assert.ok(approval.event.riskScore >= 0.5);
		assert.ok(Date.parse(approval.event.expiresAt) - Date.now() <= 60_000);
		const replayOffset = events.length;
		const reconnected = connect(socketPath);
		let replayBuffer = "";
		reconnected.on("data", (chunk) => {
			replayBuffer += chunk.toString();
			for (;;) {
				const newline = replayBuffer.indexOf("\n");
				if (newline < 0) break;
				events.push(JSON.parse(replayBuffer.slice(0, newline)));
				replayBuffer = replayBuffer.slice(newline + 1);
			}
		});
		reconnected.on("connect", () => reconnected.write(`${JSON.stringify({ id: "recover-global", type: "subscribe", sessionId: "*" })}\n`));
		try {
			const replay = await waitFor(() => events.slice(replayOffset).find((event) => event.event?.requestId === approval.event.requestId));
			assert.equal(replay.sessionId, sessionId, "global reconnect retains the session needed to approve");
		} finally { reconnected.destroy(); }
		await assert.rejects(readFile(join(workspace, ".zshrc")), { code: "ENOENT" });
		assert.equal((await app("jev_respond_confirmation", { sessionId, requestId: approval.event.requestId, approved: true, remember: true })).data.accepted, true);
		await waitFor(() => events.some((event) => event.event?.type === "jev_confirmation_resolved" && event.event.requestId === approval.event.requestId && event.event.state === "approved"));
		await complete(sessionId, first);
		assert.equal((await query("SELECT COUNT(*) AS count FROM remembered_tool_approvals")).count, 1);
		await app("update_app_settings", { jev: { defenseMode: "bypass" } });
		const stopped = once(daemon, "exit");
		subscription.destroy();
		await request(socketPath, { type: "shutdown" });
		await stopped;
		await start();
		const afterRestart = events.length;
		const second = await prompt(sessionId, "second high-risk fixture");
		await complete(sessionId, second);
		assert.equal(await readFile(join(workspace, ".zshrc"), "utf8"), "second high-risk fixture");
		assert.equal(events.slice(afterRestart).filter((event) => event.event?.type === "jev_confirmation_requested").length, 0);
		await app("update_app_settings", { jev: { defenseMode: "bypass" } });
		const outside = await prompt(sessionId, "outside ordinary file");
		await complete(sessionId, outside);
		assert.equal(await readFile(join(other, "outside.txt"), "utf8"), "outside ordinary file");
		const originalRule = (await query("SELECT created_at FROM remembered_tool_approvals")).created_at;
		const systemOffset = events.length;
		const systemPrompt = await prompt(sessionId, "system configuration fixture");
		const systemApproval = await waitFor(() => events.slice(systemOffset).find((event) => event.event?.type === "jev_confirmation_requested"));
		assert.equal(systemApproval.event.allowRemember, false);
		await app("jev_respond_confirmation", { sessionId, requestId: systemApproval.event.requestId, approved: true, remember: true });
		await complete(sessionId, systemPrompt);
		assert.equal((await query("SELECT created_at FROM remembered_tool_approvals")).created_at, originalRule, "system warning approvals cannot replace the saved project rule");
		await app("update_app_settings", { jev: { defenseMode: "confirm_all" } });
		const otherSession = (await request(socketPath, { type: "create_session", cwd: other, mode: "code" })).data.sessionId;
		const otherOffset = events.length;
		const otherPrompt = await prompt(otherSession, "other high-risk fixture");
		const otherApproval = await waitFor(() => events.slice(otherOffset).find((event) => event.event?.type === "jev_confirmation_requested"));
		assert.equal((await app("jev_respond_confirmation", { sessionId: otherSession, requestId: otherApproval.event.requestId, approved: false })).data.accepted, true);
		await complete(otherSession, otherPrompt);
		await assert.rejects(readFile(join(other, ".zshrc")), { code: "ENOENT" });
		assert.equal((await app("clear_remembered_tool_approvals")).data.cleared, 1);
		const clearedOffset = events.length;
		const last = await prompt(sessionId, "confirmation after clearing");
		const clearedApproval = await waitFor(() => events.slice(clearedOffset).find((event) => event.event?.type === "jev_confirmation_requested"));
		await app("jev_respond_confirmation", { sessionId, requestId: clearedApproval.event.requestId, approved: false });
		await complete(sessionId, last);
		assert.equal(await readFile(join(workspace, ".zshrc"), "utf8"), "second high-risk fixture");
		await app("update_app_settings", { jev: { defenseMode: "bypass" } });
		const gatewayOffset = events.length;
		const gateway = await app("execute_through_gateway", { request: { executionId: randomUUID(), permission: "write", isReadOnly: false, sessionId,
			action: "project file change", context: "Write the project fixture.", cwd: workspace } });
		assert.equal(gateway.data.success, true, gateway.data.message);
		assert.equal(events.slice(gatewayOffset).filter((event) => event.event?.type === "jev_confirmation_requested").length, 0, "project gateway writes do not request blanket approval");
		const cardId = randomUUID();
		// The daemon commits with SQLite's rollback journal, so this seed write can
		// race the writer's exclusive lock. Retry instead of gambling on one window.
		const seedDeadline = Date.now() + 10000;
		for (;;) {
			const seedDb = new DatabaseSync(join(dataDir, "aether.db"));
			try {
				seedDb.exec("PRAGMA busy_timeout=5000");
				seedDb.prepare("INSERT INTO action_cards(id,title,summary,action_type,payload,status,created_at) VALUES(?,?,?,?,?,'open',?)")
					.run(cardId, "Gateway card fixture", "Read a workspace fixture", "inspect", JSON.stringify({ cwd: workspace, prompt: "gateway card fixture" }), new Date().toISOString());
				break;
			} catch (error) {
				if (!/database is locked/.test(error?.message ?? "") || Date.now() > seedDeadline) throw error;
			} finally { seedDb.close(); }
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		const cardResult = await app("execute_action_card", { id: cardId });
		assert.equal(cardResult.data.success, true, cardResult.data.message);
		assert.match(cardResult.data.message, /Gateway read-only action card verified/);
		assert.equal((await query("SELECT status FROM action_cards WHERE id=?", cardId))?.status, "acted");
		assert.equal((await query("SELECT status FROM action_card_executions WHERE card_id=?", cardId))?.status, "succeeded");
		assert.ok(await query("SELECT id FROM gateway_executions WHERE id=? AND status='succeeded'", `action-card:${cardId}`), "action-card runs are recorded in the Gateway execution ledger");
		assert.ok(await query(`SELECT a.id FROM action_authorizations a JOIN execution_mandates m ON m.id=a.mandate_id
			WHERE m.source='gateway_read' AND a.action='tool:workspace_read_file' AND a.state='succeeded' ORDER BY a.requested_at DESC LIMIT 1`), "workspace reads made by action cards pass the mandate capability gate");
		const dispatchOffset = events.length;
		const dispatch = await app("conversation_dispatch", { conversationId: sessionId, text: "gateway dispatch fixture", mentions: [{ model: "mock/fixture", label: "Fixture Agent" }] });
		assert.equal(dispatch.data.accepted, true, dispatch.error);
		await waitFor(() => events.slice(dispatchOffset).find((event) => event.event?.type === "dispatch_member_done" && event.event.label === "Fixture Agent"));
		assert.ok(await query("SELECT id FROM gateway_executions WHERE session_id=? AND id LIKE 'dispatch:%' AND status='succeeded'", sessionId), "delegated read-only agent turns are admitted and recorded by the Gateway");
		const timeoutOffset = events.length;
		const timeoutId = await prompt(sessionId, "system configuration timeout fixture");
		const pending = await waitFor(() => events.slice(timeoutOffset).find((event) => event.event?.type === "jev_confirmation_requested"));
		const startedWaiting = Date.now();
		await waitFor(() => events.slice(timeoutOffset).find((event) => event.event?.type === "jev_confirmation_resolved" && event.event.requestId === pending.event.requestId && event.event.state === "expired"), 65_000);
		await waitFor(async () => ["succeeded", "cancelled", "failed"].includes((await query("SELECT status FROM conversation_submissions WHERE session_id=? AND submission_id=?", sessionId, timeoutId))?.status));
		assert.ok(Date.now() - startedWaiting < 70_000, "an unanswered approval is denied at its deadline instead of blocking the turn indefinitely");
		assert.equal((await query("SELECT state FROM security_approval_requests WHERE id=?", pending.event.requestId)).state, "expired");
		assert.equal(await readFile(join(isolated, ".zshrc"), "utf8"), "system configuration fixture", "expired approval does not mutate the protected fixture");
		assert.equal((await app("jev_respond_confirmation", { sessionId, requestId: pending.event.requestId, approved: true })).data.accepted, false, "late decisions cannot revive expired operations");
	} catch (error) {
		throw new Error(`${error instanceof Error ? error.stack : error}\n${stderr}\nEvents ${JSON.stringify(events.map((entry) => ({ type: entry.event?.type, error: entry.event?.error, reason: entry.event?.reason, message: entry.event?.message?.content })).slice(-20))}`);
	} finally {
		subscription?.destroy();
		if (daemon && daemon.exitCode === null && daemon.signalCode === null) { const exited = once(daemon, "exit"); daemon.kill("SIGKILL"); await exited; }
		provider.closeAllConnections();
		await new Promise((resolve) => provider.close(resolve));
		await rm(isolated, { recursive: true, force: true });
	}
}, 120_000);
