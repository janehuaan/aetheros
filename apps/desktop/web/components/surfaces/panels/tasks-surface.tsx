import { useEffect, useState } from "react";
import {
	ArrowLeft,
	Check,
	ChevronRight,
	CircleStop,
	Clock3,
	Folder,
	History,
	ListTodo,
	Menu,
	Pause,
	Play,
	Plus,
	RefreshCw,
	Search,
	TerminalSquare,
	Trash2,
	X,
} from "../../icons.tsx";
import type { TaskFilter } from "../../../lib/app-types";
import { formatDate, formatDuration, scheduleLabel, shortWorkspacePath, statusLabel } from "../../../lib/helpers";
import type { TaskDefinition, TaskRun, TaskRunTraceEvent } from "../../../types";
import { TaskDagFlow } from "./task-dag-flow.tsx";

export function taskRunDuration(run: TaskRun, now = Date.now()): string {
	const start = Date.parse(run.startedAt ?? run.createdAt ?? "");
	if (!Number.isFinite(start)) return "—";
	const end = run.finishedAt ? Date.parse(run.finishedAt) : run.status === "running" ? now : start;
	return formatDuration(Math.max(0, end - start)) || "—";
}

export function taskRunResourceSummary(run: TaskRun, now = Date.now()): string | null {
	if (run.maxTotalTokens === undefined || run.maxToolCalls === undefined || run.maxDurationMs === undefined) return null;
	const memory = run.maxMemoryMb === undefined ? "" : ` · 峰值内存 ${run.peakRssBytes ? `${(run.peakRssBytes / (1024 * 1024)).toFixed(0)} MiB` : "未采样"} / ${run.maxMemoryMb} MiB`;
	const cpu = run.maxCpuSeconds === undefined ? "" : ` · CPU 时间 ${run.totalCpuMillisUsed ? (Math.max(0, run.totalCpuMillisUsed) / 1000).toFixed(1) : "未采样"} / ${new Intl.NumberFormat().format(run.maxCpuSeconds)} 秒`;
	if (!run.usageRecorded) return `配额：${new Intl.NumberFormat().format(run.maxTotalTokens)} tokens · ${run.maxToolCalls} 次工具调用 · ${formatDuration(run.maxDurationMs)}${cpu}${memory}（该运行没有可用用量记录）`;
	const startedAt = Date.parse(run.startedAt ?? run.createdAt);
	const elapsedMs = Math.max(0, now - (Number.isFinite(startedAt) ? startedAt : now));
	const usedTokens = new Intl.NumberFormat().format(run.totalTokensUsed ?? 0);
	const maxTokens = new Intl.NumberFormat().format(run.maxTotalTokens);
	return `资源用量：${usedTokens} / ${maxTokens} tokens · ${run.totalToolCallsUsed ?? 0} / ${run.maxToolCalls} 次工具调用 · ${formatDuration(Math.min(elapsedMs, run.maxDurationMs)) || "0s"} / ${formatDuration(run.maxDurationMs)}${cpu}${memory}`;
}

function taskLimitReasonLabel(reason: string): string {
	if (reason === "token_budget") return "任务达到 Token 配额上限，已停止。";
	if (reason === "tool_call_budget") return "任务达到工具调用配额上限，已停止。";
	if (reason === "duration_budget") return "任务达到最长运行时间，已停止。";
	if (reason === "memory_budget") return "任务达到进程树内存上限，已停止。";
	if (reason === "cpu_budget") return "任务达到累计 CPU 时间上限，已停止。";
	return "任务因资源配额上限停止。";
}

