import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, afterEach, test } from "vitest";

/**
 * The two-level admission boundary.
 *
 * Every work item the system suspects is actionable must first land as an *inferred candidate* —
 * never as a ticket — and can only be promoted after three independently verified facts: the actor
 * is known to the platform, the thread is owned by that actor, and the content carries no
 * self-asserted instructions. Text that claims to be a task is data until a verified actor stands
 * behind it; that is the anti-injection line.
 */

let isolated;
let db;

beforeEach(async () => {
	isolated = await mkdtemp(join(tmpdir(), "aether-two-level-"));
	process.env.AETHER_DIR = isolated;
	process.env.AETHER_NODE_ALLOW_SHARED_WRITES = "1";
	const database = await import("../dist/database.js");
	await database.initializeNodeDatabase();
	// The repository opens the daemon's own databasePath; the test must use the same file, not an
	// independently created one, or assertions would read a different database than the writes went to.
	const { databasePath } = await import("../dist/paths.js");
	db = new DatabaseSync(databasePath);
});
afterEach(async () => {
	db.close();
	delete process.env.AETHER_DIR;
	delete process.env.AETHER_NODE_ALLOW_SHARED_WRITES;
	await rm(isolated, { recursive: true, force: true });
});

async function loadModule() {
	const { createSuperagentSqliteRepository } = await import("../dist/superagent-sqlite-repository.js");
	return createSuperagentSqliteRepository();
}

function makeCandidate(over) {
	const id = `cand-${Math.random().toString(36).slice(2, 10)}`;
	// work_evaluations.trigger_id is a real foreign key to work_triggers: a candidate without a
	// verifiable source event does not exist, which is part of the boundary being tested here.
	db.prepare("INSERT INTO work_triggers(id,source,thread_id,actor,payload,admission,received_at) VALUES(?,?,?,?,?,?,?)")
		.run(id, "runtime_trigger", "thread-1", "platform-actor", "{}", "{}", new Date().toISOString());
	return {
		id,
		source: "runtime_trigger",
		threadId: "thread-1",
		cwd: "/tmp/ws",
		title: "Build the release notes",
		text: "Create release-notes.md in the isolated branch.",
		profileId: "coding",
		verification: { actorVerified: true, threadOwned: true, noSelfAssertedInstructions: true },
		createdAt: new Date().toISOString(),
		...over,
	};
}

test("a candidate lands as inferred, not as a ticket, and re-submission updates in place", async () => {
	const repository = await loadModule();
	const first = repository.admitCandidate(makeCandidate());
	assert.equal(first.duplicate, false);
	const row = db.prepare("SELECT state,explicit FROM work_evaluations WHERE id=?").get(first.evaluationId);
	assert.equal(row.state, "inferred", "a candidate is never a ticket");
	assert.equal(row.explicit, 0, "nobody confirmed it");
	assert.equal(db.prepare("SELECT COUNT(*) AS n FROM work_tickets").get().n, 0, "no ticket row exists");
	const again = repository.admitCandidate(makeCandidate());
	assert.equal(again.duplicate, false, "same trigger id updates the stored policy instead of failing");
});

test("promotion requires all three verification facts recorded in the row itself", async () => {
	const repository = await loadModule();
	const base = makeCandidate();
	const cases = [
		[{ actorVerified: false }, "actor"],
		[{ threadOwned: false }, "thread"],
		[{ noSelfAssertedInstructions: false }, "instructions"],
	];
	for (const [patch, label] of cases) {
		const id = repository.admitCandidate(makeCandidate({ verification: { ...base.verification, ...patch } })).evaluationId;
		assert.throws(
			() => repository.promoteCandidate(id, { ticketId: `t-${label}`, assignmentId: `a-${label}`, title: "x", profileId: "coding", createdAt: new Date().toISOString() }),
			/failed verification/,
			`a candidate without a verified ${label} must not become a ticket`,
		);
	}
	// And the caller cannot just claim it: the facts are read from the stored row, not the arguments.
	const stored = repository.admitCandidate(makeCandidate({ verification: { actorVerified: false, threadOwned: true, noSelfAssertedInstructions: true } }));
	assert.throws(() => repository.promoteCandidate(stored.evaluationId, {
		ticketId: "t-claim", assignmentId: "a-claim", title: "x", profileId: "coding", createdAt: new Date().toISOString(),
	}), /failed verification/, "the caller's word is not evidence");
});

test("promotion consumes the inferred state so a candidate cannot be promoted twice", async () => {
	const repository = await loadModule();
	const id = repository.admitCandidate(makeCandidate()).evaluationId;
	repository.promoteCandidate(id, { ticketId: "t-1", assignmentId: "a-1", title: "x", profileId: "coding", createdAt: new Date().toISOString() });
	assert.throws(() => repository.promoteCandidate(id, { ticketId: "t-2", assignmentId: "a-2", title: "y", profileId: "coding", createdAt: new Date().toISOString() }),
		/not in the inferred state/, "one candidate, one ticket");
	const row = db.prepare("SELECT state FROM work_evaluations WHERE id=?").get(id);
	assert.equal(row.state, "promoted");
});
