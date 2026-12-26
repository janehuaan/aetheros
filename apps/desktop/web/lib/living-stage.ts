import type { PetStatus } from "../components/pet/desktop-pet";
import { contentText, visibleMessageText, type ActionChainItem } from "./helpers";
import type { TurnProgress } from "./turn-progress";
import type { ConversationMessage, RunningTool } from "../types";

export interface StageBeat {
	index: number;
	title: string;
	spokenLine: string;
	markdown: string;
	hasRichBlock: boolean;
}

export interface LiveMurmurState {
	pose: PetStatus;
	badge: string;
	murmur: string;
	detail?: string;
}

export type StageFeedItem =
	| { kind: "user"; message: ConversationMessage; index: number }
	| {
			kind: "assistant";
			message: ConversationMessage;
			index: number;
			reasoning?: string;
			isLastAssistantMessage: boolean;
			isLatestAssistant: boolean;
	  }
	| { kind: "actions"; id: string; actions: ActionChainItem[]; reasoning: string[] };

export interface StageScene {
	id: string;
	sceneNumber: number;
	title: string;
	userItem?: { message: ConversationMessage; index: number; key: string };
	actions: ActionChainItem[];
	actionReasonings: string[];
	hasActions: boolean;
	isLastActions: boolean;
	assistantItem?: {
		message: ConversationMessage;
		index: number;
		key: string;
		reasoning?: string;
		text: string;
		isLastAssistantMessage: boolean;
		isLatestAssistant: boolean;
	};
}

const READING_TOOL_RE = /read|search|grep|find|list|view|glob|fetch|web|browse|inspect|outline|status|diff|log|memory/i;

export function stripMarkdownForSpeech(raw: string): string {
	return raw
		.replace(/```[\s\S]*?```/g, " ")
		.replace(/`([^`]+)`/g, "$1")
		.replace(/!\[[^\]]*\]\([^)]+\)/g, " ")
		.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
		.replace(/^\s*#{1,6}\s+/gm, "")
		.replace(/^\s*[-*•>]\s+/gm, "")
		.replace(/\*\*([^*]+)\*\*/g, "$1")
		.replace(/__([^_]+)__/g, "$1")
		.replace(/\*([^*]+)\*/g, "$1")
		.replace(/\s+/g, " ")
		.trim();
}

export function extractSpokenSubtitle(rawText: string, maxLen = 96): string {
	const text = rawText.trim();
	if (!text) return "";
	// Look for explicit summary/conclusion line first
	const explicit = /(?:一句话总结|结论|核心结论|总结|核心是)[:：]\s*([^\n]+)/.exec(text);
	const candidate = explicit?.[1]
		? stripMarkdownForSpeech(explicit[1])
		: stripMarkdownForSpeech(
				text
					.replace(/```[\s\S]*?```/g, "")
					.split(/\n+/)
					.map((l) => l.trim())
					.find((l) => l.length > 0 && !/^#{1,6}\s/.test(l) && !/^\|/.test(l) && !/^---+$/.test(l)) ?? "",
			);
	if (!candidate) return "";
	const firstSentence = candidate.split(/(?<=[。！？!?])\s*/)[0] ?? candidate;
	const picked = firstSentence.length >= 12 ? firstSentence : candidate;
	return picked.length > maxLen ? `${picked.slice(0, maxLen - 1)}…` : picked;
}

/**
 * Split an assistant reply into rhythmic Keynote / Visual-Novel "beats" so
 * long responses unfold step-by-step instead of hitting the user as a wall of text.
 */
export function parseStageBeats(rawText: string): StageBeat[] {
	const trimmed = rawText.trim();
	if (!trimmed) return [];

	const lines = trimmed.replace(/\r\n/g, "\n").split("\n");
	const sections: Array<{ title: string; lines: string[] }> = [];
	let currentTitle = "核心回应";
	let currentLines: string[] = [];
	let inFence = false;

	const flush = () => {
		const body = currentLines.join("\n").trim();
		if (body) sections.push({ title: currentTitle, lines: [...currentLines] });
		currentLines = [];
	};

	for (const line of lines) {
		const t = line.trim();
		if (t.startsWith("```")) {
			inFence = !inFence;
			currentLines.push(line);
			continue;
		}
		if (!inFence) {
			const atx = /^#{1,3}\s+(.+?)\s*#*\s*$/.exec(t);
			const cnNum = /^(?:\*\*)?([一二三四五六七八九十]+[、.．]\s*[^*\n]{2,28})(?:\*\*)?$/.exec(t);
			const nextHeading = atx?.[1] ?? cnNum?.[1];
			if (nextHeading) {
				flush();
				currentTitle = stripMarkdownForSpeech(nextHeading).slice(0, 26) || "下一节";
				currentLines.push(line);
				continue;
			}
		}
		currentLines.push(line);
	}
	flush();

	// If only 1 section or short overall text, keep a single unified beat
	if (sections.length <= 1 || trimmed.length < 220) {
		return [
			{
				index: 0,
				title: sections[0]?.title ?? "回应",
				spokenLine: extractSpokenSubtitle(trimmed),
				markdown: trimmed,
				hasRichBlock: /```(?:aether-widget|ui|widget|chart|metrics|choice|steps|cards|mermaid|html|svg)\b/i.test(trimmed) || /\|.+\|\n\|[\s:-]+\|/.test(trimmed),
			},
		];
	}

	return sections.map((sec, idx) => {
		const md = sec.lines.join("\n").trim();
		const bodyWithoutFirstHeading = sec.lines.slice(1).join("\n").trim() || md;
		// The subtitle strip sits directly above the body that renders this same beat. When the
		// spoken line is just the body's opening sentence, the user reads the same words twice in
		// a row on screen — so fall back to the closing sentence, which is the takeaway instead
		// of a repeat of what is about to be read.
		const spoken = extractSpokenSubtitle(bodyWithoutFirstHeading);
		const spokenStartsBody = spoken && normalizeForDup(md).startsWith(normalizeForDup(spoken));
		const closingLine = extractSpokenSubtitle(closingSentences(bodyWithoutFirstHeading), 96) || sec.title;
		return {
			index: idx,
			title: sec.title,
			spokenLine: spokenStartsBody ? closingLine : spoken || sec.title,
			markdown: md,
			hasRichBlock: /```(?:aether-widget|ui|widget|chart|metrics|choice|steps|cards|mermaid|html|svg)\b/i.test(md) || /\|.+\|\n\|[\s:-]+\|/.test(md),
		};
	});
}

