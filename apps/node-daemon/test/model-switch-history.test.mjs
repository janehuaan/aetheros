import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

/**
 * Switching models must not cost the conversation.
 *
 * `model_change` is an observation about the session, not a step in the conversation. When it was
 * appended with no parent it became a new root, so the next message attached to it and the earlier
 * transcript fell off the active branch: the agent quietly continued with an empty history, and the
 * compaction budget then fell back to a 150k-character default because the model reference no longer
 * resolved. These tests pin both halves of that failure.
 */

/**
 * `paths.ts` resolves `AETHER_DIR` once, at module load, so every test in this file has to share
 * one data directory. Cases therefore clear the session and model files between runs instead of
 * building a new sandbox, where a cached `dataDir` would point at a deleted directory.
 */
const root = await mkdtemp(join(tmpdir(), "aether-model-switch-"));
const dataDir = join(root, "data");
process.env.AETHER_DIR = dataDir;
await mkdir(join(dataDir, "agent"), { recursive: true });
await mkdir(join(dataDir, "sessions"), { recursive: true });

async function resetData() {
	const { readdir, rm } = await import("node:fs/promises");
	for (const name of await readdir(join(dataDir, "sessions"))) {
		await rm(join(dataDir, "sessions", name), { force: true });
	}
	await rm(join(dataDir, "agent", "models.json"), { force: true });
	await mkdir(join(dataDir, "sessions"), { recursive: true });
	await mkdir(join(dataDir, "agent"), { recursive: true });
}

async function sandbox(_prefix, run) {
	await resetData();
	await run({ dataDir });
}

