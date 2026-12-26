import type { JevConfirmationRequest } from "../components/jev-confirmation-card";
import type { ExtensionNotice } from "./app-types";
import { SETTLED_TOOL_TTL_MS, type SettledTool } from "./tool-timeline";
import type { TurnProgress } from "./turn-progress";
import type { RunningTool } from "../types";

/**
 * One reducer owns everything the conversation event stream turns into live UI
 * state: running/settled tools, pending approvals, notices, provider retries and
 * turn metadata. Components read state, they do not each keep their own copy.
 *
 * Messages stay messages: this store never stores prose, only state that can be
 * reconstructed from events (and would be lost by a snapshot).
 */

export type ProviderRetry = {
	instanceId: string;
	status?: number;
	attempt?: number;
	retryAfterSec?: number;
	retryUntil?: number;
	message: string;
};
export type TurnMeta = { instanceId: string; message: string };

export interface SessionState {
	instanceId: string;
	tools: Record<string, RunningTool>;
	/** Insertion order for running tools. */
	toolOrder: string[];
	settled: Record<string, SettledTool>;
	settledOrder: string[];
	toolDurations: Record<string, number>;
	approvals: JevConfirmationRequest[];
	notices: ExtensionNotice[];
	providerRetry?: ProviderRetry;
	turnMeta?: TurnMeta;
	turn?: TurnProgress;
	extensionNotice?: ExtensionNotice;
	updatedAt: number;
}

export type SessionAction =
	| { type: "reset"; instanceId: string }
	| { type: "tools-resumed"; tools: RunningTool[] }
	| { type: "tool-start"; toolCallId: string; toolName: string; args?: unknown; now: number }
	| { type: "tool-update"; toolCallId: string; toolName: string; args?: unknown; partialResult?: unknown; now: number }
	| { type: "tool-end"; toolCallId: string; now: number }
	| { type: "settle-expired"; now: number }
	| { type: "clear-settled" }
	| { type: "approval-upsert"; request: JevConfirmationRequest }
	| { type: "approval-merge"; requests: JevConfirmationRequest[] }
	| { type: "approval-resolve"; requestId: string }
	| { type: "notice-add"; notice: ExtensionNotice }
	| { type: "notice-dismiss"; id: string }
	| { type: "provider-retry"; retry: ProviderRetry }
	| { type: "provider-retry-clear"; instanceId: string }
	| { type: "provider-retry-set"; retry: ProviderRetry | undefined }
	| { type: "turn-meta"; meta: TurnMeta | undefined }
	| { type: "turn-set"; turn: TurnProgress | undefined }
	| { type: "notice-set"; notice: ExtensionNotice | undefined }
	| { type: "tools-clear" }
	| { type: "settled-drop"; toolCallId: string };

export function initialSessionState(instanceId = ""): SessionState {
	return {
		instanceId,
		tools: {},
		toolOrder: [],
		settled: {},
		settledOrder: [],
		toolDurations: {},
		approvals: [],
		notices: [],
		updatedAt: 0,
	};
}

function withoutKey<T>(record: Record<string, T>, key: string): Record<string, T> {
	if (!(key in record)) return record;
	const next = { ...record };
	delete next[key];
	return next;
}

