import assert from "node:assert/strict";
import { test } from "vitest";

/**
 * Retrying a turn must not depend on how the previous attempt died.
 *
 * A failed turn can leave an assistant message (stopReason "error"/"aborted") as the last entry on
 * the branch. Pi's `continue()` only extends a prompt or a finished tool exchange, so resuming from
 * that state threw "Cannot continue from message role: assistant" and the retry produced nothing at
 * all. The turn now falls back to sending the prompt again.
 */
test("a checkpoint resumes only from a user message or a finished tool exchange", async () => {
	const { canResumeFromCheckpoint } = await import("../dist/agent/pi.js");

	assert.equal(canResumeFromCheckpoint(true, [{ role: "user" }]), true);
	assert.equal(canResumeFromCheckpoint(true, [{ role: "user" }, { role: "toolResult" }]), true);

	assert.equal(canResumeFromCheckpoint(true, [{ role: "user" }, { role: "assistant" }]), false,
		"Pi refuses to continue an assistant message, so the prompt has to be sent again");
	assert.equal(canResumeFromCheckpoint(true, [{ role: "user" }, { role: "assistant" }, { role: "toolResult" }, { role: "assistant" }]), false);
	assert.equal(canResumeFromCheckpoint(true, []), false, "an empty history is never a checkpoint");
	assert.equal(canResumeFromCheckpoint(true, undefined), false);

	assert.equal(canResumeFromCheckpoint(false, [{ role: "user" }]), false,
		"a caller that did not ask to resume keeps sending its prompt");
	assert.equal(canResumeFromCheckpoint(undefined, [{ role: "user" }]), false);
});

test("a branch cut by a failed assistant attempt is resumable after the rollback", async () => {
	const { canResumeFromCheckpoint } = await import("../dist/agent/pi.js");
	// How the retry path sees the journal: rolled back to the user turn, then the leftover failure.
	const leftoverFailure = [
		{ role: "user", content: "这不没区别吗" },
		{ role: "assistant", stopReason: "toolUse" },
		{ role: "toolResult" },
		{ role: "assistant", stopReason: "error" },
	];
	assert.equal(canResumeFromCheckpoint(true, leftoverFailure), false,
		"the leftover failure is an assistant message, which Pi cannot continue");
	assert.equal(canResumeFromCheckpoint(true, leftoverFailure.slice(0, 3)), true,
		"the same branch before the failed attempt ends on a finished tool exchange and is resumable");
});
