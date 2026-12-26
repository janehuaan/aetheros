import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

test("the turn audit stays silent until it is asked for, then records one line per turn", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-turn-audit-"));
	process.env.AETHER_DIR = join(isolated, "data");
	delete process.env.AETHER_TURN_AUDIT;
	try {
		const { turnAuditEnabled, writeTurnAudit } = await import("../dist/agent/turn-audit.js");
		assert.equal(turnAuditEnabled(), false, "an audit writes request-shaped timing data, so it is opt-in");
		writeTurnAudit({ kind: "turn", sessionId: "ignored" });
		await new Promise((resolve) => setTimeout(resolve, 50));

		const { mkdir, writeFile } = await import("node:fs/promises");
		await mkdir(join(process.env.AETHER_DIR, "traces"), { recursive: true });
		await writeFile(join(process.env.AETHER_DIR, "traces", "TURN_AUDIT"), "", "utf8");
		assert.equal(turnAuditEnabled(), true);

		writeTurnAudit({ kind: "turn", sessionId: "s1", setupMs: 1200, calls: [{ ttftMs: 700, totalMs: 2100 }] });
		await new Promise((resolve) => setTimeout(resolve, 100));
		const contents = await readFile(join(process.env.AETHER_DIR, "traces", "turn-audit.jsonl"), "utf8");
		const lines = contents.trim().split("\n").filter(Boolean);
		assert.equal(lines.length, 1, "the disabled write above must not have produced a line");
		const entry = JSON.parse(lines[0]);
		assert.equal(entry.kind, "turn");
		assert.equal(entry.sessionId, "s1");
		assert.equal(entry.setupMs, 1200);
		assert.ok(typeof entry.at === "string" && !Number.isNaN(Date.parse(entry.at)));
	} finally {
		delete process.env.AETHER_DIR;
		delete process.env.AETHER_TURN_AUDIT;
		await rm(isolated, { recursive: true, force: true });
	}
});

test("the call timer reports time-to-first-byte apart from the provider's total", async () => {
	const { createTurnCallTimer } = await import("../dist/agent/turn-audit.js");
	const timer = createTurnCallTimer();
	assert.equal(timer.firstCallAt(), undefined, "a turn that never reached the provider has no first call");
	assert.deepEqual(timer.calls(), []);

	timer.observe({ type: "turn_start" });
	assert.ok(typeof timer.firstCallAt() === "number");
	timer.observe({ type: "message_update" });
	timer.observe({
		type: "message_end",
		message: { role: "assistant", durationMs: 900, stopReason: "toolUse", usage: { input: 120, cacheRead: 48_000, output: 90 } },
	});
	const [call] = timer.calls();
	assert.equal(call.totalMs, 900);
	assert.equal(call.input, 120);
	assert.equal(call.cacheRead, 48_000);
	assert.equal(call.reasoning, undefined, "absent usage fields are not invented");
	assert.ok(call.ttftMs !== null && call.ttftMs >= 0 && call.ttftMs <= 900);

	// User-role messages and stray events must not create calls.
	timer.observe({ type: "message_end", message: { role: "user" } });
	timer.observe({ type: "auto_retry_start" });
	assert.equal(timer.calls().length, 1);
	assert.equal(timer.flags().retries, 1);
});

test("the call timer blames the daemon for the gap between two provider calls", async () => {
	const { createTurnCallTimer } = await import("../dist/agent/turn-audit.js");
	const timer = createTurnCallTimer();
	// Timestamps are passed in so the assertion is about arithmetic, not about how fast CI is.
	timer.observe({ type: "turn_start" }, 1_000);
	timer.observe({ type: "message_update" }, 1_600);
	timer.observe({ type: "message_end", message: { role: "assistant", durationMs: 1_000, stopReason: "toolUse" } }, 2_000);
	// Provider finished at 2_000; the next request only leaves at 2_700, so 700ms is ours.
	timer.observe({ type: "turn_start" }, 2_700);
	timer.observe({ type: "message_end", message: { role: "assistant", durationMs: 500, stopReason: "stop" } }, 3_200);

	const [first, second] = timer.calls();
	assert.equal(first.preCallMs, undefined, "the first call has no predecessor to blame");
	assert.equal(first.ttftMs, 600, "time to first byte is separated from the provider total");
	assert.equal(second.preCallMs, 700, "the gap after the previous answer is daemon work, not provider time");
	assert.equal(second.totalMs, 500);
});

test("server-side time that starts during a call is not counted against the daemon", async () => {
	const { createTurnCallTimer } = await import("../dist/agent/turn-audit.js");
	const timer = createTurnCallTimer();
	timer.observe({ type: "turn_start" }, 0);
	// The provider says the call took 6s, but our own clock only saw 4s of it.
	timer.observe({ type: "message_end", message: { role: "assistant", durationMs: 6_000, stopReason: "toolUse" } }, 4_000);
	timer.observe({ type: "turn_start" }, 4_000);
	timer.observe({ type: "message_end", message: { role: "assistant", durationMs: 100, stopReason: "stop" } }, 4_100);
	const second = timer.calls()[1];
	assert.equal(second.preCallMs, undefined, "overlapping estimates must not produce a negative daemon gap");
});
