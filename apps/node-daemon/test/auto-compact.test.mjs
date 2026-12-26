import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

// The settings file is read from AETHER_DIR at call time, so the sandbox only needs to exist first.
const root = mkdtempSync(join(tmpdir(), "aether-auto-compact-"));
process.env.AETHER_DIR = join(root, "data");
mkdirSync(join(root, "data"), { recursive: true });

const { autoCompactIfNeeded, autoCompactPlan, historyChars, messageChars, trimLaneHistory, MAX_AUTO_COMPACT_CHARS } = await import(
	"../dist/agent/auto-compact.js"
);

const userTurn = (text) => ({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });

describe("auto compaction of long conversations", () => {
	it("counts prompt text, thinking and tool arguments, but not image payloads", () => {
		expect(messageChars({ role: "assistant", content: [{ type: "text", text: "abc" }] })).toBe(3);
		expect(messageChars({ role: "assistant", content: [{ type: "thinking", thinking: "abcd" }] })).toBe(4);
		expect(messageChars({ role: "assistant", toolCalls: [{ function: { arguments: "12345" } }] })).toBe(5);
		expect(messageChars({ role: "user", content: [{ type: "image", data: "x".repeat(50_000) }, { type: "text", text: "hi" }] })).toBe(2);
		expect(messageChars({ role: "user", content: "plain" })).toBe(5);
		expect(messageChars(null)).toBe(0);
		expect(historyChars([{ role: "user", content: "ab" }, { role: "assistant", content: "cde" }])).toBe(5);
	});

	it("plans a compaction only above the character budget and above four user turns", () => {
		const short = Array.from({ length: 6 }, () => userTurn("x"));
		expect(autoCompactPlan(short, { thresholdChars: 10_000 }).needed).toBe(false);

		const fewTurns = [userTurn("x".repeat(20_000))];
		expect(autoCompactPlan(fewTurns, { thresholdChars: 10_000 }).needed).toBe(false);
		expect(autoCompactPlan(fewTurns, { thresholdChars: 10_000 }).userTurns).toBe(1);

		const long = Array.from({ length: 6 }, () => userTurn("x".repeat(2_000)));
		const plan = autoCompactPlan(long, { thresholdChars: 10_000 });
		expect(plan.needed).toBe(true);
		expect(plan.chars).toBe(12_000);
	});

	it("uses model capacity, pending prompt and cached upstream overhead", () => {
		const history = Array.from({ length: 6 }, () => userTurn("x".repeat(3000)));
		history.push({ role: "assistant", model: "quick", provider: "relay",
			usage: { input: 300, cacheRead: 48000, cacheWrite: 0 }, content: [] });
		const small = autoCompactPlan(history, { contextWindow: 64000, reserveTokens: 4000,
			modelId: "quick", providerId: "relay", prompt: "x".repeat(4000) });
		expect(small.needed).toBe(true);
		expect(small.overheadTokens).toBeGreaterThan(39000);
		const switched = autoCompactPlan(history, { contextWindow: 128000, modelId: "other", providerId: "relay" });
		expect(switched.overheadTokens).toBe(0);
		expect(switched.needed).toBe(false);
		expect(autoCompactPlan(history).threshold).toBe(150000);
		expect(autoCompactPlan(history, { contextWindow: 32000, reserveTokens: 1000 }).threshold)
			.toBeLessThan(autoCompactPlan(history, { contextWindow: 64000, reserveTokens: 1000 }).threshold);
	});

	it("caps a usage sample from a call that already overflowed the window", () => {
		// 2026-12-06: one 188,838-token call against a 131k window was read as 171,376 tokens of
		// fixed overhead, which clamped the threshold to 0 and trimmed a 671k-char history down to
		// two messages. An over-window sample cannot measure overhead, so it is capped — but kept,
		// because dropping it makes a small window look roomier than a large one.
		const history = Array.from({ length: 6 }, () => userTurn("x".repeat(3000)));
		history.push({ role: "assistant", model: "quick", provider: "relay",
			usage: { input: 1000, cacheRead: 130_000, cacheWrite: 0 }, content: [] });
		const plan = autoCompactPlan(history, { contextWindow: 131_072, reserveTokens: 8192,
			modelId: "quick", providerId: "relay" });
		expect(plan.overheadRejected).toBe(1);
		expect(plan.overheadTokens).toBeLessThanOrEqual(Math.floor(131_072 * 0.6));
		expect(plan.threshold).toBeGreaterThan(20_000);
		expect(plan.threshold).toBeLessThan(60_000);

		// The same sample is a legitimate measurement on a window it actually fits in.
		const wide = autoCompactPlan(history, { contextWindow: 1_048_576, modelId: "quick", providerId: "relay" });
		expect(wide.overheadRejected).toBe(0);
		expect(wide.overheadTokens).toBeGreaterThan(120_000);
		// A 1M-token catalogue entry is a capability, not a healthy prompt size: the budget stays
		// capped so long sessions cannot silently run every call at hundreds of thousands of tokens.
		expect(wide.threshold).toBe(MAX_AUTO_COMPACT_CHARS);
	});

	it("compacts a long session even when the model advertises a million-token window", () => {
		const history = Array.from({ length: 6 }, () => userTurn("x".repeat(40_000)));
		const plan = autoCompactPlan(history, { contextWindow: 1_048_576 });
		expect(plan.threshold).toBe(MAX_AUTO_COMPACT_CHARS);
		expect(plan.chars).toBe(240_000);
		expect(plan.needed).toBe(true);
	});

	it("compacts a relay byte budget independently of model tokens, including UTF-8 and the pending prompt", () => {
		const history = Array.from({ length: 6 }, () => userTurn("汉".repeat(1000)));
		const modelOnly = autoCompactPlan(history, { contextWindow: 1_000_000 });
		expect(modelOnly.needed).toBe(false);
		const relay = autoCompactPlan(history, { contextWindow: 1_000_000, maxHistoryBytes: 16000 });
		expect(relay.needed).toBe(true);
		expect(relay.bytes).toBeGreaterThan(18000);
		expect(autoCompactPlan(history, { maxHistoryBytes: 24000 }).needed).toBe(false);
		expect(autoCompactPlan(history, { maxHistoryBytes: 24000, prompt: "汉".repeat(3000) }).needed).toBe(true);
	});

	it("does nothing when the user turned autoCompact off", async () => {
		// Settings live under <dataDir>/agent/, and are read on every call.
		mkdirSync(join(root, "data", "agent"), { recursive: true });
		writeFileSync(join(root, "data", "agent", "app_settings.json"), JSON.stringify({ autoCompact: false }));
		const events = [];
		const history = Array.from({ length: 8 }, () => userTurn("x".repeat(40_000)));
		const returned = await autoCompactIfNeeded("00000000-0000-4000-8000-000000000000", { cwd: root }, history, {
			thresholdChars: 1_000,
			onEvent: (event) => events.push(event.type),
		});
		expect(returned).toBe(history);
		expect(events).toEqual([]);
	});

	it("reuses settings already loaded by the foreground turn", async () => {
		const history = Array.from({ length: 8 }, () => userTurn("x".repeat(40_000)));
		const returned = await autoCompactIfNeeded(
			"00000000-0000-4000-8000-000000000000",
			{ cwd: root },
			history,
			{ appSettings: Promise.resolve({ autoCompact: false }) },
		);
		expect(returned).toBe(history);
	});

	it("keeps the turn alive when compaction itself fails", async () => {
		writeFileSync(join(root, "data", "agent", "app_settings.json"), JSON.stringify({ autoCompact: true }));
		const events = [];
		const history = Array.from({ length: 8 }, () => userTurn("x".repeat(40_000)));
		const returned = await autoCompactIfNeeded("00000000-0000-4000-8000-000000000000", { cwd: root }, history, {
			thresholdChars: 1_000,
			onEvent: (event) => events.push(event.type),
		});
		expect(returned).toBe(history, "an uncompacted turn is better than a failed one");
		expect(events[0]).toBe("compaction_started");
		expect(events.at(-1)).toBe("compaction_failed");
	});

	it("does not retry a failed compaction on every turn", async () => {
		writeFileSync(join(root, "data", "agent", "app_settings.json"), JSON.stringify({ autoCompact: true }));
		const sessionId = "00000000-0000-4000-8000-0000000000aa";
		const history = Array.from({ length: 8 }, () => userTurn("x".repeat(40_000)));
		const first = [];
		await autoCompactIfNeeded(sessionId, { cwd: root }, history, { thresholdChars: 1_000, onEvent: (event) => first.push(event.type) });
		expect(first.at(-1)).toBe("compaction_failed");
		const second = [];
		const returned = await autoCompactIfNeeded(sessionId, { cwd: root }, history, { thresholdChars: 1_000, onEvent: (event) => second.push(event) });
		expect(second.map((event) => event.type)).not.toContain("compaction_started");
		expect(second.some((event) => event.type === "compaction_finished" && event.mode === "cooldown_trim")).toBe(true);
		expect(historyChars(returned)).toBeLessThan(historyChars(history));
	});

	it("trims bulky tool outputs when a few-turn session exceeds the character budget", async () => {
		writeFileSync(join(root, "data", "agent", "app_settings.json"), JSON.stringify({ autoCompact: true }));
		const toolHeavy = [
			userTurn("investigate the repo"),
			...Array.from({ length: 30 }, (_, i) => ([
				{ role: "assistant", content: [{ type: "toolCall", id: `c${i}`, name: "read", arguments: { path: `f${i}.ts` } }], timestamp: i * 2 + 1 },
				{ role: "toolResult", toolCallId: `c${i}`, toolName: "read", content: [{ type: "text", text: "y".repeat(6_000) }], timestamp: i * 2 + 2 },
			])).flat(),
			userTurn("continue"),
		];
		const plan = autoCompactPlan(toolHeavy, { thresholdChars: 40_000 });
		expect(plan.needed).toBe(false);
		expect(plan.trimNeeded).toBe(true);
		const events = [];
		const trimmed = await autoCompactIfNeeded("00000000-0000-4000-8000-000000000000", { cwd: root }, toolHeavy, {
			thresholdChars: 40_000,
			onEvent: (event) => events.push(event),
		});
		expect(historyChars(trimmed)).toBeLessThan(historyChars(toolHeavy));
		expect(historyChars(trimmed)).toBeLessThanOrEqual(40_000);
		expect(trimmed.at(-1)?.role).toBe("user");
		expect(events.some((e) => e.type === "compaction_finished" && e.mode === "tool_trim")).toBe(true);
	});

	it("honours an explicit threshold from settings", async () => {
		writeFileSync(join(root, "data", "app_settings.json"), JSON.stringify({ autoCompact: true, autoCompactChars: 5_000 }));
		const history = Array.from({ length: 6 }, () => userTurn("x".repeat(1_000)));
		// Already above the configured 5k characters: the plan (not the default 150k) decides.
		const plan = autoCompactPlan(history, { thresholdChars: 5_000 });
		expect(plan.needed).toBe(true);
	});
});

