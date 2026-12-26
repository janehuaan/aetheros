import assert from "node:assert/strict";
import { afterEach, beforeEach, test, vi } from "vitest";

let testDataDir;
let previousAetherDir;
let previousDatabasePath;
let previousPersonalBudget;
let previousExecutionBudget;
let previousMaxPiWorkers;

beforeEach(async () => {
	const { mkdtemp } = await import("node:fs/promises");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	previousAetherDir = process.env.AETHER_DIR;
	previousDatabasePath = process.env.AETHER_DB_PATH;
	previousPersonalBudget = process.env.AETHER_TOKEN_BUDGET_PERSONAL;
	previousExecutionBudget = process.env.AETHER_TOKEN_BUDGET_EXECUTION;
	previousMaxPiWorkers = process.env.AETHER_MAX_PI_WORKERS;
	testDataDir = await mkdtemp(join(tmpdir(), "aether-safety-"));
	process.env.AETHER_DIR = testDataDir;
	// Keep this test's 30k/70k accounting scenario independent of the user's
	// configurable production defaults (which intentionally exceed 100k).
	process.env.AETHER_TOKEN_BUDGET_PERSONAL = "30000";
	process.env.AETHER_TOKEN_BUDGET_EXECUTION = "70000";
	// Pin the worker-tree ceiling to the 3 the reservation scenario asserts,
	// so the test does not inherit the production default of 6.
	process.env.AETHER_MAX_PI_WORKERS = "3";
	delete process.env.AETHER_DB_PATH;
	vi.resetModules();
	const database = await import("../dist/database.js");
	await database.initializeNodeDatabase();
	const safety = await import("../dist/safety-ops.js");
	safety.initializePersistedTokenBudget();
});

afterEach(async () => {
	const { rm } = await import("node:fs/promises");
	if (previousAetherDir === undefined) delete process.env.AETHER_DIR;
	else process.env.AETHER_DIR = previousAetherDir;
	if (previousDatabasePath === undefined) delete process.env.AETHER_DB_PATH;
	else process.env.AETHER_DB_PATH = previousDatabasePath;
	if (previousPersonalBudget === undefined) delete process.env.AETHER_TOKEN_BUDGET_PERSONAL;
	else process.env.AETHER_TOKEN_BUDGET_PERSONAL = previousPersonalBudget;
	if (previousExecutionBudget === undefined) delete process.env.AETHER_TOKEN_BUDGET_EXECUTION;
	else process.env.AETHER_TOKEN_BUDGET_EXECUTION = previousExecutionBudget;
	if (previousMaxPiWorkers === undefined) delete process.env.AETHER_MAX_PI_WORKERS;
	else process.env.AETHER_MAX_PI_WORKERS = previousMaxPiWorkers;
	if (testDataDir) await rm(testDataDir, { recursive: true, force: true });
});

