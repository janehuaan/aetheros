import { classifyPiFailure } from "./agent/failure-diagnostics.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { assertNodeWritesEnabled, dataDir, databasePath } from "./paths.js";
import { getDaemonEpoch } from "./database.js";

/**
 * Daily token caps, per UTC day.
 *
 * The original numbers (30k personal) were smaller than a single interactive turn: Aether's own
 * system prompt is ~50k tokens, so a normal day burned the whole pool in three turns and every
 * later prompt failed with "Personal token budget exhausted". The defaults are raised, and the
 * caps can be overridden without a rebuild through `~/.aether/agent/token_budget.json`
 * (`{ "personal": 500000000, "execution": 500000000 }`) or the AETHER_TOKEN_BUDGET_* env vars.
 * A long project easily spends hundreds of millions, so the cap is a runaway guard, not a plan:
 * the safety kill switch, not the daily number, is what stops a bad run.
 */
const DEFAULT_PERSONAL_LIMIT = 500_000_000;
const DEFAULT_EXECUTION_LIMIT = 500_000_000;
const personalRunReservation = 2_000_000;
const budgetSettingsPath = join(dataDir, "agent", "token_budget.json");
let limitCache: { at: number; personal: number; execution: number } | undefined;

function positive(value: unknown, fallback: number): number {
	const number = Number(value);
	if (Number.isFinite(number) && number === 0) return Number.MAX_SAFE_INTEGER; // 0 = unlimited
	return Number.isFinite(number) && number > 0 ? Math.trunc(number) : fallback;
}

function budgetLimits(): { personal: number; execution: number } {
	if (limitCache && Date.now() - limitCache.at < 10_000) return limitCache;
	const envPersonal = process.env.AETHER_TOKEN_BUDGET_PERSONAL;
	const envExecution = process.env.AETHER_TOKEN_BUDGET_EXECUTION;
	let personal = positive(envPersonal, DEFAULT_PERSONAL_LIMIT);
	let execution = positive(envExecution, DEFAULT_EXECUTION_LIMIT);
	try {
		const file = JSON.parse(readFileSync(budgetSettingsPath, "utf8")) as { personal?: unknown; execution?: unknown };
		personal = positive(file.personal, personal);
		execution = positive(file.execution, execution);
	} catch {
		// No override file: the raised defaults apply.
	}
	limitCache = { at: Date.now(), personal, execution };
	return limitCache;
}
type PersistedBudget = {
	period: string;
	daemonEpoch: number;
	used: Record<PiUsageCategory, number>;
	reservations: Record<string, { category: PiUsageCategory; tokens: number; reportedTokens?: number }>;
};
let persistedBudget: PersistedBudget | undefined;
let consecutiveFailures = 0;
let state: "healthy" | "degraded" | "open" | "recovery" = "healthy";
let degradedAt = 0;
let openedAt = 0;
let probeAllowedAt = 0;
let recoverySuccesses = 0;
let recoveryProbeInFlight = false;
let inFlight = 0;
let activePiWorkerTrees = 0;
let globalKillSwitch = false;
const killSwitchHandlers = new Set<() => void>();
const circuitCooldownMs = 30_000;
const maxCommandOutputBytes = 4 * 1024 * 1024;
/**
 * How many Pi turns may run at once.
 *
 * Each turn is its own child process with a 2 GiB heap ceiling, but a working lane actually sits
 * around 200-250 MiB, so three was not a memory limit — it was an arbitrary queue depth that made
 * a 19-lane swarm run four waves deep. Six keeps worst-case RSS near 1.5 GiB on a 16 GiB machine
 * and lets a roster actually make progress in parallel.
 */
