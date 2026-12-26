import { describe, expect, it } from "vitest";
import type { ConversationMessage } from "../types";
import { collapseDuplicateUserTurns, withOptimisticMessage } from "./feed-dedupe";

const user = (text: string): ConversationMessage => ({ role: "user", content: text, timestamp: 1 });
const assistant = (text: string): ConversationMessage => ({ role: "assistant", content: text, timestamp: 2 });

describe("optimistic message", () => {
	it("is shown while the journal does not have it yet", () => {
		const stored = [user("上一句"), assistant("好的")];
		expect(withOptimisticMessage(stored, user("新的一句"))).toHaveLength(3);
	});

	it("disappears once the journal contains the same user text", () => {
		const stored = [user("上一句"), assistant("好的"), user("新的一句")];
		expect(withOptimisticMessage(stored, user("新的一句"))).toHaveLength(3);
	});

	it("never dedupes against a different user message", () => {
		const stored = [user("完全不同的一句")];
		expect(withOptimisticMessage(stored, user("新的一句"))).toHaveLength(2);
	});
});

describe("duplicate user turns", () => {
	it("collapses two identical consecutive user messages", () => {
		const messages = [user("重复消息"), user("重复消息"), assistant("收到")];
		expect(collapseDuplicateUserTurns(messages)).toHaveLength(2);
	});

	it("keeps intentional repeats separated by an assistant turn", () => {
		const messages = [user("再来一次"), assistant("好的"), user("再来一次")];
		expect(collapseDuplicateUserTurns(messages)).toHaveLength(3);
	});

	it("leaves unrelated messages untouched", () => {
		const messages = [user("a"), assistant("b"), user("c")];
		expect(collapseDuplicateUserTurns(messages)).toEqual(messages);
	});
});

describe("attachment-only optimistic messages", () => {
	const imageOnly: ConversationMessage = {
		role: "user",
		content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "AAA" } }],
		timestamp: 3,
	} as unknown as ConversationMessage;

	it("is shown immediately even though it has no text", () => {
		const stored = [user("上一句"), assistant("好的")];
		expect(withOptimisticMessage(stored, imageOnly)).toHaveLength(3);
	});

	it("gives way to the stored copy once the journal has the attachment turn", () => {
		const stored = [user("上一句"), assistant("好的"), { ...imageOnly, timestamp: 4 }];
		expect(withOptimisticMessage(stored, imageOnly)).toHaveLength(3);
	});

	it("is never collapsed away by the duplicate-turn guard", () => {
		expect(collapseDuplicateUserTurns([imageOnly, { ...imageOnly }])).toHaveLength(2);
	});
});

describe("withOptimisticMessage match window", () => {
	const optimistic = { role: "user" as const, content: "帮我看看这个项目", timestamp: 1000 };
	const userMsg = (text: string, ts: number) => ({ role: "user" as const, content: text, timestamp: ts, entryId: `e-${ts}` });
	const toolResult = (ts: number) => ({ role: "toolResult" as const, content: "ok", timestamp: ts, entryId: `t-${ts}` });

	it("recognises the stored message even after a long tool exchange pushed it beyond the tail", () => {
		// 一轮 agent 任务：用户消息之后跟了一长串工具结果和 assistant 调用，
		// 用户消息早已不在「最后 4 条」里——旧实现会把它当成「还没落盘」，
		// 把乐观副本再追加一次，屏幕上出现幻影消息盖在最新内容之后。
		const messages = [
			userMsg("之前的话题", 500),
			userMsg("帮我看看这个项目", 1000),
			...Array.from({ length: 10 }, (_, i) => toolResult(1100 + i)),
		];
		expect(withOptimisticMessage(messages, optimistic)).toEqual(messages);
	});

	it("still appends the optimistic copy when the journal genuinely lacks it", () => {
		const messages = [userMsg("别的话题", 500)];
		const merged = withOptimisticMessage(messages, optimistic);
		expect(merged).toHaveLength(2);
		expect(merged[1].content).toBe("帮我看看这个项目");
	});
});
