import assert from "node:assert/strict";
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

/**
 * The desktop polls `get_conversation` every few seconds (250ms while it waits for the event stream
 * to attach). Re-reading and re-parsing the whole journal on every poll made the UI burn CPU
 * proportional to history. The cache is validated by (size, mtime) and appends only parse the new
 * bytes, so these tests pin the three ways a journal changes: appends, a torn final line, and a
 * rewrite/truncation.
 */
test("conversation polling sees appends without reparsing, and survives a torn final line", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-journal-cache-"));
	process.env.AETHER_DIR = join(isolated, "data");
	try {
		const [{ initializeNodeDatabase }, journal, paths] = await Promise.all([
			import("../dist/database.js"), import("../dist/journal.js"), import("../dist/paths.js"),
		]);
		await initializeNodeDatabase();
		const sessionId = "cache-test-session";
		const path = join(paths.dataDir, "sessions", `${sessionId}.jsonl`);
		const user = (text) => ({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });

		await journal.appendAgentMessage(sessionId, user("first"));
		const first = await journal.getConversation(sessionId);
		assert.equal(first.messages.length, 1);
		const firstId = first.lastEntryId;

		// Appending one message must extend the cached parse, not restart it.
		await journal.appendAgentMessage(sessionId, user("second"));
		const second = await journal.getConversation(sessionId);
		assert.equal(second.messages.length, 2, "the appended message is visible");
		assert.equal(second.messages[1].content[0].text, "second");
		assert.equal(first.lastEntryId, firstId, "the earlier cursor is still meaningful");

		// An incremental read from the old cursor returns only the new entry.
		const incremental = await journal.getConversation(sessionId, firstId);
		assert.equal(incremental.incremental, true);
		assert.equal(incremental.messages.length, 1);

		// A torn final line (no trailing newline) must not hide the message once it is completed.
		const tornEntry = JSON.stringify({
			type: "message", id: "torn", parentId: null, timestamp: new Date().toISOString(),
			message: { role: "user", content: [{ type: "text", text: "torn-line" }], timestamp: 1 },
		});
		await appendFile(path, tornEntry.slice(0, 40), "utf8");
		const torn = await journal.getConversation(sessionId);
		assert.equal(torn.messages.length, 2, "a half-written line is not surfaced as a message");
		await appendFile(path, `${tornEntry.slice(40)}\n`, "utf8");
		const completed = await journal.getConversation(sessionId);
		assert.equal(completed.messages.length, 3, "the completed line is parsed on the next poll");
		assert.equal(completed.messages[2].entryId, "torn");
		assert.equal(completed.messages[2].content[0].text, "torn-line");

		// A rewrite that shrinks the file must invalidate the cache instead of serving stale entries.
		await writeFile(path, "", "utf8");
		await journal.appendAgentMessage(sessionId, user("after truncation"));
		const truncated = await journal.getConversation(sessionId);
		assert.equal(truncated.messages.length, 1, "a rewritten journal replaces the cached entries");
		assert.equal(truncated.messages[0].content[0].text, "after truncation");
		const history = await journal.readAgentHistory(sessionId);
		assert.deepEqual(history.map((message) => message.role), ["user"]);
		assert.equal(history[0].content[0].text, "after truncation");

		// Every line torn (e.g. a crash mid-append) must read as an empty journal, not crash the turn.
		const brokenSession = "broken-journal-session";
		await writeFile(join(paths.dataDir, "sessions", `${brokenSession}.jsonl`), '{"type":"message","id":"half\nnot json at all\n', "utf8");
		assert.deepEqual(await journal.readAgentHistory(brokenSession), []);
	} finally {
		delete process.env.AETHER_DIR;
		await rm(isolated, { recursive: true, force: true });
	}
});