export function sessionReducer(state: SessionState, action: SessionAction): SessionState {
	switch (action.type) {
		case "reset":
			return initialSessionState(action.instanceId);
		case "tools-resumed": {
			const tools: Record<string, RunningTool> = {};
			const order: string[] = [];
			for (const tool of action.tools) {
				if (tools[tool.toolCallId]) continue;
				tools[tool.toolCallId] = tool;
				order.push(tool.toolCallId);
			}
			return { ...state, tools, toolOrder: order, settled: {}, settledOrder: [] };
		}
		case "tool-start":
		case "tool-update": {
			const existing = state.tools[action.toolCallId];
			const tool: RunningTool = {
				toolCallId: action.toolCallId,
				toolName: action.toolName,
				status: action.type === "tool-update" ? "updating" : "running",
				args: action.args ?? existing?.args,
				partialResult: action.type === "tool-update" ? (action.partialResult ?? existing?.partialResult) : existing?.partialResult,
				startedAt: existing?.startedAt ?? action.now,
				updatedAt: action.now,
			};
			return {
				...state,
				tools: { ...state.tools, [action.toolCallId]: tool },
				toolOrder: existing ? state.toolOrder : [...state.toolOrder, action.toolCallId],
				updatedAt: action.now,
			};
		}
		case "tool-end": {
			const existing = state.tools[action.toolCallId];
			if (!existing) return state;
			const settledAt = action.now;
			const duration = Math.max(1, settledAt - existing.startedAt);
			const settled: SettledTool = { ...existing, status: "completed", completedAt: settledAt, settledAt };
			return {
				...state,
				tools: withoutKey(state.tools, action.toolCallId),
				toolOrder: state.toolOrder.filter((id) => id !== action.toolCallId),
				settled: { ...state.settled, [action.toolCallId]: settled },
				settledOrder: [...state.settledOrder.filter((id) => id !== action.toolCallId), action.toolCallId],
				toolDurations: { ...state.toolDurations, [action.toolCallId]: duration },
				updatedAt: settledAt,
			};
		}
		case "settle-expired": {
			const expired = state.settledOrder.filter((id) => action.now - (state.settled[id]?.settledAt ?? 0) >= SETTLED_TTL_MS);
			if (expired.length === 0) return state;
			let settled = state.settled;
			for (const id of expired) settled = withoutKey(settled, id);
			return { ...state, settled, settledOrder: state.settledOrder.filter((id) => !expired.includes(id)), updatedAt: action.now };
		}
		case "clear-settled":
			if (state.settledOrder.length === 0) return state;
			return { ...state, settled: {}, settledOrder: [] };
		case "approval-upsert": {
			const index = state.approvals.findIndex((item) => item.requestId === action.request.requestId);
			if (index === -1) return { ...state, approvals: [...state.approvals, action.request] };
			const approvals = [...state.approvals];
			approvals[index] = action.request;
			return { ...state, approvals };
		}
		case "approval-merge": {
			let approvals = state.approvals;
			for (const request of action.requests) {
				const index = approvals.findIndex((item) => item.requestId === request.requestId);
				approvals = index === -1 ? [...approvals, request] : approvals.map((item, i) => (i === index ? request : item));
			}
			return approvals === state.approvals ? state : { ...state, approvals };
		}
		case "approval-resolve":
			return { ...state, approvals: state.approvals.filter((item) => item.requestId !== action.requestId) };
		case "notice-add":
			// A notice updated in place (same id) keeps its slot; a new one replaces the visible one.
			return { ...state, notices: [action.notice, ...state.notices.filter((item) => item.id !== action.notice.id)].slice(0, 3) };
		case "notice-dismiss":
			return { ...state, notices: state.notices.filter((item) => item.id !== action.id) };
		case "provider-retry":
			return { ...state, providerRetry: action.retry };
		case "provider-retry-clear":
			return state.providerRetry?.instanceId === action.instanceId ? { ...state, providerRetry: undefined } : state;
		case "provider-retry-set":
			return { ...state, providerRetry: action.retry };
		case "turn-meta":
			return { ...state, turnMeta: action.meta };
		case "turn-set":
			return { ...state, turn: action.turn };
		case "notice-set":
			return { ...state, extensionNotice: action.notice };
		case "tools-clear":
			if (state.toolOrder.length === 0) return state;
			return { ...state, tools: {}, toolOrder: [] };
		case "settled-drop": {
			if (!(action.toolCallId in state.settled)) return state;
			const settled = withoutKey(state.settled, action.toolCallId);
			return { ...state, settled, settledOrder: state.settledOrder.filter((id) => id !== action.toolCallId) };
		}
		default:
			return state;
	}
}

/** Re-exported for callers that import the TTL from the store. */
export const SETTLED_TTL_MS = SETTLED_TOOL_TTL_MS;

export function selectRunningTools(state: SessionState): RunningTool[] {
	return state.toolOrder.map((id) => state.tools[id]).filter((tool): tool is RunningTool => Boolean(tool));
}

export function selectSettledTools(state: SessionState): SettledTool[] {
	return state.settledOrder.map((id) => state.settled[id]).filter((tool): tool is SettledTool => Boolean(tool));
}

/** Running tools first, then the just-finished ones still bridging to their result message. */
export function selectVisibleTools(state: SessionState): RunningTool[] {
	return [...selectRunningTools(state), ...selectSettledTools(state)];
}
