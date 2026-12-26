import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Type } from "typebox";
import {
	AgentSessionRuntime,
	createAgentSession,
	createToolSearchExtension,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
	buildPiSettingsManager,
	collectPiRuntimeDiagnostics,
	createPiSessionNoticeObserver,
	createProviderResponseTelemetryExtension,
	parseRetryAfterSeconds,
	resolveToolSearchPlan,
} from "../dist/agent/pi.js";
import { loadAetherPiModelConfig, resolvePiApi } from "../dist/agent/model-config.js";
import { registerAetherProviders } from "../dist/agent/pi-completion.js";
import { signPiWorkerMessage, verifyPiWorkerMessage } from "../dist/agent/pi-worker-protocol.js";

describe("Pi SDK 1.6.1 runtime integrations", () => {
	it("parses Retry-After and rate-limit headers into bounded seconds", () => {
		const now = Date.UTC(2026, 10, 26, 12, 0, 0);
		expect(parseRetryAfterSeconds({ "Retry-After": "12" }, now)).toBe(12);
		expect(parseRetryAfterSeconds({ "retry-after-ms": "2400" }, now)).toBe(3);
		expect(parseRetryAfterSeconds({ "retry-after": "Thu, 26 Nov 2026 12:00:25 GMT" }, now)).toBe(25);
		expect(parseRetryAfterSeconds({ "x-ratelimit-reset-requests": "1m15s" }, now)).toBe(75);
		expect(parseRetryAfterSeconds({ "x-ratelimit-reset-tokens": "500ms" }, now)).toBe(1);
		expect(parseRetryAfterSeconds({ "Retry-After": "999" }, now)).toBe(180);
		expect(parseRetryAfterSeconds({}, now)).toBeUndefined();
	});

	it("emits live retry status on 429/5xx after_provider_response and recovered on 200", () => {
		const emitted = [];
		const ext = createProviderResponseTelemetryExtension((ev) => emitted.push(ev));
		const handlers = new Map();
		ext({
			on(event, fn) {
				handlers.set(event, fn);
				return () => handlers.delete(event);
			},
		});

		const afterProvider = handlers.get("after_provider_response");
		expect(typeof afterProvider).toBe("function");

		afterProvider({ type: "after_provider_response", status: 429, headers: { "retry-after": "7" } });
		expect(emitted).toHaveLength(1);
		expect(emitted[0].status).toBe(429);
		expect(emitted[0].attempt).toBe(1);
		expect(emitted[0].retryAfterSec).toBe(7);
		expect(emitted[0].message).toContain("429");
		expect(emitted[0].message).toContain("7s");

		afterProvider({ type: "after_provider_response", status: 503, headers: {} });
		expect(emitted).toHaveLength(2);
		expect(emitted[1].attempt).toBe(2);

		afterProvider({ type: "after_provider_response", status: 200, headers: {} });
		expect(emitted).toHaveLength(3);
		expect(emitted[2].recovered).toBe(true);
		expect(emitted[2].attempt).toBe(0);

		// Subsequent normal 200 does not emit noisy recovered events
		afterProvider({ type: "after_provider_response", status: 200, headers: {} });
		expect(emitted).toHaveLength(3);
	});

	it("collects Pi runtime diagnostics and deduplicates via AgentSessionRuntime.takeUnreportedDiagnostics()", () => {
		const loader = {
			getExtensions: () => ({
				errors: [{ path: "/tmp/bad-ext.ts", error: "SyntaxError" }],
			}),
			getSkills: () => ({
				diagnostics: [{ type: "warning", path: "/tmp/skill.md", message: "missing description" }],
			}),
			getPrompts: () => ({ diagnostics: [] }),
		};
		const collected = collectPiRuntimeDiagnostics(loader, "Could not restore model foo/bar. Using fallback.");
		expect(collected).toHaveLength(3);
		expect(collected[0]).toEqual({ type: "error", message: "扩展加载失败 (/tmp/bad-ext.ts): SyntaxError" });
		expect(collected[1]).toEqual({ type: "warning", message: "技能诊断 (/tmp/skill.md): missing description" });
		expect(collected[2]).toEqual({ type: "warning", message: "Could not restore model foo/bar. Using fallback." });

		const runtime = new AgentSessionRuntime(
			{},
			{},
			async () => ({}),
			collected,
			"Could not restore model foo/bar. Using fallback.",
		);
		expect(runtime.takeUnreportedDiagnostics()).toHaveLength(3);
		// Second call returns empty because AgentSessionRuntime tracks reported keys
		expect(runtime.takeUnreportedDiagnostics()).toEqual([]);
	});

	it("removes deprecated @earendil-works/pi-ai/compat imports from daemon sources", async () => {
		for (const rel of ["src/composer-predictions.ts", "src/proactive-brain.ts", "src/mem-engine.ts"]) {
			const content = await readFile(join(process.cwd(), rel), "utf8");
			expect(content).not.toMatch(/from\s+["']@earendil-works\/pi-ai\/compat["']/);
		}
	});

	it("resolves native Pi APIs and preserves v1.0-v1.6.1 compat, cost, thinkingLevelMap, and samplingParams in ModelRuntime", async () => {
		expect(resolvePiApi("anthropic")).toBe("anthropic-messages");
		expect(resolvePiApi("google")).toBe("google-generative-ai");
		expect(resolvePiApi("google-vertex")).toBe("google-vertex");
		expect(resolvePiApi("openai-codex")).toBe("openai-codex-responses");
		expect(resolvePiApi("azure")).toBe("azure-openai-responses");
		expect(resolvePiApi("amazon-bedrock")).toBe("bedrock-converse-stream");
		expect(resolvePiApi("mistral")).toBe("mistral-conversations");
		expect(resolvePiApi("custom-proxy", "google-generative-ai")).toBe("google-generative-ai");
		expect(resolvePiApi("custom-anthropic", undefined, "https://api.anthropic.com/v1")).toBe("anthropic-messages");

		const tempRoot = await mkdtemp(join(tmpdir(), "aether-model-cfg-"));
		try {
			await mkdir(join(tempRoot, "agent"), { recursive: true });
			await writeFile(join(tempRoot, "agent", "models.json"), JSON.stringify({
				providers: {
					"custom-gateway": {
						name: "Custom Gateway",
						baseUrl: "https://gateway.example/v1",
						api: "openai-completions",
						apiKey: "test-key",
						headers: { "X-Gateway": "v1" },
						authHeader: true,
						compat: { promptCacheKeyMode: "enabled", requiresNonNullAssistantContent: true },
						models: [
							{
								id: "gemini-4-argon",
								name: "Gemini 4 Argon",
								api: "google-generative-ai",
								input: ["text"],
								cost: { input: 2.5, output: 10, cacheRead: 0.25, cacheWrite: 3.0 },
								contextWindow: 1_000_000,
								maxTokens: 65536,
								reasoning: true,
								compat: { supportsStrictMode: true },
								thinkingLevelMap: { xhigh: "high", max: "high" },
								samplingParamsByThinkingLevel: { low: { temperature: 0.2 }, high: { temperature: 0.6 } },
							},
						],
					},
				},
			}), "utf8");

			const loaded = await loadAetherPiModelConfig(tempRoot);
			expect(loaded.providers).toHaveLength(1);
			const modelCfg = loaded.providers[0].models[0];
			expect(modelCfg.api).toBe("google-generative-ai");
			expect(modelCfg.input).toEqual(["text"]);
			expect(modelCfg.cost).toEqual({ input: 2.5, output: 10, cacheRead: 0.25, cacheWrite: 3.0 });
			expect(modelCfg.compat).toEqual({
				promptCacheKeyMode: "enabled",
				requiresNonNullAssistantContent: true,
				supportsStrictMode: true,
			});
			expect(modelCfg.thinkingLevelMap).toEqual({ xhigh: "high", max: "high" });
			expect(modelCfg.samplingParamsByThinkingLevel).toEqual({
				low: { temperature: 0.2 },
				high: { temperature: 0.6 },
			});

			const runtime = await ModelRuntime.create({
				authPath: join(tempRoot, "auth.json"),
				modelsPath: join(tempRoot, "models.json"),
				allowModelNetwork: false,
				refreshOnCreate: false,
			});
			registerAetherProviders(runtime, loaded.providers);
			const resolved = runtime.getModel("custom-gateway", "gemini-4-argon");
			expect(resolved).toBeDefined();
			expect(resolved.api).toBe("google-generative-ai");
			expect(resolved.input).toEqual(["text"]);
			expect(resolved.cost).toEqual({ input: 2.5, output: 10, cacheRead: 0.25, cacheWrite: 3.0 });
			expect(resolved.compat).toMatchObject({
				promptCacheKeyMode: "enabled",
				requiresNonNullAssistantContent: true,
				supportsStrictMode: true,
			});
			expect(resolved.thinkingLevelMap).toEqual({ xhigh: "high", max: "high" });
			await runtime.settleCredentialWrites();
		} finally {
			await rm(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		}
	});

	it("configures Pi SettingsManager cacheWarming, transport, and v1.6.1 notices and observes all 4 notice kinds", () => {
		const defaultSm = buildPiSettingsManager({});
		expect(defaultSm.getCacheWarmingMode()).toBe("idle");
		expect(defaultSm.getTransport()).toBe("auto");
		expect(defaultSm.getNotices()).toEqual({
			cacheMisses: true,
			cacheWarming: true,
			compactionCosts: true,
			reasoningDrops: true,
		});
		expect(defaultSm.getRetrySettings()).toMatchObject({
			enabled: true,
			maxRetries: 1,
			baseDelayMs: 500,
		});

		const customSm = buildPiSettingsManager({
			cacheWarming: "streaming",
			transport: "websocket-cached",
			notices: { cacheMisses: false, cacheWarming: true, compactionCosts: true, reasoningDrops: true },
		});
		expect(customSm.getCacheWarmingMode()).toBe("streaming");
		expect(customSm.getTransport()).toBe("websocket-cached");
		expect(customSm.getNotices().cacheMisses).toBe(false);

		const notices = [];
		const observer = createPiSessionNoticeObserver(defaultSm, (ev) => notices.push(ev));

		// 1. cache_warm notice
		observer.observe({
			type: "entry_appended",
			entry: {
				type: "usage",
				kind: "cache_warm",
				provider: "anthropic",
				model: "claude-opus-5-5",
				timestamp: new Date(1_000_000).toISOString(),
				usage: { input: 200, output: 1, cacheRead: 24_000, cacheWrite: 0, totalTokens: 24_201, cost: { input: 0, output: 0, cacheRead: 0.004, cacheWrite: 0, total: 0.004 } },
			},
		});
		expect(notices).toHaveLength(1);
		expect(notices[0].kind).toBe("cache_warm");
		expect(notices[0].severity).toBe("info");

		// 2. cache_miss + reasoning_drop on assistant message_end
		observer.observe({
			type: "message_end",
			message: {
				role: "assistant",
				provider: "openai",
				model: "gpt-6.2-sol",
				timestamp: 1_000_000 + 400_000,
				content: [{ type: "text", text: "ok" }],
				usage: { input: 25_000, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 25_100, cost: { input: 0.05, output: 0.001, cacheRead: 0, cacheWrite: 0, total: 0.051 } },
				diagnostics: [
					{
						type: "openai_input_transformations",
						details: { transformations: [{ type: "reasoning", reason: "prefix_mismatch" }, { type: "reasoning", reason: "prefix_mismatch" }] },
					},
				],
			},
		});
		expect(notices.map((n) => n.kind)).toEqual(["cache_warm", "reasoning_drop", "cache_miss"]);
		expect(notices[1].message).toContain("OpenAI");
		expect(notices[1].message).toContain("2");
		expect(notices[1].reasons).toEqual(["prefix_mismatch"]);

		// Replaying same reasoning drop count does NOT emit duplicate reasoning_drop notice
		observer.observe({
			type: "message_end",
			message: {
				role: "assistant",
				provider: "openai",
				model: "gpt-6.2-sol",
				timestamp: 1_000_000 + 410_000,
				content: [{ type: "text", text: "ok2" }],
				usage: { input: 500, output: 100, cacheRead: 24_500, cacheWrite: 0, totalTokens: 25_100, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				diagnostics: [
					{
						type: "openai_input_transformations",
						details: { transformations: [{ type: "reasoning", reason: "prefix_mismatch" }, { type: "reasoning", reason: "prefix_mismatch" }] },
					},
				],
			},
		});
		expect(notices.filter((n) => n.kind === "reasoning_drop")).toHaveLength(1);

		// 3. compaction_cost notice
		observer.observe({
			type: "compaction_end",
			reason: "threshold",
			aborted: false,
			willRetry: false,
			result: { summary: "summary", firstKeptEntryId: "e1", tokensBefore: 60_000 },
		});
		expect(notices.at(-1).kind).toBe("compaction_cost");
	});

	it("does not mistake new uncached input for cache loss and coalesces real drops per turn", () => {
		const notices = [];
		const observer = createPiSessionNoticeObserver(buildPiSettingsManager({}), event => notices.push(event));
		const message = (input, cacheRead) => ({
			type: "message_end",
			message: { role: "assistant", provider: "relay", model: "smart", timestamp: Date.now(),
				content: [{type: "text", text: "ok"}], usage: { input, cacheRead, cacheWrite: 0 } },
		});
		observer.observe({ type: "agent_start" });
		observer.observe(message(1400, 70000));
		observer.observe(message(2800, 70000));
		observer.observe(message(4300, 72000));
		expect(notices).toHaveLength(0);
		observer.observe(message(9000, 60000));
		expect(notices).toHaveLength(1);
		expect(notices[0].kind).toBe("cache_miss");
		expect(notices[0].severity).toBe("info");
		expect(notices[0].tokens).toBe(12000);
		expect(notices[0].message).not.toContain("前缀发生变化");
		observer.observe(message(15000, 45000));
		expect(notices).toHaveLength(1);
		observer.observe({ type: "agent_start" });
		observer.observe(message(19000, 30000));
		expect(notices).toHaveLength(2);
	});

	it("resolves tool_search deferral plan and dynamically activates deferred MCP tools via Pi BM25 tool_search", async () => {
		const mkTool = (name, description, extras = {}) => ({
			name,
			label: name,
			description,
			parameters: Type.Object({ q: Type.Optional(Type.String()) }),
			execute: async () => ({ content: [{ type: "text", text: `ran:${name}` }], details: undefined }),
			...extras,
		});

		// Under threshold: no auto-defer
		const smallSet = [mkTool("read", "read file"), mkTool("mcp_abc_gh_issues", "list github issues")];
		const smallPlan = resolveToolSearchPlan(smallSet, 8);
		expect(smallPlan.enableToolSearch).toBe(false);
		expect(smallPlan.deferredToolNames).toEqual([]);

		// Explicit deferred or over threshold: activates tool_search and defers MCP tools
		const largeSet = [
			mkTool("read", "read local files"),
			mkTool("mcp_0_pinned_ping", "pinned direct tool", { exposure: "direct" }),
			...Array.from({ length: 9 }, (_, i) =>
				mkTool(`mcp_${i}_jira_tool_${i}`, i === 4 ? "Search Jira sprint tickets and issues" : `Generic helper ${i}`, {
					namespace: { name: "jira" },
				}),
			),
		];
		const largePlan = resolveToolSearchPlan(largeSet, 8);
		expect(largePlan.enableToolSearch).toBe(true);
		expect(largePlan.activeToolNames).toContain("read");
		expect(largePlan.activeToolNames).toContain("mcp_0_pinned_ping");
		expect(largePlan.activeToolNames).toContain("tool_search");
		expect(largePlan.deferredToolNames).toHaveLength(9);
		expect(largePlan.activeToolNames).not.toContain("mcp_4_jira_tool_4");

		// Verify real Pi createAgentSession + createToolSearchExtension() activates matching deferred tool on demand
		const tempRoot = await mkdtemp(join(tmpdir(), "aether-toolsearch-"));
		try {
			const settingsManager = SettingsManager.inMemory();
			const modelRuntime = await ModelRuntime.create({
				authPath: join(tempRoot, "auth.json"),
				modelsPath: join(tempRoot, "models.json"),
				allowModelNetwork: false,
				refreshOnCreate: false,
			});
			const resourceLoader = new DefaultResourceLoader({
				cwd: tempRoot,
				agentDir: tempRoot,
				settingsManager,
				noExtensions: true,
				noSkills: true,
				extensionFactories: [createToolSearchExtension()],
			});
			await resourceLoader.reload({ resolveProjectTrust: async () => false });
			const { session } = await createAgentSession({
				cwd: tempRoot,
				agentDir: tempRoot,
				modelRuntime,
				sessionManager: SessionManager.inMemory(tempRoot),
				settingsManager,
				resourceLoader,
				noTools: "builtin",
				customTools: largePlan.tools,
			});
			try {
				session.setActiveToolsByName(largePlan.activeToolNames);
				expect(session.getActiveToolNames()).toContain("tool_search");
				expect(session.getActiveToolNames()).not.toContain("mcp_4_jira_tool_4");

				const searchTool = session.agent.state.tools.find((t) => t.name === "tool_search");
				expect(searchTool).toBeDefined();
				const searchRes = await searchTool.execute("tc-1", { query: "jira sprint tickets", limit: 3 });
				const searchText = searchRes.content.map((c) => c.text ?? "").join("\n");
				expect(searchText).toContain("mcp_4_jira_tool_4");
				expect(session.getActiveToolNames()).toContain("mcp_4_jira_tool_4");
			} finally {
				session.dispose();
			}
		} finally {
			await rm(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		}
	});

	it("authenticates warm-session worker IPC messages and deferred tool metadata", () => {
		const secret = "warm-secret";
		const messages = [
			{
				id: "1",
				type: "start",
				secret,
				keepWarm: true,
				options: { cwd: "/workspace" },
				tools: [{ name: "mcp_1_jira_list", description: "list", exposure: "deferred", namespace: { name: "jira" }, parameters: { type: "object" } }],
			},
			{ id: "2", type: "next_turn", options: { prompt: "next" }, tools: [] },
			{ id: "3", type: "turn_completed", result: { text: "ok" }, historyLength: 4 },
			{ id: "4", type: "idle_event", event: { type: "pi_session_notice", kind: "cache_warm" } },
			{ id: "5", type: "dispose" },
		];
		for (const msg of messages) {
			const signed = signPiWorkerMessage(secret, msg);
			expect(verifyPiWorkerMessage(secret, signed)).toEqual(msg);
		}
	});
});
