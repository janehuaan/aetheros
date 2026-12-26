import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
	type DesktopAmbientContext,
	buildAmbientSuggestions,
	classifyClipboardText,
	formatAmbientContextForPrompt,
	isValidSessionId,
	summarizeAmbientSource,
} from "./ambient-context";
import { visibleMessageText } from "./helpers";

describe("Ambient Desktop Perception & Session ID Guard", () => {
	it("rejects wildcard '*' and empty values as session IDs", () => {
		expect(isValidSessionId("*")).toBe(false);
		expect(isValidSessionId(" * ")).toBe(false);
		expect(isValidSessionId("")).toBe(false);
		expect(isValidSessionId(null)).toBe(false);
		expect(isValidSessionId(undefined)).toBe(false);
		expect(isValidSessionId("sess-abc-123")).toBe(true);
	});

	it("guards Electron main.ts against storing wildcard '*' and wires proactive observer", () => {
		const mainSrc = readFileSync(new URL("../../electron/main.ts", import.meta.url), "utf8");
		expect(mainSrc).toContain("function isRealSessionId(");
		expect(mainSrc).toContain("if (isRealSessionId(message.sessionId)) lastActiveSessionId = message.sessionId;");
		expect(mainSrc).toContain("createMacAmbientCapturer(");
		expect(mainSrc).toContain("startProactiveObserver()");
		expect(mainSrc).toContain('name: "proactive_evaluate"');
		expect(mainSrc).toContain('case "capture_ambient_screen":');
		expect(mainSrc).toContain('case "trigger_proactive_now":');
	});

	it("classifies clipboard content accurately across error, url, code, foreign, and plain text", () => {
		expect(classifyClipboardText("https://github.com/janehuaan/aetheros")).toBe("url");
		expect(classifyClipboardText("TypeError: Cannot read properties of undefined (reading 'id')\n  at App.tsx:42:10")).toBe("error");
		expect(classifyClipboardText("export function foo(x: number) { return x + 1; }")).toBe("code");
		expect(
			classifyClipboardText(
				"Proactive desktop companions observe ambient workflow transitions and offer concise help without interrupting the active window.",
			),
		).toBe("foreign");
		expect(classifyClipboardText("明天下午三点开会")).toBe("text");
	});

	it("builds browser-aware and error-aware suggestions from macOS desktop context", () => {
		const browserCtx = {
			capturedAt: Date.now(),
			appName: "Google Chrome",
			windowTitle: "Tesla FSD v15 Review - YouTube",
			browserUrl: "https://www.youtube.com/watch?v=fsdv15",
			browserTitle: "Tesla FSD v15 Review",
			isBrowser: true,
			isSelf: false,
			clipboardText: "Error: unknown session: *",
			clipboardKind: "error" as const,
			clipboardHasImage: false,
		};

		const source = summarizeAmbientSource(browserCtx);
		expect(source.icon).toBe("🌐");
		expect(source.label).toContain("Google Chrome");
		expect(source.label).toContain("Tesla FSD v15 Review");

		const suggestions = buildAmbientSuggestions(browserCtx);
		expect(suggestions.some((s) => s.id === "fix-clipboard-error")).toBe(true);
		expect(suggestions.some((s) => s.id === "summarize-page")).toBe(true);
	});

	it("injects ambient context cleanly into outgoing prompts and strips it from visible bubbles", () => {
		const ctx = {
			capturedAt: Date.now(),
			appName: "Safari",
			windowTitle: "Apple Developer",
			browserUrl: "https://developer.apple.com",
			browserTitle: "Apple Developer",
			isBrowser: true,
			isSelf: false,
			clipboardText: "const x = 1;",
			clipboardKind: "code" as const,
			clipboardHasImage: false,
		};
		const prefix = formatAmbientContextForPrompt(ctx, { includeApp: true, includeClipboard: true });
		expect(prefix).toContain("<ambient_desktop_context>");
		expect(prefix).toContain("https://developer.apple.com");
		expect(prefix).toContain("const x = 1;");

		const combined = `${prefix}\n\n这页靠谱吗？`;
		expect(visibleMessageText(combined)).toBe("这页靠谱吗？");
	});
});

const foregroundContext = (): DesktopAmbientContext => ({
	capturedAt: 1, appName: "Terminal", windowTitle: "build", isBrowser: false,
	isSelf: false, clipboardHasImage: false,
	appState: {
		category: "terminal", activity: "terminal_busy", inputState: "typing", flowProtection: "typing_shield",
		summary: "构建正在运行", terminalCommand: "yarn build", terminalCwd: "/project", terminalBusySec: 12,
		focusedValueSnippet: "private unfinished draft", focusedTextLength: 24, selectedText: "selected explanation",
		documentName: "notes.md", modalAlertText: "Task needs attention",
	},
});

describe("foreground app perception", () => {
	it("includes selected text and task metadata without attaching focused editing text", () => {
		const ctx = foregroundContext();
		const prompt = formatAmbientContextForPrompt(ctx, { includeApp: true, includeClipboard: false });
		expect(prompt).toContain("selected explanation");
		expect(prompt).toContain("yarn build");
		expect(prompt).toContain("notes.md");
		expect(prompt).not.toContain("private unfinished draft");
		expect(formatAmbientContextForPrompt(ctx, { includeApp: false, includeClipboard: false })).toBe("");
	});

	it("offers actions for the foreground selection, modal, document and terminal", () => {
		const ctx = foregroundContext();
		expect(buildAmbientSuggestions(ctx).map((s) => s.id)).toEqual(["explain-modal", "explain-selection", "inspect-terminal"]);
		ctx.appState!.selectedText = undefined;
		ctx.appState!.modalAlertText = undefined;
		expect(buildAmbientSuggestions(ctx).some((s) => s.id === "help-document")).toBe(true);
	});

	it("excludes sensitive foreground content and suggestions", () => {
		const ctx = foregroundContext();
		ctx.appState!.flowProtection = "sensitive_shield";
		const prompt = formatAmbientContextForPrompt(ctx, { includeApp: true, includeClipboard: false });
		expect(prompt).not.toContain("selected explanation");
		expect(prompt).not.toContain("yarn build");
		expect(buildAmbientSuggestions(ctx).some((s) => s.id === "explain-selection")).toBe(false);
	});
});
