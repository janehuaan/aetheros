import { readFileSync } from "node:fs";
import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ReferenceWorkspacePreview } from "./workspace-preview";

const noop = () => {};
const props: ComponentProps<typeof ReferenceWorkspacePreview> = {
	projectInstances: [], chatInstances: [], conversationTitles: {}, runningTools: [], memoryEntries: [], memoryCount: 0,
	modelOptions: [], loadingModels: false, configuring: false, sending: false, appMode: "chat", slashCommands: [],
	onSelectConversation: noop, onOpenProject: noop, onNewProjectSession: noop, onNewConversation: noop, onOpenSettings: noop,
	onSend: async () => {}, onAbort: noop, onRemember: noop, onCreateTaskFromChat: noop, onModelChange: noop,
	onThinkingLevelChange: noop, onAppModeChange: noop, onNavigate: noop,
	onRemoveProject: noop,
};

function nav(activeView: string): string {
	const html = renderToStaticMarkup(createElement(ReferenceWorkspacePreview, { ...props, activeView }));
	return html.match(/<nav class="pa-nav-group">([\s\S]*?)<\/nav>/)?.[1] ?? "";
}

describe("single project tree", () => {
	it("dedupes project sessions and caps each project at three entries", () => {
		const now = new Date().toISOString();
		const projectInstances = Array.from({ length: 5 }, (_, index) => ({
			id: `project-session-${index}`,
			label: `project-session-${index}`,
			status: "stopped" as const,
			mode: "code" as const,
			cwd: "/work/alpha",
			createdAt: now,
		}));
		const chatInstances = [
			...projectInstances,
			{
				id: "free-chat",
				label: "free-chat",
				status: "stopped" as const,
				mode: "work" as const,
				cwd: "/work/free",
				createdAt: now,
			},
		];
		const html = renderToStaticMarkup(
			createElement(ReferenceWorkspacePreview, {
				...props,
				activeView: "chat",
				selectedInstanceId: "project-session-4",
				projectInstances,
				chatInstances,
			}),
		);
		expect(html).toContain("项目工程 (1)");
		expect(html).toContain("title=\"移除项目\"");
		expect(html).toContain("还有 2 条");
		expect(html.match(/class="pa-project-session-item /g) ?? []).toHaveLength(3);
		expect(html).toContain("project-session-4");
		// The five project sessions must not be repeated in the ungrouped list.
		expect(html).toContain("未归类会话 (1)");
		expect(html).toContain("free-chat");
	});
});

describe("ungrouped conversations", () => {
	it("sorts by timestamp, caps at five, and keeps the selected one", () => {
		const now = Date.now();
		const chatInstances = Array.from({ length: 7 }, (_, index) => ({
			id: `free-${index}`,
			label: `free-${index}`,
			status: "stopped" as const,
			mode: "work" as const,
			cwd: `/work/free-${index}`,
			createdAt: new Date(now - index * 1000).toISOString(),
			lastSeenAt: new Date(now - index * 1000).toISOString(),
		}));
		const html = renderToStaticMarkup(
			createElement(ReferenceWorkspacePreview, {
				...props,
				activeView: "chat",
				selectedInstanceId: "free-6",
				projectInstances: [],
				chatInstances,
			}),
		);
		expect(html).toContain("未归类会话 (7)");
		expect(html).toContain("显示全部 7 条");
		expect(html.match(/class="pa-recent-item /g) ?? []).toHaveLength(5);
		expect(html).toContain("free-6");
		expect(html.indexOf("free-0")).toBeLessThan(html.indexOf("free-3"));
	});

	it("lists them newest first", () => {
		const now = Date.now();
		const chatInstances = [
			{ id: "old", label: "old", status: "stopped" as const, mode: "work" as const, lastSeenAt: new Date(now - 2000).toISOString() },
			{ id: "new", label: "new", status: "stopped" as const, mode: "work" as const, lastSeenAt: new Date(now).toISOString() },
		];
		const html = renderToStaticMarkup(
			createElement(ReferenceWorkspacePreview, {
				...props,
				activeView: "chat",
				selectedInstanceId: "new",
				projectInstances: [],
				chatInstances,
			}),
		);
		expect(html.indexOf("new")).toBeLessThan(html.indexOf("old"));
	});
});

describe("primary navigation keyboard accessibility", () => {
	it("renders all eight navigation actions as native focusable buttons", () => {
		const html = nav("today");
		expect(html.match(/<button type="button"/g)).toHaveLength(8);
		expect(html).not.toContain('<div class="pa-nav-item');
		expect(html).not.toContain('tabindex="-1"');
		for (const label of ["今日", "对话", "目标", "项目", "记忆", "活动", "定时任务", "智能体"]) expect(html).toContain(label);
	});

	it.each(["today", "chat", "projects", "git", "tasks"])("marks exactly one current page for %s", (view) => {
		expect(nav(view).match(/aria-current="page"/g)).toHaveLength(1);
	});

	it("resets native button presentation and supplies a visible focus ring", () => {
		const css = readFileSync(new URL("../../../styles/personal-assistant.css", import.meta.url), "utf8");
		const rule = css.match(/\.pa-nav-item \{([^}]+)\}/)?.[1] ?? "";
		expect(rule).toContain("background: transparent");
		expect(rule).toContain("border: 0");
		expect(rule).toContain("font-family: inherit");
		expect(css).toMatch(/\.pa-nav-item:focus-visible\s*\{[^}]*outline: 2px solid var\(--accent\)/);
	});
});
