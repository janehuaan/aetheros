import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

test("tool schema sizes rank prompt cost and the report lands in the daemon log", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-context-budget-"));
	const previous = process.env.AETHER_DIR;
	process.env.AETHER_DIR = join(isolated, "data");
	try {
		const { toolSchemaSizes, reportContextBudget } = await import("../dist/agent/context-budget-report.js");
		const sizes = toolSchemaSizes([
			{ name: "small", description: "x", parameters: {} },
			{ name: "large", description: "y".repeat(200), parameters: { type: "object" } },
		]);
		assert.deepEqual(sizes.map((entry) => entry.name), ["large", "small"]);
		assert.ok(sizes[0].bytes > sizes[1].bytes);

		reportContextBudget({ sessionId: "s1", tools: sizes, systemSections: { skills: 10, runtime: 20 } });
		const log = await readFile(join(isolated, "data", "logs", "daemon.log"), "utf8");
		const line = log.split("\n").find((entry) => entry.includes("[context-budget]"));
		assert.ok(line, "the report is written to the daemon log");
		const payload = JSON.parse(line.slice(line.indexOf("[context-budget]") + "[context-budget] ".length));
		assert.equal(payload.toolCount, 2);
		assert.equal(payload.toolSchemaBytes, sizes[0].bytes + sizes[1].bytes);
		assert.equal(payload.systemSectionBytes, 30);
		assert.equal(payload.systemSections.skills, 10);
	} finally {
		if (previous === undefined) delete process.env.AETHER_DIR; else process.env.AETHER_DIR = previous;
		await rm(isolated, { recursive: true, force: true });
	}
});
