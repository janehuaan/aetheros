import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

// paths.ts resolves dataDir at module-import time, so the isolated AETHER_DIR must be in place
// before the (single) import of the built module. One shared tmp data dir for the whole file.
const isolatedData = await mkdtemp(join(tmpdir(), "aether-evolution-test-"));
process.env.AETHER_DIR = join(isolatedData, "data");
const evolutionModule = await import("../dist/evolution-ops.js");
const { appendEvolutionTurnSample, readRecentEvolutionSamples, scanEvolutionAnomalies } = evolutionModule;

const metricsPath = () => join(isolatedData, "data", "traces", "turn-metrics.jsonl");

function sample(overrides = {}) {
	return {
		at: "2026-12-06T16:03:14.615Z",
		sessionId: "s1",
		worker: true,
		outcome: "completed",
		setupMs: 20,
		totalMs: 30_000,
		toolCalls: 2,
		modelMs: 10_000,
		preCallMs: null,
		...overrides,
	};
}

test("evolution sampler writes compact jsonl and exposes it back through the reader", async () => {
	appendEvolutionTurnSample(sample({ totalMs: 1_000 }));
	const raw = await readFile(metricsPath(), "utf8");
	assert.match(raw, /"totalMs":1000/);
	assert.equal(readRecentEvolutionSamples().length, 1);
	const dirMode = (await stat(join(isolatedData, "data", "traces"))).mode & 0o777;
	assert.equal(dirMode, 0o700);
});

test("scan stays silent on healthy traffic, thin windows, and cancelled turns", () => {
	assert.deepEqual(scanEvolutionAnomalies([]), []);
	assert.deepEqual(scanEvolutionAnomalies([sample({ totalMs: 400_000, modelMs: 300_000 })]), [], "a single slow turn must not raise a proposal");
	const healthy = Array.from({ length: 6 }, () => sample({}));
	assert.deepEqual(scanEvolutionAnomalies(healthy), []);
	const cancelled = Array.from({ length: 6 }, () => sample({ outcome: "cancelled", totalMs: 500_000, modelMs: 400_000, setupMs: 20_000 }));
	assert.deepEqual(scanEvolutionAnomalies(cancelled), []);
});

test("provider stall, turn overhead, and setup regression each raise exactly one per-day card", () => {
	const now = new Date("2026-12-06T16:00:00Z");
	const stalledProvider = Array.from({ length: 5 }, (_, i) => sample({
		at: `2026-12-06T1${i}:00:00.000Z`,
		totalMs: 200_000,
		modelMs: 150_000,
		toolCalls: 0,
	}));
	const providerProposals = scanEvolutionAnomalies(stalledProvider, now);
	assert.equal(providerProposals.filter((p) => p.rule === "provider_stall").length, 1);
	assert.equal(providerProposals[0].id, "card-evo-provider-stall-2026-12-06");
	assert.equal(providerProposals[0].riskClass, "observation");
	assert.ok(providerProposals[0].evidence.length > 0);
	// Next day must raise a fresh card, not be suppressed by the old id.
	assert.equal(scanEvolutionAnomalies(stalledProvider, new Date("2026-12-07T16:00:00Z"))[0].id, "card-evo-provider-stall-2026-12-07");

	const heavyTools = Array.from({ length: 5 }, (_, i) => sample({
		at: `2026-12-06T1${i}:00:00.000Z`,
		totalMs: 300_000,
		modelMs: 30_000,
		toolCalls: 12,
	}));
	const overheadProposals = scanEvolutionAnomalies(heavyTools, now);
	assert.equal(overheadProposals.filter((p) => p.rule === "turn_overhead").length, 1);
	assert.equal(overheadProposals[0].riskClass, "narrow_lane");

	const slowSetup = Array.from({ length: 6 }, (_, i) => sample({
		at: `2026-12-06T1${i}:00:00.000Z`,
		totalMs: 40_000,
		modelMs: 20_000,
		setupMs: 12_000,
	}));
	const setupProposals = scanEvolutionAnomalies(slowSetup, now);
	assert.equal(setupProposals.filter((p) => p.rule === "setup_regression").length, 1);
});

