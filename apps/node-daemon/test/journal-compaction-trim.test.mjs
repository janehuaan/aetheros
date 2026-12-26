import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

// Reads and writes resolve against AETHER_DIR at call time, so the sandbox must exist first.
const root = mkdtempSync(join(tmpdir(), "aether-compaction-trim-"));
process.env.AETHER_DIR = join(root, "data");
mkdirSync(join(root, "data", "sessions"), { recursive: true });

const { appendCompaction, appendCompactionTrim, readAgentHistory } = await import("../dist/journal.js");
const { historyChars } = await import("../dist/agent/auto-compact.js");

const sessionId = "trim-session";
const journalPath = join(root, "data", "sessions", `${sessionId}.jsonl`);

/** 40 plain user turns of ~300 chars: large enough that a 3k budget must cut, and free of tool
 * exchanges so `dropUnidentifiableToolExchanges` cannot skew the sizes. */
function seedJournal() {
	const lines = [];
	let parentId = null;
	for (let index = 0; index < 40; index += 1) {
		const id = `m${index}`;
		const message = { role: "user", content: [{ type: "text", text: `turn ${index} `.padEnd(300, "x") }], timestamp: Date.now() };
		lines.push(JSON.stringify({ type: "message", id, parentId, timestamp: new Date().toISOString(), message }));
		parentId = id;
	}
	writeFileSync(journalPath, `${lines.join("\n")}\n`, { encoding: "utf8" });
}

describe("compaction trim persistence", () => {
	it("re-applies a persisted trim budget on the next read", async () => {
		seedJournal();
		const before = await readAgentHistory(sessionId);
		expect(historyChars(before)).toBeGreaterThan(10_000);

		await appendCompactionTrim(sessionId, 3_000);

		// The turn that wrote the trim saw the trimmed array; the next turn must see it too, or it
		// re-compacts forever against a budget the journal never honoured.
		const after = await readAgentHistory(sessionId);
		expect(historyChars(after)).toBeLessThanOrEqual(3_000);
		expect(after.length).toBeLessThan(before.length);
	});

	it("drops the trim once a newer compaction supersedes it", async () => {
		await appendCompaction(sessionId, "summary of the earlier turns", 0);
		const reopened = await readAgentHistory(sessionId);
		expect(historyChars(reopened)).toBeGreaterThan(3_000);
	});
});
