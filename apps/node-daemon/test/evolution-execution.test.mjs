import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

const isolatedData = await mkdtemp(join(tmpdir(), "aether-evolution-exec-test-"));
process.env.AETHER_DIR = join(isolatedData, "data");
const { initializeNodeDatabase } = await import("../dist/database.js");
initializeNodeDatabase();
const { assertNoForbiddenFiles, resolveEvolutionRepoRoot, executeEvolutionProposal } = await import("../dist/evolution-execution.js");

test("forbidden-path guard rejects the safety surface and accepts normal targets", () => {
	assert.throws(() => assertNoForbiddenFiles(["apps/node-daemon/src/safety-ops.ts"]), /forbidden path/);
	assert.throws(() => assertNoForbiddenFiles(["./apps/node-daemon/src/paths.ts"]), /forbidden path/);
	assert.throws(() => assertNoForbiddenFiles(["AGENTS.md"]), /forbidden path/);
	assert.throws(() => assertNoForbiddenFiles(["docs/self-evolution-adr.md"]), /forbidden path/);
	assert.doesNotThrow(() => assertNoForbiddenFiles(["apps/node-daemon/src/agent/turn-audit.ts", "apps/node-daemon/test/evolution-ops.test.mjs"]));
	assert.throws(() => assertNoForbiddenFiles("not-an-array"), /must be an array/);
});

test("repo root resolves from env first, then evolution.json, else a clear error", async () => {
	process.env.AETHER_EVOLUTION_REPO = "/Users/huaan/aetheros";
	assert.equal(resolveEvolutionRepoRoot(), "/Users/huaan/aetheros");
	delete process.env.AETHER_EVOLUTION_REPO;
	await assert.rejects(async () => resolveEvolutionRepoRoot(), /not configured/);
	const agentDir = join(isolatedData, "data", "agent");
	await mkdir(agentDir, { recursive: true });
	await writeFile(join(agentDir, "evolution.json"), JSON.stringify({ repoRoot: "/tmp/repo-x" }));
	assert.equal(resolveEvolutionRepoRoot(), "/tmp/repo-x");
	await writeFile(join(agentDir, "evolution.json"), "{}");
	await assert.rejects(async () => resolveEvolutionRepoRoot(), /non-empty repoRoot/);
	await rm(join(agentDir, "evolution.json"));
});

test("executing a non-evolution card is rejected without touching Auto-Pilot", async () => {
	const { upsertProactiveActionCard } = await import("../dist/storage.js");
	upsertProactiveActionCard({
		id: "card-goal-x",
		title: "普通卡片",
		summary: "resume_goal",
		actionType: "resume_goal",
		payload: { goalId: "x" },
	});
	await assert.rejects(() => executeEvolutionProposal("card-goal-x"), /not an evolution proposal/);
});

test("executing a proposal that touches forbidden files fails fast, before any dispatch", async () => {
	const { upsertProactiveActionCard, getActionCard } = await import("../dist/storage.js");
	upsertProactiveActionCard({
		id: "card-evo-evil",
		title: "坏提案",
		summary: "试图改安全阀",
		actionType: "evolution_proposal",
		payload: { kind: "evolution_proposal", proposal: { id: "x", source: "telemetry", rule: "evil", evidence: [], hypothesis: "h", expectedEffect: "e", suggestedFiles: ["apps/node-daemon/src/policy-engine.ts"], verification: "v", riskClass: "code_change" } },
	});
	await assert.rejects(() => executeEvolutionProposal("card-evo-evil"), /forbidden path/);
	const card = getActionCard("card-evo-evil");
	assert.ok(card);
});