const maxPiWorkerTrees = clampWorkerTrees(Number(process.env.AETHER_MAX_PI_WORKERS ?? 6));
/**
 * Slots that only interactive turns may use, on top of the shared pool.
 *
 * Before interactive turns moved into the worker, a full pool only delayed autonomous work. Now a
 * six-lane swarm would make the user's next message fail outright with "memory budget is full",
 * which is a worse experience than the in-process path it replaced. Reserving two slots keeps a
 * reply possible while still capping the total number of process trees.
 */
const interactiveWorkerReserve = Math.max(0, Math.min(4, Number(process.env.AETHER_PI_INTERACTIVE_RESERVE ?? 2) || 0));
const piWorkerTreeRssLimitMiB = 2048;
function clampWorkerTrees(value: number): number {
	if (!Number.isFinite(value) || value < 1) return 1;
	return Math.max(1, Math.min(12, Math.trunc(value)));
}
const piWorkerTreeRssLimitBytes = piWorkerTreeRssLimitMiB * 1024 * 1024;

function utcBudgetPeriod(now = new Date()): string { return now.toISOString().slice(0, 10); }

function openBudgetDatabase(): DatabaseSync {
	const db = new DatabaseSync(databasePath);
	db.exec("PRAGMA busy_timeout = 5000;");
	return db;
}

function freshBudget(period = utcBudgetPeriod(), daemonEpoch = getDaemonEpoch()): PersistedBudget {
	return { period, daemonEpoch, used: { personal: 0, execution: 0 }, reservations: {} };
}

function parseBudget(raw: string, period: string, daemonEpoch: number): PersistedBudget {
	try {
		const value = JSON.parse(raw) as Partial<PersistedBudget>;
		if (value.period !== period) return freshBudget(period, daemonEpoch);
		if (!value.used || !Number.isFinite(value.used.personal) || !Number.isFinite(value.used.execution) ||
			!value.reservations || typeof value.reservations !== "object") throw new Error("invalid budget fields");
		const reservations: PersistedBudget["reservations"] = {};
		for (const [id, reservation] of Object.entries(value.reservations)) {
			if ((reservation.category !== "personal" && reservation.category !== "execution") || !Number.isFinite(reservation.tokens) || reservation.tokens <= 0) throw new Error("invalid reservation");
			reservations[id] = {
				category: reservation.category,
				tokens: Math.trunc(reservation.tokens),
				...(Number.isFinite(reservation.reportedTokens) ? { reportedTokens: Math.min(Math.trunc(reservation.tokens), Math.max(0, Math.trunc(reservation.reportedTokens!))) } : {}),
			};
		}
		const restored: PersistedBudget = {
			period,
			daemonEpoch: Number.isInteger(value.daemonEpoch) ? Number(value.daemonEpoch) : 0,
			used: { personal: Math.max(0, Math.trunc(value.used.personal)), execution: Math.max(0, Math.trunc(value.used.execution)) },
			reservations,
		};
		if (restored.daemonEpoch !== daemonEpoch) {
			// A worker that disappeared with its daemon may have consumed its full reservation.
			for (const reservation of Object.values(restored.reservations)) restored.used[reservation.category] += reservation.reportedTokens ?? reservation.tokens;
			restored.reservations = {};
			restored.daemonEpoch = daemonEpoch;
		}
		return restored;
	} catch (error) {
		console.error(`[safety] token budget ledger is invalid; closing both pools for this UTC day: ${error instanceof Error ? error.message : String(error)}`);
		const limits = budgetLimits();
		return { period, daemonEpoch, used: { personal: limits.personal, execution: limits.execution }, reservations: {} };
	}
}

function readPersistedBudget(db: DatabaseSync, period = utcBudgetPeriod(), daemonEpoch = getDaemonEpoch()): PersistedBudget {
	const row = db.prepare("SELECT value FROM runtime_metadata WHERE key='token_budget_state'").get() as { value?: string } | undefined;
	return row?.value ? parseBudget(row.value, period, daemonEpoch) : freshBudget(period, daemonEpoch);
}

