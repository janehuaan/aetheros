import { describe, expect, it } from "vitest";
import { routePrompt } from "../dist/prompt-routing.js";

// A turn can only switch to the configured cheap model when the tier is "fast".
// Engineering work must stay on the session model: routing it to the small model
// produced more tool calls and worse answers without saving latency.
const FAST_TIER = "fast";

describe("prompt routing tiers", () => {
	it("keeps greetings and short explanations on the fast tier", () => {
		for (const prompt of ["你好", "谢谢！", "解释一下什么是闭包", "翻译一下这句英文", "what is a monad?", "compare TCP and UDP"]) {
			expect(routePrompt(prompt, true).recommended_tier, prompt).toBe(FAST_TIER);
		}
	});

	it("never sends engineering or action requests to the fast tier", () => {
		const prompts = [
			"修复这个 bug",
			"帮我改一下 App.tsx",
			"跑一下测试",
			"实现用户登录",
			"看看日志为什么变慢",
			"读取 package.json",
			"检查一下最近提交",
			"解释一下为什么这个函数报错",
			"修复 login.tsx 里的组件",
			"deploy the daemon",
			"run the tests",
		];
		for (const prompt of prompts) {
			expect(routePrompt(prompt, true).recommended_tier, prompt).not.toBe(FAST_TIER);
		}
	});

	it("keeps long conversational requests on the session model", () => {
		const long = "解释一下".padEnd(130, "这个系统为什么这样设计");
		expect(routePrompt(long, true).recommended_tier).not.toBe(FAST_TIER);
	});

	it("unclassified workspace requests stay on the session model", () => {
		expect(routePrompt("这个模块的边界情况", true).recommended_tier).not.toBe(FAST_TIER);
	});
});
