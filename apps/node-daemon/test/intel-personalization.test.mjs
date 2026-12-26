import { describe, expect, it } from "vitest";
import { deriveIntelInterests, scoreIntelItem } from "../dist/intel-personalization.js";

describe("intel personalization", () => {
	it("turns the user's own notes into explainable topic weights", () => {
		const interests = deriveIntelInterests([
			{ text: "我在用 macOS + Swift 写桌面端，agent 用 MCP 调浏览器自动化", multiplier: 3 },
			{ text: "偶尔跑一下 llama.cpp 本地模型", multiplier: 1 },
		]);
		expect(interests.map((interest) => interest.id)).toContain("agent");
		expect(interests.map((interest) => interest.id)).toContain("macos");
		expect(interests.map((interest) => interest.id)).toContain("browser-automation");
		expect(interests[0].weight).toBeGreaterThanOrEqual(interests.at(-1).weight);
	});

	it("scores feed items and explains which interests matched", () => {
		const profile = {
			interests: [
				{ id: "agent", label: "Agent / MCP", weight: 5, aliases: ["agent", "mcp"] },
				{ id: "macos", label: "macOS / Swift", weight: 3, aliases: ["macos", "swift"] },
			],
		};
		const matched = scoreIntelItem({ title: "A new Swift MCP agent runtime", source: "GitHub" }, profile);
		expect(matched.relevance).toBe(8);
		expect(matched.reasons).toEqual(["Agent / MCP", "macOS / Swift"]);
		expect(scoreIntelItem({ title: "PostgreSQL async I/O" }, profile).relevance).toBe(0);
	});
});