function persistBudget(db: DatabaseSync, budget: PersistedBudget): void {
	db.prepare(`INSERT INTO runtime_metadata(key,value,updated_at) VALUES('token_budget_state',?,?)
		ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`)
		.run(JSON.stringify(budget), new Date().toISOString());
}

/** Restore the UTC-day ledger and conservatively settle reservations from a previous daemon epoch. */
export function initializePersistedTokenBudget(): void {
	assertNodeWritesEnabled();
	const db = openBudgetDatabase();
	try {
		db.exec("BEGIN IMMEDIATE");
		const budget = readPersistedBudget(db);
		persistBudget(db, budget);
		db.exec("COMMIT");
		persistedBudget = budget;
	} catch (error) {
		try { db.exec("ROLLBACK"); } catch { /* transaction may already be closed */ }
		persistedBudget = undefined;
		throw new Error(`Unable to restore token budget ledger; execution remains budget-limited: ${error instanceof Error ? error.message : String(error)}`);
	} finally { db.close(); }
}

function withBudgetMutation<T>(mutate: (budget: PersistedBudget) => T): T {
	assertNodeWritesEnabled();
	const db = openBudgetDatabase();
	try {
		db.exec("BEGIN IMMEDIATE");
		const budget = readPersistedBudget(db);
		const result = mutate(budget);
		persistBudget(db, budget);
		db.exec("COMMIT");
		persistedBudget = budget;
		return result;
	} catch (error) {
		try { db.exec("ROLLBACK"); } catch { /* transaction may already be closed */ }
		throw error;
	} finally { db.close(); }
}

function currentBudget(): PersistedBudget {
	if (!persistedBudget) initializePersistedTokenBudget();
	if (persistedBudget!.period !== utcBudgetPeriod() || persistedBudget!.daemonEpoch !== getDaemonEpoch()) initializePersistedTokenBudget();
	return persistedBudget!;
}

function budgetSnapshot() {
	const budget = currentBudget();
	const personalUsed = budget.used.personal;
	const executionUsed = budget.used.execution;
	const personalReserved = Object.values(budget.reservations).filter((r) => r.category === "personal").reduce((sum, r) => sum + r.tokens, 0);
	const executionReserved = Object.values(budget.reservations).filter((r) => r.category === "execution").reduce((sum, r) => sum + r.tokens, 0);
	const limits = budgetLimits();
	const personalRemaining = Math.max(0, limits.personal - personalUsed - personalReserved);
	const executionRemaining = Math.max(0, limits.execution - executionUsed - executionReserved);
	const committed = personalUsed + personalReserved + executionUsed + executionReserved;
	const isCritical = committed / (limits.personal + limits.execution) >= 0.85;
	return {
		total_limit: limits.personal + limits.execution,
		personal_limit: limits.personal,
		personal_reserved: personalReserved,
		personal_used: personalUsed,
		execution_limit: limits.execution,
		execution_reserved: executionReserved,
		execution_used: executionUsed,
		total_remaining: personalRemaining + executionRemaining,
		is_critical: isCritical,
		period: budget.period,
	};
}

export function getSafetyStatus(): Record<string, unknown> {
	const now = Date.now();
	if (state === "degraded" && now - degradedAt >= circuitCooldownMs) {
		state = "open";
		openedAt = now;
		probeAllowedAt = now;
	}
	const budgetReport = budgetSnapshot();
	return {
		circuitState: state === "degraded" ? { state, consecutive_failures: consecutiveFailures }
			: state === "open" ? { state, opened_at: openedAt, cooldown_ms: Math.max(0, probeAllowedAt - now) }
			: state === "recovery" ? { state, probe_successes: recoverySuccesses, required_successes: 2 }
			: { state: "healthy" },
		autonomousActionAllowed: !globalKillSwitch && state === "healthy" && !budgetReport.is_critical,
		budgetReport,
		constraints: { timeoutMs: 60_000, memoryLimitMb: piWorkerTreeRssLimitMiB, retryBudget: 0, concurrencyLimit: maxPiWorkerTrees, outputLimitBytes: maxCommandOutputBytes, toolCallLimit: 15, recursiveAgentDepth: 2, globalKillSwitch },
		workerMemoryBudget: { activeProcessTrees: activePiWorkerTrees, maxProcessTrees: maxPiWorkerTrees, perTreeRssLimitBytes: piWorkerTreeRssLimitBytes, reservedRssLimitBytes: activePiWorkerTrees * piWorkerTreeRssLimitBytes, maxReservedRssBytes: maxPiWorkerTrees * piWorkerTreeRssLimitBytes },
	};
}

