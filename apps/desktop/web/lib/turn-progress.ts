import { SPINNER_VERBS, spinnerLabel, type SpinnerVerbState } from "./spinner-verbs";

export type TurnProgressStage = "submitted" | "starting" | "thinking" | "responding" | "tool" | "reviewing" | "settled" | "error";

export interface TurnProgress {
	instanceId: string;
	stage: TurnProgressStage;
	label: string;
	startedAt: number;
	step?: number;
	maxSteps?: number;
	model?: string;
	toolName?: string;
	toolCount?: number;
	lastToolName?: string;
	/** 当前工具开始执行的时间；用于把工具等待与整轮耗时区分开。 */
	toolStartedAt?: number;
	/** 最近一次实际模型/工具进展；执行器心跳不会刷新它。 */
	lastEventAt?: number;
	/** 最近一次执行器心跳，仅表示进程仍在线。 */
	lastHeartbeatAt?: number;
	/** 引擎侧护栏（工具预算 / 重复操作）给出的一句话。 */
	guardMessage?: string;
}

export type TurnProgressEvent = {
	instanceId: string;
	type?: string;
	assistantMessageEvent?: { type?: string };
	toolName?: unknown;
	toolCallId?: unknown;
	step?: number;
	maxSteps?: number;
	model?: string;
	error?: unknown;
	reviewer?: unknown;
	status?: unknown;
	attempt?: unknown;
	mode?: unknown;
	/** `turn_guard` 事件：本轮工具调用次数 / 预算 / 提示语。 */
	toolCalls?: unknown;
	budget?: unknown;
	level?: unknown;
	message?: unknown;
};

const TOOL_LABELS: Record<string, string> = {
	read: "读取文件",
	grep: "搜索内容",
	find: "查找文件",
	glob: "匹配文件",
	search: "搜索",
	bash: "运行命令",
	edit: "编辑文件",
	write: "写入文件",
	apply_patch: "应用补丁",
	subagent: "调度子代理",
	subagent_status: "检查子代理状态",
	subagent_stop: "终止子代理",
	subagent_risk: "评估子代理风险",
	browser: "浏览器操作",
	web_search: "网络搜索",
	web_fetch: "获取网页",
	task: "任务规划",
	mcp: "调用 MCP",
	mcp_script: "执行 MCP 脚本",
};

export function toolLabel(toolName: string): string {
	const normalized = toolName.toLowerCase().replace(/[-\s]/g, "_");
	const mcpParts = normalized.split("__");
	if (mcpParts.length >= 3 && mcpParts[0] === "mcp") {
		const server = mcpParts[1];
		const tool = mcpParts.slice(2).join("__");
		return `调用 MCP · ${server} / ${tool}`;
	}
	return TOOL_LABELS[normalized] ?? `使用 ${toolName}`;
}

/** Tools whose work is exploring rather than mutating: they draw from the search pool. */
const SEARCH_TOOL_NAMES = new Set([
	"read", "grep", "find", "glob", "ls", "search", "web_search", "web_fetch",
	"session_list", "session_search", "session_read", "memory_search", "memory_overview", "tool_search",
]);

function verbPoolForTool(toolName: string | undefined): SpinnerVerbState {
	if (!toolName) return "tool";
	return SEARCH_TOOL_NAMES.has(toolName.toLowerCase().replace(/[-\s]/g, "_")) ? "search" : "tool";
}

/** Keep the current decorative label while the stage is unchanged; only rotate on entry. */
function labelFor(current: TurnProgress, stage: TurnProgressStage, state: SpinnerVerbState): string {
	if (current.stage === stage && current.label) return current.label;
	return spinnerLabel(state);
}

export function initialTurnProgress(instanceId: string, now = Date.now()): TurnProgress {
	return { instanceId, stage: "submitted", label: spinnerLabel("connecting"), startedAt: now, toolCount: 0 };
}

export function submittedTurnProgress(instanceId: string, now = Date.now()): TurnProgress {
	return initialTurnProgress(instanceId, now);
}

/** Keep non-successful terminal reasons visible after the live progress row clears. */
export function terminalTurnNotice(status: unknown, reason: unknown): string | undefined {
	if (typeof reason !== "string" || !reason.trim() || status === "succeeded") return undefined;
	const label = status === "interrupted" ? "本轮已中断" : status === "failed" ? "本轮执行失败" : "本轮未完成";
	return `${label}：${reason.trim()}`;
}

