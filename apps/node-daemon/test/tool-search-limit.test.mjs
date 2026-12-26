import assert from "node:assert/strict";
import { test } from "vitest";

/**
 * `tool_search` loads every match into the context for the rest of the turn: the loaded tools are
 * declared on every later model call of that turn. A single oversized `limit` would therefore make
 * one search cost hundreds of tool schemas, so the batch is clamped.
 */
test("tool_search batches are clamped before a search runs", async () => {
	const { createToolSearchLimitGuardExtension, TOOL_SEARCH_MAX_BATCH } = await import("../dist/agent/pi.js");
	const handlers = [];
	const pi = { on: (event, handler) => { assert.equal(event, "tool_call"); handlers.push(handler); } };
	createToolSearchLimitGuardExtension()(pi);

	const call = (toolName, limit) => {
		const input = { query: "rea", limit };
		for (const handler of handlers) handler({ type: "tool_call", toolCallId: "1", toolName, input });
		return input.limit;
	};

	assert.equal(call("tool_search", 50), TOOL_SEARCH_MAX_BATCH);
	assert.equal(call("tool_search", 2), 2);
	assert.equal(call("tool_search", undefined), TOOL_SEARCH_MAX_BATCH);
	assert.equal(call("read", 50), 50, "other tools are untouched");
});
