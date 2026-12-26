import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

test("a tool result is bounded by head and tail before it enters history", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-tool-budget-"));
	process.env.AETHER_DIR = join(isolated, "data");
	try {
		const { boundToolResultText, MAX_TOOL_RESULT_CHARS } = await import("../dist/jev-runtime.js");
		const head = "HEAD".repeat(25);
		const tail = "TAIL".repeat(25);
		const oversized = `${head}${"x".repeat(200_000)}${tail}`;
		const bounded = boundToolResultText(oversized);
		assert.ok(bounded.length <= MAX_TOOL_RESULT_CHARS + 300, "the bound is the budget plus its marker");
		assert.ok(bounded.startsWith(head), "the command echo survives");
		assert.ok(bounded.endsWith(tail), "the final error survives");
		assert.match(bounded, /characters omitted from this tool result/);
		assert.equal(boundToolResultText("short output"), "short output", "short results are untouched");
	} finally {
		delete process.env.AETHER_DIR;
		await rm(isolated, { recursive: true, force: true });
	}
});
