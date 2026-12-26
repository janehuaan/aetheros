import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { connect } from "node:net";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "vitest";
import { trackSpawnedDaemon } from "./helpers/isolated-daemon.mjs";

function request(socketPath, payload) {
	return new Promise((resolve, reject) => {
		const socket = connect(socketPath);
		let buffer = "";
		socket.setTimeout(30_000, () => socket.destroy(new Error("Isolated daemon request timed out")));
		socket.on("connect", () => socket.write(`${JSON.stringify({ id: randomUUID(), ...payload })}\n`));
		socket.on("data", (chunk) => {
			buffer += chunk.toString("utf8");
			const newline = buffer.indexOf("\n");
			if (newline < 0) return;
			socket.destroy();
			try { resolve(JSON.parse(buffer.slice(0, newline))); } catch (error) { reject(error); }
		});
		socket.on("error", reject);
		socket.on("close", () => reject(new Error("Isolated daemon connection closed")));
	});
}

async function waitFor(check) {
	const deadline = Date.now() + 60_000;
	while (Date.now() < deadline) {
		const value = await check();
		if (value) return value;
		await new Promise((resolve) => setTimeout(resolve, 30));
	}
	throw new Error("Timed out waiting for isolated SuperAgent worker");
}

function finishStream(response, delta, finishReason = "stop") {
	const base = { id: "chatcmpl-worker-recovery", object: "chat.completion.chunk", created: 1, model: "worker-recovery" };
	response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
	response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: finishReason }], usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } })}\n\n`);
	response.end("data: [DONE]\n\n");
}

test("SuperAgent binds worker and verification actions to its Task Step and reviews side effects after a crash", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-superagent-recovery-"));
	const physicalDataDir = join(isolated, "data");
	const dataDir = join(isolated, "data-link");
	const workspace = join(isolated, "workspace");
	const socketPath = join(isolated, "node.sock");
	let providerCalls = 0;
	let followUpHistory;
	let recoveryHistory;
	let reviewTools;
	const heldResponses = new Map();
	const server = createServer(async (incoming, response) => {
		let body = "";
		for await (const chunk of incoming) body += chunk.toString("utf8");
		providerCalls += 1;
		if (providerCalls === 5) followUpHistory = JSON.parse(body).messages;
		if (providerCalls === 7) recoveryHistory = JSON.parse(body).messages;
		if (providerCalls === 13) reviewTools = JSON.parse(body).tools;
		response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
		if ([2, 8, 9, 11, 12, 14].includes(providerCalls)) {
			heldResponses.set(providerCalls, response);
			response.write(": held after the workspace write\n\n");
			return;
		}
		const files = { 1: "worker-report.md", 3: "verification-report.md", 5: "follow-up-report.md", 7: "resumed-report.md", 10: "completed-report.md", 15: "queued-report.md" };
		const file = files[providerCalls];
		const writeRequested = Boolean(file);
		const delta = writeRequested
			? { role: "assistant", tool_calls: [{ index: 0, id: `call_worker_write_${providerCalls}`, type: "function", function: { name: "write", arguments: JSON.stringify({ path: file, content: "persisted before the crash\n" }) } }] }
			: { role: "assistant", content: "Ready for verification." };
		finishStream(response, delta, writeRequested ? "tool_calls" : "stop");
	});
	let daemon;
	let stderr = "";
	const query = (sql, ...args) => {
		const db = new DatabaseSync(join(dataDir, "aether.db"), { readOnly: true });
		try {
			db.exec("PRAGMA busy_timeout=5000");
			return db.prepare(sql).get(...args);
		} finally { db.close(); }
	};
	const app = (name, input = {}) => request(socketPath, { type: "app", op: { name, ...input } });
	const startDaemon = async () => {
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
	};
	const stopDaemon = async (signal) => {
		if (!daemon || daemon.exitCode !== null || daemon.signalCode !== null) return;
		const exited = once(daemon, "exit");
		daemon.kill(signal);
		await exited;
	};
	try {
		await Promise.all([mkdir(join(physicalDataDir, "agent"), { recursive: true }), mkdir(workspace)]);
		await symlink(physicalDataDir, dataDir, "dir");
		await writeFile(join(workspace, "README.md"), "Isolated recovery fixture\n");
		await writeFile(join(workspace, "package.json"), JSON.stringify({ private: true, scripts: { test: "node -e \"process.stdout.write('verified')\"" } }));
		for (const args of [["init"], ["add", "README.md", "package.json"], ["-c", "user.name=Recovery Test", "-c", "user.email=recovery@localhost", "commit", "-m", "Initialize recovery fixture"]]) {
			const result = spawnSync("git", args, { cwd: workspace, encoding: "utf8" });
			assert.equal(result.status, 0, result.stderr);
		}
		await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
		await writeFile(join(dataDir, "agent", "models.json"), JSON.stringify({ providers: {
			mock: { name: "Mock", baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: "test-key", models: [{ id: "worker-recovery" }] },
		} }));
		await writeFile(join(dataDir, "agent", "app_settings.json"), JSON.stringify({ defaultModel: "mock/worker-recovery" }));
		await startDaemon();
		const created = await request(socketPath, { type: "create_session", cwd: workspace, mode: "code" });
		assert.equal(created.ok, true, created.error);
		const conversationId = created.data.sessionId;
		const submitted = await app("superagent_submit", { conversationId, cwd: workspace, profileId: "coding", text: "Create worker-report.md in the isolated worktree." });
		assert.equal(submitted.ok, true, submitted.error);
		const ticketId = submitted.data.ticket.id;
		await waitFor(() => providerCalls === 2);
		const step = query(`SELECT s.id,s.run_id AS runId,s.status FROM task_step_runs s JOIN task_runs r ON r.id=s.run_id WHERE r.task_id=?`, `ticket-${ticketId}`);
		assert.equal(step.status, "running");
		const worker = JSON.parse(query("SELECT snapshot_json FROM superagent_worker_runs WHERE task_id=?", ticketId).snapshot_json);
		const action = query(`SELECT m.session_id AS sessionId,m.source,a.state FROM action_authorizations a JOIN execution_mandates m ON m.id=a.mandate_id WHERE a.capability='workspace.write' AND a.state='succeeded'`);
		assert.ok(action, "the real Pi write must succeed before the crash");
		assert.equal(action.sessionId, step.id, "the worker mandate must identify the durable Task Step");
		assert.equal(action.source, "superagent_worker");
		assert.equal(await readFile(join(worker.worktreePath, "worker-report.md"), "utf8"), "persisted before the crash\n");
		await assert.rejects(readFile(join(workspace, "worker-report.md")), { code: "ENOENT" });
		const journalPath = join(dataDir, "sessions", `${worker.sessionId}.jsonl`);
		const checkpoint = await waitFor(async () => {
			const text = await readFile(journalPath, "utf8");
			const messages = text.trim().split("\n").map((line) => JSON.parse(line).message);
			return messages.some((message) => message?.role === "toolResult" && !message.isError) && text;
		});
		await stopDaemon("SIGKILL");
		// Electron removes the stale endpoint after confirming its daemon exited.
		await rm(socketPath, { force: true });
		await startDaemon();
		assert.equal(query("SELECT status FROM task_runs WHERE id=?", step.runId).status, "interrupted");
		assert.equal(query("SELECT status FROM task_step_runs WHERE id=?", step.id).status, "needs_review");
		assert.equal(query("SELECT status FROM superagent_worker_runs WHERE task_id=?", ticketId).status, "failed");
		assert.equal(await readFile(journalPath, "utf8"), checkpoint, "the worker checkpoint survives restart without a new model turn");
		const recoveredBudget = JSON.parse(query("SELECT snapshot_json FROM superagent_worker_runs WHERE task_id=?", ticketId).snapshot_json);
		assert.equal(recoveredBudget.totalTokensUsed, 30, "completed model usage remains charged after a process crash");
		assert.equal(recoveredBudget.totalToolCalls, 1);
		assert.equal(providerCalls, 2, "daemon recovery must preserve the write without replaying the worker");
		for (const [name, input] of [["run_task", { taskId: `ticket-${ticketId}` }], ["resume_task_run", { runId: step.runId }]]) {
			const blocked = await app(name, input);
			assert.equal(blocked.ok, false);
			assert.match(blocked.error, /unresolved side-effect review/);
		}
		assert.equal(providerCalls, 2);

		const verification = await app("superagent_submit", { conversationId, cwd: workspace, profileId: "coding", text: "Create verification-report.md and run the fixture verification." });
		assert.equal(verification.ok, true, verification.error);
		const verificationTicketId = verification.data.ticket.id;
		const verificationStep = await waitFor(() => {
			const snapshot = JSON.parse(query("SELECT snapshot_json FROM superagent_worker_runs WHERE task_id=?", verificationTicketId).snapshot_json);
			if (snapshot.status === "failed") throw new Error(`Verification worker failed: ${JSON.stringify(snapshot)}`);
			const row = query(`SELECT s.id,s.status FROM task_step_runs s JOIN task_runs r ON r.id=s.run_id WHERE r.task_id=?`, `ticket-${verificationTicketId}`);
			return row?.status === "succeeded" && row;
		});
		assert.equal(query("SELECT status FROM superagent_worker_runs WHERE task_id=?", verificationTicketId).status, "ready_for_review");
		assert.equal(verificationStep.status, "succeeded");
		const verificationAction = query(`SELECT m.session_id AS sessionId,a.state FROM action_authorizations a JOIN execution_mandates m ON m.id=a.mandate_id WHERE m.source='autopilot_verification' AND a.capability='shell.execute'`);
		assert.ok(verificationAction, "the normal worker path must execute the fixture verification command");
		assert.equal(verificationAction.sessionId, verificationStep.id);
		assert.equal(verificationAction.state, "succeeded");
		assert.equal(providerCalls, 4);

		const inputId = randomUUID();
		const followUp = await app("superagent_follow_up", {
			ticketId: verificationTicketId, conversationId, inputId,
			text: "Continue from the previous report and create follow-up-report.md.",
		});
		assert.equal(followUp.ok, true, followUp.error);
		await waitFor(() => {
			const snapshot = JSON.parse(query("SELECT snapshot_json FROM superagent_worker_runs WHERE task_id=?", verificationTicketId).snapshot_json);
			if (snapshot.status === "failed") throw new Error(`Follow-up worker failed: ${JSON.stringify(snapshot)}`);
			return snapshot.status === "ready_for_review" && snapshot.followUpResults?.some((result) => result.inputId === inputId);
		});
		assert.equal(providerCalls, 6);
		assert.ok(
			followUpHistory.some((message) => message.role === "assistant"
				&& message.tool_calls?.some((call) => call.function.arguments.includes("verification-report.md"))),
			"a later supervisor run must restore the previous Pi tool-call history",
		);
		await assert.rejects(readFile(join(workspace, "follow-up-report.md")), { code: "ENOENT" });

		const reviewed = await app("resolve_task_step_review", { stepRunId: step.id, resolution: "retry", note: "The saved report is present. Continue remaining work in the isolated branch." });
		assert.equal(reviewed.ok, true, reviewed.error);
		const resumed = await app("resume_task_run", { runId: step.runId });
		assert.equal(resumed.ok, true, resumed.error);
		assert.equal(resumed.data.trigger, "superagent");
		assert.equal(resumed.data.resumeFromRunId, step.runId);
		await waitFor(() => heldResponses.has(8));
		const repeatedResume = await app("resume_task_run", { runId: step.runId });
		assert.equal(repeatedResume.ok, true, repeatedResume.error);
		assert.equal(repeatedResume.data.id, resumed.data.id);
		const repeatedRun = await app("run_task", { taskId: `ticket-${ticketId}` });
		assert.equal(repeatedRun.ok, true, repeatedRun.error);
		assert.equal(repeatedRun.data.id, resumed.data.id);
		assert.equal(providerCalls, 8, "duplicate desktop requests share the admitted Supervisor run");
		finishStream(heldResponses.get(8), { role: "assistant", content: "Recovered the isolated Worker." });
		await waitFor(() => query("SELECT status FROM task_runs WHERE id=?", resumed.data.id).status === "succeeded");
		const recoveredWorker = JSON.parse(query("SELECT snapshot_json FROM superagent_worker_runs WHERE task_id=?", ticketId).snapshot_json);
		assert.equal(recoveredWorker.worktreePath, worker.worktreePath);
		assert.equal(recoveredWorker.profileId, "coding");
		assert.equal(recoveredWorker.totalTokensUsed, 90, "resume accumulates usage across the interrupted and resumed Pi turns");
		assert.equal(recoveredWorker.totalToolCalls, 2);
		assert.ok(recoveryHistory.some((message) => message.role === "assistant"
			&& message.tool_calls?.some((call) => call.function.arguments.includes("worker-report.md"))), "resume restores the interrupted Pi checkpoint");
		assert.equal(await readFile(join(worker.worktreePath, "resumed-report.md"), "utf8"), "persisted before the crash\n");
		await assert.rejects(readFile(join(workspace, "resumed-report.md")), { code: "ENOENT" });
		assert.equal(query("SELECT task_run_id FROM work_assignments WHERE ticket_id=? ORDER BY rowid DESC LIMIT 1", ticketId).task_run_id, resumed.data.id);
		await waitFor(() => query("SELECT assignment_state FROM work_tickets WHERE id=?", ticketId).assignment_state === "ended");

		const cancellable = await app("run_task", { taskId: `ticket-${ticketId}` });
		assert.equal(cancellable.ok, true, cancellable.error);
		await waitFor(() => heldResponses.has(9));
		const cancelled = await app("cancel_run", { runId: cancellable.data.id });
		assert.equal(cancelled.ok, true, cancelled.error);
		assert.equal(cancelled.data.status, "cancelled");
		await waitFor(() => query("SELECT status FROM superagent_worker_runs WHERE task_id=?", ticketId).status === "cancelled");
		assert.equal(query("SELECT status FROM task_step_runs WHERE run_id=?", cancellable.data.id).status, "cancelled");

		const completedTicket = await app("superagent_submit", { conversationId, cwd: workspace, profileId: "coding", text: "Create completed-report.md in the isolated branch." });
		assert.equal(completedTicket.ok, true, completedTicket.error);
		const completedTicketId = completedTicket.data.ticket.id;
		await waitFor(() => heldResponses.has(11));
		const completedStep = query(`SELECT s.id,s.run_id AS runId FROM task_step_runs s JOIN task_runs r ON r.id=s.run_id WHERE r.task_id=?`, `ticket-${completedTicketId}`);
		await stopDaemon("SIGKILL");
		await rm(socketPath, { force: true });
		await startDaemon();
		const acceptedCompletion = await app("resolve_task_step_review", { stepRunId: completedStep.id, resolution: "completed", note: "The requested report has been inspected and is complete." });
		assert.equal(acceptedCompletion.ok, true, acceptedCompletion.error);
		const finalized = await app("resume_task_run", { runId: completedStep.runId });
		assert.equal(finalized.ok, true, finalized.error);
		await waitFor(() => query("SELECT status FROM task_runs WHERE id=?", finalized.data.id).status === "succeeded");
		assert.equal(providerCalls, 11, "user-verified completed steps finalize without another Pi turn");
		const finalizedWorker = JSON.parse(query("SELECT snapshot_json FROM superagent_worker_runs WHERE task_id=?", completedTicketId).snapshot_json);
		assert.ok(finalizedWorker.changedFiles.includes("completed-report.md"));
		assert.equal(spawnSync("git", ["status", "--porcelain"], { cwd: finalizedWorker.worktreePath, encoding: "utf8" }).stdout, "");

		const reviewTicket = await app("superagent_submit", { conversationId, cwd: workspace, profileId: "review", text: "Inspect the fixture without modifying files." });
		assert.equal(reviewTicket.ok, true, reviewTicket.error);
		const reviewTicketId = reviewTicket.data.ticket.id;
		await waitFor(() => heldResponses.has(12));
		const reviewStep = query(`SELECT s.id,s.run_id AS runId FROM task_step_runs s JOIN task_runs r ON r.id=s.run_id WHERE r.task_id=?`, `ticket-${reviewTicketId}`);
		await stopDaemon("SIGKILL");
		const legacyDb = new DatabaseSync(join(dataDir, "aether.db"));
		try {
			const saved = JSON.parse(legacyDb.prepare("SELECT snapshot_json FROM superagent_worker_runs WHERE task_id=?").get(reviewTicketId).snapshot_json);
			for (const field of ["profileId", "maxTotalTokens", "maxTotalToolCalls", "totalToolCalls"]) delete saved[field];
			legacyDb.prepare("UPDATE superagent_worker_runs SET snapshot_json=?,revision=revision+1 WHERE task_id=?").run(JSON.stringify(saved), reviewTicketId);
		} finally { legacyDb.close(); }
		await rm(socketPath, { force: true });
		await startDaemon();
		assert.equal(query("SELECT status FROM task_step_runs WHERE id=?", reviewStep.id).status, "interrupted");
		const resumedReview = await app("run_task", { taskId: `ticket-${reviewTicketId}` });
		assert.equal(resumedReview.ok, true, resumedReview.error);
		assert.equal(resumedReview.data.resumeFromRunId, reviewStep.runId);
		await waitFor(() => query("SELECT status FROM task_runs WHERE id=?", resumedReview.data.id).status === "succeeded");
		assert.equal(providerCalls, 13);
		const restoredReview = JSON.parse(query("SELECT snapshot_json FROM superagent_worker_runs WHERE task_id=?", reviewTicketId).snapshot_json);
		assert.equal(restoredReview.profileId, "review", "legacy checkpoints inherit the original assignment profile");
		assert.ok(restoredReview.maxTotalTokens > 0 && restoredReview.maxTotalToolCalls > 0);
		assert.ok(reviewTools.every((tool) => !["write", "edit", "bash"].includes(tool.function.name)), "read-only Worker recovery preserves the original tool profile");
		assert.equal(query("SELECT COUNT(*) AS count FROM action_authorizations a JOIN execution_mandates m ON m.id=a.mandate_id JOIN task_step_runs s ON s.id=m.session_id WHERE s.run_id=? AND a.capability IN ('workspace.write','shell.execute')", resumedReview.data.id).count, 0);

		const nextRun = await app("run_task", { taskId: `ticket-${ticketId}` });
		assert.equal(nextRun.ok, true, nextRun.error);
		await waitFor(() => heldResponses.has(14));
		const repeatedCancellation = await app("cancel_run", { runId: cancellable.data.id });
		assert.equal(repeatedCancellation.ok, true, repeatedCancellation.error);
		assert.equal(query("SELECT status FROM task_runs WHERE id=?", nextRun.data.id).status, "running", "retrying cancellation of an old run must preserve a later Supervisor run");
		assert.ok(["executing", "diagnosing"].includes(query("SELECT status FROM superagent_worker_runs WHERE task_id=?", ticketId).status));
		const queuedRecovery = await app("run_task", { taskId: `ticket-${completedTicketId}` });
		assert.equal(queuedRecovery.ok, true, queuedRecovery.error);
		assert.equal(query("SELECT status FROM task_runs WHERE id=?", queuedRecovery.data.id).status, "queued", "the occupied human lane leaves the new admission durably queued");
		await stopDaemon("SIGKILL");
		await rm(socketPath, { force: true });
		await startDaemon();
		await waitFor(() => query("SELECT status FROM task_runs WHERE id=?", queuedRecovery.data.id).status === "succeeded");
		assert.ok(query("SELECT epoch FROM task_runs WHERE id=?", queuedRecovery.data.id).epoch > queuedRecovery.data.epoch, "queued recovery adopts the current daemon epoch before claiming its original run");
		assert.equal(providerCalls, 16, "a persisted admission executes once after queue recovery");
		const queuedWorker = JSON.parse(query("SELECT snapshot_json FROM superagent_worker_runs WHERE task_id=?", completedTicketId).snapshot_json);
		assert.equal(await readFile(join(queuedWorker.worktreePath, "queued-report.md"), "utf8"), "persisted before the crash\n");
		assert.equal(spawnSync("git", ["status", "--porcelain"], { cwd: workspace, encoding: "utf8" }).stdout, "");
	} catch (error) {
		throw new Error(`${error instanceof Error ? error.stack : error}\nIsolated daemon logs:\n${stderr}`);
	} finally {
		await stopDaemon("SIGKILL");
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
		await rm(isolated, { recursive: true, force: true });
	}
}, 180_000);
