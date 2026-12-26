import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

test("session plan board stores update_plan steps and formats working memory", async () => {
	const isolatedData = await mkdtemp(join(tmpdir(), "aether-session-plan-"));
	process.env.AETHER_DIR = isolatedData;
	try {
		const plan = await import("../dist/session-plan.js");
		const sessionId = "sess-plan-1";
		assert.equal(await plan.readSessionPlan(sessionId, isolatedData), undefined);
		assert.match(plan.formatSessionPlanContext(undefined), /No active session plan/);

		const created = await plan.saveSessionPlanFromUpdate(sessionId, {
			explanation: "修好计划板",
			steps: [
				{ title: "落盘计划", status: "in_progress" },
				{ title: "回注上下文", status: "pending" },
				{ title: "接上任务清单", status: "pending" },
			],
		}, isolatedData);
		assert.equal(created.goal, "修好计划板");
		assert.equal(created.todos[0].content, "落盘计划");
		assert.equal(created.todos[0].status, "in_progress");
		assert.match(plan.formatSessionPlanContext(created), /Current step: 1\. 落盘计划/);
		assert.deepEqual(plan.planToUiPayload(created).steps[1], { title: "回注上下文", status: "pending" });

		const updated = await plan.saveSessionPlanFromUpdate(sessionId, {
			explanation: "修好计划板",
			steps: [
				{ title: "落盘计划", status: "completed" },
				{ title: "回注上下文", status: "in_progress" },
				{ title: "接上任务清单", status: "pending" },
			],
		}, isolatedData);
		assert.equal(updated.todos[0].status, "completed");
		assert.equal((await plan.readSessionPlan(sessionId, isolatedData)).todos[1].content, "回注上下文");

		await plan.deleteSessionPlan(sessionId, isolatedData);
		assert.equal(await plan.readSessionPlan(sessionId, isolatedData), undefined);
		assert.equal(plan.planRequiredForTool("write"), true);
		assert.equal(plan.planRequiredForTool("read"), false);
	} finally {
		await rm(isolatedData, { recursive: true, force: true });
	}
});

test("plan context extension refreshes the live board and blocks edits without a plan", async () => {
	const isolatedData = await mkdtemp(join(tmpdir(), "aether-plan-ext-"));
	process.env.AETHER_DIR = isolatedData;
	try {
		const { createPlanContextExtension } = await import("../dist/agent/plan-tools.js");
		const plan = await import("../dist/session-plan.js");
		const sessionId = "sess-plan-2";
		const handlers = new Map();
		createPlanContextExtension(sessionId)({ on: (name, handler) => { handlers.set(name, handler); } });

		const start = { systemPromptOptions: { sections: {} } };
		await handlers.get("before_agent_start")(start);
		assert.match(start.systemPromptOptions.sections.aether_plan, /No active session plan/);
		assert.doesNotMatch(start.systemPromptOptions.sections.aether_plan, /<aether_plan>/);

		const blocked = await handlers.get("tool_call")({ toolName: "write", input: { path: "a.ts" } });
		assert.equal(blocked.block, true);

		await plan.saveSessionPlanFromUpdate(sessionId, {
			explanation: "注入计划",
			steps: [{ title: "写入计划板", status: "in_progress" }],
		}, isolatedData);

		const injected = await handlers.get("context_with_system")({
			messages: [{ role: "system", content: "base prompt" }],
		});
		assert.match(injected.messages[0].content, /<aether_plan>/);
		assert.match(injected.messages[0].content, /Goal: 注入计划/);
		assert.match(injected.messages[0].content, /Current step: 1\. 写入计划板/);

		const allowed = await handlers.get("tool_call")({ toolName: "edit", input: { path: "a.ts" } });
		assert.equal(allowed, undefined);

		const refreshed = await handlers.get("context_with_system")({ messages: injected.messages });
		assert.equal(refreshed, undefined, "unchanged plan must not rewrite the system prompt");
		assert.equal(injected.messages[0].content.split("<aether_plan>").length - 1, 1);
	} finally {
		await rm(isolatedData, { recursive: true, force: true });
	}
});