/** An interrupted turn already has a persistent recovery notice under the composer. */
export function shouldDismissInterruptedStreamError(
	status: unknown,
	turnError: string | undefined,
	bannerError: string | undefined,
): boolean {
	return status === "interrupted" && !!turnError && turnError === bannerError;
}

/** Pi turn_end closes one model/tool round. Only the daemon settlement closes the request. */
export function isTerminalTurnEvent(type: string | undefined, status: unknown): boolean {
	// Pi's AgentSession emits its own `{ type: "agent_settled", aborted }` the moment the run
	// loop finishes — without a `status` field, before the runtime's authoritative
	// `{ status }` settlement, and before the final checkpoint message reaches the journal.
	// Treating that statusless one as terminal settled the UI turn early: the completion
	// notification fired as a false "执行失败", and the authoritative conversation fetch
	// raced the journal write, leaving an empty assistant bubble on the finished turn.
	return (type === "agent_settled" || type === "turn_end") &&
		["succeeded", "failed", "cancelled", "interrupted"].includes(String(status));
}

/** Explicit terminal signals can share a settlement key. */
export function isDuplicateTurnSettlement(turnKey: unknown, lastSettledTurnKey?: string): boolean {
	return typeof turnKey === "string" && turnKey.length > 0 && turnKey === lastSettledTurnKey;
}

/**
 * A settlement event can be lost, so a marked instance is reconciled against the
 * daemon's own run state. Two consecutive "not streaming" snapshots settle it: a
 * single one can be read before the daemon registers the turn.
 */
export function reconcileStaleTurnStreak(previousMisses: number | undefined, isStreaming: boolean): { misses: number; settle: boolean } {
	if (isStreaming) return { misses: 0, settle: false };
	const misses = (previousMisses ?? 0) + 1;
	return { misses, settle: misses >= 2 };
}

export function reduceTurnProgress(
	current: TurnProgress | undefined,
	event: TurnProgressEvent,
	now = Date.now(),
): TurnProgress | undefined {
	if (event.type === "heartbeat") {
		if (!current || current.instanceId !== event.instanceId) return current;
		return { ...current, lastHeartbeatAt: now };
	}
	if (!isProgressEvent(event)) return current;
	const next = reduceTurnProgressInner(current, event, now);
	// 只让可见的模型、工具和状态事件更新时间；heartbeat 在上面单独处理。
	if (!next || next === current) return next;
	return { ...next, lastEventAt: now };
}

function isProgressEvent(event: TurnProgressEvent): boolean {
	switch (event.type) {
		case "turn_guard":
		case "watchdog_intervention":
		case "compaction_started":
		case "agent_start":
		case "turn_start":
		case "message_start":
		case "tool_execution_start":
		case "tool_execution_update":
		case "tool_execution_end":
		case "review_start":
		case "review_result":
		case "turn_end":
		case "agent_end":
		case "pi_turn_complete":
		case "agent_settled":
		case "pi_error":
		case "stream_error":
		case "stream_closed":
		case "abort":
		case "send_error":
			return true;
		case "message_update":
			return [
				"thinking_delta",
				"thinking_start",
				"reasoning_delta",
				"reasoning_start",
				"text_delta",
				"toolcall_delta",
			].includes(event.assistantMessageEvent?.type ?? "");
		default:
			return false;
	}
}