const userMessage = (text) => ({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
const assistantMessage = (text) => ({ role: "assistant", content: [{ type: "text", text }], timestamp: Date.now() });

test("a model change stays on the active branch instead of starting a new one", async () => {
	await sandbox("aether-model-switch-", async () => {
		const journal = await import("../dist/journal.js");
		const config = await import("../dist/conversation-config.js");
		// `models.json` keys providers by id, and a model id may itself contain slashes.
		await writeFile(join(process.env.AETHER_DIR, "agent", "models.json"), JSON.stringify({
			providers: { relay: { name: "Relay", baseUrl: "https://relay.example/v1", apiKey: "k",
				models: [{ id: "team/fast-model", name: "Fast" }] } },
		}));

		const sessionId = "switch-session";
		await journal.appendAgentMessage(sessionId, userMessage("first question"));
		await journal.appendAgentMessage(sessionId, assistantMessage("first answer"));
		const before = await journal.readAgentHistory(sessionId);
		assert.equal(before.length, 2);

		await config.setConversationModel(sessionId, "relay", "team/fast-model");

		const after = await journal.readAgentHistory(sessionId);
		assert.deepEqual(after.map((message) => message.role), ["user", "assistant"],
			"switching a model must not erase the messages that came before it");

		await journal.appendAgentMessage(sessionId, userMessage("follow-up"));
		const resumed = await journal.readAgentHistory(sessionId);
		assert.deepEqual(resumed.map((message) => message.role), ["user", "assistant", "user"],
			"messages after the switch continue the same conversation");

		const raw = await readFile(join(process.env.AETHER_DIR, "sessions", `${sessionId}.jsonl`), "utf8");
		const change = raw.trim().split("\n").map((line) => JSON.parse(line)).find((entry) => entry.type === "model_change");
		assert.ok(change, "the model change is still recorded");
		assert.ok(typeof change.parentId === "string" && change.parentId.length > 0,
			"the observation is attached to the message it was made after");
	});
});

test("an older journal whose model change omits parentId is still repaired", async () => {
	await sandbox("aether-model-switch-omitted-", async () => {
		const journal = await import("../dist/journal.js");
		const sessionId = "omitted-parent-session";
		const line = (entry) => `${JSON.stringify(entry)}\n`;
		// Journals written by the original bug omit `parentId` entirely rather than writing null.
		const content = [
			{ type: "message", id: "b1", parentId: null, timestamp: "2026-01-01T00:00:00.000Z", message: userMessage("kept question") },
			{ type: "message", id: "b2", parentId: "b1", timestamp: "2026-01-01T00:00:01.000Z", message: assistantMessage("kept answer") },
			{ type: "model_change", id: "n1", timestamp: "2026-01-01T00:00:02.000Z", modelId: "team/other", name: "Other", provider: "relay" },
			{ type: "message", id: "b3", parentId: "n1", timestamp: "2026-01-01T00:00:03.000Z", message: userMessage("after switch") },
		].map(line).join("");
		await writeFile(join(process.env.AETHER_DIR, "sessions", `${sessionId}.jsonl`), content, "utf8");

		const history = await journal.readAgentHistory(sessionId);
		assert.deepEqual(history.map((message) => message.role), ["user", "assistant", "user"]);
		assert.match(JSON.stringify(history[0]), /kept question/, "a missing parentId must not hide the earlier transcript");
	});
});

test("a journal already cut by an old model change is read back as one conversation", async () => {
	await sandbox("aether-model-switch-legacy-", async () => {
		const journal = await import("../dist/journal.js");
		const sessionId = "legacy-cut-session";
		const line = (entry) => `${JSON.stringify(entry)}\n`;
		// Exactly the shape the daemon wrote before the fix: a parentless model_change in the middle.
		const content = [
			{ type: "message", id: "a1", parentId: null, timestamp: "2026-01-01T00:00:00.000Z", message: userMessage("early question") },
			{ type: "message", id: "a2", parentId: "a1", timestamp: "2026-01-01T00:00:01.000Z", message: assistantMessage("early answer") },
			{ type: "model_change", id: "m1", timestamp: "2026-01-01T00:00:02.000Z", modelId: "team/other", name: "Other", provider: "relay" },
			{ type: "message", id: "a3", parentId: "m1", timestamp: "2026-01-01T00:00:03.000Z", message: userMessage("later question") },
			{ type: "message", id: "a4", parentId: "a3", timestamp: "2026-01-01T00:00:04.000Z", message: assistantMessage("later answer") },
		].map(line).join("");
		await writeFile(join(process.env.AETHER_DIR, "sessions", `${sessionId}.jsonl`), content, "utf8");

		const history = await journal.readAgentHistory(sessionId);
		assert.deepEqual(history.map((message) => message.role), ["user", "assistant", "user", "assistant"],
			"the whole transcript is restored, not just the part after the switch");
		assert.match(JSON.stringify(history[0]), /early question/);
		assert.match(JSON.stringify(history[3]), /later answer/);
	});
});

test("a quick switch away and back does not duplicate the transcript", async () => {
	await sandbox("aether-model-switch-twice-", async () => {
		const journal = await import("../dist/journal.js");
		const config = await import("../dist/conversation-config.js");
		await writeFile(join(process.env.AETHER_DIR, "agent", "models.json"), JSON.stringify({
			providers: { relay: { name: "Relay", baseUrl: "https://relay.example/v1", apiKey: "k",
				models: [{ id: "team/fast-model", name: "Fast" }, { id: "team/slow-model", name: "Slow" }] } },
		}));
		const sessionId = "double-switch";
		await journal.appendAgentMessage(sessionId, userMessage("hello"));
		await journal.appendAgentMessage(sessionId, assistantMessage("hi"));
		await config.setConversationModel(sessionId, "relay", "team/fast-model");
		await config.setConversationModel(sessionId, "relay", "team/slow-model");
		await journal.appendAgentMessage(sessionId, userMessage("again"));
		const history = await journal.readAgentHistory(sessionId);
		assert.deepEqual(history.map((message) => message.role), ["user", "assistant", "user"],
			"two switches on an intact branch change nothing about the history");
	});
});

test("a model id that contains slashes still resolves to its provider", async () => {
	const { parseModelReference } = await import("../dist/agent/model-config.js");
	const providers = [{
		providerId: "maggie",
		models: [{ id: "mistral/deepseek-v4-1-flash-1017" }, { id: "auto/gpt-5.6-luna" }],
	}];
	assert.deepEqual(
		parseModelReference("maggie/mistral/deepseek-v4-1-flash-1017", providers),
		{ providerId: "maggie", modelId: "mistral/deepseek-v4-1-flash-1017" },
		"the provider owns the prefix; the rest is the upstream model name",
	);
	const missing = [{ providerId: "maggie", models: [{ id: "auto/gpt-5.6-luna" }] }];
	assert.deepEqual(
		parseModelReference("maggie/mistral/deepseek-v4-1-flash-1017", missing),
		{ providerId: "maggie", modelId: "mistral/deepseek-v4-1-flash-1017" },
		"a model absent from the catalogue must still resolve, so compaction keeps the real window",
	);
});
