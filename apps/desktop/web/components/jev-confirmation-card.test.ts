import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { JevConfirmationCard, type JevConfirmationRequest } from "./jev-confirmation-card";

const request: JevConfirmationRequest = {
	requestId: "request-1",
	sessionId: "session-1",
	toolName: "bash",
	prompt: "允许执行此命令吗？",
	reasons: ["安全策略要求逐项确认"],
	arguments: { command: "echo hello" },
	riskScore: 0.7,
	expiresAt: 120_000,
};

describe("JevConfirmationCard", () => {
	it("keeps destructive system warnings explicit", () => {
		const html = renderToStaticMarkup(createElement(JevConfirmationCard, { request: { ...request, allowRemember: false }, busy: false, now: 60000, onRespond: vi.fn() }));
		expect(html).toContain("需要本次明确确认");
		expect(html).not.toContain("以后都允许此工具");
	});
	it("shows the operation and one-shot approve/deny actions", () => {
		const html = renderToStaticMarkup(createElement(JevConfirmationCard, {
			request,
			busy: false,
			now: 60_000,
			onRespond: vi.fn(),
		}));
		expect(html).toContain("允许执行此命令吗？");
		expect(html).toContain("bash");
		expect(html).toContain("echo hello");
		expect(html).toContain("安全策略要求逐项确认");
		expect(html).toContain("允许这一次");
		expect(html).toContain("以后都允许此工具");
		expect(html).toContain("重启后继续生效");
		expect(html).toContain("拒绝");
		expect(html).toContain("剩余 60 秒");
	});

	it("disables approval after expiry", () => {
		const html = renderToStaticMarkup(createElement(JevConfirmationCard, {
			request,
			busy: false,
			now: 120_001,
			onRespond: vi.fn(),
		}));
		expect(html).toMatch(/class="primary" disabled="">允许这一次/);
		expect(html).toMatch(/disabled="">以后都允许此工具/);
	});

	it("summarizes intent, scope, and destructive ops instead of dumping the raw command", () => {
		const bigCommand = [
			"set -e TS=$(date +%Y%m%d-%H%M%S)",
				"echo \"=== [3] 改 crontab (先备份) ===\"",
				"crontab -l > ~/.aether/backups/crontab.bak-$TS",
				"crontab -l 2>/dev/null | sed 's|/Users/huaan/.openpi/tools/send_ai_digest.mjs|/Users/huaan/.aether/tools/send_ai_digest.mjs|' | crontab -",
				"echo \"=== [4] 清理死掉的 launchd plist ===\"",
				"P=~/Library/LaunchAgents/com.openpi.dsh.desktop.dev.plist",
				"if [ -f \"$P\" ]; then launchctl unload \"$P\" 2>/dev/null || true; mv \"$P\" ~/.aether/backups/; fi",
			].join("\n");
		const html = renderToStaticMarkup(createElement(JevConfirmationCard, {
			request: { ...request, arguments: { command: bigCommand }, riskScore: 0.95 },
			busy: false,
			now: 60_000,
			onRespond: vi.fn(),
		}));
		// Intent phases surfaced without opening the details block.
		expect(html).toContain("改 crontab");
		expect(html).toContain("清理死掉的 launchd plist");
		// Impact scope chips with home paths shortened (the collapsed raw command keeps full fidelity).
		expect(html).toContain("~/.aether/backups");
		expect(html).toContain("~/Library/LaunchAgents");
		expect(html).toContain("<code>~/.openpi/");
		// Destructive ops called out explicitly.
		expect(html).toContain("破坏性操作");
		expect(html).toContain("launchctl unload");
		// Full command stays available but collapsed.
		expect(html).toContain("查看完整命令");
		expect(html).toContain("<details>");
		// High risk badge.
		expect(html).toContain("高风险 0.95");
		// Old generic label replaced for bash commands.
		expect(html).not.toContain("查看本次操作参数");
	});

	it("falls back to raw arguments for non-shell tools", () => {
		const html = renderToStaticMarkup(createElement(JevConfirmationCard, {
			request: { ...request, toolName: "write", arguments: { path: "~/notes/a.md", content: "hi" } },
			busy: false,
			now: 60_000,
			onRespond: vi.fn(),
		}));
		expect(html).toContain("查看本次操作参数");
		expect(html).not.toContain("jev-confirmation-insight");
	});
});
