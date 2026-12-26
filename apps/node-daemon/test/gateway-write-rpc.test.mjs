import assert from "node:assert/strict";
import { spawn } from "node:child_process";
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
		let text = "";
		socket.on("connect", () => socket.write(`${JSON.stringify(payload)}\n`));
		socket.on("data", (chunk) => {
			text += chunk.toString("utf8");
			const newline = text.indexOf("\n");
			if (newline < 0) return;
			socket.destroy();
			try { resolve(JSON.parse(text.slice(0, newline))); } catch (error) { reject(error); }
		});
		socket.on("error", reject);
		socket.on("close", () => reject(new Error("Daemon response connection closed")));
	});
}

async function waitFor(check, timeoutMs = 10_000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const value = await check();
		if (value) return value;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	throw new Error("timed out waiting for isolated Node daemon or approval");
}

function stream(response, payload) {
	response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", connection: "keep-alive" });
	const base = { id: "chatcmpl-gateway-write", object: "chat.completion.chunk", created: 1, model: "gateway-write-model" };
	if (payload.toolCall) {
		response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_gateway_write", type: "function", function: { name: "write", arguments: JSON.stringify(payload.toolCall) } }] }, finish_reason: null }] })}\n\n`);
		response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`);
	} else {
		response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: payload.text }, finish_reason: null }] })}\n\n`);
		response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 32, completion_tokens: 8, total_tokens: 40 } })}\n\n`);
	}
	response.end("data: [DONE]\n\n");
}

test("write gateway requires a session approval and records the completed scoped action", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-gateway-write-rpc-"));
	const dataDir = join(isolated, "data");
	const workspace = join(isolated, "workspace");
	const socketPath = join(isolated, "node.sock");
	let providerCalls = 0;
	let holdGeneration = false;
	const modelServer = createServer(async (_request, response) => {
		for await (const _chunk of _request) { /* consume provider request body */ }
		providerCalls += 1;
		if (holdGeneration) {
			response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
			response.write(": generation started\n\n");
			return;
		}
		stream(response, providerCalls === 1
			? { toolCall: { path: "gateway-report.md", content: "completed after explicit approval\\n" } }
			: { text: "Wrote gateway-report.md and verified its contents." });
	});
	await new Promise((resolve, reject) => modelServer.listen(0, "127.0.0.1", (error) => error ? reject(error) : resolve()));
	await Promise.all([mkdir(join(dataDir, "agent"), { recursive: true }), mkdir(workspace, { recursive: true })]);
	await writeFile(join(dataDir, "agent", "models.json"), JSON.stringify({ providers: {
		mock: { name: "Mock", baseUrl: `http://127.0.0.1:${modelServer.address().port}/v1`, apiKey: "test-key", models: [{ id: "gateway-write-model" }] },
	} }));
	await writeFile(join(dataDir, "agent", "app_settings.json"), JSON.stringify({ defaultModel: "mock/gateway-write-model", jev: { defenseMode: "confirm_all" } }));
	const startDaemon = () => trackSpawnedDaemon(spawn(process.execPath, [join(process.cwd(), "dist", "index.js")], {
		cwd: process.cwd(),
		env: { ...process.env, HOME: isolated, AETHER_DIR: dataDir, AETHER_SOCKET_PATH: socketPath },
		stdio: ["ignore", "ignore", "pipe"],
	}))
	let daemon = startDaemon();
	let stderr = "";
	daemon.stderr.on("data", (chunk) => { stderr = `${stderr}${chunk.toString("utf8")}`.slice(-8000); });
	let subscription;
	try {
		await waitFor(async () => {
			if (daemon.exitCode !== null) throw new Error(`Node daemon exited early: ${stderr}`);
			try { return (await request(socketPath, { type: "health", id: "health" })).ok; } catch { return undefined; }
		});
		const created = await request(socketPath, { type: "create_session", id: "create", cwd: workspace, mode: "code", model: "mock/gateway-write-model" });
		assert.equal(created.ok, true, created.error);
		const sessionId = created.data.sessionId;
		const deniedWithoutSession = await request(socketPath, { type: "app", id: "gateway-no-session", op: { name: "execute_through_gateway", request: { permission: "write", isReadOnly: false, context: "write report", cwd: workspace } } });
		assert.equal(deniedWithoutSession.ok, true, deniedWithoutSession.error);
		assert.equal(deniedWithoutSession.data.success, false);
		assert.match(deniedWithoutSession.data.message, /conversation session/);
		assert.equal(providerCalls, 0, "write requests without a session must not reach the model");

		const events = [];
		subscription = connect(socketPath);
		let buffer = "";
		let markSubscribed;
		const subscribed = new Promise((resolve) => { markSubscribed = resolve; });
		subscription.setEncoding("utf8");
		subscription.on("data", (chunk) => {
			buffer += chunk;
			for (;;) {
				const newline = buffer.indexOf("\n");
				if (newline < 0) break;
				const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
				try {
					const frame = JSON.parse(line);
					if (frame.id === "subscribe" && frame.ok) markSubscribed();
					if (frame.type === "event") events.push(frame);
					if (frame.event?.type === "jev_confirmation_requested" && frame.event.toolName !== "execute_through_gateway") {
						void request(socketPath, { type: "app", id: `approve-native-${frame.event.requestId}`, op: { name: "jev_respond_confirmation", sessionId, requestId: frame.event.requestId, approved: true } });
					}
				} catch { /* ignore unrelated frames */ }
			}
		});
		subscription.write(`${JSON.stringify({ type: "subscribe", id: "subscribe", sessionId })}\n`);
		await subscribed;
		const gatewayRequest = {
			executionId: "approved-report",
			permission: "write", isReadOnly: false, sessionId, action: "write approved report", context: "Write a short report to gateway-report.md and verify it.", cwd: workspace,
			constraint: { timeoutMs: 20_000 },
		};
		const executionPromise = request(socketPath, { type: "app", id: "gateway-write", op: { name: "execute_through_gateway", request: gatewayRequest } });
		let approvalEvent;
		try { approvalEvent = await waitFor(() => events.find((frame) => frame.event?.type === "jev_confirmation_requested")); }
		catch (error) {
			const earlyResponse = await Promise.race([executionPromise, new Promise((resolve) => setTimeout(() => resolve(undefined), 50))]);
			throw new Error(`${error instanceof Error ? error.message : String(error)}; providerCalls=${providerCalls}; events=${JSON.stringify(events)}; earlyResponse=${JSON.stringify(earlyResponse)}; daemon=${stderr}`);
		}
		const pendingReplay = await request(socketPath, { type: "app", id: "gateway-pending-replay", op: { name: "execute_through_gateway", request: gatewayRequest } });
		assert.equal(pendingReplay.data.duplicate, true);
		assert.equal(pendingReplay.data.status, "running");
		const approval = await request(socketPath, { type: "app", id: "approve-gateway-write", op: { name: "jev_respond_confirmation", sessionId, requestId: approvalEvent.event.requestId, approved: true } });
		assert.equal(approval.ok, true, approval.error);
		assert.equal(approval.data.accepted, true);
		const completed = await executionPromise;
		assert.equal(completed.ok, true, completed.error);
		assert.equal(completed.data.success, true, completed.data.message);
		assert.match(completed.data.message, /verified its contents/);
		assert.equal(providerCalls, 2);
		const replay = await request(socketPath, { type: "app", id: "gateway-replay", op: { name: "execute_through_gateway", request: gatewayRequest } });
		assert.equal(replay.data.duplicate, true);
		assert.equal(replay.data.status, "succeeded");
		assert.equal(replay.data.message, completed.data.message);
		const mismatch = await request(socketPath, { type: "app", id: "gateway-replay-mismatch", op: { name: "execute_through_gateway", request: { ...gatewayRequest, context: "different objective" } } });
		assert.equal(mismatch.ok, false);
		assert.match(mismatch.error, /different input/);
		assert.equal(providerCalls, 2, "retries must return the durable result without repeating side effects");
		assert.equal(await readFile(join(workspace, "gateway-report.md"), "utf8"), "completed after explicit approval\\n");
		const priorEventCount = events.length;
		const deniedExecutionPromise = request(socketPath, { type: "app", id: "gateway-write-denied", op: { name: "execute_through_gateway", request: {
			permission: "write", isReadOnly: false, sessionId, action: "write denied report", context: "Write denied-report.md.", cwd: workspace,
			constraint: { timeoutMs: 20_000 },
		} } });
		const deniedApprovalEvent = await waitFor(() => events.slice(priorEventCount).find((frame) => frame.event?.type === "jev_confirmation_requested"));
		const denial = await request(socketPath, { type: "app", id: "deny-gateway-write", op: { name: "jev_respond_confirmation", sessionId, requestId: deniedApprovalEvent.event.requestId, approved: false } });
		assert.equal(denial.ok, true, denial.error);
		assert.equal(denial.data.accepted, true);
		const denied = await deniedExecutionPromise;
		assert.equal(denied.data.success, false);
		assert.match(denied.data.message, /denied/);
		assert.equal(providerCalls, 2, "a denied write must not invoke the model");
		for (const cancellation of ["stop_session", "abort", "revoke"]) {
			const eventOffset = events.length;
			const pendingExecution = request(socketPath, { type: "app", id: `gateway-${cancellation}`, op: { name: "execute_through_gateway", request: {
				permission: "write", isReadOnly: false, sessionId, action: `cancel-${cancellation}`, context: "Write a report after approval.", cwd: workspace,
			} } });
			const pendingApproval = await waitFor(() => events.slice(eventOffset).find((frame) => frame.event?.type === "jev_confirmation_requested"));
			const sessions = await request(socketPath, { type: "list_sessions", id: "running-sessions" });
			assert.equal(sessions.data.sessions.find((session) => session.sessionId === sessionId).running, true);
			const concurrent = await request(socketPath, { type: "app", id: "concurrent-gateway", op: { name: "execute_through_gateway", request: {
				permission: "write", isReadOnly: false, sessionId, context: "Concurrent request", cwd: workspace,
			} } });
			assert.equal(concurrent.ok, false);
			assert.match(concurrent.error, /already processing/);
			if (cancellation === "revoke") {
				const ledger = new DatabaseSync(join(dataDir, "aether.db"), { readOnly: true });
				let grantId;
				try {
					grantId = ledger.prepare(`SELECT grant_id AS id FROM action_authorizations WHERE action='gateway:cancel-revoke'`).get().id;
				} finally { ledger.close(); }
				const revoked = await request(socketPath, { type: "app", id: "revoke", op: { name: "revoke_capability_grant", grantId } });
				assert.equal(revoked.data.revoked, true);
			} else {
				const stopped = await request(socketPath, cancellation === "abort"
					? { type: "rpc", id: "abort", sessionId, command: { type: "abort" } }
					: { type: "stop_session", id: "stop", sessionId });
				assert.equal(stopped.ok, true, stopped.error);
			}
			const cancelled = await pendingExecution;
			assert.equal(cancelled.data.success, false);
			const lateApproval = await request(socketPath, { type: "app", id: "late-approval", op: { name: "jev_respond_confirmation", sessionId, requestId: pendingApproval.event.requestId, approved: true } });
			assert.equal(lateApproval.data.accepted, false, "a cancelled approval must not be revived");
			assert.equal(providerCalls, 2, "cancellation during approval must not reach the provider");
		}
		holdGeneration = true;
		const generationEventOffset = events.length;
		const generatingExecution = request(socketPath, { type: "app", id: "gateway-cancel-generation", op: { name: "execute_through_gateway", request: {
			permission: "write", isReadOnly: false, sessionId, action: "cancel-generation", context: "Generate a report", cwd: workspace,
		} } });
		const generationApproval = await waitFor(() => events.slice(generationEventOffset).find((frame) => frame.event?.type === "jev_confirmation_requested"));
		await request(socketPath, { type: "app", id: "approve-generation", op: { name: "jev_respond_confirmation", sessionId, requestId: generationApproval.event.requestId, approved: true } });
		await waitFor(() => providerCalls === 3);
		await request(socketPath, { type: "rpc", id: "abort-generation", sessionId, command: { type: "abort" } });
		const abortedGeneration = await generatingExecution;
		assert.equal(abortedGeneration.data.success, false, "an aborted Pi stream must not be reported as a successful gateway action");
		const crashRequest = { ...gatewayRequest, executionId: "crash-during-generation", action: "crash-action" };
		const crashEventOffset = events.length;
		const crashExecution = request(socketPath, { type: "app", id: "crash-action", op: { name: "execute_through_gateway", request: crashRequest } }).catch((error) => error);
		const crashApproval = await waitFor(() => events.slice(crashEventOffset).find((frame) => frame.event?.type === "jev_confirmation_requested"));
		await request(socketPath, { type: "app", id: "approve-crash-action", op: { name: "jev_respond_confirmation", sessionId, requestId: crashApproval.event.requestId, approved: true } });
		await waitFor(() => providerCalls === 4);
		daemon.kill("SIGKILL");
		await new Promise((resolve) => daemon.once("exit", resolve));
		assert.ok(await crashExecution instanceof Error);
		await rm(socketPath, { force: true });
		daemon = startDaemon();
		daemon.stderr.on("data", (chunk) => { stderr = `${stderr}${chunk.toString("utf8")}`.slice(-8000); });
		await waitFor(async () => {
			if (daemon.exitCode !== null) throw new Error(`Restarted daemon exited: ${stderr}`);
			try { return (await request(socketPath, { type: "health", id: "restart-health" })).ok; } catch { return false; }
		});
		const interrupted = await request(socketPath, { type: "app", id: "interrupted-replay", op: { name: "execute_through_gateway", request: crashRequest } });
		assert.equal(interrupted.data.status, "interrupted");
		assert.equal(interrupted.data.duplicate, true);
		assert.ok(interrupted.data.mandateId);
		const completedAfterRestart = await request(socketPath, { type: "app", id: "completed-replay", op: { name: "execute_through_gateway", request: gatewayRequest } });
		assert.equal(completedAfterRestart.data.message, completed.data.message);
		assert.equal(completedAfterRestart.data.success, true);
		const history = await request(socketPath, { type: "app", id: "execution-history", op: { name: "list_gateway_executions", limit: 20 } });
		assert.equal(history.ok, true, history.error);
		assert.equal(history.data.executions.find((entry) => entry.id === crashRequest.executionId).status, "interrupted");
		assert.equal(history.data.executions.find((entry) => entry.id === gatewayRequest.executionId).result.message, completed.data.message);
		assert.equal(providerCalls, 4, "restart must return cached or interrupted state without replaying a write");
		const db = new DatabaseSync(join(dataDir, "aether.db"), { readOnly: true });
		try {
			const action = db.prepare(`SELECT a.state,m.state AS mandateState FROM action_authorizations a
				JOIN execution_mandates m ON m.id=a.mandate_id WHERE a.action='gateway:write approved report'`).get();
			assert.equal(action.state, "succeeded");
			assert.equal(action.mandateState, "completed");
			const approvals = db.prepare("SELECT state FROM security_approval_requests WHERE tool_name='execute_through_gateway' ORDER BY requested_at").all();
			assert.deepEqual(approvals.map((approval) => approval.state), ["approved", "denied", "expired", "expired", "expired", "approved", "approved"]);
			assert.equal(db.prepare("SELECT COUNT(*) AS count FROM execution_mandates WHERE state='active' AND source='gateway_write'").get().count, 0);
			const deniedAction = db.prepare("SELECT state FROM action_authorizations WHERE action='gateway:write denied report'").get();
			assert.equal(deniedAction.state, "denied");
		} finally { db.close(); }
	} finally {
		subscription?.destroy();
		if (daemon.exitCode === null) {
			daemon.kill("SIGTERM");
			await new Promise((resolve) => daemon.once("exit", resolve));
		}
		modelServer.closeAllConnections();
		await new Promise((resolve) => modelServer.close(resolve));
		await rm(isolated, { recursive: true, force: true });
	}
}, 45_000);
