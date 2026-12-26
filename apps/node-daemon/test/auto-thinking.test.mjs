import assert from "node:assert/strict";
import { test } from "vitest";

test("automatic thinking spends reasoning only where the request needs it", async () => {
	const { resolveAutomaticThinkingLevel } = await import("../dist/agent/auto-thinking.js");

	assert.equal(resolveAutomaticThinkingLevel({ prompt: "你好" }), "low");
	assert.equal(resolveAutomaticThinkingLevel({ prompt: "解释一下什么是进程" }), "low");
	assert.equal(resolveAutomaticThinkingLevel({ prompt: "   " }), "low");

	assert.equal(resolveAutomaticThinkingLevel({ prompt: "帮我写一个函数，把数组去重" }), "medium");
	assert.equal(resolveAutomaticThinkingLevel({ prompt: "看看这张截图里的界面", imageCount: 1 }), "medium");

	assert.equal(resolveAutomaticThinkingLevel({ prompt: "```ts\nconst a = 1\n```\n这段代码为什么报错？" }), "high");
	assert.equal(resolveAutomaticThinkingLevel({ prompt: "先分析这个模块，再给出重构方案" }), "high");
	assert.equal(resolveAutomaticThinkingLevel({ prompt: "x".repeat(1_300) }), "high");
});
