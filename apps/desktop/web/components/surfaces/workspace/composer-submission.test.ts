import { createElement, type ComponentProps } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The component is intentionally invoked as a function: this tiny hook harness lets the
// test exercise its returned JSX callbacks without adding a DOM/testing-library dependency.
type HookHarness = { index: number; states: unknown[] };
let harness: HookHarness = { index: 0, states: [] };

vi.mock("react", async () => {
	const actual = await vi.importActual<typeof import("react")>("react");
	return {
		...actual,
		useState: <T,>(initial: T | (() => T)) => {
			const index = harness.index++;
			if (!(index in harness.states)) harness.states[index] = typeof initial === "function" ? (initial as () => T)() : initial;
			return [harness.states[index] as T, (next: T | ((previous: T) => T)) => {
				harness.states[index] = typeof next === "function" ? (next as (previous: T) => T)(harness.states[index] as T) : next;
			}] as const;
		},
		useRef: <T,>(value: T) => ({ current: value }),
		useEffect: () => undefined,
		useLayoutEffect: () => undefined,
		useMemo: <T,>(factory: () => T) => factory(),
		useCallback: <T extends (...args: never[]) => unknown>(callback: T) => callback,
	};
});

import { ReferenceWorkspacePreview, sendMessageAction } from "./workspace-preview";
import { draftStore } from "../../../lib/draft-store";
import type { DocumentAttachment, ImageAttachment } from "../../../lib/app-types";
import { WorkspacePanelControls } from "./panel-controls";

const document: DocumentAttachment = { id: "doc-1", name: "notes.md", text: "private document body", path: "/workspace/notes.md" };
const image: ImageAttachment = { id: "image-1", name: "photo.png", type: "image", mimeType: "image/png", data: "AAAA" };
const noop = () => {};
const baseProps: ComponentProps<typeof ReferenceWorkspacePreview> = {
	projectInstances: [], chatInstances: [], conversationTitles: {}, runningTools: [], memoryEntries: [], memoryCount: 0,
	modelOptions: [], loadingModels: false, configuring: false, sending: false, appMode: "chat", slashCommands: [],
	onSelectConversation: noop, onOpenProject: noop, onNewProjectSession: noop, onNewConversation: noop, onOpenSettings: noop,
	onSend: async () => {}, onAbort: noop, onRemember: noop, onCreateTaskFromChat: noop, onModelChange: noop,
	onThinkingLevelChange: noop, onAppModeChange: noop, onNavigate: noop,
};

type Tree = { type?: unknown; props?: Record<string, unknown>; [key: string]: unknown };
function walk(node: unknown, visit: (element: Tree) => void): void {
	if (!node) return;
	if (Array.isArray(node)) { node.forEach((child) => walk(child, visit)); return; }
	if (typeof node !== "object") return;
	const element = node as Tree;
	if (element.props) visit(element);
	if (element.type === WorkspacePanelControls) {
		walk(WorkspacePanelControls(element.props as ComponentProps<typeof WorkspacePanelControls>), visit);
	}
	if (element.props?.children) walk(element.props.children, visit);
}
function buttonByTitle(tree: unknown, titlePart: string): Tree {
	let found: Tree | null = null;
	walk(tree, (element) => {
		if (element.type === "button" && String(element.props?.title ?? "").includes(titlePart)) found = element;
	});
	if (!found) throw new Error(`button containing title ${titlePart} not found`);
	return found;
}
function render(overrides: Partial<ComponentProps<typeof ReferenceWorkspacePreview>> = {}) {
	harness = { index: 0, states: [] };
	return ReferenceWorkspacePreview({ ...baseProps, ...overrides });
}
function seed(key: string, text: string, docs = [document]) {
	draftStore.clearDraft(key);
	draftStore.setDraft(key, { text, attachments: [], documents: docs });
}

beforeEach(() => {
	draftStore.clearDraft("__new_draft__");
	draftStore.clearDraft("session-1");
	(globalThis as { document?: unknown }).document = { activeElement: null };
	(globalThis as { window?: unknown }).window = {
		setTimeout: () => 0,
		clearTimeout: () => {},
		localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
	};
});

describe("ReferenceWorkspacePreview composer submission callbacks", () => {
	it.each([
		["send", false, "发送消息"],
		["steer", true, "实时干预 Agent"],
		["follow-up", true, "排队至下一轮"],
	])("passes documents through the %s callback and clears only after success", async (_name, sending, title) => {
		seed("session-1", "分析附件");
		const calls: Array<[string, unknown[], DocumentAttachment[]]> = [];
		const send = vi.fn(async (message: string, images: unknown[], docs: DocumentAttachment[]) => { calls.push([message, images, docs]); });
		const tree = render({ selectedInstanceId: "session-1", sending, onSend: send, onSteer: send, onFollowUp: send });
		await (buttonByTitle(tree, title).props?.onClick as () => Promise<void>)();
		expect(calls).toHaveLength(1);
		expect(calls[0][0]).toBe("分析附件");
		expect(calls[0][2]).toEqual([document]);
		expect(draftStore.getDraft("session-1")).toBeUndefined();
	});

	it.each([
		[false, "发送消息"],
		[true, "实时干预 Agent"],
		[true, "排队至下一轮"],
	])("keeps text, images and documents when %s / %s fails", async (sending, title) => {
		draftStore.setDraft("session-1", { text: "重试附件", attachments: [image], documents: [document] });
		const failure = new Error("network down");
		const send = vi.fn(async () => { throw failure; });
		const tree = render({ selectedInstanceId: "session-1", sending, onSend: send, onSteer: send, onFollowUp: send });
		await (buttonByTitle(tree, title).props?.onClick as () => Promise<void>)();
		expect(send).toHaveBeenCalledWith("重试附件", [image], [document]);
		expect(draftStore.getDraft("session-1")).toEqual({ text: "重试附件", attachments: [image], documents: [document], referencedSessions: [] });
	});

	it("does not consume a slash command when documents are attached", async () => {
		seed("session-1", "/搜索 quarterly report");
		const send = vi.fn(async () => {});
		const tree = render({ selectedInstanceId: "session-1", onSend: send, slashCommands: ["/搜索"] });
		await (buttonByTitle(tree, "发送消息").props?.onClick as () => Promise<void>)();
		expect(send).toHaveBeenCalledWith("/搜索 quarterly report", [], [document]);
	});

	it("consumes failures from fire-and-forget message actions", async () => {
		const send = vi.fn(async () => { throw new Error("network down"); });
		sendMessageAction(send, "retry this");
		await new Promise<void>((resolve) => queueMicrotask(() => resolve()));
		expect(send).toHaveBeenCalledWith("retry this", [], []);
	});
});

