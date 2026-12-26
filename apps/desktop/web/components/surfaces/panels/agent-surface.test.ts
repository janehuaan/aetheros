import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import type { SafetyStatus } from "../../../lib/app-types";

let harness: { index: number; states: unknown[] } = { index: 0, states: [] };
vi.mock("react", async () => {
	const actual = await vi.importActual<typeof import("react")>("react");
	return {
		...actual,
		useState: <T,>(initial: T | (() => T)) => {
			const index = harness.index++;
			if (!(index in harness.states)) harness.states[index] = typeof initial === "function" ? (initial as () => T)() : initial;
			return [harness.states[index] as T, (next: T) => { harness.states[index] = next; }] as const;
		},
		useEffect: () => undefined,
	};
});
vi.mock("../../../api", () => ({ desktopApi: { getSafetyStatus: vi.fn(), getSystemTelemetry: vi.fn(), setGlobalKillSwitch: vi.fn() } }));
import { desktopApi } from "../../../api";
import { AgentSurface } from "./agent-surface";

const healthy: SafetyStatus = {
	circuitState: { state: "healthy" }, autonomousActionAllowed: true,
	budgetReport: { total_limit: 100000, personal_limit: 30000, personal_reserved: 0, personal_used: 123,
		execution_limit: 70000, execution_reserved: 0, execution_used: 456, total_remaining: 99421, is_critical: false },
	constraints: { timeoutMs: 1234, memoryLimitMb: 512, retryBudget: 0, concurrencyLimit: 3,
		outputLimitBytes: 4 * 1024 * 1024, toolCallLimit: 160, recursiveAgentDepth: 2, globalKillSwitch: false },
	workerMemoryBudget: { activeProcessTrees: 2, maxProcessTrees: 3, perTreeRssLimitBytes: 512 * 1024 * 1024,
		reservedRssLimitBytes: 1024 * 1024 * 1024, maxReservedRssBytes: 1536 * 1024 * 1024 },
};

type Node = { type?: unknown; props?: { children?: unknown; onClick?: () => void } };
function refreshButton(node: unknown): (() => void) | undefined {
	if (Array.isArray(node)) return node.map(refreshButton).find(Boolean);
	if (!node || typeof node !== "object") return;
	const element = node as Node;
	if (element.type === "button") return element.props?.onClick;
	return refreshButton(element.props?.children);
}
function render(safetyStatus?: SafetyStatus | null) {
	harness.index = 0;
	return AgentSurface({ safetyStatus });
}
function html(safetyStatus?: SafetyStatus | null) { return renderToStaticMarkup(render(safetyStatus)); }
async function refresh(safetyStatus?: SafetyStatus | null) {
	const click = refreshButton(render(safetyStatus));
	expect(click).toBeDefined();
	click!();
	await vi.waitFor(() => expect(harness.states[1]).toBe(false));
}

beforeEach(() => {
	harness = { index: 0, states: [] };
	vi.mocked(desktopApi.getSafetyStatus).mockReset();
	vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("AgentSurface honest safety telemetry", () => {
	it("shows unlimited interactive usage after the old quota is exceeded", () => {
		const markup = html({ ...healthy, budgetReport: { ...healthy.budgetReport, total_limit: 0, personal_limit: 0, personal_used: 40_000, total_remaining: 0 } });
		expect(markup).toContain("40,000 / 不限 tok");
		expect(markup).toContain("交互不限");
	});
	it("exposes the global emergency stop in the execution constraints", () => {
		const markup = html(healthy);
		expect(markup).toContain("立即停止所有 Agent");
		expect(markup).toContain("512MB");
		expect(markup).toContain("1,024 / 1,536 MiB · 2/3 树");
		expect(markup).not.toContain("未限制");
	});
	it("starts without a fake healthy state, zero failures or default budget", () => {
		const markup = html();
		expect(markup).toContain("正在读取");
		expect(markup).not.toContain("healthy");
		expect(markup).not.toContain("30,000");
		expect(markup).toContain("— / — tok");
		expect(markup).toContain("未获取运行快照");
		expect(markup).not.toContain("正常 (0 积压)");
	});

	it.each([undefined, null, {}])("treats an empty/invalid response (%s) as unknown", async (value) => {
		vi.mocked(desktopApi.getSafetyStatus).mockResolvedValueOnce(value as SafetyStatus);
		await refresh();
		const markup = html();
		expect(markup).toContain('role="alert"');
		expect(markup).toContain("安全状态获取失败");
		expect(markup).not.toContain("healthy");
	});

	it("invalidates a stale healthy reading on failure, then recovers on retry", async () => {
		expect(html(healthy)).toContain("healthy");
		vi.mocked(desktopApi.getSafetyStatus).mockRejectedValueOnce(new Error("IPC unavailable"));
		await refresh(healthy);
		const failed = html(healthy);
		expect(failed).toContain("IPC unavailable");
		expect(failed).toContain("当前状态未知");
		expect(failed).not.toContain("healthy");
		expect(failed).not.toContain("123 / 30,000");
		vi.mocked(desktopApi.getSafetyStatus).mockResolvedValueOnce(healthy);
		await refresh(healthy);
		const recovered = html(healthy);
		expect(recovered).toContain("healthy");
		expect(recovered).toContain("123 / 30,000 tok");
		expect(recovered).not.toContain('role="alert"');
		expect(recovered).toContain("1234ms");
		expect(recovered).toContain(">160<");
	});

	it("does not present an old healthy reading while a refresh is pending", async () => {
		let resolve!: (value: SafetyStatus) => void;
		vi.mocked(desktopApi.getSafetyStatus).mockReturnValueOnce(new Promise((done) => { resolve = done; }));
		refreshButton(render(healthy))!();
		const pending = html(healthy);
		expect(pending).toContain("正在读取");
		expect(pending).not.toContain("healthy");
		expect(pending).toContain("— / — tok");
		resolve(healthy);
		await vi.waitFor(() => expect(harness.states[1]).toBe(false));
		expect(html(healthy)).toContain("healthy");
	});

	it("keeps rendering when an older runtime omits nested memory telemetry", async () => {
		harness.states[5] = {
			cpu: { model: "test CPU", cores: 8, loadAvg: [] },
			memory: { usedGb: 5, totalGb: 16, freeGb: 11, usagePercent: 31.25 },
		};
		vi.mocked(desktopApi.getSystemTelemetry).mockResolvedValueOnce({
			cpu: { model: "test CPU", cores: 8, loadAvg: [] },
		} as never);

		await refresh();

		const markup = html();
		expect(markup).toContain("Daemon 控制台");
		expect(markup).toContain("未获取系统遥测");
		expect(markup).not.toContain("5.0 / 16.0 GB");
	});

	it("renders the actual controls, not just telemetry", () => {
		const markup = html(healthy);
		for (const label of [
			"重启 daemon",
			"停止 daemon",
			"启动 daemon",
			"清理已停止会话",
		]) {
			expect(markup).toContain(label);
		}
	});

	it.each([
		[{ state: "degraded", consecutive_failures: 7 }, "7"],
		[{ state: "open", opened_at: 100, cooldown_ms: 1000 }, "未提供"],
		[{ state: "recovery", probe_successes: 2, required_successes: 3 }, "2 / 3 次成功"],
	] as const)("renders actual %s state and recovery details", (circuitState, detail) => {
		const markup = html({ ...healthy, circuitState });
		expect(markup).toContain(circuitState.state);
		expect(markup).toContain(detail);
		expect(markup).not.toContain("Canary Probing");
	});
});