function reduceTurnProgressInner(
	current: TurnProgress | undefined,
	event: TurnProgressEvent,
	now = Date.now(),
): TurnProgress | undefined {
	const instanceId = event.instanceId;
	if (!current || current.instanceId !== instanceId) return current;
	const type = event.type;
	if (type === "turn_guard") {
		const message = typeof event.message === "string" ? event.message : undefined;
		const toolCalls = typeof event.toolCalls === "number" ? event.toolCalls : current.toolCount;
		return {
			...current,
			toolCount: toolCalls ?? current.toolCount,
			guardMessage: message ?? current.guardMessage,
		};
	}
	if (type === "watchdog_intervention") {
		const message = typeof event.message === "string" ? event.message : undefined;
		const aborted = event.level === "abort";
		return {
			...current,
			stage: aborted ? "error" : current.stage,
			label: aborted ? "Watchdog 正在终止无响应操作并结算状态…" : current.label,
			guardMessage: message ?? current.guardMessage,
		};
	}
	if (type === "compaction_started") {
		return { ...current, stage: "starting", label: labelFor(current, "starting", "compacting") };
	}
	if (type === "agent_start") return { ...current, stage: "starting", label: labelFor(current, "starting", "connecting") };
	if (type === "turn_start") {
		const explicitStep = typeof event.step === "number" ? event.step : undefined;
		const inFollowUpRound =
			current.stage !== "submitted" &&
			current.stage !== "starting" &&
			(current.step !== undefined || (current.toolCount ?? 0) > 0);
		const step = explicitStep ?? (inFollowUpRound ? (current.step ?? 1) + 1 : 1);
		const model = typeof event.model === "string" ? event.model : current.model;
		const isInitial = step <= 1 && !inFollowUpRound;
		return {
			...current,
			stage: "thinking",
			label: isInitial ? spinnerLabel("thinking") : `Step ${step} · ${spinnerLabel("thinking")}`,
			step,
			maxSteps: typeof event.maxSteps === "number" ? event.maxSteps : current.maxSteps,
			model,
			toolCount: isInitial ? 0 : current.toolCount,
		};
	}
	if (type === "message_start") {
		const hasExecutedTools = (current.toolCount ?? 0) > 0;
		return {
			...current,
			stage: "thinking",
			label: hasExecutedTools
				? labelFor(current, "thinking", "thinking")
				: (current.stage === "thinking" && current.label ? current.label : spinnerLabel("thinking")),
		};
	}
	if (type === "tool_execution_start" || type === "tool_execution_update") {
		const name = typeof event.toolName === "string" ? event.toolName : undefined;
		const isSubagent = name === "subagent";
		const pool: SpinnerVerbState = type === "tool_execution_update" ? "waiting" : verbPoolForTool(name);
		const decorative = isSubagent ? `🤖 ${labelFor(current, "tool", "tool")}` : name ? `${labelFor(current, "tool", pool)} · ${name}` : spinnerLabel("tool");
		return {
			...current,
			stage: "tool",
			label: decorative,
			toolName: name,
			toolStartedAt: type === "tool_execution_start" ? now : current.toolStartedAt ?? now,
			lastToolName: name ?? current.lastToolName,
		};
	}
	if (type === "tool_execution_end") {
		const count = (current.toolCount ?? 0) + 1;
		return {
			...current,
			stage: "thinking",
			label: spinnerLabel("thinking"),
			toolName: undefined,
			toolStartedAt: undefined,
			toolCount: count,
		};
	}
	if (type === "message_update") {
		const messageType = event.assistantMessageEvent?.type;
		if (
			messageType === "thinking_delta" ||
			messageType === "thinking_start" ||
			messageType === "reasoning_delta" ||
			messageType === "reasoning_start"
		) {
			const label = labelFor(current, "thinking", "thinking");
			if (current.stage === "thinking" && current.label === label) return current;
			return {
				...current,
				stage: "thinking",
				label,
			};
		}
		if (messageType === "text_delta") {
			if (current.stage === "responding") return current;
			return { ...current, stage: "responding", label: spinnerLabel("responding") };
		}
		if (messageType === "toolcall_delta") {
			if (current.stage === "tool") return current;
			return { ...current, stage: "tool", label: spinnerLabel("tool") };
		}
	}
	if (type === "review_start") {
		const reviewer = typeof event.reviewer === "string" ? event.reviewer : "第三方独立模型";
		const attempt = typeof event.attempt === "number" ? ` (第 ${event.attempt} 轮)` : "";
		const isAsync = event.mode === "async";
		return {
			...current,
			stage: "reviewing",
			label: isAsync
				? `🧐 ${reviewer} · ${spinnerLabel("review")} (background)`
				: `🧐 ${reviewer} · ${spinnerLabel("review")}${attempt}`,
		};
	}
	if (type === "review_result") {
		const status = event.status;
		const reviewer = typeof event.reviewer === "string" ? event.reviewer : "评审模型";
		const isAsync = event.mode === "async";
		if (status === "rejected") {
			return {
				...current,
				stage: "reviewing",
				label: isAsync
					? `⚠️ ${reviewer} · notes recorded · ${spinnerLabel("retry")}`
					: `⚠️ ${reviewer} rejected · ${spinnerLabel("retry")}`,
			};
		}
		if (status === "approved") {
			return {
				...current,
				stage: "responding",
				label: isAsync
					? `✅ ${reviewer} approved`
					: `✅ ${reviewer} approved · ${spinnerLabel("finishing")}`,
			};
		}
	}
	if (type === "agent_end") {
		return {
			...current,
			stage: "responding",
			label: spinnerLabel("finishing"),
			toolName: undefined,
			toolStartedAt: undefined,
		};
	}
	if (type === "pi_turn_complete") {
		return {
			...current,
			stage: "responding",
			label: spinnerLabel("celebrating"),
			toolName: undefined,
			toolStartedAt: undefined,
		};
	}
	if (isTerminalTurnEvent(type, event.status)) return undefined;
	if (type === "stream_error" || type === "pi_error") {
		return { ...current, stage: "error", label: `⚠️ ${spinnerLabel("retry")}` };
	}
	if (type === "stream_closed") {
		return { ...current, stage: "error", label: `⚠️ reconnecting · ${spinnerLabel("waiting")}` };
	}
	if (type === "abort" || type === "send_error") return undefined;
	return { ...current, startedAt: current.startedAt || now };
}