function normalizeForDup(value: string): string {
	return value.replace(/\s+/g, " ").trim().slice(0, 60);
}

/** The last one or two sentences of a section — usually where the conclusion lands. */
function closingSentences(text: string): string {
	const sentences = text.split(/(?<=[。！？!?])\s*/).filter((sentence) => sentence.trim().length > 0);
	return sentences.slice(-2).join(" ");
}

function summarizeToolTarget(tool: RunningTool): string {
	const args = tool.args && typeof tool.args === "object" ? (tool.args as Record<string, unknown>) : undefined;
	const raw =
		(typeof args?.path === "string" && args.path) ||
		(typeof args?.file_path === "string" && args.file_path) ||
		(typeof args?.command === "string" && args.command) ||
		(typeof args?.query === "string" && args.query) ||
		(typeof args?.url === "string" && args.url) ||
		"";
	if (!raw) return tool.toolName;
	const clean = raw.replace(/\s+/g, " ").trim();
	if (clean.includes("/") && !clean.includes(" ")) {
		return clean.split("/").filter(Boolean).at(-1) ?? clean;
	}
	return clean.length > 36 ? `${clean.slice(0, 35)}…` : clean;
}

/**
 * Derive Sakurana's real-time pose and natural spoken murmur from live execution telemetry.
 */
export function deriveLiveMurmur({
	isWorking,
	turnProgress,
	runningTools,
	latestReasoning,
	latestStreamText,
	hasError,
	hasPendingUi,
	justSteered,
}: {
	isWorking: boolean;
	turnProgress?: TurnProgress;
	runningTools: RunningTool[];
	latestReasoning?: string;
	latestStreamText?: string;
	hasError?: boolean;
	hasPendingUi?: boolean;
	justSteered?: boolean;
}): LiveMurmurState {
	if (hasPendingUi) {
		return {
			pose: "surprised",
			badge: "等你拍板",
			murmur: "这里需要你帮我定一下方向，点一个选项我就继续～",
		};
	}

	if (justSteered && isWorking) {
		return {
			pose: "surprised",
			badge: "收到插话",
			murmur: "收到！马上按你的新思路拐弯～",
		};
	}

	if (!isWorking) {
		if (hasError) {
			return {
				pose: "surprised",
				badge: "遇到小状况",
				murmur: "刚才这一步卡住了，要不要点一下重试或者换个方式？",
			};
		}
		if (latestStreamText) {
			return {
				pose: "done",
				badge: "本幕就绪",
				murmur: extractSpokenSubtitle(latestStreamText, 88) || "整理好了，看看这一幕～",
			};
		}
		return {
			pose: "greeting",
			badge: "在场待命",
			murmur: "随时说一句，或者把文件丢给我，我就在这儿陪你一起做～",
		};
	}

	// Active running tool takes spotlight
	const activeTool = runningTools[0];
	if (activeTool) {
		const isReading = READING_TOOL_RE.test(activeTool.toolName);
		const target = summarizeToolTarget(activeTool);
		const verb = isReading
			? activeTool.toolName.includes("web") || activeTool.toolName.includes("search")
				? "正在搜"
				: "正在翻看"
			: activeTool.toolName === "bash"
				? "正在跑命令"
				: "正在处理";
		return {
			pose: isReading ? "reading" : "working",
			badge: isReading ? "查阅线索" : "动手中",
			murmur: `${verb} ${target}…`,
			detail: turnProgress?.toolCount ? `本轮第 ${turnProgress.toolCount} 步工具` : undefined,
		};
	}

	// Live streaming text
	if (latestStreamText && latestStreamText.trim().length > 8) {
		const tail = extractSpokenSubtitle(latestStreamText, 92);
		return {
			pose: "working",
			badge: "正在讲述",
			murmur: tail || "正在组织这一幕的内容…",
		};
	}

	// Live thinking stream
	if (latestReasoning && latestReasoning.trim().length > 4) {
		const lines = latestReasoning
			.split("\n")
			.map((l) => l.trim())
			.filter(Boolean);
		const fresh = lines.at(-1) ?? "";
		const clean = stripMarkdownForSpeech(fresh);
		return {
			pose: "thinking",
			badge: "推演中",
			murmur: clean ? (clean.length > 84 ? `${clean.slice(0, 83)}…` : clean) : "正在梳理思路…",
			detail: "随时可以在下方插嘴改方向",
		};
	}

	return {
		pose: "thinking",
		badge: "思考中",
		murmur: turnProgress?.label ? `正在${turnProgress.label}…` : "让我想想怎么给你弄最好…",
		detail: "不用干等，随时能插话纠偏",
	};
}