test("Pi run budgets enforce the 30/70 split, release unused reservations, and degrade writes at 85%", async () => {
	const safety = await import("../dist/safety-ops.js");
	const initial = safety.getSafetyStatus().budgetReport;
	assert.equal(initial.personal_used, 0);
	assert.equal(initial.execution_used, 0);
	assert.equal(initial.total_limit, 100_000);
	assert.equal(initial.personal_limit, 30_000);
	assert.equal(initial.execution_limit, 70_000);
	assert.equal(safety.getSafetyStatus().constraints.memoryLimitMb, 2048, "reported memory ceiling matches the isolated Pi worker RSS kill limit");

	const personalA = safety.reservePiRunBudget("personal", 10_000);
	const personalB = safety.reservePiRunBudget("personal", 10_000);
	assert.equal(personalA.ok, true);
	assert.equal(personalB.ok, true);
	assert.equal(personalA.reservedTokens, 10_000);
	assert.equal(personalB.reservedTokens, 10_000);
	assert.equal(safety.getSafetyStatus().budgetReport.personal_reserved, 20_000);
	safety.finishPiRunBudget("personal", 5_000, personalA.reservedTokens, personalA.reservationId);
	safety.finishPiRunBudget("personal", 6_000, personalB.reservedTokens, personalB.reservationId);
	const personalRemainder = safety.reservePiRunBudget("personal", 50_000);
	assert.equal(personalRemainder.ok, true);
	assert.equal(personalRemainder.reservedTokens, 19_000);
	safety.finishPiRunBudget("personal", 19_000, personalRemainder.reservedTokens, personalRemainder.reservationId);
	assert.equal(safety.reservePiRunBudget("personal").ok, false, "personal calls cannot exceed the 30k pool");

	const execution = safety.reservePiRunBudget("execution", 80_000);
	assert.equal(execution.ok, true);
	assert.equal(execution.reservedTokens, 70_000);
	safety.finishPiRunBudget("execution", 8_100, execution.reservedTokens, execution.reservationId);
	assert.equal(safety.getSafetyStatus().budgetReport.execution_reserved, 0, "unused reservation is released after the run");
	const executionRemainder = safety.reservePiRunBudget("execution", 60_000);
	assert.equal(executionRemainder.ok, true);
	assert.equal(executionRemainder.reservedTokens, 60_000);
	safety.finishPiRunBudget("execution", 46_900, executionRemainder.reservedTokens, executionRemainder.reservationId);

	const report = safety.getSafetyStatus().budgetReport;
	assert.equal(report.personal_used, 30_000);
	assert.equal(report.personal_reserved, 0);
	assert.equal(report.execution_used, 55_000);
	assert.equal(report.execution_reserved, 0);
	assert.equal(report.total_remaining, 15_000);
	assert.equal(report.is_critical, true);
	assert.equal(safety.getSafetyStatus().autonomousActionAllowed, false);
	assert.equal(safety.reserveGatewayAction(false).ok, false, "critical budgets block writes");
	assert.deepEqual(safety.reserveGatewayAction(true), { ok: true }, "critical budgets retain read-only observation");
	safety.finishGatewayAction("cancelled");
	const lastExecutionTokens = safety.reservePiRunBudget("execution", 20_000);
	assert.equal(lastExecutionTokens.ok, true);
	assert.equal(lastExecutionTokens.reservedTokens, 15_000);
	safety.finishPiRunBudget("execution", 0, lastExecutionTokens.reservedTokens, lastExecutionTokens.reservationId);
	assert.equal(safety.getSafetyStatus().budgetReport.total_remaining, 15_000);
});

test("Pi worker RSS reservations bound aggregate isolated process trees and release idempotently", async () => {
	const safety = await import("../dist/safety-ops.js");
	const first = safety.reservePiWorkerTree();
	const second = safety.reservePiWorkerTree();
	const third = safety.reservePiWorkerTree();
	assert.equal(first.ok, true);
	assert.equal(second.ok, true);
	assert.equal(third.ok, true);
	assert.equal(safety.getSafetyStatus().workerMemoryBudget.reservedRssLimitBytes, 3 * 2048 * 1024 * 1024);
	const rejected = safety.reservePiWorkerTree();
	assert.equal(rejected.ok, false);
	assert.match(rejected.reason, /3 active process trees × 2048 MiB/);

	first.release();
	first.release();
	const replacement = safety.reservePiWorkerTree();
	assert.equal(replacement.ok, true);
	assert.equal(safety.getSafetyStatus().workerMemoryBudget.activeProcessTrees, 3);
	second.release();
	third.release();
	replacement.release();
	assert.equal(safety.getSafetyStatus().workerMemoryBudget.reservedRssLimitBytes, 0);
});