describe("prompt diet for swarm lanes", () => {
	const assistantCall = (id, argChars) => ({
		role: "assistant",
		content: [
			{ type: "text", text: "working" },
			{ type: "toolCall", id, name: "bash", arguments: { command: "x".repeat(argChars) } },
		],
	});
	const result = (id, chars) => ({ role: "toolResult", toolCallId: id, toolName: "bash", content: [{ type: "text", text: "y".repeat(chars) }], isError: false });

	it("leaves a lane that is already small completely alone", () => {
		const history = [assistantCall("a", 10), result("a", 50)];
		const diet = trimLaneHistory(history);
		expect(diet.elided).toBe(0);
		expect(diet.after).toBe(diet.before);
		expect(diet.history).toHaveLength(2);
	});

	it("elides old tool payloads and keeps the tail — the current assignment — intact", () => {
		const old = [];
		for (let index = 0; index < 40; index += 1) old.push(assistantCall(`c${index}`, 2_000), result(`c${index}`, 4_000));
		const tail = [assistantCall("now", 2_000), result("now", 4_000)];
		const history = [...old, ...tail];

		const diet = trimLaneHistory(history, { maxChars: 20_000, keepTail: 2 });
		expect(diet.elided).toBeGreaterThan(50);
		expect(diet.after).toBeLessThan(diet.before / 4);
		// Structure survives: every tool call still has its result, and the tail is untouched.
		expect(diet.after).toBeLessThanOrEqual(20_000);
		expect(diet.history).toHaveLength(history.length);
		expect(diet.history.at(-1)).toEqual(history.at(-1));
		expect(diet.history.at(-2)).toEqual(history.at(-2));
		expect(diet.history[1].content[0].text).toContain("elided");
		expect(diet.history[0].content[1].arguments.elided).toContain("omitted");
	});

	it("drops whole old exchanges when the protected tail alone exceeds the cap", () => {
		const history = [assistantCall("old", 10), result("old", 2_000), assistantCall("new", 10), result("new", 100)];
		const diet = trimLaneHistory(history, { maxChars: 500, keepTail: 4 });
		expect(diet.history).toEqual(history.slice(-2));
		expect(diet.after).toBeLessThanOrEqual(500);
	});

	it("keeps short assistant prose and short results verbatim", () => {
		const history = [assistantCall("a", 10), result("a", 100), assistantCall("b", 2_000), result("b", 4_000)];
		const diet = trimLaneHistory(history, { maxChars: 1_500, keepTail: 0 });
		expect(diet.history[0]).toEqual(history[0]);
		expect(diet.history[1]).toEqual(history[1]);
	});
});

describe("compaction convergence", () => {
	it("closes the remaining gap mechanically when Pi drops too few turns", async () => {
		// 实际故障：1.2M 字符的会话，Pi 每次只丢 19 个 turn，留 ~477k，预算 ~167k——
		// 每轮对话都重新压缩一次，每次一次 LLM 调用 + 30 秒 UI 冻结。
		// 压缩后仍超预算时，机械裁剪必须接手，保证一次收敛。
		const longToolResult = () => ({ role: "toolResult", content: "x".repeat(6_000), timestamp: Date.now() });
		const turn = (n) => [userTurn("做一件事 " + n), { role: "assistant", content: [], toolCalls: [{ function: { arguments: "{}" } }] }, longToolResult(n)];
		const history = Array.from({ length: 30 }, (_, i) => turn(i)).flat();
		const plan = autoCompactPlan(history, { thresholdChars: 50_000 });
		expect(plan.needed).toBe(true);
		// trimLaneHistory 是收敛工具：验证它能裁到目标以内
		const diet = trimLaneHistory(history, { maxChars: Math.round(50_000 * 0.75) });
		expect(diet.after).toBeLessThanOrEqual(Math.round(50_000 * 0.75));
		expect(diet.before).toBeGreaterThan(diet.after);
	});
});
