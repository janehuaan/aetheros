import { useEffect, useRef, useState } from "react";
import { awaitingFirstTokenLabel, awaitingFirstTokenMs, progressStartedAt, turnVerb, type TurnProgress } from "../../../lib/turn-progress";

export interface TurnProgressRowProps {
	progress?: TurnProgress;
	onAbort?: () => void;
	isWorking?: boolean;
	tokens?: number;
}

function formatElapsed(seconds: number): string {
	if (seconds < 60) return `${seconds}s`;
	const m = Math.floor(seconds / 60);
	const s = seconds % 60;
	return `${m}m ${s}s`;
}

function formatTokens(count?: number): string {
	if (!count || count <= 0) return "";
	if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
	if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`;
	return String(count);
}

export function TurnProgressRow({ progress, isWorking, tokens }: TurnProgressRowProps) {
	const [now, setNow] = useState(() => Date.now());
	// `isWorking` can outlive a cleared turn (settlement race, dispatching before turn_start).
	// Without a latched start the row would read `startedAt = now` every render and show 0s forever.
	const workingSinceRef = useRef<number | undefined>(undefined);

	useEffect(() => {
		if (!isWorking) { workingSinceRef.current = undefined; return; }
	 if (workingSinceRef.current === undefined) workingSinceRef.current = Date.now();
	}, [isWorking]);

	useEffect(() => {
		if (!progress && !isWorking) return;
		setNow(Date.now());
		const timer = window.setInterval(() => setNow(Date.now()), 1_000);
		return () => window.clearInterval(timer);
	}, [progress, isWorking]);

	const startedAt = progressStartedAt(progress, workingSinceRef.current, now);
	const seconds = Math.max(0, Math.floor((now - startedAt) / 1_000));

	// Shared with the island so both surfaces name the activity identically.
	const verb = turnVerb(progress, seconds);

	if (!progress && !isWorking) return null;

	const elapsedStr = formatElapsed(seconds);
	const tokenStr = formatTokens(tokens);
	const lastEventAt = progress?.lastEventAt;
	const idleSeconds = lastEventAt ? Math.max(0, Math.floor((now - lastEventAt) / 1_000)) : undefined;
	const idleStr =
		idleSeconds === undefined ? "" : idleSeconds < 3 ? "刚有新进展" : `${formatElapsed(idleSeconds)} 无新进展`;
	const heartbeatAge = progress?.lastHeartbeatAt === undefined
		? undefined
		: Math.max(0, Math.floor((now - progress.lastHeartbeatAt) / 1_000));
	const executorStatus = heartbeatAge === undefined ? "" : heartbeatAge <= 30 ? "执行器在线" : "执行器心跳中断";
	const toolCount = progress?.toolCount ?? 0;
	const activeToolSeconds = progress?.toolStartedAt === undefined
		? undefined
		: Math.max(0, Math.floor((now - progress.toolStartedAt) / 1_000));
	const showToolLabel = Boolean(progress?.stage === "tool" && progress.toolName && activeToolSeconds !== undefined);
	const showStageLabel = Boolean(progress?.label && !showToolLabel && progress.stage !== "reviewing");
	// Bound to `now` so the counter ticks with the same 1s timer as the elapsed clock.
	const awaitingLabel = awaitingFirstTokenLabel(awaitingFirstTokenMs(progress, now));

	return (
		<div className="agent-runtime-hud" role="status" aria-live="polite">
			<div className="agent-runtime-main-bar">
				<div className={`agent-runtime-badge ${progress?.stage === "reviewing" ? "is-reviewing" : ""}`}>
					<span className="agent-runtime-badge-icon">{progress?.stage === "reviewing" ? "🧐" : "⌘"}</span>
					<span className="agent-runtime-badge-verb">{verb}...</span>
				</div>

				<div className="agent-runtime-meta-stream">
					<span className="agent-runtime-time">{elapsedStr}</span>

					{showStageLabel && (
						<>
							<span className="agent-runtime-bullet">•</span>
							<span className="agent-runtime-stage-label">{progress?.label}</span>
						</>
					)}

					{awaitingLabel && (
						<>
							<span className="agent-runtime-bullet">•</span>
							<span className="agent-runtime-waiting" title="从请求发出到模型首个输出字节的等待时间">
								{awaitingLabel}
							</span>
						</>
					)}

					{toolCount > 0 && (
						<>
							<span className="agent-runtime-bullet">•</span>
							<span className="agent-runtime-tools" title="本轮已执行的工具调用次数">
								第 {toolCount} 次工具调用
							</span>
						</>
					)}

					{showToolLabel && (
						<>
							<span className="agent-runtime-bullet">•</span>
							<span className="agent-runtime-tools" title="当前工具从开始执行到现在的耗时">
								{progress?.label} · {formatElapsed(activeToolSeconds!)}
							</span>
						</>
					)}

					{idleStr && (
						<>
							<span className="agent-runtime-bullet">•</span>
							<span
								className="agent-runtime-idle"
								style={idleSeconds !== undefined && idleSeconds >= 60 ? { color: "#d97706", fontWeight: 500 } : undefined}
								title="距最近一次模型或工具进展的时间；心跳不会刷新此计时"
							>
								{idleStr}
							</span>
						</>
					)}

					{executorStatus && (
						<>
							<span className="agent-runtime-bullet">•</span>
							<span className="agent-runtime-idle" title="执行器心跳只表示进程存活，不代表模型或工具有新进展">
								{executorStatus}
							</span>
						</>
					)}

					{progress?.stage === "reviewing" && progress.label && (
						<>
							<span className="agent-runtime-bullet">•</span>
							<span style={{ color: "var(--accent)", fontWeight: 500 }}>{progress.label}</span>
						</>
					)}

					{tokenStr && (
						<>
							<span className="agent-runtime-bullet">•</span>
							<span className="agent-runtime-tokens" title={`当前上下文消耗约 ${tokens?.toLocaleString()} tokens`}>
								↓ {tokenStr}
							</span>
						</>
					)}
				</div>
			</div>

			{progress?.guardMessage && (
				<div className="agent-runtime-guard" role="note">
					<span className="agent-runtime-guard-icon">🛡️</span>
					<span>{progress.guardMessage}</span>
				</div>
			)}
		</div>
	);
}