export function turnProgressFromEvent(
	current: TurnProgress | undefined,
	event: TurnProgressEvent,
	now = Date.now(),
): TurnProgress | undefined {
	return reduceTurnProgress(current, event, now);
}

/**
 * The short English activity verb for a turn. Both the main window's progress row
 * and the island render this, so the two surfaces always name the same activity
 * the same way — the Chinese `label` above is diagnostic copy, not display copy.
 */
/** Start time for the HUD row: the turn's own start, or when the working period began.
 *  Falling back to `now` (the old behavior) made the elapsed clock read 0s forever
 *  whenever `isWorking` outlived a cleared turn. */
export function progressStartedAt(progress: TurnProgress | undefined, workingSince: number | undefined, now: number): number {
	return progress?.startedAt ?? workingSince ?? now;
}

/** Seconds a decorative verb stays on screen before the next one from its pool. */
export const TURN_VERB_INTERVAL_SECONDS = 3;

/** Which 187-word pool names the current activity. */
export function turnVerbState(progress: TurnProgress | undefined): SpinnerVerbState {
	if (!progress) return "thinking";
	if (progress.stage === "reviewing") return "review";
	if (progress.stage === "tool") return verbPoolForTool(progress.toolName);
	if (progress.stage === "responding") return "responding";
	if (progress.stage === "error") return "retry";
	if (progress.stage === "submitted" || progress.stage === "starting") return "connecting";
	return "thinking";
}

/**
 * The rotating decorative verb for the HUD. Deterministic in (seconds, turn), so the word
 * advances with the visible clock instead of flickering per render; the offset makes a new
 * turn start on a different word.
 */
export function turnVerb(progress: TurnProgress | undefined, seconds: number): string {
	const pool = SPINNER_VERBS[turnVerbState(progress)];
	const step = Math.floor(Math.max(0, seconds) / TURN_VERB_INTERVAL_SECONDS);
	const offset = Math.abs(Math.trunc(progress?.startedAt ?? 0)) % pool.length;
	return pool[(step + offset) % pool.length] ?? "Reasoning";
}

/**
 * How long the current model call has been waiting with no output.
 *
 * A turn spends real time with nothing to draw: the request is in flight and the provider has not
 * streamed a first token yet. The row shows a spinner, so without an explicit clock that wait reads
 * as "nothing happened". Measured from the last turn boundary rather than the submit, because a
 * long turn would otherwise report an ever-growing number that says nothing about this call.
 */
export function awaitingFirstTokenMs(progress: TurnProgress | undefined, now = Date.now()): number | undefined {
	if (!progress) return undefined;
	// Once output is streaming, or a tool is running, there is no silence to explain.
	if (progress.stage !== "submitted" && progress.stage !== "starting" && progress.stage !== "thinking") return undefined;
	const since = progress.lastEventAt ?? progress.startedAt;
	return Math.max(0, now - since);
}

/**
 * Name the wait honestly, and say which side owns it once the wait stops looking like normal latency.
 * The threshold is a display choice: below it a spinner is enough, above it the user deserves a number.
 */
export function awaitingFirstTokenLabel(waitedMs: number | undefined, showAfterMs = 2_000): string {
	if (waitedMs === undefined || waitedMs < showAfterMs) return "";
	const seconds = Math.floor(waitedMs / 1_000);
	if (waitedMs >= 15_000) return `已等待 ${seconds}s，模型仍未开始输出（请求已发出，可能是模型服务排队）`;
	return `已等待 ${seconds}s，等待模型响应`;
}