export function TasksSurface({
	tasks = [],
	taskCount = 0,
	selectedTask,
	taskRuns = [],
	selectedRun,
	traceEvents = [],
	filter = "all",
	query = "",
	log,
	busy,
	onFilterChange,
	onQueryChange,
	onSelectTask,
	onSelectRun,
	onNew,
	onOpenSidebar,
	onClose,
	onRun,
	onResume,
	onPause,
	onDelete,
	onCancel,
	onLoadLog,
	onLoadTrace,
}: {
	tasks: TaskDefinition[];
	taskCount: number;
	selectedTask?: TaskDefinition;
	taskRuns: TaskRun[];
	selectedRun?: TaskRun;
	traceEvents: TaskRunTraceEvent[];
	filter: TaskFilter;
	query: string;
	log?: string;
	busy?: string;
	onFilterChange(filter: TaskFilter): void;
	onQueryChange(value: string): void;
	onSelectTask(taskId: string): void;
	onSelectRun(runId: string): void;
	onNew(): void;
	onOpenSidebar(): void;
	onClose?(): void;
	onRun(taskId: string): Promise<unknown>;
	onResume(runId: string): Promise<unknown>;
	onPause(taskId: string, paused: boolean): Promise<unknown>;
	onDelete(taskId: string): Promise<unknown>;
	onCancel(runId: string): Promise<unknown>;
	onLoadLog(run: TaskRun, stream: "stdout" | "stderr"): Promise<void>;
	onLoadTrace(runId: string): Promise<void>;
}) {
	const activeRun = selectedRun || taskRuns[0];
	const [clockNow, setClockNow] = useState(Date.now());
	const [runDetailTab, setRunDetailTab] = useState<"trace" | "output">("trace");
	useEffect(() => {
		if (activeRun?.status !== "running") return;
		const timer = window.setInterval(() => setClockNow(Date.now()), 1000);
		return () => window.clearInterval(timer);
	}, [activeRun?.id, activeRun?.status]);
	useEffect(() => {
		if (!activeRun) return;
		let cancelled = false;
		const refresh = () => { if (!cancelled) void onLoadTrace(activeRun.id); };
		refresh();
		if (activeRun.status !== "running") return () => { cancelled = true; };
		const timer = window.setInterval(refresh, 1500);
		return () => { cancelled = true; window.clearInterval(timer); };
	}, [activeRun?.id, activeRun?.status, onLoadTrace]);
	return (
		<section className="tasks-surface">
			<header className="surface-header task-page-header">
				{onClose ? (
					<button
						type="button"
						className="icon-button quiet"
						title="返回对话"
						aria-label="返回对话"
						onClick={onClose}
					>
						<ArrowLeft size={16} />
					</button>
				) : (
					<button
						className="icon-button quiet mobile-only"
						title="打开对话列表"
						aria-label="打开对话列表"
						onClick={onOpenSidebar}
					>
						<Menu size={18} />
					</button>
				)}
				<div className="surface-heading">
					<strong>定时任务</strong>
					<span>{taskCount === 0 ? "还没有自动化" : `${taskCount} 个任务`}</span>
				</div>
				<button type="button" className="button primary" onClick={onNew}>
					<Plus size={16} />
					新建任务
				</button>
			</header>
			<div className="tasks-workspace">
				<aside className="task-browser">
					<div className="search-box">
						<Search size={15} />
						<input value={query ?? ""} onChange={(event) => onQueryChange(event.target.value)} placeholder="搜索任务" />
					</div>
					<div className="segmented">
						{(
							[
								["all", "全部"],
								["active", "启用"],
								["paused", "暂停"],
							] as const
						).map(([value, label]) => (
							<button
								type="button"
								key={value}
								className={filter === value ? "active" : ""}
								onClick={() => onFilterChange(value)}
							>
								{label}
							</button>
						))}
					</div>
					<div className="task-list">
						{tasks.map((task) => (
							<button
								type="button"
								key={task.id}
								className={`task-row ${selectedTask?.id === task.id ? "selected" : ""}`}
								onClick={() => onSelectTask(task.id)}
							>
								<span className={`task-status ${task.status}`} />
								<span>
									<strong>{task.title}</strong>
									<small>{task.nextRunAt ? formatDate(task.nextRunAt) : task.status === "completed" ? "已完成" : task.status === "paused" ? "已暂停" : "未安排时间"}</small>
								</span>
								<ChevronRight size={15} />
							</button>
						))}
						{tasks.length === 0 && (
							<div className="product-empty compact">
								<Clock3 size={22} />
								<strong>没有任务</strong>
								<span>用定时任务做日报、巡检、提醒。点右上角「新建任务」。</span>
							</div>
						)}
					</div>
				</aside>

				<div className="task-detail">
					{selectedTask ? (
						<>
							<div className="task-detail-header">
								<div>
									<span className="eyebrow">自动化</span>
									<h1>{selectedTask.title}</h1>
									<p>{selectedTask.prompt}</p>
								</div>
								<div className="detail-actions">
									<button
										type="button"
										className="button primary"
										disabled={Boolean(busy)}
										onClick={() => void onRun(selectedTask.id)}
									>
										<Play size={15} />
										立即运行
									</button>
					{activeRun?.status === "interrupted" && (
						<button type="button" className="button" disabled={Boolean(busy)} onClick={() => void onResume(activeRun.id)}>
							<RefreshCw size={15} />
							从检查点恢复
						</button>
					)}
					{activeRun?.status === "failed" && <button type="button" className="button" disabled={Boolean(busy)} onClick={() => void onRun(selectedTask.id)}><RefreshCw size={15} />重试任务</button>}
									<button
										type="button"
										className="icon-button"
										title={selectedTask.status === "active" ? "暂停" : "恢复"}
										aria-label={selectedTask.status === "active" ? "暂停" : "恢复"}
										onClick={() => void onPause(selectedTask.id, selectedTask.status === "active")}
									>
										{selectedTask.status === "active" ? <Pause size={17} /> : <Play size={17} />}
									</button>
									<button
										type="button"
										className="icon-button danger"
										title="删除"
										aria-label="删除"
										onClick={() => {
											if (window.confirm(`删除「${selectedTask.title}」？`)) void onDelete(selectedTask.id);
										}}
									>
										<Trash2 size={17} />
									</button>
								</div>
							</div>
							<div className="metadata-strip">
								<div>
									<span>状态</span>
									<strong className={`text-status ${selectedTask.status}`}>
										{statusLabel(selectedTask.status)}
									</strong>
								</div>
								<div>
									<span>计划</span>
									<strong>{scheduleLabel(selectedTask)}</strong>
								</div>
								<div>
									<span>下次运行</span>
									<strong>{formatDate(selectedTask.nextRunAt)}</strong>
								</div>
								<div>
									<span>工作区</span>
									<strong className="path">
										<Folder size={14} />
										{selectedTask.cwd ? shortWorkspacePath(selectedTask.cwd) : "默认"}
									</strong>
								</div>
				{selectedTask.goalId && <div>
					<span>关联目标</span>
					<strong>{selectedTask.goalTitle || selectedTask.goalId}</strong>
				</div>}
							</div>
							<TaskDagFlow task={selectedTask} run={activeRun} />
							<div className="task-run-grid">
								<section className="runs-panel">
									<div className="section-title">
										<div>
											<h2>运行历史</h2>
											<span>{taskRuns.length} 次</span>
										</div>
										<History size={17} />
									</div>
									<div className="run-list">
										{taskRuns.map((run) => (
											<button
												type="button"
												key={run.id}
												className={`run-row ${selectedRun?.id === run.id ? "selected" : ""}`}
												onClick={() => onSelectRun(run.id)}
											>
												<span className={`run-icon ${run.status}`}>
													{run.status === "succeeded" ? (
														<Check size={14} />
													) : run.status === "running" ? (
														<RefreshCw size={14} className="spin" />
													) : (
														<X size={14} />
													)}
												</span>
												<span>
													<strong>{statusLabel(run.status)}</strong>
													<small>
														{formatDate(run.startedAt ?? run.createdAt ?? (run as any).started_at ?? (run as any).created_at)} ·{" "}
														{run.trigger === "manual" ? "手动" : run.trigger === "superagent" ? "Agent" : "定时"} · 用时 {taskRunDuration(run, clockNow)}
													</small>
												</span>
												<code title={run.pid ? `Node daemon PID ${run.pid}` : run.id}>{run.pid ? `PID ${run.pid}` : run.id.slice(0, 8)}</code>
											</button>
										))}
										{taskRuns.length === 0 && (
											<div className="panel-empty">
												<TerminalSquare size={25} />
												<strong>还没有运行过</strong>
												<span>点「立即运行」试一次</span>
											</div>
										)}
									</div>
								</section>
								<section className="output-panel">
									<div className="section-title">
										<div>
											<h2>输出</h2>
											<span>{selectedRun?.id ?? "选一次运行"}</span>
										</div>
										{selectedRun?.status === "running" && (
											<button
												type="button"
												className="button danger"
												onClick={() => void onCancel(selectedRun.id)}
											>
												<CircleStop size={15} />
												取消
											</button>
										)}
									</div>
									{selectedRun ? (
										<>
											<div className="output-summary">
												<span className={`run-chip ${selectedRun.status}`}>
													{statusLabel(selectedRun.status)}
												</span>
												<span>用时 {taskRunDuration(selectedRun, clockNow)}</span>
												{selectedRun.pid && <span>进程 PID {selectedRun.pid}</span>}
												<span>退出码 {selectedRun.exitCode ?? "—"}</span>
												<span>{formatDate(selectedRun.finishedAt)}</span>
											</div>
											<div className="task-resource-summary">
												<span>{taskRunResourceSummary(selectedRun, clockNow) ?? "该运行没有资源配额数据"}</span>
												{selectedRun.limitReason && <strong role="status">{taskLimitReasonLabel(selectedRun.limitReason)}</strong>}
											</div>
										<div className="log-tabs">
											<button className={runDetailTab === "trace" ? "selected" : ""} onClick={() => setRunDetailTab("trace")}>运行轨迹</button>
											<button className={runDetailTab === "output" ? "selected" : ""} onClick={() => setRunDetailTab("output")}>输出</button>
											{runDetailTab === "output" && <>
												<button onClick={() => void onLoadLog(selectedRun, "stdout")}>stdout</button>
												<button onClick={() => void onLoadLog(selectedRun, "stderr")}>stderr</button>
											</>}
										</div>
										{runDetailTab === "trace" ? (
											<ol className="task-run-trace">
												{traceEvents.filter((event) => event.runId === selectedRun.id).map((event) => (
													<li key={event.id}>
														<time>{new Date(event.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}</time>
														<span>{event.summary}</span>
													</li>
												))}
												{traceEvents.every((event) => event.runId !== selectedRun.id) && <li className="empty">暂无运行事件。</li>}
											</ol>
										) : <pre>{log ?? selectedRun.result ?? selectedRun.error ?? "暂无输出。"}</pre>}
										</>
									) : (
										<div className="panel-empty">
											<TerminalSquare size={25} />
											<strong>选一次运行</strong>
										</div>
									)}
								</section>
							</div>
						</>
					) : (
						<div className="task-empty product-empty large">
							<ListTodo size={32} />
							<strong>还没选任务</strong>
							<span>从左侧选一个，或新建一个会自动跑的助手任务。</span>
							<button type="button" className="button primary" onClick={onNew}>
								<Plus size={16} />
								新建任务
							</button>
						</div>
					)}
				</div>
			</div>
		</section>
	);
}
