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
	});
}

async function waitFor(check, timeoutMs = 30_000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const value = await check();
		if (value) return value;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	throw new Error("timed out waiting for isolated Node daemon");
}

test("desktop prompt RPC forwards submission IDs and retries do not execute a Pi turn twice", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-submission-rpc-"));
	const dataDir = join(isolated, "data");
	const workspace = join(isolated, "workspace");
	const socketPath = join(isolated, "node.sock");
	let modelCalls = 0;
	let failProvider = false;
	const modelServer = createServer(async (request, response) => {
		for await (const _chunk of request) { /* consume the request body */ }
		modelCalls += 1;
		if (failProvider) {
			response.writeHead(400, { "content-type": "application/json" });
			response.end(JSON.stringify({ error: { message: "Fixture provider rejected this request" } }));
			return;
		}
		response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", connection: "keep-alive" });
		const base = { id: "chatcmpl-idempotency", object: "chat.completion.chunk", created: 1, model: "mock-model" };
		response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "ack" }, finish_reason: null }] })}\n\n`);
		response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 } })}\n\n`);
		response.end("data: [DONE]\n\n");
	});
	await new Promise((resolve) => modelServer.listen(0, "127.0.0.1", resolve));
	const modelPort = modelServer.address().port;
	await Promise.all([mkdir(join(dataDir, "agent"), { recursive: true }), mkdir(workspace, { recursive: true })]);
	await writeFile(join(dataDir, "agent", "models.json"), JSON.stringify({ providers: {
		mock: { name: "Mock", baseUrl: `http://127.0.0.1:${modelPort}/v1`, apiKey: "test-key", models: [{ id: "mock-model" }] },
	} }));
	await writeFile(join(dataDir, "agent", "app_settings.json"), JSON.stringify({ defaultModel: "mock/mock-model", autoMemory: false }));
	const daemon = trackSpawnedDaemon(spawn(process.execPath, [join(process.cwd(), "dist", "index.js")], {
		cwd: process.cwd(),
		env: { ...process.env, HOME: isolated, AETHER_DIR: dataDir, AETHER_SOCKET_PATH: socketPath },
		stdio: ["ignore", "ignore", "pipe"],
	}))
	let stderr = "";
	let subscription;
	const events = [];
	daemon.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8").slice(-8000); });
	try {
		await waitFor(async () => {
			if (daemon.exitCode !== null) throw new Error(`Node daemon exited early: ${stderr}`);
			try { return await request(socketPath, { type: "health", id: "health" }); } catch { return undefined; }
		});
		const created = await request(socketPath, { type: "create_session", id: "create", cwd: workspace, mode: "chat", model: "mock/mock-model" });
		assert.equal(created.ok, true, created.error);
		const sessionId = created.data.sessionId;
		subscription = connect(socketPath);
		let eventBuffer = "";
		subscription.on("connect", () => subscription.write(`${JSON.stringify({ type: "subscribe", id: "subscribe", sessionId })}\n`));
		subscription.on("data", (chunk) => {
			eventBuffer += chunk.toString("utf8");
			for (;;) {
				const newline = eventBuffer.indexOf("\n");
				if (newline < 0) break;
				events.push(JSON.parse(eventBuffer.slice(0, newline)));
				eventBuffer = eventBuffer.slice(newline + 1);
			}
		});
		await waitFor(() => events.some((event) => event.id === "subscribe" && event.ok));
		const command = { type: "prompt", message: "say hello", submissionId: "submission-0001", images: [] };
		const first = await request(socketPath, { type: "rpc", id: "prompt-1", sessionId, command });
		assert.equal(first.ok, true, first.error);
		assert.equal(first.data.status, "started");
		await waitFor(async () => modelCalls > 0);
		const duplicate = await request(socketPath, { type: "rpc", id: "prompt-2", sessionId, command });
		assert.equal(duplicate.ok, true, duplicate.error);
		assert.equal(duplicate.data.duplicate, true);
		const mismatch = await request(socketPath, { type: "rpc", id: "prompt-3", sessionId, command: { ...command, message: "do something else" } });
		assert.equal(mismatch.ok, false);
		assert.match(mismatch.error, /reused with different content/);
		await waitFor(() => {
			const db = new DatabaseSync(join(dataDir, "aether.db"), { readOnly: true });
			try { db.exec("PRAGMA busy_timeout=5000"); return db.prepare("SELECT status FROM conversation_submissions WHERE session_id=? AND submission_id=?").get(sessionId, command.submissionId)?.status === "succeeded"; }
			finally { db.close(); }
		});
		const completedReplay = await request(socketPath, { type: "rpc", id: "prompt-4", sessionId, command });
		assert.equal(completedReplay.data.status, "already_completed");
		assert.equal(modelCalls, 1, "the same submission must create exactly one model run");
		const journal = await readFile(join(dataDir, "sessions", `${sessionId}.jsonl`), "utf8");
		const journalMessages = journal.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line).message).filter(Boolean);
		assert.equal(journalMessages.filter((message) => message.role === "user").length, 1, "the user prompt is journaled once");
		assert.equal(journalMessages.filter((message) => message.role === "assistant").length, 1, "Pi's completed assistant message is checkpointed once");
		assert.equal(journalMessages.find((message) => message.role === "assistant").content[0].text, "ack");
		const storedInput = journal.split(/\r?\n/).filter(Boolean).map(JSON.parse).find((entry) => entry.message?.role === "user");
		const userEvents = events.filter((event) => ["message_start", "message_end"].includes(event.event?.type) && event.event.message?.role === "user");
		assert.equal(userEvents.length, 2);
		for (const { event } of userEvents) {
			assert.equal(event.message.entryId, storedInput.id, "streamed user messages retain their committed journal identity");
			assert.equal(event.message.timestamp, storedInput.message.timestamp);
			assert.deepEqual(event.message.content, storedInput.message.content);
		}
		failProvider = true;
		const failedSubmission = "submission-provider-error";
		await request(socketPath, { type: "rpc", id: "provider-error", sessionId, command: { type: "prompt", message: "report the provider failure", submissionId: failedSubmission } });
		await waitFor(() => {
			const db = new DatabaseSync(join(dataDir, "aether.db"), { readOnly: true });
			try {
				db.exec("PRAGMA busy_timeout=5000");
				const row = db.prepare("SELECT status,error FROM conversation_submissions WHERE session_id=? AND submission_id=?").get(sessionId, failedSubmission);
				return row?.status === "failed" && row.error.includes("Fixture provider rejected");
			} finally { db.close(); }
		});
		await waitFor(() => events.some((event) => event.event?.type === "pi_error" && event.event.message.includes("Fixture provider rejected")));
		await waitFor(() => events.some((event) => event.event?.type === "agent_settled" && event.event.status === "failed"));
		const status = await request(socketPath, { type: "rpc", id: "swarm-status", sessionId, command: { type: "prompt", message: "/swarm" } });
		assert.equal(status.ok, true, status.error);
		await waitFor(() => events.some((event) => event.event?.type === "pi_turn_complete" && event.event.text.includes("swarm")));
		const refreshed = await request(socketPath, { type: "app", id: "after-swarm-status", op: { name: "get_conversation", instanceId: sessionId } });
		assert.equal(refreshed.data.state.isStreaming, false, "a status-only Swarm command releases its turn");
		const exit = new Promise((resolve) => daemon.once("exit", resolve));
		const shutdown = await request(socketPath, { type: "shutdown", id: "shutdown" });
		assert.equal(shutdown.ok, true, shutdown.error);
		await exit;

	} finally {
		subscription?.destroy();
		if (daemon.exitCode === null && daemon.signalCode === null) {
			const exit = new Promise((resolve) => daemon.once("exit", resolve));
			daemon.kill("SIGTERM");
			await exit;
		}
		await new Promise((resolve) => modelServer.close(resolve));
		await rm(isolated, { recursive: true, force: true });
	}
}, 60_000);

