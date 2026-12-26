import { describe, expect, it } from "vitest";
import {
	buildDeterministicFallbackNudge,
	extractReadableTextFromHtml,
	isSensitiveProactiveContext,
	parseProactiveBrainDecision,
} from "../dist/proactive-brain.js";

describe("proactive-brain privacy, parsing, and fallback nudges", () => {
	it("blocks sensitive apps, auth/payment URLs, and credentials in clipboard", () => {
		expect(
			isSensitiveProactiveContext({
				triggerKind: "browser_dwell",
				context: { appName: "1Password", windowTitle: "Vault" },
			}),
		).toBe(true);
		expect(
			isSensitiveProactiveContext({
				triggerKind: "browser_dwell",
				context: { appName: "Google Chrome", browserUrl: "https://accounts.google.com/signin/v2" },
			}),
		).toBe(true);
		expect(
			isSensitiveProactiveContext({
				triggerKind: "clipboard_code",
				context: { appName: "Terminal", clipboardText: "OPENAI_API_KEY=sk-proj-1234567890abcdefghijklmnop" },
			}),
		).toBe(true);
		expect(
			isSensitiveProactiveContext({
				triggerKind: "clipboard_code",
				context: {
					appName: "Cursor",
					clipboardText: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
				},
			}),
		).toBe(true);
		expect(
			isSensitiveProactiveContext({
				triggerKind: "browser_dwell",
				context: {
					appName: "Google Chrome",
					browserUrl: "https://github.com/org/repo/pull/42",
					browserTitle: "Fix worker race condition",
				},
			}),
		).toBe(false);
	});

	it("parses strict and markdown-fenced AI decisions and preserves trigger attachments", () => {
		const declined = parseProactiveBrainDecision(
			'{"shouldNudge": false, "reason": "trivial_tab"}',
			{ triggerKind: "browser_dwell", context: { appName: "Safari" } },
		);
		expect(declined).toEqual({ shouldNudge: false, reason: "trivial_tab" });

		const accepted = parseProactiveBrainDecision(
			[
				"```json",
				JSON.stringify({
					shouldNudge: true,
					urgency: "high",
					pose: "surprised",
					headline: "IPC 通配符报错",
					whisper: "这个 unknown session: * 像是订阅通配符混进了会话 ID，要我直接给修法吗？",
					primaryAction: {
						label: "🩹 排查修法",
						prompt: "分析 unknown session: * 并给出修复方案",
					},
					secondaryAction: {
						label: "👁️ 顺便看屏",
						prompt: "结合屏幕一起看",
						attachScreen: true,
					},
				}),
				"```",
			].join("\n"),
			{
				triggerKind: "clipboard_error",
				context: { appName: "Terminal", clipboardText: "Error: unknown session: *" },
			},
			1_000,
		);

		expect(accepted?.shouldNudge).toBe(true);
		expect(accepted?.nudge?.source).toBe("ai");
		expect(accepted?.nudge?.pose).toBe("surprised");
		expect(accepted?.nudge?.primaryAction.attachClipboard).toBe(true);
		expect(accepted?.nudge?.secondaryAction?.attachScreen).toBe(true);
		expect(accepted?.nudge?.expiresAt).toBe(27_000);
	});

	it("generates focused fallback nudges and stays silent on trivial search homepages", () => {
		const errNudge = buildDeterministicFallbackNudge({
			triggerKind: "clipboard_error",
			context: { appName: "iTerm2", clipboardText: "TypeError: Cannot read properties of undefined (reading 'id')" },
		});
		expect(errNudge?.urgency).toBe("high");
		expect(errNudge?.primaryAction.attachClipboard).toBe(true);
		expect(errNudge?.whisper).toContain("TypeError");

		const dlNudge = buildDeterministicFallbackNudge({
			triggerKind: "download_arrived",
			downloadFile: { name: "quarterly-report.pdf", path: "/Users/test/Downloads/quarterly-report.pdf", sizeBytes: 2_400_000 },
			context: { appName: "Google Chrome" },
		});
		expect(dlNudge?.primaryAction.filePath).toBe("/Users/test/Downloads/quarterly-report.pdf");
		expect(dlNudge?.whisper).toContain("quarterly-report.pdf");

		const bounceNudge = buildDeterministicFallbackNudge({
			triggerKind: "context_bounce",
			bounceCount: 4,
			context: { appName: "Cursor" },
		});
		expect(bounceNudge?.primaryAction.attachScreen).toBe(true);
		expect(bounceNudge?.whisper).toContain("4 次");

		const trivial = buildDeterministicFallbackNudge({
			triggerKind: "browser_dwell",
			context: { appName: "Google Chrome", browserUrl: "https://www.google.com/", browserTitle: "" },
		});
		expect(trivial).toBeNull();

		const gh = buildDeterministicFallbackNudge({
			triggerKind: "browser_dwell",
			context: {
				appName: "Google Chrome",
				browserUrl: "https://github.com/org/aether/pull/99",
				browserTitle: "Add proactive observer",
			},
		});
		expect(gh?.pose).toBe("reading");
		expect(gh?.whisper).toContain("GitHub");
	});

	it("extracts readable webpage body and parses Proactive AI 2.0 pre-solved deliverables & provenance", () => {
		const html = `<!doctype html>
<html>
  <head>
    <title>Pi SDK 1.6.1 Release Notes</title>
    <style>.nav { display: none; }</style>
    <script>console.log("ignore me");</script>
  </head>
  <body>
    <nav>Home Pricing Login</nav>
    <main>
      <h1>What&apos;s New in 1.6.1</h1>
      <p>Added after_provider_response telemetry &amp; blockedKind semantic hooks.</p>
      <p>Improves rate-limit countdown handling for 429 responses.</p>
    </main>
  </body>
</html>`;
		const readable = extractReadableTextFromHtml(html, 600);
		expect(readable).toContain("Pi SDK 1.6.1 Release Notes");
		expect(readable).toContain("after_provider_response telemetry & blockedKind");
		expect(readable).not.toContain("ignore me");
		expect(readable).not.toContain("Home Pricing Login");

		const parsed = parseProactiveBrainDecision(
			JSON.stringify({
				shouldNudge: true,
				urgency: "high",
				pose: "surprised",
				headline: "端口 5180 被占用",
				whisper: "终端里 daemon 启动失败是因为 5180 端口已有残留进程，直接清掉再启动即可。",
				bullets: [
					"根因：EADDRINUSE 127.0.0.1:5180",
					"直接释放旧进程并重启 node-daemon",
					"额外多余条目会被截断到 3 条以内",
					"第四条不应保留",
				],
				copyText: "lsof -ti :5180 | xargs kill -9",
				copyLabel: "📋 复制清端口命令",
				saveMemoryText: "AetherOS node-daemon 默认监听 5180，遇 EADDRINUSE 可用 lsof -ti :5180 清理。",
				memoryLinked: true,
				primaryAction: {
					label: "🩹 帮我排查进程",
					prompt: "检查是谁占用了 5180 端口并给我安全恢复方案",
				},
			}),
			{
				triggerKind: "app_context_enter",
				context: {
					appName: "Terminal",
					windowTitle: "zsh — node-daemon",
					screenOcrText: "Error: listen EADDRINUSE: address already in use 127.0.0.1:5180",
				},
			},
			2_000,
			{ visionUsed: true, webFetched: false },
		);

		expect(parsed?.shouldNudge).toBe(true);
		expect(parsed?.nudge?.bullets).toHaveLength(3);
		expect(parsed?.nudge?.copyText).toBe("lsof -ti :5180 | xargs kill -9");
		expect(parsed?.nudge?.copyLabel).toBe("📋 复制清端口命令");
		expect(parsed?.nudge?.saveMemoryText).toContain("5180");
		expect(parsed?.nudge?.visionUsed).toBe(true);
		expect(parsed?.nudge?.webFetched).toBeUndefined();
		expect(parsed?.nudge?.memoryLinked).toBe(true);
		expect(parsed?.nudge?.expiresAt).toBe(28_000);
	});

	it("guarantees dual browser-open + agent-analyze actions for copied URLs and 1-click app switch + importance triage for social notifications", () => {
		// 1. Even if AI returns only an analyze action for clipboard_url, parser guarantees the 1-click browser-open action is preserved!
		const urlDecision = parseProactiveBrainDecision(
			JSON.stringify({
				shouldNudge: true,
				urgency: "medium",
				pose: "reading",
				headline: "Pi SDK 1.6 发布日志",
				whisper: "这是一篇 GitHub Release 说明，核心新增了 tool_search 与 cacheWarming。",
				primaryAction: {
					label: "🤖 深度拆解",
					kind: "agent_prompt",
					prompt: "帮我拆解这个 release 里对我们最有价值的改动",
				},
			}),
			{
				triggerKind: "clipboard_url",
				context: {
					appName: "微信",
					clipboardText: "看看新版 https://github.com/org/pi/releases/tag/v1.6.1",
					clipboardKind: "url",
				},
			},
			3_000,
		);
		expect(urlDecision?.shouldNudge).toBe(true);
		expect(urlDecision?.nudge?.primaryAction.attachClipboard).toBe(true);
		expect(urlDecision?.nudge?.secondaryAction?.kind).toBe("open_url");
		expect(urlDecision?.nudge?.secondaryAction?.url).toBe("https://github.com/org/pi/releases/tag/v1.6.1");

		// 2. Fallback for clipboard_url also gives BOTH open_url and agent_prompt
		const urlFallback = buildDeterministicFallbackNudge({
			triggerKind: "clipboard_url",
			context: {
				appName: "微信",
				clipboardText: "https://meeting.tencent.com/dm/demo123",
				clipboardKind: "url",
			},
		});
		expect(urlFallback?.primaryAction.kind).toBe("open_url");
		expect(urlFallback?.secondaryAction?.kind).toBe("agent_prompt");

		// 3. Social notification fallback triages high importance -> primary activate_app, and suppresses low-importance promo noise
		const urgentSocial = buildDeterministicFallbackNudge({
			triggerKind: "social_notification",
			socialNotification: {
				appName: "Lark",
				displayName: "飞书",
				bundleId: "com.electron.lark",
				sender: "李四",
				body: "@你 生产环境发布审批马上到期",
				source: "banner_ax",
			},
			context: { appName: "Cursor", windowTitle: "main.ts" },
		});
		expect(urgentSocial?.urgency).toBe("high");
		expect(urgentSocial?.primaryAction.kind).toBe("activate_app");
		expect(urgentSocial?.primaryAction.bundleId).toBe("com.electron.lark");
		expect(urgentSocial?.secondaryAction?.kind).toBe("agent_prompt");

		const adSocial = buildDeterministicFallbackNudge({
			triggerKind: "social_notification",
			socialNotification: {
				appName: "WeChat",
				displayName: "微信",
				bundleId: "com.tencent.xinWeChat",
				sender: "优惠订阅号",
				body: "限时广告促销活动抽奖推送",
				source: "banner_ax",
			},
			context: { appName: "Cursor" },
		});
		expect(adSocial).toBeNull();
	});
});
