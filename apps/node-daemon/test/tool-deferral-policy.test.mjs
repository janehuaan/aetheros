import assert from "node:assert/strict";
import { test } from "vitest";

/**
 * A turn re-sends every declared tool schema on every model call, so a declared tool costs its
 * tokens on every step. The policy defers the namespaces a normal turn never touches (macOS
 * integration helpers, swarm coordination verbs) behind Pi's `tool_search`; they stay callable and
 * discoverable, they just stop being declared on every request.
 *
 * Everything else stays declared on purpose: the runtime's prompt text names those tools, and the
 * provider-contract tests pin them as visible.
 */
test("macOS and swarm tools are deferred behind tool_search", async () => {
	const { resolveToolSearchPlan } = await import("../dist/agent/pi.js");
	const tools = [
		"bash", "read", "edit", "web_search", "web_fetch", "browser", "calendar", "task_status",
		"system_memory_status", "memory_recall", "session_read", "ask_user", "tool_search",
		"macos_quit_app", "macos_spotlight_search", "swarm_post", "swarm_read",
	].map((name) => ({ name, description: `${name} tool`, parameters: {} }));

	const plan = resolveToolSearchPlan(tools, 8, { deferOptional: true });
	assert.equal(plan.enableToolSearch, true, "anything deferred means tool_search must be declared");
	for (const name of ["macos_quit_app", "macos_spotlight_search", "swarm_post", "swarm_read"]) {
		assert.ok(plan.deferredToolNames.includes(name), `${name} is deferred`);
		assert.equal(plan.tools.find((tool) => tool.name === name).exposure, "deferred");
	}
	for (const name of ["bash", "read", "edit", "web_search", "web_fetch", "browser", "calendar", "task_status", "system_memory_status", "memory_recall", "session_read", "ask_user"]) {
		assert.ok(plan.activeToolNames.includes(name), `${name} must stay declared`);
		assert.equal(plan.tools.find((tool) => tool.name === name).exposure, undefined, "active tools are left untouched");
	}
});

test("an explicit direct exposure always wins over the policy", async () => {
	const { resolveToolSearchPlan } = await import("../dist/agent/pi.js");
	const pinned = resolveToolSearchPlan([{ name: "macos_quit_app", description: "", parameters: {}, exposure: "direct" }], 8, { deferOptional: true });
	assert.deepEqual(pinned.deferredToolNames, [], "a caller that pins a tool active gets it active");
	const unpinned = resolveToolSearchPlan([{ name: "macos_quit_app", description: "", parameters: {} }], 8, { deferOptional: true });
	assert.deepEqual(unpinned.deferredToolNames, ["macos_quit_app"]);
});

test("the policy is off unless asked for, so existing callers keep their behaviour", async () => {
	const { resolveToolSearchPlan } = await import("../dist/agent/pi.js");
	const tools = [{ name: "macos_quit_app", description: "", parameters: {} }, { name: "bash", description: "", parameters: {} }];
	const plan = resolveToolSearchPlan(tools, 8);
	assert.deepEqual(plan.deferredToolNames, [], "without the option nothing new is deferred");
	assert.equal(plan.enableToolSearch, false);
});

test("MCP tools keep the count threshold and are not swept up by the policy", async () => {
	const { resolveToolSearchPlan } = await import("../dist/agent/pi.js");
	const one = resolveToolSearchPlan([{ name: "mcp_0_github", description: "", parameters: {} }], 8, { deferOptional: true });
	assert.deepEqual(one.deferredToolNames, [], "a single MCP tool stays declared, as the RPC contract expects");
	const many = Array.from({ length: 10 }, (_, index) => ({ name: `mcp_${index}_jira_tool`, description: "", parameters: {} }));
	const plan = resolveToolSearchPlan(many, 8, { deferOptional: true });
	assert.equal(plan.deferredToolNames.length, 10);
	assert.equal(plan.enableToolSearch, true);
});

test("aggressive mode defers everything except the core turn tools", async () => {
	const { resolveToolSearchPlan } = await import("../dist/agent/pi.js");
	const names = ["bash", "read", "ask_user", "tool_search", "web_search", "calendar", "task_status", "memory_recall", "session_read", "browser", "macos_quit_app", "mcp_0_github"];
	const plan = resolveToolSearchPlan(names.map((name) => ({ name, description: "", parameters: {} })), 8, { deferOptional: true, aggressive: true });
	for (const name of ["web_search", "calendar", "task_status", "memory_recall", "session_read", "browser", "macos_quit_app", "mcp_0_github"]) {
		assert.ok(plan.deferredToolNames.includes(name), `${name} is deferred in aggressive mode`);
	}
	for (const name of ["bash", "read", "ask_user"]) {
		assert.ok(plan.activeToolNames.includes(name), `${name} stays active`);
	}
	assert.ok(plan.activeToolNames.includes("tool_search"), "deferred tools are only usable through tool_search");
});
