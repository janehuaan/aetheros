import assert from "node:assert/strict";
import { test } from "vitest";

/**
 * Two numbers that happen to be equal are not the same threshold.
 *
 * `0.42` appeared in two places: the cosine floor for embedding retrieval and the character-bigram
 * overlap bar for "this is the same recurring task". They live in different units (a vector distance
 * in [-1, 1] versus Jaccard overlap of bigrams), so a future tuning pass that "unified" them would
 * silently retune one when adjusting the other. Each is now a named constant with its unit stated,
 * and this test pins that they are allowed to move independently.
 */
test("retrieval thresholds are named per unit and are independent values", async () => {
	const semantic = await import("../dist/semantic-memory.js");
	assert.equal(typeof semantic.VECTOR_COSINE_MIN_SIMILARITY, "number");
	assert.equal(semantic.MEMORY_RETRIEVAL_CONFIG.vectorMinSimilarity, semantic.VECTOR_COSINE_MIN_SIMILARITY,
		"the config reads the cosine constant rather than repeating the literal");

	// The bigram constant is module-private by design (it describes one local decision), so the
	// observable contract is the source text: it must not import the cosine value.
	const source = await import("node:fs/promises").then((fs) => fs.readFile(
		new URL("../src/memory-ops.ts", import.meta.url), "utf8",
	));
	assert.match(source, /const RECURRENCE_BIGRAM_SIMILARITY = 0\.42;/, "the bigram bar is its own constant");
	assert.doesNotMatch(source, /VECTOR_COSINE_MIN_SIMILARITY/, "and it is not aliased to the cosine threshold");
	assert.match(source, /bigram/i, "the unit is documented next to the number");
});

/**
 * A task step is not a conversation.
 *
 * `uiSessionId` is the UI routing key, Pi's session id and the memory scope, all in one. The task
 * runtime used to pass its `stepRunId` there, so a scheduled step looked like a chat session to
 * every consumer. The field is still accepted for compatibility but `stepRunId` now states the
 * intent, and the conversation identity wins where one exists.
 */
test("a task step run is not mistaken for a UI conversation", async () => {
	const { readFile } = await import("node:fs/promises");
	const source = await readFile(new URL("../src/agent/pi.ts", import.meta.url), "utf8");
	assert.match(source, /stepRunId\?: string;/, "the turn options expose the task step id separately");
	assert.match(source, /const uiSessionId = declaredUiSessionId \?\? stepRunId;/,
		"a declared conversation wins; a bare step id only fills in when nothing else was given");
	assert.match(source, /const traceSessionId = stepRunId \?\? declaredUiSessionId;/,
		"trace identity prefers the step, since that is what a task trace is keyed by");
});