test("interactive turns keep reserved worker slots when background work fills the pool", async () => {
	// Interactive turns run in the worker now, so a six-lane swarm must not turn the user's next
	// message into "memory budget is full". Two slots stay out of the shared pool for replies.
	const safety = await import("../dist/safety-ops.js");
	const background = [safety.reservePiWorkerTree(), safety.reservePiWorkerTree(), safety.reservePiWorkerTree()];
	assert.ok(background.every((reservation) => reservation.ok), "the shared pool accepts three trees");
	const blocked = safety.reservePiWorkerTree();
	assert.equal(blocked.ok, false, "background work cannot borrow the reserved slots");
	assert.match(blocked.reason, /3 active process trees/, "the background ceiling stays at the shared pool size");
	const reply = safety.reservePiWorkerTree("interactive");
	assert.equal(reply.ok, true, "a reply still gets a slot while a swarm fills the pool");
	reply.release();
	for (const reservation of background) reservation.release();
	assert.equal(safety.getSafetyStatus().workerMemoryBudget.activeProcessTrees, 0);
});

test("gateway circuit degrades after three failures, cools down, then requires two successful recovery probes", async () => {
	const safety = await import("../dist/safety-ops.js");
	vi.useFakeTimers();
	vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
	try {
		for (let attempt = 0; attempt < 3; attempt += 1) {
			assert.deepEqual(safety.reserveGatewayAction(true), { ok: true });
			safety.finishGatewayAction(false);
		}
		assert.deepEqual(safety.getSafetyStatus().circuitState, { state: "degraded", consecutive_failures: 3 });
		assert.equal(safety.reserveGatewayAction(true).ok, false);

		vi.advanceTimersByTime(30_000);
		assert.deepEqual(safety.getSafetyStatus().circuitState, { state: "open", opened_at: Date.now(), cooldown_ms: 0 });
		assert.deepEqual(safety.reserveGatewayAction(true), { ok: true });
		assert.deepEqual(safety.getSafetyStatus().circuitState, { state: "recovery", probe_successes: 0, required_successes: 2 });
		assert.equal(safety.reserveGatewayAction(true).ok, false, "recovery probes are serialized");
		safety.finishGatewayAction(true);
		assert.deepEqual(safety.getSafetyStatus().circuitState, { state: "recovery", probe_successes: 1, required_successes: 2 });
		assert.deepEqual(safety.reserveGatewayAction(true), { ok: true });
		safety.finishGatewayAction(true);
		assert.deepEqual(safety.getSafetyStatus().circuitState, { state: "healthy" });
	} finally {
		vi.useRealTimers();
	}
});

test("success from an already-running action cannot bypass the breaker cooldown", async () => {
	vi.resetModules();
	const safety = await import("../dist/safety-ops.js");
	assert.deepEqual(safety.reserveGatewayAction(true), { ok: true });
	assert.deepEqual(safety.reserveGatewayAction(true), { ok: true });
	assert.deepEqual(safety.reserveGatewayAction(true), { ok: true });
	safety.finishGatewayAction(false);
	safety.finishGatewayAction(false);
	assert.deepEqual(safety.reserveGatewayAction(true), { ok: true });
	safety.finishGatewayAction(false);
	assert.equal(safety.getSafetyStatus().circuitState.state, "degraded");
	safety.finishGatewayAction(true);
	assert.equal(safety.getSafetyStatus().circuitState.state, "degraded", "a late success must not skip cooldown and probes");
});

test("a failed recovery probe reopens the circuit for another cooldown", async () => {
	vi.resetModules();
	const safety = await import("../dist/safety-ops.js");
	vi.useFakeTimers();
	vi.setSystemTime(new Date("2026-01-01T01:00:00.000Z"));
	try {
		for (let attempt = 0; attempt < 3; attempt += 1) {
			assert.deepEqual(safety.reserveGatewayAction(true), { ok: true });
			safety.finishGatewayAction(false);
		}
		vi.advanceTimersByTime(30_000);
		assert.equal(safety.getSafetyStatus().circuitState.state, "open");
		assert.deepEqual(safety.reserveGatewayAction(true), { ok: true });
		safety.finishGatewayAction(false);
		assert.equal(safety.getSafetyStatus().circuitState.state, "open");
		vi.advanceTimersByTime(30_000);
		assert.equal(safety.getSafetyStatus().circuitState.state, "open");
		assert.deepEqual(safety.reserveGatewayAction(true), { ok: true });
		assert.equal(safety.getSafetyStatus().circuitState.state, "recovery");
	} finally {
		vi.useRealTimers();
	}
});