describe("profile menu navigation", () => {
  it.each(["系统与模型设置", "长期记忆中枢"])("closes the popover before opening %s", (label) => {
    const settings = vi.fn(), navigate = vi.fn();
    const props = { ...baseProps, onOpenSettings: settings, onNavigate: navigate };
    const profileRoot = (tree: unknown): Tree => {
      let found: Tree | undefined;
      walk(tree, (element) => {
        if (typeof element.props?.onOpenChange !== "function") return;
        walk(element.props.children, (child) => {
          if (child.props?.className === "today-os-profile-popover") found = element;
        });
      });
      if (!found) throw new Error("controlled profile menu missing");
      return found;
    };
    let tree = render(props);
    (profileRoot(tree).props?.onOpenChange as (open: boolean) => void)(true);
    harness.index = 0;
    tree = ReferenceWorkspacePreview(props);
    expect(profileRoot(tree).props?.open).toBe(true);
    let button: Tree | undefined;
    walk(tree, (element) => {
      if (element.type !== "button") return;
      walk(element.props?.children, (child) => { if (child.props?.children === label) button = element; });
    });
    expect(button).toBeDefined();
    (button?.props?.onClick as () => void)();
    harness.index = 0;
    expect(profileRoot(ReferenceWorkspacePreview(props)).props?.open).toBe(false);
    if (label === "系统与模型设置") expect(settings).toHaveBeenCalledOnce();
    if (label === "长期记忆中枢") expect(navigate).toHaveBeenCalledWith("memory");
  });
});

describe("workspace sidebar controls", () => {
  it.each([undefined, createElement("div", null, "Now page")])("offers a restore button on chat and custom pages", (customContent) => {
    const toggle = vi.fn();
    const tree = render({ sidebarOpen: false, onToggleSidebar: toggle, customContent });
    const button = buttonByTitle(tree, "展开侧边栏");
    expect(button.props?.["aria-expanded"]).toBe(false);
    expect(button.props?.["aria-controls"]).toBe("workspace-sidebar");
    (button.props?.onClick as () => void)();
    expect(toggle).toHaveBeenCalledOnce();
    let sidebar: Tree | undefined;
    walk(tree, (element) => { if (element.props?.id === "workspace-sidebar") sidebar = element; });
    expect(sidebar?.props?.inert).toBe(true);
    expect(sidebar?.props?.["aria-hidden"]).toBe(true);
  });

  it("keeps repeated toggles coherent across navigation", () => {
    let open = true;
    const toggle = () => { open = !open; };
    for (let i = 0; i < 12; i++) {
      const tree = render({ sidebarOpen: open, onToggleSidebar: toggle, customContent: i % 3 === 0 ? createElement("div", null, "Settings") : undefined });
      const button = buttonByTitle(tree, open ? "收起侧边栏" : "展开侧边栏");
      expect(button.props?.["aria-expanded"]).toBe(open);
      expect(String(tree.props.className).includes("left-collapsed")).toBe(!open);
      (button.props?.onClick as () => void)();
    }
    expect(open).toBe(true);
  });
});

describe("workspace inspector navigation state", () => {
  it("keeps the right preference while navigating Today, chat and Git workspace", () => {
    let tree = render({ activeView: "chat", sidebarOpen: true });
    expect(String(tree.props.className)).not.toContain("context-collapsed");
    (buttonByTitle(tree, "收起右侧栏").props?.onClick as () => void)();
    const rerender = (activeView: string, sidebarOpen = true) => {
      harness.index = 0;
      return ReferenceWorkspacePreview({ ...baseProps, activeView, sidebarOpen });
    };
    for (const view of ["today", "chat", "git"]) {
      tree = rerender(view, false);
      expect(String(tree.props.className)).toContain("context-collapsed");
      expect(String(tree.props.className)).toContain("left-collapsed");
    }
    (buttonByTitle(tree, "展开右侧栏").props?.onClick as () => void)();
    tree = rerender("git", false);
    expect(String(tree.props.className)).not.toContain("context-collapsed");
    expect(String(tree.props.className)).toContain("left-collapsed");
    expect(String(rerender("today").props.className)).toContain("context-collapsed");
    expect(String(rerender("chat").props.className)).not.toContain("context-collapsed");
  });
});