test("an interrupted conversation resumes from its durable user checkpoint after daemon restart", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-submission-resume-"));
	const dataDir = join(isolated, "data");
	const workspace = join(isolated, "workspace");
	const socketPath = join(isolated, "node.sock");
	let modelCalls = 0;
	const modelServer = createServer(async (request, response) => {
		for await (const _chunk of request) { /* consume the request body */ }
		modelCalls += 1;
		if (modelCalls === 1) {
			// Leave the first generation open so the daemon can be killed mid-request.
			response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", connection: "keep-alive" });
			response.write(": generation started\n\n");
			return;
		}
		if (modelCalls === 3) {
			response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", connection: "keep-alive" });
			const base = { id: "chatcmpl-resume-tool", object: "chat.completion.chunk", created: 1, model: "mock-model" };
			response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_write_after_restart", type: "function", function: { name: "write", arguments: JSON.stringify({ path: "should-not-exist.txt", content: "must not be written" }) } }] }, finish_reason: null }] })}\n\n`);
			response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`);
			response.end("data: [DONE]\n\n");
			return;
		}
		response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", connection: "keep-alive" });
		const base = { id: "chatcmpl-resume", object: "chat.completion.chunk", created: 1, model: "mock-model" };
		response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "resumed" }, finish_reason: null }] })}\n\n`);
		response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 4, completion_tokens: 1, total_tokens: 5 } })}\n\n`);
		response.end("data: [DONE]\n\n");
	});
	await new Promise((resolve) => modelServer.listen(0, "127.0.0.1", resolve));
	const modelPort = modelServer.address().port;
	await Promise.all([mkdir(join(dataDir, "agent"), { recursive: true }), mkdir(workspace, { recursive: true })]);
	await writeFile(join(dataDir, "agent", "models.json"), JSON.stringify({ providers: {
		mock: { name: "Mock", baseUrl: `http://127.0.0.1:${modelPort}/v1`, apiKey: "test-key", models: [{ id: "mock-model" }] },
	} }));
	await writeFile(join(dataDir, "agent", "app_settings.json"), JSON.stringify({ defaultModel: "mock/mock-model", autoMemory: false }));
	const startDaemon = () => {
		const child = trackSpawnedDaemon(spawn(process.execPath, [join(process.cwd(), "dist", "index.js")], {
			cwd: process.cwd(),
			env: { ...process.env, HOME: isolated, AETHER_DIR: dataDir, AETHER_SOCKET_PATH: socketPath },
			stdio: ["ignore", "ignore", "pipe"],
		}))
		let stderr = "";
		child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8").slice(-8000); });
		return { child, stderr: () => stderr };
	};
	let running = startDaemon();
	try {
		await waitFor(async () => {
			if (running.child.exitCode !== null) throw new Error(`Node daemon exited early: ${running.stderr()}`);
			try { return await request(socketPath, { type: "health", id: "health-1" }); } catch { return undefined; }
		});
		const created = await request(socketPath, { type: "create_session", id: "create", cwd: workspace, mode: "code", model: "mock/mock-model" });
		assert.equal(created.ok, true, created.error);
		const sessionId = created.data.sessionId;
		const command = { type: "prompt", message: "continue safely", submissionId: "submission-resume-01", images: [] };
		const first = await request(socketPath, { type: "rpc", id: "prompt-1", sessionId, command });
		assert.equal(first.ok, true, first.error);
		await waitFor(() => modelCalls === 1);
		const stopped = running.child;
		stopped.kill("SIGKILL");
		await new Promise((resolve) => stopped.once("exit", resolve));
		await rm(socketPath, { force: true });
		running = startDaemon();
		await waitFor(async () => {
			if (running.child.exitCode !== null) throw new Error(`Restarted Node daemon exited early: ${running.stderr()}`);
			try { return await request(socketPath, { type: "health", id: "health-2" }); } catch { return undefined; }
		});
		const resumed = await request(socketPath, { type: "rpc", id: "prompt-resume", sessionId, command });
		assert.equal(resumed.ok, true, resumed.error);
		assert.equal(resumed.data.resumed, true);
		await waitFor(() => {
			const db = new DatabaseSync(join(dataDir, "aether.db"), { readOnly: true });
			try {
				db.exec("PRAGMA busy_timeout=5000");
				const submission = db.prepare("SELECT status,error FROM conversation_submissions WHERE session_id=? AND submission_id=?").get(sessionId, command.submissionId);
				if (submission?.status === "failed" || submission?.status === "interrupted") throw new Error(`resumed submission ${submission.status}: ${submission.error ?? "no error detail"}; modelCalls=${modelCalls}; daemonStderr=${running.stderr()}`);
				return submission?.status === "succeeded";
			}
			finally { db.close(); }
		}, 20_000);
		assert.equal(modelCalls, 2, "restart continues the durable turn exactly once");
		const journal = await readFile(join(dataDir, "sessions", `${sessionId}.jsonl`), "utf8");
		const journalMessages = journal.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line).message).filter(Boolean);
		assert.equal(journalMessages.filter((message) => message.role === "user").length, 1, "the user prompt remains a single durable entry");
		assert.equal(journalMessages.filter((message) => message.role === "assistant").length, 1, "the resumed assistant response is checkpointed once");
		assert.equal(journalMessages.find((message) => message.role === "assistant").content[0].text, "resumed");

		// A crash after Pi has checkpointed an assistant tool call must not replay that call.
		const confirmationPolicy = await request(socketPath, { type: "app", id: "confirm-before-crash", op: { name: "update_app_settings", jev: { defenseMode: "confirm_all", safetyGate: true } } });
		assert.equal(confirmationPolicy.ok, true, confirmationPolicy.error);
		const riskyCommand = { type: "prompt", message: "write the requested file", submissionId: "submission-tool-boundary-02", images: [] };
		const riskyStarted = await request(socketPath, { type: "rpc", id: "prompt-tool", sessionId, command: riskyCommand });
		assert.equal(riskyStarted.ok, true, riskyStarted.error);
		try {
			await waitFor(async () => {
				const journal = await readFile(join(dataDir, "sessions", `${sessionId}.jsonl`), "utf8");
				const db = new DatabaseSync(join(dataDir, "aether.db"), { readOnly: true });
				try {
					db.exec("PRAGMA busy_timeout=5000");
					const pending = db.prepare("SELECT COUNT(*) AS count FROM security_approval_requests WHERE session_id=? AND state='pending'").get(sessionId).count;
					return modelCalls === 3 && journal.includes("should-not-exist.txt") && pending > 0;
				} finally { db.close(); }
			});
			await assert.rejects(() => readFile(join(workspace, "should-not-exist.txt")), { code: "ENOENT" });
		} catch (error) {
			const journal = await readFile(join(dataDir, "sessions", `${sessionId}.jsonl`), "utf8");
			throw new Error(`${error instanceof Error ? error.message : String(error)}; modelCalls=${modelCalls}; journalTail=${journal.slice(-1500)}; daemonStderr=${running.stderr()}`);
		}
		const interruptedDuringApproval = running.child;
		interruptedDuringApproval.kill("SIGKILL");
		await new Promise((resolve) => interruptedDuringApproval.once("exit", resolve));
		await rm(socketPath, { force: true });
		running = startDaemon();
		await waitFor(async () => {
			if (running.child.exitCode !== null) throw new Error(`Second restarted Node daemon exited early: ${running.stderr()}`);
			try { return await request(socketPath, { type: "health", id: "health-3" }); } catch { return undefined; }
		});
		const unsafeRetry = await request(socketPath, { type: "rpc", id: "prompt-tool-retry", sessionId, command: riskyCommand });
		assert.equal(unsafeRetry.ok, true, unsafeRetry.error);
		assert.equal(unsafeRetry.data.status, "interrupted", "an unresolved assistant tool call requires inspection instead of automatic replay");
		assert.match(unsafeRetry.data.error, /检查工作区和授权动作记录/);
		assert.equal(modelCalls, 3, "unsafe recovery does not make another model request that could repeat the tool call");
	} finally {
		if (running.child.exitCode === null) {
			running.child.kill("SIGTERM");
			await new Promise((resolve) => running.child.once("exit", resolve));
		}
		await new Promise((resolve) => modelServer.close(resolve));
		await rm(isolated, { recursive: true, force: true });
	}
}, 90_000);