test("global kill switch aborts registered turns and rejects new gateway/autonomous work", async () => {
	vi.resetModules();
	const safety = await import("../dist/safety-ops.js");
	let aborted = 0;
	const unregister = safety.registerKillSwitchHandler(() => { aborted += 1; });
	try {
		assert.deepEqual(safety.setGlobalKillSwitch(true), { enabled: true, abortedActions: 1 });
		assert.equal(aborted, 1);
		assert.equal(safety.getSafetyStatus().constraints.globalKillSwitch, true);
		assert.equal(safety.getSafetyStatus().autonomousActionAllowed, false);
		assert.equal(safety.reserveGatewayAction(true).ok, false);
		assert.equal(safety.reserveAutonomousAction().ok, false);
		assert.deepEqual(safety.setGlobalKillSwitch(false), { enabled: false, abortedActions: 0 });
		assert.equal(safety.reserveGatewayAction(true).ok, true);
		safety.finishGatewayAction(true);
	} finally {
		unregister();
		safety.setGlobalKillSwitch(false);
	}
});

test("global kill switch stays latched across daemon restarts using an isolated database", async () => {
	const { mkdtemp, rm } = await import("node:fs/promises");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const root = await mkdtemp(join(tmpdir(), "aether-kill-switch-"));
	const previousAetherDir = process.env.AETHER_DIR;
	const previousDatabasePath = process.env.AETHER_DB_PATH;
	try {
		process.env.AETHER_DIR = root;
		delete process.env.AETHER_DB_PATH;
		vi.resetModules();
		const database = await import("../dist/database.js");
		await database.initializeNodeDatabase();
		let safety = await import("../dist/safety-ops.js");
		assert.equal(safety.initializePersistedGlobalKillSwitch(), false);
		assert.deepEqual(safety.setPersistedGlobalKillSwitch(true), { enabled: true, abortedActions: 0 });
		assert.equal(safety.getSafetyStatus().constraints.globalKillSwitch, true);

		// A fresh module instance models a daemon restart while reusing only this temporary DB.
		vi.resetModules();
		const restarted = await import("../dist/safety-ops.js");
		assert.equal(restarted.initializePersistedGlobalKillSwitch(), true);
		assert.equal(restarted.reserveGatewayAction(true).ok, false);
		assert.deepEqual(restarted.setPersistedGlobalKillSwitch(false), { enabled: false, abortedActions: 0 });
		vi.resetModules();
		safety = await import("../dist/safety-ops.js");
		assert.equal(safety.initializePersistedGlobalKillSwitch(), false);
		assert.equal(safety.reserveGatewayAction(true).ok, true);
		safety.finishGatewayAction(true);
	} finally {
		if (previousAetherDir === undefined) delete process.env.AETHER_DIR;
		else process.env.AETHER_DIR = previousAetherDir;
		if (previousDatabasePath === undefined) delete process.env.AETHER_DB_PATH;
		else process.env.AETHER_DB_PATH = previousDatabasePath;
		await rm(root, { recursive: true, force: true });
	}
});

