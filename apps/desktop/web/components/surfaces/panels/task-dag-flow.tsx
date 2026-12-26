import { useEffect, useMemo, useState } from "react";
import { desktopApi } from "../../../api";
import type { TaskDefinition, TaskRun, TaskStepDefinition, TaskStepRun } from "../../../types";
import { AlertCircle, Check, Clock3, RefreshCw, X, Zap } from "../../icons.tsx";
import { formatDate, statusLabel } from "../../../lib/helpers";

export interface TaskDagFlowProps {
	task: TaskDefinition;
	run?: TaskRun;
	stepRuns?: TaskStepRun[];
}

interface StepNode {
	id: string;
	title: string;
	prompt: string;
	dependsOn: string[];
	status: "pending" | "running" | "succeeded" | "failed" | "cancelled" | "skipped" | "interrupted" | "needs_review" | "retry_approved";
	stepRunId?: string;
	error?: string;
}

export function taskStepStatus(stepId: string, stepRuns: TaskStepRun[] = []): StepNode["status"] {
	const stepRun = stepRuns.find((item) => item.stepId === stepId);
	if (!stepRun) return "pending";
	if (["running", "succeeded", "failed", "cancelled", "skipped", "interrupted", "needs_review", "retry_approved"].includes(stepRun.status)) {
		return stepRun.status as StepNode["status"];
	}
	return "pending";
}

const statusLabels: Record<StepNode["status"], string> = {
	pending: "待开始",
	running: "执行中",
	succeeded: "已完成",
	failed: "失败",
	cancelled: "已取消",
	skipped: "未运行",
	interrupted: "已中断",
	needs_review: "需核验副作用",
	retry_approved: "已审核，可重跑",
};

