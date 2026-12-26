import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { connect } from "node:net";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";
import { trackSpawnedDaemon } from "./helpers/isolated-daemon.mjs";

/**
 * End-to-end swarm wiring over the daemon RPC socket.
 *
 * No model is involved: `swarm_add` creates a member conversation and posts the brief, and an
 * unnamed post must not wake anyone. That is the invariant worth pinning — waking costs a turn.
 */

function request(socketPath, payload) {
	return new Promise((resolve, reject) => {
		const socket = connect(socketPath);
		let buffer = "";
		socket.setTimeout(8000, () => socket.destroy(new Error("swarm request timed out")));
		socket.on("connect", () => socket.write(`${JSON.stringify({ id: randomUUID(), ...payload })}\n`));
		socket.on("data", (chunk) => {
			buffer += chunk.toString("utf8");
			const newline = buffer.indexOf("\n");
			if (newline < 0) return;
			socket.destroy();
			try {
				const parsed = JSON.parse(buffer.slice(0, newline));
				if (parsed.ok === false) reject(new Error(String(parsed.error)));
				else resolve(parsed.data ?? parsed);
			} catch (error) {
				reject(error);
			}
		});
		socket.on("error", reject);
		socket.on("close", () => reject(new Error("daemon connection closed")));
	});
}

async function waitFor(check, label) {
	const deadline = Date.now() + 60_000;
	while (Date.now() < deadline) {
		try {
			const value = await check();
			if (value) return value;
		} catch {
			// keep polling until the daemon listens
		}
		await new Promise((resolve) => setTimeout(resolve, 40));
	}
	throw new Error(`timed out waiting for ${label}`);
}

test("swarm RPC creates a member, keeps its brief public, and does not wake it by an unnamed post", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-swarm-rpc-"));
	const dataDir = join(isolated, "data");
	const workspace = join(isolated, "workspace");
	const socketPath = join(isolated, "node.sock");
	await mkdir(dataDir, { recursive: true });
	await mkdir(workspace, { recursive: true });
	let stderr = "";
	let daemon;
	try {
		daemon = trackSpawnedDaemon(spawn(process.execPath, [join(process.cwd(), "dist", "index.js")], {
			cwd: process.cwd(),
			env: { ...process.env, HOME: isolated, AETHER_DIR: dataDir, AETHER_SOCKET_PATH: socketPath },
			stdio: ["ignore", "ignore", "pipe"],
		}))
		daemon.stderr.on("data", (chunk) => { stderr = `${stderr}${chunk.toString("utf8")}`.slice(-4000); });

		await waitFor(async () => {
			if (daemon.exitCode !== null) throw new Error(`daemon exited: ${stderr}`);
			return (await request(socketPath, { type: "health" })).ok;
		}, "daemon health");

		const session = await request(socketPath, { type: "create_session", cwd: workspace, mode: "code" });
		const sessionId = session.sessionId;
		assert.ok(sessionId, "session id");

		// Reading the pane must not create a swarm.
		const empty = await request(socketPath, { type: "app", op: { name: "swarm_status", sessionId  } });
		assert.equal(empty.self, "coordinator");
		assert.deepEqual(empty.members, []);

		const added = await request(socketPath, { type: "app", op: { name: "swarm_add", sessionId, member: "parser", brief: "You own src/parser.ts. Post the test output.", model: "missing-fixture-model" } });
		assert.equal(added.name, "parser");
		assert.equal(added.briefSeq, 1);
		assert.ok(added.conversationId && added.conversationId !== sessionId, "member runs in its own conversation");

		// The brief is public: it is on the board, addressed to the worker.
		const board = await request(socketPath, { type: "app", op: { name: "swarm_read", sessionId, since: 0  } });
		assert.equal(board.posts.length, 1);
		assert.equal(board.posts[0].text.startsWith("@parser "), true);
		assert.equal(board.posts[0].kind, "brief");
		// The initial brief starts a worker turn. With no provider configured in this
		// isolated fixture, wait for that turn to fail and the member to park before
		// checking that an unrelated post does not wake it. Worker startup is async.
		await waitFor(async () => {
			const status = await request(socketPath, { type: "app", op: { name: "swarm_status", sessionId } });
			const parser = status.members.find((member) => member.name === "parser");
			return parser?.phase === "waiting" && parser.failures >= 3;
		}, "initial brief worker to park");

		// An unnamed post is readable but is not a doorbell: the worker stays parked.
		await request(socketPath, { type: "app", op: { name: "swarm_post", sessionId, text: "the API moved to src/api.ts:40"  } });
		await new Promise((resolve) => setTimeout(resolve, 80));
		const status = await request(socketPath, { type: "app", op: { name: "swarm_status", sessionId  } });
		const parser = status.members.find((member) => member.name === "parser");
		assert.equal(parser.phase, "waiting");
		assert.equal(parser.lastReadSeq, 0);
		assert.equal(parser.unread, 2);
		const activity = await request(socketPath, { type: "app", op: { name: "swarm_activity", sessionId } });
		assert.equal(activity.members.parser.phase, "waiting");
		assert.equal(activity.members.parser.wakePending, false);


		// Durable state is on disk, in the documented layout.
		const meta = JSON.parse(await readFile(join(dataDir, "swarm", sessionId, "swarm.json"), "utf8"));
		assert.equal(meta.backend, "local");
		assert.equal(meta.coordinatorConversationId, sessionId);
		const lines = (await readFile(join(dataDir, "swarm", sessionId, "board.jsonl"), "utf8")).trim().split("\n");
		assert.deepEqual(lines.map((line) => JSON.parse(line).seq), [1, 2]);

		// `/swarm <需求>` 是一次协调者回合：daemon 不直接发帖，由模型决定拆几个 agent。
		// 这里没有 provider，回合会失败，但标题应当已经落地。
		await request(socketPath, { type: "rpc", sessionId, command: { type: "prompt", message: "/swarm 修一下 lexer 测试" } });
		await new Promise((resolve) => setTimeout(resolve, 300));
		const named = JSON.parse(await readFile(join(dataDir, "swarm", sessionId, "swarm.json"), "utf8"));
		assert.equal(named.title, "修一下 lexer 测试");
		const afterRequirement = await request(socketPath, { type: "app", op: { name: "swarm_read", sessionId, since: 0  } });
		assert.equal(afterRequirement.posts.length, 2);

		// A killed member is terminal.
		await request(socketPath, { type: "app", op: { name: "swarm_kill", sessionId, member: "parser"  } });
		const afterKill = await request(socketPath, { type: "app", op: { name: "swarm_status", sessionId  } });
		assert.equal(afterKill.members.find((member) => member.name === "parser").phase, "killed");
	} catch (error) {
		throw new Error(`${error.message}\n${stderr}`, { cause: error });
	} finally {
		if (daemon && daemon.exitCode === null) {
			const exited = once(daemon, "exit");
			daemon.kill("SIGTERM");
			await exited;
		}
		await rm(isolated, { recursive: true, force: true });
	}
}, 45_000);