test("token budget survives daemon restart, charging reported usage or the full unknown reservation", async () => {
	const safety = await import("../dist/safety-ops.js");
	const known = safety.reservePiRunBudget("execution", 20_000);
	assert.equal(known.ok, true);
	safety.recordPiRunBudgetUsage("execution", 1_250, known.reservationId);
	const unknown = safety.reservePiRunBudget("execution", 10_000);
	assert.equal(unknown.ok, true);
	assert.equal(safety.getSafetyStatus().budgetReport.execution_reserved, 30_000);

	const database = await import("../dist/database.js");
	await database.initializeNodeDatabase(); // Advances the persisted daemon epoch.
	vi.resetModules();
	const restarted = await import("../dist/safety-ops.js");
	restarted.initializePersistedTokenBudget();
	const recovered = restarted.getSafetyStatus().budgetReport;
	assert.equal(recovered.execution_reserved, 0);
	assert.equal(recovered.execution_used, 11_250, "known usage is charged precisely while an unreported run uses its full reservation");
	assert.equal(recovered.period, new Date().toISOString().slice(0, 10));
	restarted.finishPiRunBudget("execution", 1_250, 20_000, known.reservationId);
	assert.equal(restarted.getSafetyStatus().budgetReport.execution_used, 11_250, "late duplicate settlement cannot double-charge");
});

test("token budget resets at the next UTC day boundary", async () => {
	const safety = await import("../dist/safety-ops.js");
	const reservation = safety.reservePiRunBudget("personal", 10_000);
	assert.equal(reservation.ok, true);
	safety.finishPiRunBudget("personal", 4_000, reservation.reservedTokens, reservation.reservationId);
	const period = safety.getBudgetSnapshot().period;
	vi.useFakeTimers();
	try {
		vi.setSystemTime(new Date(`${period}T23:59:59.000Z`));
		assert.equal(safety.getBudgetSnapshot().personal_used, 4_000);
		vi.advanceTimersByTime(2_000);
		const nextDay = safety.getBudgetSnapshot();
		assert.equal(nextDay.period, new Date(Date.parse(`${period}T00:00:00.000Z`) + 86_400_000).toISOString().slice(0, 10));
		assert.equal(nextDay.personal_used, 0);
		assert.equal(nextDay.personal_reserved, 0);
	} finally {
		vi.useRealTimers();
	}
});

test("Pi rejects child-agent recursion beyond the hard depth limit", async () => {
	vi.resetModules();
	const { runPiTurn } = await import("../dist/agent/pi.js");
	await assert.rejects(
		runPiTurn({ cwd: "/tmp", prompt: "must not start", agentDepth: 3 }),
		/Pi child-agent recursion limit exceeded/,
	);
	const safety = await import("../dist/safety-ops.js");
	assert.equal(safety.getSafetyStatus().constraints.recursiveAgentDepth, 2);
});

test("autonomous Pi runs share circuit, critical-budget, and concurrency admission", async () => {
	vi.resetModules();
	const safety = await import("../dist/safety-ops.js");
	vi.useFakeTimers();
	vi.setSystemTime(new Date("2026-01-01T02:00:00.000Z"));
	try {
		for (let attempt = 0; attempt < 3; attempt += 1) {
			assert.deepEqual(safety.reserveAutonomousAction(), { ok: true });
			safety.finishAutonomousAction(false);
		}
		assert.deepEqual(safety.getSafetyStatus().circuitState, { state: "degraded", consecutive_failures: 3 });
		assert.equal(safety.reserveAutonomousAction().ok, false, "autonomous runs stop as soon as the circuit degrades");
		assert.equal(safety.reserveGatewayAction(true).ok, false, "read-only gateway waits for the cooldown too");

		vi.advanceTimersByTime(30_000);
		assert.equal(safety.reserveAutonomousAction().ok, false, "open state permits only gateway recovery probes");
		assert.deepEqual(safety.reserveGatewayAction(true), { ok: true });
		safety.finishGatewayAction(true);
		assert.deepEqual(safety.reserveGatewayAction(true), { ok: true });
		safety.finishGatewayAction(true);
		assert.deepEqual(safety.getSafetyStatus().circuitState, { state: "healthy" });

		const runs = [safety.reserveAutonomousAction(), safety.reserveAutonomousAction(), safety.reserveAutonomousAction()];
		assert.deepEqual(runs, [{ ok: true }, { ok: true }, { ok: true }]);
		assert.equal(safety.reserveAutonomousAction().ok, false, "autonomous runs share the global three-run concurrency cap");
		runs.forEach(() => safety.finishAutonomousAction("cancelled"));
	} finally {
		vi.useRealTimers();
	}
});