test("malformed metric lines are skipped, not fatal", async () => {
	appendEvolutionTurnSample(sample({ totalMs: 2_000 }));
	await writeFile(metricsPath(), "not-json\n{\"totalMs\":\"oops\"}\n", "utf8");
	appendEvolutionTurnSample(sample({ totalMs: 3_000 }));
	const samples = readRecentEvolutionSamples();
	assert.equal(samples.length, 1);
	assert.equal(samples[0].totalMs, 3_000);
});

test("each rule pre-registers its acceptance metric with the baseline captured at raise time", () => {
	const stalledProvider = Array.from({ length: 5 }, () => sample({ totalMs: 200_000, modelMs: 150_000, toolCalls: 0 }));
	const proposals = scanEvolutionAnomalies(stalledProvider, new Date("2026-12-06T16:00:00Z"));
	const metric = proposals[0].metric;
	assert.equal(metric.key, "model_median");
	assert.equal(metric.baselineMs, 150_000);
	assert.equal(metric.windowMs, 6 * 60 * 60 * 1000);
});

test("sampleMetricValue needs a populated window and medians the right field", () => {
	const { sampleMetricValue } = evolutionModule;
	const now = Date.parse("2026-12-06T16:00:00.000Z");
	const fresh = Array.from({ length: 6 }, (_, i) => sample({
		at: new Date(now - i * 60_000).toISOString(),
		totalMs: 100_000, modelMs: 40_000 + i * 1_000, setupMs: 500 + i * 100,
	}));
	assert.deepEqual(sampleMetricValue([], "model_median", 3_600_000, now), null);
	const model = sampleMetricValue(fresh, "model_median", 3_600_000, now);
	assert.equal(model.valueMs, 43_000); // median() picks the upper middle of an even-length window
	const setup = sampleMetricValue(fresh, "setup_median", 3_600_000, now);
	assert.equal(setup.valueMs, 800);
	// Samples outside the window do not count.
	const stale = fresh.map((s) => ({ ...s, at: new Date(now - 10 * 3_600_000).toISOString() }));
	assert.deepEqual(sampleMetricValue(stale, "model_median", 3_600_000, now), null);
});

test("regression evaluation only fires for merged dispatches, degraded metrics, and enough samples", () => {
	const { evaluateEvolutionRegressions, readEvolutionDispatches, recordEvolutionDispatch } = evolutionModule;
	const now = new Date("2026-12-06T16:00:00.000Z");
	const dispatch = { taskId: "9c47a54a-1111-4222-8333-444455556666", cardId: "card-evo-provider-stall-2026-12-05", rule: "provider_stall", metricKey: "model_median", baselineMs: 60_000, dispatchedAt: "2026-12-05T10:00:00.000Z" };
	const freshSlow = Array.from({ length: 6 }, (_, i) => sample({ at: new Date(now.getTime() - i * 60_000).toISOString(), totalMs: 200_000, modelMs: 120_000 }));
	const merged = [dispatch.taskId];

	// Not merged yet -> silent.
	assert.deepEqual(evaluateEvolutionRegressions(freshSlow, [dispatch], [], now), []);
	// Merged but metric improved -> silent.
	const healthy = freshSlow.map((s) => ({ ...s, modelMs: 20_000 }));
	assert.deepEqual(evaluateEvolutionRegressions(healthy, [dispatch], merged, now), []);
	// Unknown rule -> skipped.
	assert.deepEqual(evaluateEvolutionRegressions(freshSlow, [{ ...dispatch, rule: "nope" }], merged, now), []);
	// Merged + degraded -> exactly one regression card with actionable evidence.
	const regressions = evaluateEvolutionRegressions(freshSlow, [dispatch], merged, now);
	assert.equal(regressions.length, 1);
	assert.match(regressions[0].id, /^card-evo-regression-9c47a54a-2026-12-06$/);
	assert.ok(regressions[0].summary.includes("aether-autopilot/9c47a54a"));
	assert.ok(regressions[0].summary.includes("kernel:rollback"));

	// State persistence round-trips and dedupes by taskId.
	recordEvolutionDispatch(dispatch);
	recordEvolutionDispatch({ ...dispatch, baselineMs: 61_000 });
	const stored = readEvolutionDispatches();
	assert.equal(stored.length, 1);
	assert.equal(stored[0].baselineMs, 61_000);
});
