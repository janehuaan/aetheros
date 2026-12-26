import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { buildStageScenes, deriveLiveMurmur, extractSpokenSubtitle, parseStageBeats } from "./living-stage";
import { ReferenceWorkspacePreview } from "../components/surfaces/workspace/workspace-preview";

const noop = () => {};

const baseProps: ComponentProps<typeof ReferenceWorkspacePreview> = {
	projectInstances: [],
	chatInstances: [],
	conversationTitles: {},
	runningTools: [],
	memoryEntries: [],
	memoryCount: 0,
	modelOptions: [],
	loadingModels: false,
	configuring: false,
	sending: false,
	appMode: "chat",
	slashCommands: [],
	onSelectConversation: noop,
	onOpenProject: noop,
	onNewProjectSession: noop,
	onNewConversation: noop,
	onOpenSettings: noop,
	onSend: async () => {},
	onAbort: noop,
	onRemember: noop,
	onCreateTaskFromChat: noop,
	onModelChange: noop,
	onThinkingLevelChange: noop,
	onAppModeChange: noop,
	onNavigate: noop,
};

describe("Living Stage & Co-Presence engine", () => {
	it("splits long multi-section replies into Keynote beats and extracts punchy spoken subtitles", () => {
		const reply = [
			"## 一、当前诊断",
			"目前内存非常健康，67% 空闲，swap 仅 446MB，没有任何限流迹象。我们可以继续往下看具体占用来源和建议。",
			"",
			"## 二、占用明细",
			"| 进程 | 内存 |",
			"| --- | --- |",
			"| Antigravity | 1.5 GB |",
			"| WeChat | 1.1 GB |",
			"",
			"## 三、我的建议",
			"一句话总结：现在什么都不用动，只有 Downloads 里的两个 dmg 可删。",
			"- A: 只删 Downloads 里的两个 dmg",
			"- B: 什么都不动 (我的推荐)",
		].join("\n");

		const beats = parseStageBeats(reply);
		expect(beats).toHaveLength(3);
		expect(beats[0]?.title).toContain("当前诊断");
		expect(beats[1]?.hasRichBlock).toBe(true);
		expect(beats[2]?.spokenLine).toContain("现在什么都不用动");

		expect(parseStageBeats("好的，这就帮你处理。")).toHaveLength(1);
		expect(extractSpokenSubtitle("结论：直接用方案 B 最稳妥。")).toContain("直接用方案 B 最稳妥");
	});

	it("derives natural live murmurs and poses from running tools, reasoning, steering, and pending decisions", () => {
		expect(
			deriveLiveMurmur({
				isWorking: true,
				runningTools: [
					{
						toolCallId: "t1",
						toolName: "read_file",
						status: "running",
						args: { path: "/repo/apps/desktop/web/App.tsx" },
						startedAt: Date.now(),
						updatedAt: Date.now(),
					},
				],
			}),
		).toMatchObject({ pose: "reading", murmur: expect.stringContaining("App.tsx") });

		expect(
			deriveLiveMurmur({
				isWorking: true,
				runningTools: [],
				justSteered: true,
			}),
		).toMatchObject({ pose: "surprised", badge: "收到插话" });

		expect(
			deriveLiveMurmur({
				isWorking: true,
				runningTools: [],
				hasPendingUi: true,
			}),
		).toMatchObject({ pose: "surprised", badge: "等你拍板" });
	});

	it("groups linear feed items into numbered scenes and renders LivingStageView with filmstrip, beats, and live interrupt bar", () => {
		const scenes = buildStageScenes(
			[
				{ kind: "user", message: { role: "user", content: "帮我诊断 macOS 内存压力" }, index: 0 },
				{ kind: "assistant", message: { role: "assistant", content: "## 一、诊断\n一切正常。\n\n## 二、建议\n无需清理，空间充足，现在运行状态非常流畅稳定，没有任何内存压力问题。" }, index: 1, isLastAssistantMessage: true, isLatestAssistant: true },
			],
			(_m, idx) => `k-${idx}`,
		);
		expect(scenes).toHaveLength(1);
		expect(scenes[0]?.sceneNumber).toBe(1);
		expect(scenes[0]?.title).toContain("macOS 内存压力");

		const stageHtml = renderToStaticMarkup(
			createElement(ReferenceWorkspacePreview, {
				...baseProps,
				defaultChatViewMode: "stage",
				sending: true,
				conversation: {
					instance: { id: "s1", mode: "work", status: "online" },
					state: { thinkingLevel: "off", isStreaming: true, isCompacting: false, sessionId: "s1", messageCount: 2, pendingMessageCount: 0 },
					messages: [
						{ role: "user", entryId: "u1", content: "帮我诊断 macOS 内存压力" },
						{
							role: "assistant",
							entryId: "a1",
							content: "正在检查内存状态…",
						},
					],
				},
			}),
		);

		expect(stageHtml).toContain("ls-stage");
		expect(stageHtml).toContain("pa-unified-chat-header");
		expect(stageHtml).not.toContain("pa-sidebar-restore-bar");
		expect(stageHtml).toContain("ls-filmstrip-bar is-header-embedded");
		expect(stageHtml.match(/ls-filmstrip-bar/g)).toHaveLength(1);
		expect(stageHtml.indexOf("ls-filmstrip-bar")).toBeLessThan(stageHtml.indexOf("ls-stage"));
		expect(stageHtml).toContain("ls-presence-strip");
		expect(stageHtml).toContain("ls-live-interrupt-bar");
		expect(stageHtml).toContain("先说结论");
		expect(stageHtml).toContain("桌面伴侣");
	});
});

describe("stage subtitle deduplication", () => {
	it("prefers the closing sentence when the spoken line would repeat the body opening", () => {
		// The subtitle strip sits right above the rendered beat; when the spoken line is the body's
		// own opening sentence the user reads the same words twice in a row.
		const body = [
			"这是你反复强调的那条。我跑测试的顺序是：",
			"",
			"1. 先跑错目录得出假红灯",
			"2. 再切正确目录跑绿",
			"",
			"结论：绿了之后还继续查，才是这一步的真正区别。",
		].join("\n");
		const [beat] = parseStageBeats(`# 分镜\n${body}`);
		// The subtitle must not be the same sentence the body opens with.
		expect(beat.spokenLine.startsWith("这是你反复强调的那条")).toBe(false);
		expect(beat.spokenLine).toContain("绿了之后");
	});

	it("keeps a spoken line that adds information instead of repeating the opening", () => {
		const body = "这张图里有两个标注错误，其中一个会影响构建。";
		const [beat] = parseStageBeats(body);
		expect(beat.spokenLine).toBe("这张图里有两个标注错误，其中一个会影响构建。");
	});
});