test("runPiTurn refuses a task-runtime worker while the circuit is degraded", async () => {
	vi.resetModules();
	const safety = await import("../dist/safety-ops.js");
	for (let attempt = 0; attempt < 3; attempt += 1) {
		assert.deepEqual(safety.reserveAutonomousAction(), { ok: true });
		safety.finishAutonomousAction(false);
	}
	const { runPiTurn } = await import("../dist/agent/pi.js");
	await assert.rejects(
		runPiTurn({ cwd: "/tmp", prompt: "should not start", executionSource: "task_runtime", codingMode: true }),
		/Autonomous execution is paused while the circuit breaker is degraded/,
	);
	assert.equal(safety.getSafetyStatus().circuitState.state, "degraded");
});

test("autonomous concurrency aligns with maxPiWorkerTrees (default 6) and reports saturation as capacity error", async () => {
	delete process.env.AETHER_MAX_PI_WORKERS;
	vi.resetModules();
	const safety = await import("../dist/safety-ops.js");
	assert.equal(safety.getSafetyStatus().constraints.concurrencyLimit, 6);
	const acquired = [];
	for (let i = 0; i < 6; i += 1) {
		const res = safety.reserveAutonomousAction();
		assert.deepEqual(res, { ok: true }, `slot ${i + 1} of 6 must be admitted`);
		acquired.push(res);
	}
	const seventh = safety.reserveAutonomousAction();
	assert.equal(seventh.ok, false);
	assert.equal(seventh.saturated, true, "concurrency saturation must flag saturated: true");
	try {
		// With all autonomous slots saturated (and worker-tree slots still free),
		// runPiTurnInWorker must throw a capacity error (not a fatal lane error) and leak 0 tree slots.
		const { runPiTurnInWorker } = await import("../dist/agent/pi-worker-host.js");
		let caught;
		try {
			await runPiTurnInWorker({ cwd: "/tmp", prompt: "queued worker", executionSource: "task_runtime", codingMode: true });
		} catch (error) {
			caught = error;
		}
		assert.ok(caught, "saturated autonomous turn must reject");
		assert.equal(safety.isPiWorkerCapacityError(caught), true, "autonomous saturation must surface as pi_worker_capacity");
		assert.equal(safety.getSafetyStatus().workerMemoryBudget.activeProcessTrees, 0, "worker-tree slot must be released on autonomous saturation");
	} finally {
		acquired.forEach(() => safety.finishAutonomousAction("cancelled"));
	}
});

test("provider and per-run failures do not disable unrelated autonomous workers", async () => {
	const safety = await import("../dist/safety-ops.js");
	for (const message of ["401 invalid API key", "400 unsupported schema", "429 rate limit",
		"maximum context length exceeded", "Provider finish_reason: content_filter", "Pi run exceeded the time budget"]) {
		for (let attempt = 0; attempt < 3; attempt++) {
			assert.equal(safety.reserveAutonomousAction().ok, true);
			safety.finishAutonomousAction(false, new Error(message));
		}
		assert.equal(safety.getSafetyStatus().circuitState.state, "healthy");
	}
	for (let attempt = 0; attempt < 3; attempt++) {
		assert.equal(safety.reserveAutonomousAction().ok, true);
		safety.finishAutonomousAction(false, new Error("Pi worker exited before completing"));
	}
	assert.equal(safety.getSafetyStatus().circuitState.state, "degraded");
});