export function TaskDagFlow({ task, run, stepRuns: suppliedStepRuns }: TaskDagFlowProps) {
	const hasSteps = Array.isArray(task.steps) && task.steps.length > 0;
	const [loaded, setLoaded] = useState<{ runId: string; stepRuns: TaskStepRun[] }>();
	const [reviewingStep, setReviewingStep] = useState<string>();
	const [reviewError, setReviewError] = useState<string>();
	const stepRuns = suppliedStepRuns ?? (loaded && loaded.runId === run?.id ? loaded.stepRuns : undefined);
	const loadingSteps = hasSteps && run?.status === "running" && stepRuns === undefined;

	useEffect(() => {
		if (!hasSteps || !run?.id || suppliedStepRuns !== undefined) return;
		let active = true;
		const refresh = async () => {
			try {
				const result = await desktopApi.listTaskStepRuns(run.id);
				if (active) setLoaded({ runId: run.id, stepRuns: result.stepRuns });
			} catch {
				if (active) setLoaded({ runId: run.id, stepRuns: [] });
			}
		};
		void refresh();
		const timer = run.status === "running" ? window.setInterval(() => void refresh(), 1500) : undefined;
		return () => {
			active = false;
			if (timer) window.clearInterval(timer);
		};
	}, [hasSteps, run?.id, run?.status, suppliedStepRuns]);

	// Multi-step topological graph
	const nodes: StepNode[] = useMemo(() => {
		if (!hasSteps || !task.steps) return [];
		return task.steps.map((step: TaskStepDefinition) => {
			const status = taskStepStatus(step.id, stepRuns);
			const stepRun = stepRuns?.find((item) => item.stepId === step.id);
			return {
				id: step.id,
				title: step.title || `步骤 ${step.id}`,
				prompt: step.prompt,
				dependsOn: step.dependsOn || [],
				status,
				stepRunId: stepRun?.id,
				error: stepRun?.error,
			};
		});
	}, [hasSteps, task.steps, stepRuns]);

	const resolveReview = async (stepRunId: string, resolution: "completed" | "retry") => {
		const message = resolution === "completed"
			? "请检查工作区和 Action Ledger，确认这个步骤的副作用已经完成。恢复时会跳过该步骤并继续后续步骤。确认吗？"
			: "请检查工作区和 Action Ledger，确认这个步骤需要重试。恢复时会跳过此前已完成步骤，只重试此步骤及后续步骤。确认吗？";
		if (!run?.id || !window.confirm(message)) return;
		setReviewingStep(stepRunId);
		setReviewError(undefined);
		try {
			await desktopApi.resolveTaskStepReview(stepRunId, resolution);
			const result = await desktopApi.listTaskStepRuns(run.id);
			setLoaded({ runId: run.id, stepRuns: result.stepRuns });
		} catch (error) {
			setReviewError(error instanceof Error ? error.message : String(error));
		} finally {
			setReviewingStep(undefined);
		}
	};

	// Standard lifecycle stages for single-prompt tasks
	const isCommandTask = (task.schedule as { action?: string })?.action === "command";
	const canonicalStages = useMemo(() => {
		const isRunning = run?.status === "running";
		const isSucceeded = run?.status === "succeeded";
		const isFailed = run?.status === "failed";
		const isCancelled = run?.status === "cancelled";
		const isFinished = Boolean(run?.finishedAt) || isSucceeded || isFailed || isCancelled;

		return [
			{
				id: "trigger",
				title: "任务触发",
				desc: run ? (run.trigger === "scheduled" ? "由计划调度启动" : "由用户手动启动") : "尚未创建运行记录",
				status: run ? "succeeded" : "pending",
			},
			{
				id: "execute",
				title: isCommandTask ? "命令执行" : "Agent 执行",
				desc: run ? `整体运行状态：${statusLabel(run.status)}` : "等待任务运行",
				status: isRunning ? "running" : isSucceeded ? "succeeded" : isFailed ? "failed" : isCancelled ? "cancelled" : "pending",
			},
			{
				id: "receipt",
				title: "运行回执",
				desc: run?.finishedAt ? `结束时间：${formatDate(run.finishedAt)}` : run?.result || run?.error ? "结果已记录" : "等待最终回执",
				status: isFinished ? (isFailed ? "failed" : isCancelled ? "cancelled" : "succeeded") : "pending",
			},
		];
	}, [task, run, isCommandTask]);

	return (
		<div className="task-dag-flow-container">
			<div className="task-dag-flow-header">
				<div className="task-dag-flow-title">
					<Zap size={14} className="dag-header-icon" />
					<strong>{hasSteps ? "步骤依赖流程图 (DAG Flow)" : "任务生命周期流水线 (Pipeline)"}</strong>
				</div>
				<span className="task-dag-flow-badge">
					{hasSteps ? `${nodes.length} 个执行步骤` : isCommandTask ? "本地命令任务" : "标准自主循环"}
				</span>
			</div>

			{hasSteps ? (
				<>
				{loadingSteps && <p className="task-dag-progress-note" role="status">正在读取实际步骤进度…</p>}
				<div className="task-dag-nodes-row">
					{nodes.map((node, index) => (
						<div key={node.id} className="dag-node-wrapper">
							<div className={`dag-node-card status-${node.status}`}>
								<div className="dag-node-top">
									<span className="dag-node-index">{index + 1}</span>
									<span className="dag-node-title" title={node.title}>{node.title}</span>
									<span className={`dag-node-status-icon ${node.status}`} aria-label={statusLabels[node.status]} title={statusLabels[node.status]}>
										{node.status === "succeeded" ? (
											<Check size={12} />
										) : node.status === "running" ? (
											<RefreshCw size={12} className="spinning" />
						) : node.status === "needs_review" ? (
							<AlertCircle size={12} />
						) : node.status === "failed" || node.status === "cancelled" ? (
											<X size={12} />
										) : (
											<Clock3 size={12} />
										)}
									</span>
								</div>
								<small className={`dag-node-status-text ${node.status}`}>{statusLabels[node.status]}</small>
								<p className="dag-node-prompt" title={node.prompt}>{node.prompt}</p>
								{node.error && <small className={`dag-node-recovery-note ${node.status}`}>{node.error}</small>}
								{node.status === "needs_review" && node.stepRunId && (
									<div className="dag-node-recovery-action">
						<button type="button" className="button" disabled={Boolean(reviewingStep)} onClick={() => void resolveReview(node.stepRunId!, "completed")}>
							{reviewingStep === node.stepRunId ? "正在记录审核…" : "确认步骤已完成"}
										</button>
						<button type="button" className="button" disabled={Boolean(reviewingStep)} onClick={() => void resolveReview(node.stepRunId!, "retry")}>
							批准重试该步骤
						</button>
						<small>之后可从最近检查点恢复；先前完成的步骤会跳过。</small>
									</div>
								)}
								{node.dependsOn.length > 0 && (
									<div className="dag-node-deps">
										<span>依赖:</span>
										{node.dependsOn.map((dep) => (
											<code key={dep}>{dep}</code>
										))}
									</div>
								)}
							</div>
							{index < nodes.length - 1 && (
								<div className="dag-node-connector">
									<div className="dag-connector-line" />
									<div className="dag-connector-arrow">▶</div>
								</div>
							)}
						</div>
					))}
				</div>
				</>
			) : (
				<div className="task-dag-pipeline-row">
					{canonicalStages.map((stage, index) => (
						<div key={stage.id} className="pipeline-stage-wrapper">
							<div className={`pipeline-stage-card status-${stage.status}`}>
								<div className="pipeline-stage-top">
									<div className={`pipeline-stage-dot status-${stage.status}`}>
										{stage.status === "succeeded" ? (
											<Check size={11} />
										) : stage.status === "running" ? (
											<RefreshCw size={11} className="spinning" />
										) : stage.status === "failed" || stage.status === "cancelled" ? (
											<X size={11} />
										) : (
											<span>{index + 1}</span>
										)}
									</div>
									<strong>{stage.title}</strong>
								</div>
								<p>{stage.desc}</p>
							</div>
							{index < canonicalStages.length - 1 && (
								<div className={`pipeline-stage-connector ${stage.status === "succeeded" ? "completed" : ""}`}>
									<div className="pipeline-line" />
								</div>
							)}
						</div>
					))}
				</div>
			)}
			{reviewError && <p className="task-dag-recovery-error" role="alert">{reviewError}</p>}
		</div>
	);
}
