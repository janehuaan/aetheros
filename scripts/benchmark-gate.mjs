#!/usr/bin/env node
/**
 * Held-out gate for benchmark pack runs.
 *
 * Accepts a change only when the candidate report covers every task the
 * baseline covered, has no per-task regressions (pass -> fail), and improves
 * the pass rate by at least --min-gain. Incomplete runs (e.g. a token budget
 * ran out) never pass: unmeasured is not the same as unchanged.
 *
 * Usage:
 *   node scripts/benchmark-gate.mjs <baseline.json> <candidate.json> [--min-gain 0.01]
 * Exit code: 0 accepted, 1 rejected, 2 usage error.
 */
import { readFile } from "node:fs/promises";

const args = process.argv.slice(2);
const files = args.filter((arg) => !arg.startsWith("--") && !arg.startsWith("0."));
const gainIndex = args.indexOf("--min-gain");
const minGain = gainIndex >= 0 ? Number(args[gainIndex + 1] ?? "0.01") : 0.01;
if (files.length < 2) {
	console.error("usage: node scripts/benchmark-gate.mjs <baseline.json> <candidate.json> [--min-gain 0.01]");
	process.exit(2);
}

const [baseline, candidate] = await Promise.all(files.slice(0, 2).map(async (file) => JSON.parse(await readFile(file, "utf8"))));
const reasons = [];

if (baseline.pack_id !== candidate.pack_id) reasons.push(`different packs: ${baseline.pack_id} vs ${candidate.pack_id}`);

const baselineTasks = new Map((baseline.tasks ?? []).map((task) => [task.id, task]));
const candidateTasks = new Map((candidate.tasks ?? []).map((task) => [task.id, task]));

const unmeasured = [];
const regressions = [];
const improvements = [];
for (const [id, base] of baselineTasks) {
	const next = candidateTasks.get(id);
	if (!next || next.error) { unmeasured.push(id); continue; }
	if (base.error) continue;                       // baseline couldn't measure it either
	if (base.passed && !next.passed) regressions.push(id);
	if (!base.passed && next.passed) improvements.push(id);
}
if (unmeasured.length) reasons.push(`candidate did not measure: ${unmeasured.join(", ")}`);
if (regressions.length) reasons.push(`regressions: ${regressions.join(", ")}`);

// Compare only on tasks both runs measured: an unmeasured task is not evidence.
const shared = [...baselineTasks.keys()].filter((id) => {
	const base = baselineTasks.get(id); const next = candidateTasks.get(id);
	return base && next && !base.error && !next.error;
});
const rate = (tasksMap) => shared.length ? shared.filter((id) => tasksMap.get(id).passed).length / shared.length : 0;
const baseRate = rate(baselineTasks);
const nextRate = rate(candidateTasks);
if (baselineTasks.size === 0) reasons.push("baseline has no tasks");
if (shared.length === 0) reasons.push("no task measured by both runs");
else if (nextRate < baseRate + minGain) reasons.push(`gain ${(nextRate - baseRate).toFixed(3)} < required ${minGain} on ${shared.length} shared task(s)`);

const accepted = reasons.length === 0;
console.log(JSON.stringify({
	accepted,
	pack_id: baseline.pack_id,
	baseline: { label: baseline.label, pass_rate: baseRate, passed: baseline.summary?.passed, total: baseline.summary?.total },
	candidate: { label: candidate.label, pass_rate: nextRate, passed: candidate.summary?.passed, total: candidate.summary?.total },
	improvements, regressions, unmeasured,
	reasons,
}, null, 2));
process.exit(accepted ? 0 : 1);