/** Reserve one 2048 MiB Pi worker tree, bounding aggregate isolated-worker RSS to 6 GiB. */
/**
 * No worker slot free.
 *
 * This is capacity, not failure: the turn never started, so it must not burn the lane's retry
 * budget and must not be remembered as the reason the lane is broken. The marker travels on the
 * error because the reservation happens a layer below the caller that decides what to do.
 */
export function piWorkerCapacityError(reason: string): Error {
	const error = new Error(reason) as Error & { code: string };
	error.code = "pi_worker_capacity";
	return error;
}

export function isPiWorkerCapacityError(error: unknown): boolean {
	return Boolean(error && typeof error === "object" && (error as { code?: unknown }).code === "pi_worker_capacity");
}

export function reservePiWorkerTree(priority: "interactive" | "background" = "background"): { ok: true; release(): void } | { ok: false; reason: string; saturated?: true } {
	if (globalKillSwitch) return { ok: false, reason: "Global kill switch is enabled; Pi worker execution is stopped." };
	const limit = priority === "interactive" ? maxPiWorkerTrees + interactiveWorkerReserve : maxPiWorkerTrees;
	if (activePiWorkerTrees >= limit) return { ok: false, saturated: true, reason: `Pi worker memory budget is full (${limit} active process trees × ${piWorkerTreeRssLimitMiB} MiB). Wait for a running turn to finish.` };
	activePiWorkerTrees += 1;
	let released = false;
	return { ok: true, release() { if (released) return; released = true; activePiWorkerTrees = Math.max(0, activePiWorkerTrees - 1); } };
}

/** Register a running action for immediate cancellation by the global kill switch. */
export function registerKillSwitchHandler(handler: () => void): () => void {
	killSwitchHandlers.add(handler);
	if (globalKillSwitch) handler();
	return () => killSwitchHandlers.delete(handler);
}

/** Latch/unlatch the emergency stop. Enabling it aborts every registered Pi turn. */
export function setGlobalKillSwitch(enabled: boolean): { enabled: boolean; abortedActions: number } {
	globalKillSwitch = enabled;
	let abortedActions = 0;
	if (enabled) {
		for (const handler of [...killSwitchHandlers]) {
			abortedActions += 1;
			try { handler(); } catch (error) { console.error(`[safety] kill switch handler failed: ${error instanceof Error ? error.message : String(error)}`); }
		}
	}
	return { enabled: globalKillSwitch, abortedActions };
}

/** Restore the emergency-stop latch from durable daemon metadata before workers start. */
export function initializePersistedGlobalKillSwitch(): boolean {
	const db = new DatabaseSync(databasePath);
	try {
		const row = db.prepare("SELECT value FROM runtime_metadata WHERE key='global_kill_switch'").get() as { value?: string } | undefined;
		if (!row) {
			db.prepare("INSERT INTO runtime_metadata(key,value,updated_at) VALUES('global_kill_switch','0',?)").run(new Date().toISOString());
			return false;
		}
		if (row.value !== "0" && row.value !== "1") {
			// A malformed emergency-stop latch must never silently enable execution.
			console.error("[safety] invalid persisted global kill switch value; failing closed");
			setGlobalKillSwitch(true);
			return true;
		}
		setGlobalKillSwitch(row.value === "1");
		return row.value === "1";
	} catch (error) {
		setGlobalKillSwitch(true);
		throw new Error(`Unable to restore global kill switch; execution remains stopped: ${error instanceof Error ? error.message : String(error)}`);
	} finally { db.close(); }
}

