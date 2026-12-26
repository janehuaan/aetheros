import { useEffect, useState } from "react";
import type { DesktopSnapshot, SafetyStatus } from "../../../lib/app-types";
import { desktopApi } from "../../../api";
import type { JevStatus } from "../../../api";
import type { SystemTelemetryData } from "../../../types";
import { instanceTitle, shortWorkspacePath, statusLabel } from "../../../lib/helpers";
import {
	Activity,
	AlertCircle,
	Bot,
	Cpu,
	Play,
	RefreshCw,
	Server,
	Shield,
	Sliders,
	Square,
	Terminal,
	Trash2,
} from "../../icons.tsx";

interface AgentSurfaceProps {
	safetyStatus?: SafetyStatus | null;
	snapshot?: DesktopSnapshot;
	selectedInstanceId?: string;
	onClose?: () => void;
	onNavigate?: (view: string) => void;
}

function Card({
	title,
	icon,
	meta,
	children,
	className,
}: {
	title: string;
	icon: React.ReactNode;
	meta?: React.ReactNode;
	children: React.ReactNode;
	className?: string;
}) {
	return (
		<section className={`agent-card${className ? ` ${className}` : ""}`}>
			<div className="agent-card-head">
				<div className="agent-card-title">
					<span className="agent-card-icon">{icon}</span>
					<span>{title}</span>
				</div>
				{meta && <div className="agent-card-meta">{meta}</div>}
			</div>
			<div className="agent-card-body">{children}</div>
		</section>
	);
}

function Row({ label, value }: { label: string; value: React.ReactNode }) {
	return (
		<div className="agent-row">
			<span className="agent-row-label">{label}</span>
			<span className="agent-row-value">{value}</span>
		</div>
	);
}

function Meter({ value, tone = "accent" }: { value: number; tone?: "accent" | "warn" | "danger" | "ok" }) {
	const width = Math.min(100, Math.max(0, Number.isFinite(value) ? value : 0));
	return (
		<div className="agent-meter">
			<div className={`agent-meter-fill is-${tone}`} style={{ width: `${width}%` }} />
		</div>
	);
}

function normalizeSystemTelemetry(value: unknown): SystemTelemetryData | null {
	if (!value || typeof value !== "object") return null;
	const candidate = value as Record<string, unknown>;
	const nested = candidate as Partial<SystemTelemetryData>;
	if (
		nested.cpu &&
		typeof nested.cpu.cores === "number" &&
		Array.isArray(nested.cpu.loadAvg) &&
		nested.memory &&
		typeof nested.memory.usedGb === "number" &&
		typeof nested.memory.totalGb === "number" &&
		typeof nested.memory.usagePercent === "number"
	) {
		return nested as SystemTelemetryData;
	}
	// Older desktop builds returned the flat shape. Keep showing real memory/CPU
	// instead of crashing or pretending telemetry is unavailable.
	if (
		typeof candidate.memoryTotalMb === "number" &&
		typeof candidate.memoryUsedMb === "number"
	) {
		const totalGb = candidate.memoryTotalMb / 1024;
		const usedGb = candidate.memoryUsedMb / 1024;
		return {
			cpu: {
				model: "未提供",
				cores: typeof navigator !== "undefined" ? navigator.hardwareConcurrency : 0,
				loadAvg: [],
				usagePercent:
					typeof candidate.cpuUsage === "number"
						? candidate.cpuUsage
						: undefined,
			},
			memory: {
				totalGb,
				usedGb,
				freeGb: Math.max(0, totalGb - usedGb),
				usagePercent: totalGb > 0 ? (usedGb / totalGb) * 100 : 0,
			},
		};
	}
	return null;
}

function formatUptime(ms?: number): string {
	if (!ms || ms < 0) return "未知";
	const seconds = Math.floor(ms / 1000);
	const days = Math.floor(seconds / 86400);
	const hours = Math.floor((seconds % 86400) / 3600);
	const minutes = Math.floor((seconds % 3600) / 60);
	if (days > 0) return `${days}d ${hours}h`;
	if (hours > 0) return `${hours}h ${minutes}m`;
	return `${minutes}m`;
}

function ActionButton({
	children,
	onClick,
	disabled,
	active,
	tone = "default",
	icon,
	className,
}: {
	children: React.ReactNode;
	onClick: () => void;
	disabled?: boolean;
	active?: boolean;
	tone?: "default" | "danger" | "primary";
	icon?: React.ReactNode;
	className?: string;
}) {
	return (
		<button
			type="button"
			onClick={onClick}
			disabled={disabled}
			className={`agent-action-btn is-${tone}${active ? " is-active" : ""}${className ? ` ${className}` : ""}`}
		>
			{icon && <span className="agent-action-icon">{icon}</span>}
			<span>{children}</span>
		</button>
	);
}