test("retry RPC regenerates the assistant reply from existing history without appending a duplicate user message", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-retry-rpc-"));
	const dataDir = join(isolated, "data");
	const workspace = join(isolated, "workspace");
	const socketPath = join(isolated, "node.sock");
	const capturedBodies = [];
	const modelServer = createServer(async (req, response) => {
		const chunks = [];
		for await (const chunk of req) chunks.push(chunk);
		capturedBodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
		const callNumber = capturedBodies.length;
		const replyText = callNumber === 1 ? "first reply" : `regenerated reply #${callNumber}`;
		response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", connection: "keep-alive" });
		const base = { id: `chatcmpl-retry-${callNumber}`, object: "chat.completion.chunk", created: callNumber, model: "mock-model" };
		response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: replyText }, finish_reason: null }] })}\n\n`);
		response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } })}\n\n`);
		response.end("data: [DONE]\n\n");
	});
	await new Promise((resolve) => modelServer.listen(0, "127.0.0.1", resolve));
	const modelPort = modelServer.address().port;
	await Promise.all([mkdir(join(dataDir, "agent"), { recursive: true }), mkdir(workspace, { recursive: true })]);
	await writeFile(join(dataDir, "agent", "models.json"), JSON.stringify({ providers: {
		mock: { name: "Mock", baseUrl: `http://127.0.0.1:${modelPort}/v1`, apiKey: "test-key", models: [{ id: "mock-model", input: ["text", "image"] }] },
	} }));
	await writeFile(join(dataDir, "agent", "app_settings.json"), JSON.stringify({ defaultModel: "mock/mock-model", autoMemory: false }));
	await writeFile(join(dataDir, "agent", "profile.json"), JSON.stringify({ nickname: "RetryTester", assistantName: "AetherBot" }));
	const daemon = trackSpawnedDaemon(spawn(process.execPath, [join(process.cwd(), "dist", "index.js")], {
		cwd: process.cwd(),
		env: { ...process.env, HOME: isolated, AETHER_DIR: dataDir, AETHER_SOCKET_PATH: socketPath },
		stdio: ["ignore", "ignore", "pipe"],
	}))
	let stderr = "";
	let subscription;
	const events = [];
	daemon.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8").slice(-8000); });
	try {
		await waitFor(async () => {
			if (daemon.exitCode !== null) throw new Error(`Node daemon exited early: ${stderr}`);
			try { return await request(socketPath, { type: "health", id: "health" }); } catch { return undefined; }
		});
		const created = await request(socketPath, { type: "create_session", id: "create", cwd: workspace, mode: "chat", model: "mock/mock-model" });
		assert.equal(created.ok, true, created.error);
		const sessionId = created.data.sessionId;
		subscription = connect(socketPath);
		let eventBuffer = "";
		subscription.on("connect", () => subscription.write(`${JSON.stringify({ type: "subscribe", id: "subscribe", sessionId })}\n`));
		subscription.on("data", (chunk) => {
			eventBuffer += chunk.toString("utf8");
			for (;;) {
				const newline = eventBuffer.indexOf("\n");
				if (newline < 0) break;
				events.push(JSON.parse(eventBuffer.slice(0, newline)));
				eventBuffer = eventBuffer.slice(newline + 1);
			}
		});
		await waitFor(() => events.some((event) => event.id === "subscribe" && event.ok));

		// 1. Send an initial user prompt with an attached image.
		const samplePngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
		const promptResp = await request(socketPath, {
			type: "rpc",
			id: "prompt-initial",
			sessionId,
			command: {
				type: "prompt",
				message: "describe this pixel",
				submissionId: "sub-initial-1",
				images: [{ type: "image", mimeType: "image/png", data: samplePngBase64 }],
			},
		});
		assert.equal(promptResp.ok, true, promptResp.error);
		await waitFor(() => events.some((e) => e.event?.type === "agent_settled" && e.event?.status === "succeeded"));

		const convBefore = await request(socketPath, {
			type: "app",
			id: "conv-before",
			op: { name: "get_conversation", instanceId: sessionId },
		});
		assert.equal(convBefore.ok, true, convBefore.error);
		assert.equal(convBefore.data.messages.length, 2);
		const userEntryId = convBefore.data.messages[0].entryId;
		const firstAssistantEntryId = convBefore.data.messages[1].entryId;
		assert.ok(userEntryId && firstAssistantEntryId);

		// 2. Trigger retry RPC targeting the assistant message.
		events.length = 0;
		const retryResp = await request(socketPath, {
			type: "rpc",
			id: "retry-1",
			sessionId,
			command: {
				type: "retry",
				submissionId: "sub-retry-1",
				targetEntryId: firstAssistantEntryId,
			},
		});
		assert.equal(retryResp.ok, true, retryResp.error);
		assert.equal(retryResp.data.type, "retry");
		assert.equal(retryResp.data.status, "started");
		assert.equal(retryResp.data.userEntryId, userEntryId);
		assert.deepEqual(retryResp.data.removedEntryIds, [firstAssistantEntryId]);

		// Idempotent transport retry with the same submissionId must not trigger a second run.
		const duplicateRetry = await request(socketPath, {
			type: "rpc",
			id: "retry-1-dup",
			sessionId,
			command: {
				type: "retry",
				submissionId: "sub-retry-1",
				targetEntryId: firstAssistantEntryId,
			},
		});
		assert.equal(duplicateRetry.ok, true, duplicateRetry.error);
		assert.equal(duplicateRetry.data.status, "duplicate");
		assert.equal(duplicateRetry.data.userEntryId, userEntryId);
		assert.deepEqual(duplicateRetry.data.removedEntryIds, []);

		await waitFor(() => events.some((e) => e.event?.type === "agent_settled" && e.event?.status === "succeeded"));
		assert.equal(capturedBodies.length, 2, "retry must execute exactly one additional model request");

		// Verify live turn_retrying event was emitted and NO user message_start/message_end was emitted on retry.
		const retryingEvent = events.find((e) => e.event?.type === "turn_retrying")?.event;
		assert.ok(retryingEvent, "must emit turn_retrying event");
		assert.equal(retryingEvent.userEntryId, userEntryId);
		assert.deepEqual(retryingEvent.removedEntryIds, [firstAssistantEntryId]);
		const retryUserEvents = events.filter((e) => ["message_start", "message_end"].includes(e.event?.type) && e.event?.message?.role === "user");
		assert.equal(retryUserEvents.length, 0, "retry must not emit a new user message event");

		// Verify the provider request on retry sent only ONE user message (preserving the image) and kept persona/capabilities in the system prompt.
		const secondCallMessages = capturedBodies[1].messages;
		const secondCallUsers = secondCallMessages.filter((m) => m.role === "user");
		const secondCallAssistants = secondCallMessages.filter((m) => m.role === "assistant");
		assert.equal(secondCallUsers.length, 1, "provider request on retry must contain only the original user message");
		assert.equal(secondCallAssistants.length, 0, "superseded assistant reply must not be sent to the provider on retry");
		const systemText = JSON.stringify(secondCallMessages.filter((m) => m.role === "system" || m.role === "developer"));
		assert.ok(systemText.includes("RetryTester"), "continueFromCheckpoint retry must preserve <aether_persona> in system prompt");
		assert.ok(systemText.includes("<aether_capabilities>"), "continueFromCheckpoint retry must preserve <aether_capabilities> in system prompt");

		// Verify get_conversation with the superseded cursor returns incremental: false, replaced: true and active branch [user, regeneratedAssistant].
		const convAfter = await request(socketPath, {
			type: "app",
			id: "conv-after",
			op: { name: "get_conversation", instanceId: sessionId, sinceEntryId: firstAssistantEntryId },
		});
		assert.equal(convAfter.ok, true, convAfter.error);
		assert.equal(convAfter.data.incremental, false);
		assert.equal(convAfter.data.replaced, true);
		assert.equal(convAfter.data.messages.length, 2, "active conversation must have 1 user + 1 assistant message");
		assert.equal(convAfter.data.messages[0].entryId, userEntryId);
		assert.equal(convAfter.data.messages[0].role, "user");
		assert.equal(convAfter.data.messages[1].role, "assistant");
		assert.notEqual(convAfter.data.messages[1].entryId, firstAssistantEntryId);
		assert.equal(convAfter.data.messages[1].content[0].text, "regenerated reply #2");
	} finally {
		subscription?.destroy();
		if (daemon.exitCode === null) {
			daemon.kill("SIGTERM");
			await new Promise((resolve) => daemon.once("exit", resolve));
		}
		await new Promise((resolve) => modelServer.close(resolve));
		await rm(isolated, { recursive: true, force: true });
	}
}, 60_000);
