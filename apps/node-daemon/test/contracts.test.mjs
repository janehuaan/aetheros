import assert from "node:assert/strict";
import { test } from "vitest";

test("Zod contracts reject malformed admissions and terminal run transitions", async () => {
	const { WorkTicketAdmissionSchema, WorkerRunSnapshotSchema, getWorkerProfile, resolveWorkerIterationLimit, assertWorkTicketTransition } = await import("@aether/superagent");
	const { RunSchema, assertRunTransition, assertActionAuthorizationTransition } = await import("../dist/contracts.js");
	const validId = "a9ce603b-7c32-4d11-a5b9-61a8b23916b5";
	assert.deepEqual(WorkTicketAdmissionSchema.parse({ conversationId: validId, text: "  inspect this  ", cwd: " /tmp/project " }), {
		conversationId: validId, text: "inspect this", cwd: "/tmp/project", profileId: "coding",
	});
	assert.equal(WorkTicketAdmissionSchema.parse({ conversationId: validId, text: "review", cwd: "/tmp/project", profileId: "review" }).profileId, "review");
	assert.equal(WorkTicketAdmissionSchema.safeParse({ conversationId: validId, text: "review", cwd: "/tmp/project", profileId: "unknown" }).success, false);
	assert.deepEqual({ coding: getWorkerProfile("coding").codingMode, review: [getWorkerProfile("review").codingMode, getWorkerProfile("review").verification, getWorkerProfile("review").allowExtensions] }, {
		coding: true, review: [false, false, false],
	});
	assert.equal(resolveWorkerIterationLimit(undefined, getWorkerProfile("coding")), 10);
	assert.equal(resolveWorkerIterationLimit(3, getWorkerProfile("coding")), 3);
	assert.equal(resolveWorkerIterationLimit(30, getWorkerProfile("coding")), 10);
	assert.equal(resolveWorkerIterationLimit(30, getWorkerProfile("review")), 3);
	assert.equal(WorkerRunSnapshotSchema.parse({ taskId: validId, status: "queued", createdAt: "2026-11-10T10:00:00.000Z", updatedAt: "2026-11-10T10:00:00.000Z" }).profileId, "coding");
	assert.equal(WorkTicketAdmissionSchema.safeParse({ conversationId: validId, text: "   ", cwd: "/tmp" }).success, false);
	assert.equal(WorkTicketAdmissionSchema.safeParse({ conversationId: "bad-id", text: "prompt", cwd: "/tmp" }).success, false);
	assert.equal(WorkTicketAdmissionSchema.safeParse({ conversationId: validId, text: "💬".repeat(9000), cwd: "/tmp" }).success, false);
	assert.equal(RunSchema.safeParse({ id: "run-1", taskId: "task-1", status: "running", revision: 1, epoch: 3, createdAt: "2026-11-10T10:00:00.000Z", startedAt: "2026-11-10T10:00:00.000Z" }).success, true);
	assert.doesNotThrow(() => assertRunTransition("running", "succeeded"));
	assert.throws(() => assertRunTransition("succeeded", "running"), /Invalid run state transition/);
	assert.doesNotThrow(() => assertWorkTicketTransition("waiting_for_person", "in_review"));
	assert.throws(() => assertWorkTicketTransition("ended", "open"), /Invalid work ticket state transition/);
	assert.doesNotThrow(() => assertActionAuthorizationTransition("approved", "succeeded"));
	assert.throws(() => assertActionAuthorizationTransition("succeeded", "failed"), /Invalid action authorization state transition/);
});