/** Persist before allowing an emergency stop to be released. Enabling stops in-memory work first. */
export function setPersistedGlobalKillSwitch(enabled: boolean): { enabled: boolean; abortedActions: number } {
	const result = enabled ? setGlobalKillSwitch(true) : undefined;
	const db = new DatabaseSync(databasePath);
	try {
		db.exec("PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE");
		db.prepare(`INSERT INTO runtime_metadata(key,value,updated_at) VALUES('global_kill_switch',?,?)
			ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at`)
			.run(enabled ? "1" : "0", new Date().toISOString());
		db.exec("COMMIT");
	} catch (error) {
		try { db.exec("ROLLBACK"); } catch { /* the transaction may not have started */ }
		throw new Error(`Unable to persist global kill switch: ${error instanceof Error ? error.message : String(error)}`);
	} finally { db.close(); }
	return result ?? setGlobalKillSwitch(false);
}

export function getBudgetSnapshot(): ReturnType<typeof budgetSnapshot> {
	return budgetSnapshot();
}

export function reserveGatewayAction(readOnly: boolean): { ok: true } | { ok: false; reason: string; saturated?: true } {
	if (globalKillSwitch) return { ok: false, reason: "Global kill switch is enabled; all execution is stopped." };
	const safety = getBudgetSnapshot();
	if (state === "degraded") return { ok: false, reason: "Circuit breaker is degraded after repeated failures; retry after the 30-second cooldown." };
	if (state === "open") {
		if (Date.now() < probeAllowedAt) return { ok: false, reason: "Circuit breaker is open; execution is paused until the cooldown ends." };
		if (inFlight > 0) return { ok: false, reason: "Circuit breaker is waiting for in-flight actions to finish before recovery probing." };
		state = "recovery";
		recoverySuccesses = 0;
		recoveryProbeInFlight = false;
	}
	if (state === "recovery" && recoveryProbeInFlight) return { ok: false, reason: "A circuit recovery probe is already running." };
	if (inFlight >= maxPiWorkerTrees) return { ok: false, saturated: true, reason: "Gateway concurrency limit reached." };
	if (safety.is_critical && !readOnly) {
		return { ok: false, reason: "The shared token budget is at or above 85%; only read-only observation is allowed." };
	}
	inFlight += 1;
	if (state === "recovery") recoveryProbeInFlight = true;
	return { ok: true };
}

/** Admit background/autonomous Pi runs through the same circuit and concurrency gate. */
export function reserveAutonomousAction(): { ok: true } | { ok: false; reason: string; saturated?: true } {
	if (globalKillSwitch) return { ok: false, reason: "Global kill switch is enabled; autonomous execution is stopped." };
	getSafetyStatus();
	if (state !== "healthy") return { ok: false, reason: `Autonomous execution is paused while the circuit breaker is ${state}.` };
	if (budgetSnapshot().is_critical) return { ok: false, reason: "The shared token budget is at or above 85%; autonomous execution is paused." };
	if (inFlight >= maxPiWorkerTrees) return { ok: false, saturated: true, reason: "Agent execution concurrency limit reached." };
	inFlight += 1;
	return { ok: true };
}

/** Release an autonomous reservation and feed its result into the circuit breaker. */
export function finishAutonomousAction(succeeded: boolean | "cancelled", error?: unknown): void {
	inFlight = Math.max(0, inFlight - 1);
	if (succeeded === "cancelled") return;
	// Provider configuration and per-run limits cannot establish a daemon-wide outage.
	if (succeeded === false && error !== undefined && classifyPiFailure(error) !== "runtime") return;
	if (succeeded) {
		if (state === "healthy") {
			state = "healthy";
			consecutiveFailures = 0;
			degradedAt = 0;
		}
		return;
	}
	consecutiveFailures += 1;
	if (state === "healthy" && consecutiveFailures >= 3) {
		state = "degraded";
		degradedAt = Date.now();
	}
}

