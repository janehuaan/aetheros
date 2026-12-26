import type { ConversationMessage } from "../types";
import { contentText, conversationContentMatches } from "./helpers";

function userText(message: ConversationMessage): string {
	return contentText(message.content).trim();
}

/**
 * 乐观消息只在「日志里还没有它」时展示。
 *
 * 发送后前端会立刻插入一条乐观用户消息，而权威版本要等会话日志落盘、重新拉取
 * 才出现；两者同时存在的那一小段时间就是用户看到的「同一条消息显示两次」。
 * 这里按内容比对尾部几条用户消息，一旦日志里已经有了就丢掉乐观版本。
 */
export function withOptimisticMessage(
	messages: ConversationMessage[],
	optimistic?: ConversationMessage,
): ConversationMessage[] {
	if (!optimistic) return messages;
	// 纯附件消息（只有图片、没有文字）也要立刻显示：它没有文本可比对，
	// 只能在日志里已经出现「同样没有文本的用户消息」时才让位给权威版本。
	//
	// 匹配范围是「发送时刻之后到达的全部消息」，不是尾部固定几条。一轮 agent 任务的
	// assistant 调用和工具结果通常远超 4 条，只要用户消息被挤出窗口，乐观副本就会被
	// 再次追加到末尾——屏幕上出现一条幻影消息盖在最新内容之后，舞台也会为它建出
	// 一个幻影场景，而日志里真正的那条反而不显示。
	const sentAt = optimistic.timestamp;
	const alreadyStored = messages.some(
		(message) => message.role === "user" &&
			(sentAt === undefined || message.timestamp === undefined || message.timestamp >= sentAt) &&
			conversationContentMatches(message.content, optimistic.content),
	);
	return alreadyStored ? messages : [...messages, optimistic];
}

/**
 * 兜底去重：日志里连续两条内容完全相同的用户消息只保留一条。
 *
 * 正常路径不会产生这种数据；但重试、重复投递或调度与普通发送并发时可能出现，
 * 显示层不该把它当成两轮对话。
 */
export function collapseDuplicateUserTurns(
	messages: ConversationMessage[],
): ConversationMessage[] {
	const result: ConversationMessage[] = [];
	for (const message of messages) {
		const previous = result[result.length - 1];
		if (
			previous &&
			message.role === "user" &&
			previous.role === "user" &&
			message.timestamp === previous.timestamp &&
			userText(message) === userText(previous) &&
			userText(message) !== ""
		) {
			continue;
		}
		result.push(message);
	}
	return result;
}
