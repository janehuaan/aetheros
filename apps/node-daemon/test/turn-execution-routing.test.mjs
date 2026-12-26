import assert from "node:assert/strict";
import { test } from "vitest";

/**
 * Interactive turns used to run in the daemon process because the worker path paid a fresh
 * `createPiSession` per turn: against a mock provider streaming for 6.2s the first delta arrived
 * 4801ms after the turn started through the worker and 521ms in process. That measurement predates
 * the warm interactive pool, which now keeps the process and its Pi session alive between turns
 * and only reuses them when the compatibility key and the assistant-tail digest both match. With
 * the per-turn setup cost gone, isolation is the default: a synchronous throw inside one
 * conversation can no longer take the daemon and every other conversation down with it.
 */
test("interactive and autonomous turns both keep the worker", async () => {
	const { resolveTurnExecution } = await import("../dist/agent/pi.js");
	assert.equal(resolveTurnExecution("interactive_session"), "worker");
	for (const source of ["task_runtime", "swarm_worker", "superagent_worker", "managed_execution", "gateway_write", "gateway_read"]) {
		assert.equal(resolveTurnExecution(source), "worker", `${source} keeps process isolation`);
	}
});

test("a worker child never spawns another worker, and the escape hatch restores in-process execution", async () => {
	const { resolveTurnExecution } = await import("../dist/agent/pi.js");
	assert.equal(resolveTurnExecution("interactive_session", { workerChild: true }), "in-process", "the child runs its own turn in place");
	assert.equal(resolveTurnExecution("task_runtime", { workerChild: true }), "in-process");
	assert.equal(resolveTurnExecution("interactive_session", { env: { AETHER_PI_WORKER_CHILD: "1" } }), "in-process");
	assert.equal(resolveTurnExecution("interactive_session", { env: { AETHER_PI_INTERACTIVE_WORKER: "0" } }), "in-process", "AETHER_PI_INTERACTIVE_WORKER=0 opts a machine out of spawning");
	assert.equal(resolveTurnExecution("interactive_session", { env: { AETHER_PI_INTERACTIVE_WORKER: "1" } }), "worker");
	assert.equal(resolveTurnExecution("task_runtime", { env: { AETHER_PI_INTERACTIVE_WORKER: "0" } }), "worker", "the opt-out only covers interactive turns");
});