export type PiUsageCategory = "personal" | "execution";

/** Account for interactive usage and reserve bounded background execution capacity. */
export function reservePiRunBudget(category: PiUsageCategory, requestedTokens?: number): { ok: true; reservedTokens: number; reservationId: string } | { ok: false; reason: string } {
	if (requestedTokens !== undefined && (!Number.isFinite(requestedTokens) || requestedTokens <= 0)) throw new Error("Pi token budget must be a positive finite number");
	return withBudgetMutation((budget) => {
		const limits = budgetLimits();
		const limit = category === "personal" ? limits.personal : limits.execution;
		const used = budget.used[category];
		const reserved = Object.values(budget.reservations).filter((item) => item.category === category).reduce((sum, item) => sum + item.tokens, 0);
		const available = Math.max(0, limit - used - reserved);
		if (available <= 0) return { ok: false, reason: `${category === "personal" ? "Personal" : "Execution"} token budget exhausted.` };
		const requested = Math.max(1, Math.trunc(requestedTokens ?? (category === "personal" ? personalRunReservation : limits.execution)));
		const reservedTokens = Math.min(requested, available);
		const reservationId = randomUUID();
		budget.reservations[reservationId] = { category, tokens: reservedTokens };
		return { ok: true, reservedTokens, reservationId };
	});
}

export function finishPiRunBudget(category: PiUsageCategory, tokensUsed: number, reservedTokens: number, reservationId?: string): void {
	const used = Math.max(0, Math.trunc(tokensUsed));
	const reserved = Math.max(0, Math.trunc(reservedTokens));
	withBudgetMutation((budget) => {
		const id = reservationId && budget.reservations[reservationId] ? reservationId
			: Object.entries(budget.reservations).find(([, item]) => item.category === category && item.tokens === reserved)?.[0];
		if (!id) return; // Idempotent completion: a missing/already-settled reservation must not double-charge.
		delete budget.reservations[id];
		budget.used[category] += used;
	});
}

/** Persist the latest cumulative provider usage so a crash only charges known use when available. */
export function recordPiRunBudgetUsage(category: PiUsageCategory, tokensUsed: number, reservationId: string): void {
	const used = Math.max(0, Math.trunc(tokensUsed));
	withBudgetMutation((budget) => {
		const reservation = budget.reservations[reservationId];
		if (!reservation || reservation.category !== category) return;
		reservation.reportedTokens = Math.min(reservation.tokens, used);
	});
}

export function finishGatewayAction(succeeded: boolean | "cancelled"): void {
	inFlight = Math.max(0, inFlight - 1);
	const wasRecoveryProbe = recoveryProbeInFlight;
	if (wasRecoveryProbe) recoveryProbeInFlight = false;
	if (succeeded === "cancelled") return;
	if (succeeded) {
		if (state === "recovery" && wasRecoveryProbe) {
			recoverySuccesses += 1;
			if (recoverySuccesses >= 2) {
				state = "healthy";
				consecutiveFailures = 0;
				degradedAt = 0;
				openedAt = 0;
				probeAllowedAt = 0;
			}
		} else if (state === "healthy") {
			state = "healthy";
			consecutiveFailures = 0;
			degradedAt = 0;
		}
	} else {
		consecutiveFailures += 1;
		if (state === "recovery" && wasRecoveryProbe) {
			state = "open";
			openedAt = Date.now();
			probeAllowedAt = openedAt + circuitCooldownMs;
			recoverySuccesses = 0;
		} else if (state === "healthy" && consecutiveFailures >= 3) {
			state = "degraded";
			degradedAt = Date.now();
		}
	}
}