export function AgentSurface({
	safetyStatus: initialSafety,
	snapshot,
	selectedInstanceId,
	onNavigate,
}: AgentSurfaceProps) {
	const [safety, setSafety] = useState<SafetyStatus | null>(initialSafety ?? null);
	const [loading, setLoading] = useState(!initialSafety);
	const [loadError, setLoadError] = useState<string>();
	const [liveSnapshot, setLiveSnapshot] = useState<DesktopSnapshot | undefined>(snapshot);
	const [systemTelemetry, setSystemTelemetry] = useState<SystemTelemetryData | null>(null);
	const [jevStatus, setJevStatus] = useState<JevStatus | null>(null);
	const [actionBusy, setActionBusy] = useState<string>();
	const [actionNotice, setActionNotice] = useState<string>();
	const [actionError, setActionError] = useState<string>();

	useEffect(() => {
		setLiveSnapshot(snapshot);
	}, [snapshot]);

	const refreshSafety = async (background = false) => {
		if (!background) setLoading(true);
		setLoadError(undefined);
		try {
			const status = await desktopApi.getSafetyStatus();
			if (!status?.circuitState?.state) throw new Error("安全状态响应为空或不完整");
			setSafety(status);
		} catch (error) {
			// A failed refresh invalidates the old reading: stale healthy data must
			// never look like a current successful health check.
			setSafety(null);
			setLoadError(error instanceof Error ? error.message : String(error));
			console.error("Failed to load safety status:", error);
		} finally {
			if (!background) setLoading(false);
		}
	};

	const toggleGlobalKillSwitch = async () => {
		if (!safety?.constraints || actionBusy) return;
		const enabled = !safety.constraints.globalKillSwitch;
		setActionBusy("kill-switch");
		setActionError(undefined);
		setActionNotice(undefined);
		try {
			const result = await desktopApi.setGlobalKillSwitch(enabled);
			setActionNotice(result.enabled
				? `全局强停已开启，已中止 ${result.abortedActions} 个运行中的 Agent turn。`
				: "全局强停已解除，新执行可以启动。");
			await refreshSafety();
		} catch (error) {
			setActionError(error instanceof Error ? error.message : String(error));
		} finally {
			setActionBusy(undefined);
		}
	};

	const refreshSnapshot = async () => {
		try {
			const next = await desktopApi.getSnapshot?.({ includeStopped: true });
			if (next) setLiveSnapshot(next);
		} catch {
			// The runtime card already has a matching "未获取运行快照" state.
		}
	};

	const refreshSystem = async () => {
		try {
			const next = normalizeSystemTelemetry(
				await desktopApi.getSystemTelemetry?.(),
			);
			// Clear the previous reading when the runtime returns an unsupported or
			// incomplete shape; keeping it would present stale resource usage as live.
			setSystemTelemetry(next);
		} catch {
			setSystemTelemetry(null);
		}
	};

	const refreshJev = async () => {
		try {
			const next = await desktopApi.getJevStatus?.();
			if (next) setJevStatus(next);
		} catch {
			// The Jev card shows 未获取 Jev 遥测.
		}
	};

	const refreshAll = async () => {
		await Promise.all([
			refreshSafety(),
			refreshSnapshot(),
			refreshSystem(),
			refreshJev(),
		]);
	};

	const runAction = async (
		key: string,
		action: () => Promise<unknown>,
		success: string | ((result: unknown) => string),
	) => {
		setActionBusy(key);
		setActionNotice(undefined);
		setActionError(undefined);
		try {
			const result = await action();
			setActionNotice(
				typeof success === "function" ? success(result) : success,
			);
			await refreshAll();
		} catch (error) {
			setActionError(error instanceof Error ? error.message : String(error));
		} finally {
			setActionBusy(undefined);
		}
	};

	useEffect(() => {
		void refreshAll();
		const timer = setInterval(() => { void refreshSafety(true); }, 5_000);
		return () => clearInterval(timer);
	}, []);

	const circuitState = loading ? "正在读取" : safety?.circuitState?.state ?? "未知";
	const isHealthy = !loading && safety?.circuitState?.state === "healthy";
	const failures = !loading && safety?.circuitState
		? safety.circuitState.state === "healthy"
			? 0
			: "consecutive_failures" in safety.circuitState
				? safety.circuitState.consecutive_failures
				: "未提供"
		: "—";
	const recovery =
		loading || !safety
			? "—"
			: safety.circuitState.state === "recovery"
				? `${safety.circuitState.probe_successes} / ${safety.circuitState.required_successes} 次成功`
				: "未处于恢复阶段";
	const budget = loading ? undefined : safety?.budgetReport;
	const committed = budget
		? budget.personal_used +
			budget.personal_reserved +
			budget.execution_used +
			budget.execution_reserved
		: 0;
	const usageRatio =
		budget && budget.total_limit > 0 ? committed / budget.total_limit : 0;
	const constraints = loading ? undefined : safety?.constraints;
	const instances = liveSnapshot?.instances ?? [];
	const online = instances.filter((instance) => instance.status === "online").length;
	const health = liveSnapshot?.health;
	const tasks = liveSnapshot?.tasks ?? [];
	const runs = liveSnapshot?.runs ?? [];
	const taskActive = tasks.filter((task) => task.status === "active").length;
	const taskPaused = tasks.filter((task) => task.status === "paused").length;
	const runQueued = runs.filter((run) => run.status === "queued").length;
	const runRunning = runs.filter((run) => run.status === "running").length;
	const runSucceeded = runs.filter((run) => run.status === "succeeded").length;
	const runFailed = runs.filter((run) => run.status === "failed").length;
	const codeSessions = instances.filter((instance) => instance.mode === "code").length;
	const chatSessions = instances.filter((instance) => instance.mode !== "code").length;
	const latestActivity = instances
		.map((instance) => instance.lastSeenAt || instance.createdAt)
		.filter((value): value is string => Boolean(value))
		.sort((a, b) => Date.parse(b) - Date.parse(a))[0];
	const ev = jevStatus?.telemetry;
	const cpuSummary = systemTelemetry
		? systemTelemetry.cpu.loadAvg.length > 0
			? `${systemTelemetry.cpu.cores} 核 · load ${systemTelemetry.cpu.loadAvg
					.slice(0, 3)
					.map((value) => value.toFixed(2))
					.join(" / ")}`
			: systemTelemetry.cpu.usagePercent !== undefined
				? `使用率 ${Math.round(systemTelemetry.cpu.usagePercent)}% · ${systemTelemetry.cpu.cores} 核`
				: "未提供"
		: "未提供";
	const autonomousLabel = loading || !safety
		? "—"
		: safety.autonomousActionAllowed
			? "允许"
			: "禁止";
	const daemonUp = liveSnapshot?.daemonRunning;

	return (
		<div className="agent-surface-container">
			<div className="agent-surface-inner">
				<header className="agent-hero">
					<div className="agent-hero-main">
						<div className="agent-hero-icon">
							<Server size={20} />
						</div>
						<div className="agent-hero-copy">
							<div className="agent-hero-title-row">
								<h1>Daemon 控制台</h1>
								<span className={`agent-status-pill ${daemonUp ? "is-ok" : liveSnapshot ? "is-warn" : "is-loading"}`}>
									<i className="agent-status-dot" />
									{liveSnapshot ? (daemonUp ? "运行中" : "已停止") : "正在读取"}
								</span>
							</div>
							<p>
								{health?.version ? `内核 ${health.version}` : "守护进程状态与运行控制"}
								{health?.uptimeMs !== undefined ? ` · 已运行 ${formatUptime(health.uptimeMs)}` : ""}
								{health?.socketPath ? ` · ${health.socketPath}` : ""}
							</p>
						</div>
					</div>
					<button
						type="button"
						className="agent-refresh-btn"
						onClick={() => void refreshAll()}
						disabled={loading}
					>
						<RefreshCw size={14} className={loading ? "spin" : ""} />
						<span>刷新状态</span>
					</button>
				</header>

				{loadError && (
					<div role="alert" className="agent-alert">
						<AlertCircle size={15} />
						<span>安全状态获取失败，当前状态未知：{loadError}。请点击“刷新状态”重试。</span>
					</div>
				)}

				<Card title="控制" icon={<Sliders size={14} />}>
					<div className="daemon-control-groups">
						<div className="daemon-control-group">
							<span className="daemon-control-label">守护进程</span>
							<div className="daemon-control-actions">
								<ActionButton
									tone="primary"
									icon={<RefreshCw size={13} />}
									disabled={Boolean(actionBusy)}
									onClick={() =>
										void runAction(
											"restart",
											() => desktopApi.restartDaemon(),
											"daemon 已重启",
										)
									}
								>
									重启 daemon
								</ActionButton>
								<ActionButton
									tone="danger"
									icon={<Square size={12} />}
									disabled={Boolean(actionBusy)}
									onClick={() =>
										void runAction(
											"stop",
											() => desktopApi.stopDaemon(),
											"daemon 已停止",
										)
									}
								>
									停止 daemon
								</ActionButton>
								<ActionButton
									icon={<Play size={13} />}
									disabled={Boolean(actionBusy)}
									onClick={() =>
										void runAction(
											"start",
											() => desktopApi.startDaemon(),
											"daemon 已启动",
										)
									}
								>
									启动 daemon
								</ActionButton>
							</div>
						</div>

						<div className="daemon-control-group">
							<span className="daemon-control-label">会话</span>
							<div className="daemon-control-actions">
								<ActionButton
									icon={<Trash2 size={13} />}
									disabled={Boolean(actionBusy)}
									onClick={() =>
										void runAction(
											"prune",
											() => desktopApi.pruneStoppedInstances(),
											(result) => {
												const data = result as { deleted?: number };
												return `已清理 ${data.deleted ?? 0} 条已停止会话`;
											},
										)
									}
								>
									清理已停止会话
								</ActionButton>
								{selectedInstanceId && (
									<ActionButton
										tone="danger"
										icon={<Square size={12} />}
										disabled={Boolean(actionBusy)}
										onClick={() =>
											void runAction(
												"abort-session",
												() =>
													desktopApi.abortConversation(
														selectedInstanceId,
														"agent_control_center",
													),
												"已停止当前会话",
											)
										}
									>
										停止当前会话
									</ActionButton>
								)}
							</div>
						</div>

						<div className="daemon-control-group">
							<span className="daemon-control-label">维护</span>
							<div className="daemon-control-actions">
								<ActionButton
									icon={<Shield size={13} />}
									disabled={Boolean(actionBusy)}
									onClick={() =>
										void runAction(
											"clear-approvals",
											() => desktopApi.clearRememberedToolApprovals(),
											(result) => {
												const data = result as { cleared?: number };
												return `已清除 ${data.cleared ?? 0} 条记住的审批`;
											},
										)
									}
								>
									清除记住的审批
								</ActionButton>
								<ActionButton
									icon={<Trash2 size={13} />}
									disabled={Boolean(actionBusy)}
									onClick={() =>
										void runAction(
											"prune-skills",
											() => desktopApi.pruneSynthesizedSkills(),
											(result) => {
												const data = result as { removed?: number; kept?: number };
												return `已清理 ${data.removed ?? 0} 个合成技能，保留 ${data.kept ?? 0} 个`;
											},
										)
									}
								>
									清理合成技能
								</ActionButton>
							</div>
						</div>

						{constraints && (
							<div className="daemon-control-group is-danger">
								<span className="daemon-control-label">安全</span>
								<div className="daemon-control-actions">
									<ActionButton
										tone="danger"
										className="agent-kill-switch"
										icon={<AlertCircle size={14} />}
										onClick={() => { void toggleGlobalKillSwitch(); }}
										disabled={loading || actionBusy !== undefined}
										active={constraints.globalKillSwitch}
									>
										{actionBusy === "kill-switch" ? "正在切换…" : constraints.globalKillSwitch ? "解除全局强停" : "立即停止所有 Agent"}
									</ActionButton>
								</div>
							</div>
						)}
					</div>

					{actionNotice && (
						<div role="status" className="agent-action-notice is-ok">
							{actionNotice}
						</div>
					)}
					{actionError && (
						<div role="alert" className="agent-action-notice is-error">
							{actionError}
						</div>
					)}
				</Card>

				<div className="daemon-grid-3">
					<Card title="运行状态" icon={<Activity size={14} />}>
						{liveSnapshot ? (
							<div className="agent-rows">
								<Row
									label="守护进程"
									value={
										<span className={daemonUp ? "agent-text-ok" : "agent-text-warn"}>
											{daemonUp ? "运行中" : "已停止"}
										</span>
									}
								/>
								<Row label="版本" value={health?.version ?? "未提供"} />
								<Row
									label="运行时长"
									value={health?.uptimeMs === undefined ? "未提供" : formatUptime(health.uptimeMs)}
								/>
								<Row label="会话索引" value={health?.sessionsIndexed === undefined ? "未提供" : health.sessionsIndexed ? "已索引" : "未索引"} />
								{health?.socketPath && <Row label="Socket" value={<span className="agent-mono">{health.socketPath}</span>} />}
								<Row
									label="最近活动"
									value={latestActivity ? new Date(latestActivity).toLocaleString() : "未提供"}
								/>
							</div>
						) : (
							<div className="agent-empty">未获取运行快照</div>
						)}
					</Card>

					<Card title="负载" icon={<Activity size={14} />}>
						<div className="agent-rows">
							{liveSnapshot && (
								<>
									<Row
										label="会话"
										value={`${instances.length} 条 · ${online} 在线 · ${codeSessions} code / ${chatSessions} chat`}
									/>
									<Row label="任务" value={`${taskActive} 活跃 · ${taskPaused} 暂停`} />
									<Row
										label="任务运行"
										value={`${runRunning} 运行 · ${runQueued} 排队 · ${runSucceeded} 成功 · ${runFailed} 失败`}
									/>
								</>
							)}
							<Row label="安全熔断" value={<span className={isHealthy ? "agent-text-ok" : "agent-text-warn"}>{circuitState}</span>} />
							<Row label="执行失败次数" value={failures} />
							<Row label="探针恢复" value={recovery} />
							<Row label="自主执行" value={autonomousLabel} />
							{!liveSnapshot && <div className="agent-empty">未获取运行快照</div>}
						</div>
					</Card>

					<Card title="资源" icon={<Cpu size={14} />}>
						<div className="agent-rows">
							<div className="agent-meter-block">
								<div className="agent-meter-head">
									<span>个人智能层</span>
									<span className="agent-mono">
										{budget?.personal_used?.toLocaleString() ?? "—"} /{" "}
										{budget?.personal_limit === 0 ? "不限" : budget?.personal_limit?.toLocaleString() ?? "—"} tok
									</span>
								</div>
								<Meter
									value={budget?.personal_limit ? (budget.personal_used / budget.personal_limit) * 100 : 0}
									tone="warn"
								/>
							</div>
							<div className="agent-meter-block">
								<div className="agent-meter-head">
									<span>执行核心层</span>
									<span className="agent-mono">
										{budget?.execution_used?.toLocaleString() ?? "—"} /{" "}
										{budget?.execution_limit?.toLocaleString() ?? "—"} tok
									</span>
								</div>
								<Meter
									value={((budget?.execution_used ?? 0) / (budget?.execution_limit || 1)) * 100}
									tone="accent"
								/>
							</div>
							<Row
								label="剩余 / 使用率"
								value={
									budget
										? budget.total_limit === 0
											? "交互不限"
											: `${budget.total_remaining.toLocaleString()} tok · ${Math.round(usageRatio * 100)}%${budget.is_critical ? "（警戒）" : ""}`
										: "—"
								}
							/>
							{systemTelemetry ? (
								<>
									<div className="agent-meter-block">
										<div className="agent-meter-head">
											<span>系统内存</span>
											<span className="agent-mono">
												{systemTelemetry.memory.usedGb.toFixed(1)} /{" "}
												{systemTelemetry.memory.totalGb.toFixed(1)} GB ·{" "}
												{Math.round(systemTelemetry.memory.usagePercent)}%
											</span>
										</div>
										<Meter
											value={systemTelemetry.memory.usagePercent}
											tone={systemTelemetry.memory.usagePercent >= 85 ? "danger" : "accent"}
										/>
									</div>
									<Row label="CPU" value={cpuSummary} />
									<Row label="处理器" value={systemTelemetry.cpu.model || "未提供"} />
									{systemTelemetry.disk && (
										<Row
											label="磁盘"
											value={`${systemTelemetry.disk.usedGb.toFixed(0)} / ${systemTelemetry.disk.totalGb.toFixed(0)} GB · ${Math.round(systemTelemetry.disk.usagePercent)}%`}
										/>
									)}
									{systemTelemetry.battery?.hasBattery && (
										<Row
											label="电池"
											value={`${systemTelemetry.battery.percentage ?? "?"}%${systemTelemetry.battery.charging ? " · 充电中" : ""}`}
										/>
									)}
								</>
							) : (
								<div className="agent-empty">未获取系统遥测</div>
							)}
						</div>
					</Card>
				</div>

				<div className="daemon-grid-2">
					<Card title="安全约束" icon={<Terminal size={14} />}>
						{constraints ? (
							<div className="agent-rows">
								<Row label="超时" value={`${constraints.timeoutMs}ms`} />
								<Row
									label="内存"
									value={
										constraints.memoryLimitMb > 0
											? `${constraints.memoryLimitMb}MB`
											: "未限制"
									}
								/>
								<Row label="重试上限" value={`${constraints.retryBudget} 次`} />
								<Row label="工具轮次" value={constraints.toolCallLimit} />
								<Row label="并发限制" value={constraints.concurrencyLimit} />
								{safety?.workerMemoryBudget && (
									<Row
										label="Worker RSS 预留"
										value={`${Math.ceil(safety.workerMemoryBudget.reservedRssLimitBytes / 1048576).toLocaleString()} / ${Math.ceil(safety.workerMemoryBudget.maxReservedRssBytes / 1048576).toLocaleString()} MiB · ${safety.workerMemoryBudget.activeProcessTrees}/${safety.workerMemoryBudget.maxProcessTrees} 树`}
									/>
								)}
								<Row
									label="输出上限"
									value={
										constraints.outputLimitBytes > 0
											? `${constraints.outputLimitBytes} bytes`
											: "未限制"
									}
								/>
								<Row label="递归深度" value={`${constraints.recursiveAgentDepth} 层`} />
								<Row
									label="全局熔断"
									value={
										<span className={constraints.globalKillSwitch ? "agent-text-danger" : "agent-text-ok"}>
											{constraints.globalKillSwitch ? "已开启" : "未开启"}
										</span>
									}
								/>
							</div>
						) : (
							<div className="agent-empty">未获取安全约束</div>
						)}
					</Card>

					<Card title="Jev Guard" icon={<Shield size={14} />}>
						{jevStatus ? (
							<>
								<div className="agent-rows">
									<Row label="状态" value={jevStatus.status} />
									{ev ? (
										<>
											<Row label="拦截命令" value={ev.blockedCommands ?? "未提供"} />
											<Row label="自动修复" value={ev.autoPatchedCommands ?? "未提供"} />
											<Row label="用户确认" value={ev.userConfirmedCommands ?? "未提供"} />
											<Row label="脱敏密钥" value={ev.secretsRedacted ?? "未提供"} />
											<Row label="节省 tokens" value={ev.estimatedTokensSaved ?? "未提供"} />
											<Row label="LoopBreaker" value={`${ev.loopBreaks ?? 0} 次`} />
											<Row
												label="近期拦截 / 推演"
												value={`${ev.recentBlocks?.length ?? 0} / ${ev.recentDreams?.length ?? 0}`}
											/>
										</>
									) : (
										<div className="agent-empty">未提供 Jev 遥测</div>
									)}
								</div>
								<ActionButton
									icon={<Trash2 size={13} />}
									disabled={Boolean(actionBusy)}
									onClick={() =>
										void runAction(
											"clear-jev-blocks",
											() => desktopApi.jev.clearBlocks(),
											(result) => {
												const data = result as { cleared?: boolean };
												return data.cleared ? "已清空 Jev 拦截记录" : "没有可清空的拦截记录";
											},
										)
									}
								>
									清空拦截记录
								</ActionButton>
							</>
						) : (
							<div className="agent-empty">未获取 Jev 状态</div>
						)}
					</Card>
				</div>

				<Card title="会话进程" icon={<Bot size={14} />} meta={liveSnapshot ? `${instances.length} 条` : undefined}>
					{liveSnapshot ? (
						instances.length === 0 ? (
							<div className="agent-empty">还没有会话进程</div>
						) : (
							<div className="daemon-instance-list">
								{instances.map((instance) => (
									<div className="daemon-instance-item" key={instance.id}>
										<div className="daemon-instance-info">
											<strong>{instanceTitle(instance)}</strong>
											<span className={`daemon-instance-status is-${instance.status}`}>{statusLabel(instance.status)}</span>
											<span className="daemon-instance-path" title={instance.cwd}>{shortWorkspacePath(instance.cwd)}</span>
										</div>
										<ActionButton
											tone="danger"
											icon={<Square size={12} />}
											disabled={Boolean(actionBusy) || instance.status === "stopped"}
											onClick={() =>
												void runAction(
													`stop-instance-${instance.id}`,
													() => desktopApi.stopInstance(instance.id),
													"会话已停止",
												)
											}
										>
											停止
										</ActionButton>
									</div>
								))}
							</div>
						)
					) : (
						<div className="agent-empty">未获取运行快照</div>
					)}
				</Card>
			</div>
		</div>
	);
}