/**
 * Group linear feedItems into discrete dramatic "Scenes" (user cue + behind-the-scenes actions + assistant stage reply).
 */
export function buildStageScenes(
	feedItems: StageFeedItem[],
	stableKeyFn: (message: ConversationMessage, index: number) => string,
	lastActionsId?: string,
): StageScene[] {
	const scenes: StageScene[] = [];
	let current: StageScene | null = null;

	const ensureScene = (fallbackId: string): StageScene => {
		if (!current) {
			current = {
				id: fallbackId,
				sceneNumber: scenes.length + 1,
				title: "对话开场",
				actions: [],
				actionReasonings: [],
				hasActions: false,
				isLastActions: false,
			};
			scenes.push(current);
		}
		return current;
	};

	for (const item of feedItems) {
		if (item.kind === "user") {
			const key = stableKeyFn(item.message, item.index);
			const raw = visibleMessageText(contentText(item.message.content)).replace(/\s+/g, " ").trim();
			const title = raw ? (raw.length > 22 ? `${raw.slice(0, 21)}…` : raw) : "附件场景";
			current = {
				id: `scene-${key}`,
				sceneNumber: scenes.length + 1,
				title,
				userItem: { message: item.message, index: item.index, key },
				actions: [],
				actionReasonings: [],
				hasActions: false,
				isLastActions: false,
			};
			scenes.push(current);
			continue;
		}
		if (item.kind === "actions") {
			const scene = ensureScene(`scene-${item.id}`);
			scene.actions.push(...item.actions);
			scene.actionReasonings.push(...item.reasoning);
			scene.hasActions = true;
			if (item.id === lastActionsId) scene.isLastActions = true;
			continue;
		}
		if (item.kind === "assistant") {
			const scene = ensureScene(`scene-asst-${item.index}`);
			const key = stableKeyFn(item.message, item.index);
			const text = visibleMessageText(contentText(item.message.content));
			// If a scene already had an assistant message (e.g. multi-part reply), merge text cleanly or keep latest
			if (scene.assistantItem && text) {
				scene.assistantItem = {
					message: item.message,
					index: item.index,
					key,
					reasoning: [scene.assistantItem.reasoning, item.reasoning].filter(Boolean).join("\n\n") || undefined,
					text: scene.assistantItem.text ? `${scene.assistantItem.text}\n\n${text}` : text,
					isLastAssistantMessage: item.isLastAssistantMessage,
					isLatestAssistant: item.isLatestAssistant,
				};
			} else {
				scene.assistantItem = {
					message: item.message,
					index: item.index,
					key,
					reasoning: item.reasoning,
					text,
					isLastAssistantMessage: item.isLastAssistantMessage,
					isLatestAssistant: item.isLatestAssistant,
				};
			}
		}
	}

	return scenes;
}

/* ── Optional Native Web Speech Synthesis (for Sakurana voice presence) ─── */

export function stopStageSpeech(): void {
	if (typeof window === "undefined" || !("speechSynthesis" in window)) return;
	try {
		window.speechSynthesis.cancel();
	} catch {
		// ignore browser synthesis errors
	}
}

export function speakStageText(rawText: string): boolean {
	if (typeof window === "undefined" || !("speechSynthesis" in window)) return false;
	const clean = stripMarkdownForSpeech(rawText).slice(0, 260);
	if (!clean) return false;
	try {
		window.speechSynthesis.cancel();
		const utterance = new SpeechSynthesisUtterance(clean);
		utterance.lang = "zh-CN";
		utterance.rate = 1.06;
		utterance.pitch = 1.05;
		const voices = window.speechSynthesis.getVoices?.() ?? [];
		const zhVoice =
			voices.find((v) => /zh[-_]?CN/i.test(v.lang) && /tingting|meijia|sinji|xiaoxiao|yunxi|neural|natural/i.test(v.name)) ??
			voices.find((v) => /zh[-_]?CN/i.test(v.lang)) ??
			voices.find((v) => /^zh/i.test(v.lang));
		if (zhVoice) utterance.voice = zhVoice;
		window.speechSynthesis.speak(utterance);
		return true;
	} catch {
		return false;
	}
}
