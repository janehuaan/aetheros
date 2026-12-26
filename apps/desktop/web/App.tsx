import { lazy, Suspense, type ReactNode, startTransition, useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { desktopApi, type ConversationWatchSnapshot } from "./api";
import { setAgentOSLiveSession, setAgentOSRuntimeSnapshot } from "./lib/agent-os";
import { useGitStatus } from "./lib/use-git-status";
import { desktopCapabilities } from "./lib/platform";
import { beginConversationRead, claimConversationResync, isLatestConversationRead } from "./lib/conversation-read-version";
import { initialSessionState, selectRunningTools, selectSettledTools, sessionReducer, type ProviderRetry, type SessionAction } from "./lib/session-state";
import {
	appendStreamingMessageTextDelta,
	createEmptyConversationSnapshot,
	restoreStreamingMessage,
	shouldKeepLocalStreamingAssistant,
	updateStreamingMessageText,
} from "./lib/streaming-snapshot";
import { applyTurnRetryingEvent, hasNewMatchingUserMessage, hasToolCallStateChanged, LIVE_STREAM_ENTRY_PREFIX, mergeConversationResyncMessages, mergeIncrementalConversationMessages, replaceConversationMessages, settleInterruptedToolCalls, shouldShowConversationStreaming, trimMessagesAfterLastUser } from "./lib/conversation-poll-state";
import { shouldRetryIpcCall } from "./lib/ipc-retry-policy";
import { formatAgentError } from "./lib/agent-error";
import { shouldDismissInterruptedStreamError, terminalTurnNotice } from "./lib/turn-progress";
import { reusableSubmissionId, type AmbiguousSendRetry } from "./lib/ambiguous-send-retry";
import { SendStopGate } from "./lib/send-stop-gate";
import { type SettledTool } from "./lib/tool-timeline";
import { ArrowLeft, Bell, RefreshCw, X } from "./components/icons.tsx";
import { ReferenceWorkspacePreview } from "./components/surfaces/workspace/workspace-preview";
import type { AppMode } from "./components/surfaces/workspace/mode-tab-bar";
import { ProviderAuthDialog } from "./components/surfaces/dialogs/provider-auth-dialog";
import { EditProfileDialog } from "./components/surfaces/dialogs/edit-profile-dialog";
import { RenameConversationDialog } from "./components/surfaces/dialogs/rename-conversation-dialog";
import { DeleteConversationDialog } from "./components/surfaces/dialogs/delete-conversation-dialog";
import { DeleteProjectDialog, type DeleteProjectTarget } from "./components/surfaces/dialogs/delete-project-dialog";
import { ConversationUiDialog } from "./components/surfaces/dialogs/conversation-ui-dialog";
import { CreateTaskDialog } from "./components/surfaces/dialogs/create-task-dialog";
import { QuickSaveMemoryDialog } from "./components/surfaces/dialogs/quick-save-memory-dialog";
import { ShortcutsDialog } from "./components/surfaces/dialogs/shortcuts-dialog";
import { FilePreviewDialog } from "./components/surfaces/dialogs/file-preview-dialog";

// Secondary surfaces are code-split via React.lazy to keep the initial Chat boot chunk lean & fast.
const NowSurface = lazy(() =>
	import("./components/surfaces/now/now-surface").then((m) => ({ default: m.NowSurface })),
);
const CapabilitiesSurface = lazy(() =>
	import("./components/surfaces/panels/capabilities-surface").then((m) => ({ default: m.CapabilitiesSurface })),
);
const MemorySurface = lazy(() =>
	import("./components/surfaces/panels/memory-surface").then((m) => ({ default: m.MemorySurface })),
);
const IntelligenceSurface = lazy(() =>
	import("./components/surfaces/panels/intelligence-surface").then((m) => ({ default: m.IntelligenceSurface })),
);
const DaemonSurface = lazy(() =>
	import("./components/surfaces/panels/daemon-surface").then((m) => ({ default: m.DaemonSurface })),
);
const TasksSurface = lazy(() =>
	import("./components/surfaces/panels/tasks-surface").then((m) => ({ default: m.TasksSurface })),
);
const GitSurface = lazy(() =>
	import("./components/surfaces/panels/git-surface").then((m) => ({ default: m.GitSurface })),
);
const GoalsSurface = lazy(() =>
	import("./components/surfaces/panels/goals-surface").then((m) => ({ default: m.GoalsSurface })),
);
const ProjectsSurface = lazy(() =>
	import("./components/surfaces/panels/projects-surface").then((m) => ({ default: m.ProjectsSurface })),
);
const ActivitySurface = lazy(() =>
	import("./components/surfaces/panels/activity-surface").then((m) => ({ default: m.ActivitySurface })),
);
const AgentSurface = lazy(() =>
	import("./components/surfaces/panels/agent-surface").then((m) => ({ default: m.AgentSurface })),
);
import { FilePreviewContext, type FilePreviewRequest } from "./lib/file-links";
import {
	type CapabilityTab,
	type DocumentAttachment,
	type ExtensionNotice,
	emptySnapshot,
	type OptimisticUserMessage,
	type PendingConversationUiRequest,
	type TaskFilter,
	type View,
} from "./lib/app-types";
import {
	blockingConversationUiRequest,
	contentText,
	conversationContentMatches,
	detectRepetitionLoop,
	instanceTitle,
	isConversationMessage,
	isRecord,
	mergeConversationMessage,
	modelSupportsReasoning,
	normalizeConversationModels,
	getHighestThinkingLevel,
} from "./lib/helpers";
import { isDuplicateTurnSettlement, isTerminalTurnEvent, reconcileStaleTurnStreak, reduceTurnProgress, submittedTurnProgress, type TurnProgress } from "./lib/turn-progress";
import { hashForView, initialView, isView, normalizeView, VIEW_STORAGE_KEY, viewFromHash } from "./lib/view-route";
import { draftStore } from "./lib/draft-store";
import { messageWithDocuments } from "./lib/attachment-prompt";
import { followUpQueueEventMessage, parseFollowUpReply, reconcileQueuedFollowUp, shouldApplyFollowUpSnapshot } from "./lib/follow-up-queue";
import { isSuccessfulActionResult } from "./lib/frontend-fixes";
import { exportAndDownloadConversation } from "./lib/export-markdown";
import { supportsMainNavigation } from "./components/surfaces/workspace/panel-controls";
import { useGlobalKeybindings } from "./lib/keybindings";
import { initTheme, toggleThemeMode } from "./lib/theme-manager";
import { supabase } from "./lib/supabase-client";
import { JevConfirmationCard, type JevConfirmationRequest } from "./components/jev-confirmation-card";
import { mergePendingApprovals } from "./lib/pending-approvals";

const SELECTED_INSTANCE_KEY = "aether-selected-instance";
const SNAPSHOT_CACHE_KEY = "aether-snapshot-cache";

const CONVERSATION_CACHE_PREFIX = "aether-conv-cache:";

function parseJevConfirmationRequest(sessionId: string, event: Record<string, unknown>): JevConfirmationRequest | undefined {
	const requestId = typeof event.requestId === "string" ? event.requestId : "";
	if (!requestId || typeof event.prompt !== "string") return undefined;
	const parsedExpiry = typeof event.expiresAt === "string" ? Date.parse(event.expiresAt) : Number.NaN;
	return {
		requestId,
		sessionId,
		toolName: typeof event.toolName === "string" ? event.toolName : "tool",
		prompt: event.prompt,
		reasons: Array.isArray(event.reasons) ? event.reasons.filter((reason): reason is string => typeof reason === "string") : [],
		arguments: event.arguments,
		riskScore: typeof event.riskScore === "number" ? event.riskScore : 0,
		allowRemember: event.allowRemember !== false,
		expiresAt: Number.isFinite(parsedExpiry) ? parsedExpiry : Date.now() + 60_000,
	};
}

import type {
	AgentInstance,
	AgentMode,
	ConversationCapabilities,
	ConversationModelOption,
	ConversationSnapshot,
	ConversationState,
	ConversationStats,
	ConversationUiResponse,
	CreateTaskInput,
	DesktopSnapshot,
	ImageContent,
	RunningTool,
	TaskRun,
	TaskRunTraceEvent,
	ThinkingLevel,
	TodoState,
	VisionFallbackConfig,
	WorkspaceSummary,
} from "./types";

export function App() {
	// One reducer owns every event-derived live value (tools, approvals, notices, retry,
	// turn progress, meta). Components read the store; nothing keeps a second copy.
	const [sessionState, dispatchSession] = useReducer(sessionReducer, undefined, () => initialSessionState());
	const sessionStateRef = useRef(sessionState);
	useEffect(() => { sessionStateRef.current = sessionState; }, [sessionState]);
	/** Reduce synchronously so updater-style setters never read a stale value in the same tick. */
	const applySession = useCallback((action: SessionAction): void => {
		sessionStateRef.current = sessionReducer(sessionStateRef.current, action);
		dispatchSession(action);
	}, []);
	function resolveUpdater<T>(next: T | ((previous: T) => T), previous: T): T {
		return typeof next === "function" ? (next as (value: T) => T)(previous) : next;
	}
	const jevConfirmations = sessionState.approvals;
	const setJevConfirmations = useCallback((next: JevConfirmationRequest[] | ((previous: JevConfirmationRequest[]) => JevConfirmationRequest[])) => {
		const value = resolveUpdater(next, sessionStateRef.current.approvals);
		if (value.length === 0) {
			for (const request of sessionStateRef.current.approvals) applySession({ type: "approval-resolve", requestId: request.requestId });
			return;
		}
		applySession({ type: "approval-merge", requests: value });
	}, [applySession]);
	const [respondingJevConfirmation, setRespondingJevConfirmation] = useState<string>();
	const [setup, setSetup] = useState<{
		checked: boolean;
		enabled: boolean;
		workspace?: string;
	}>({ checked: false, enabled: true });
	const [snapshot, setSnapshot] = useState<DesktopSnapshot>(() => {
		if (typeof window === "undefined") return emptySnapshot;
		try {
			const raw = window.localStorage.getItem(SNAPSHOT_CACHE_KEY);
			if (raw) {
				const parsed = JSON.parse(raw);
				if (parsed && Array.isArray(parsed.instances)) return parsed;
			}
		} catch {}
		return emptySnapshot;
	});
	useEffect(() => { setAgentOSRuntimeSnapshot(snapshot); }, [snapshot]);
	const [conversation, setConversation] = useState<ConversationSnapshot | undefined>(() => {
		if (typeof window === "undefined") return undefined;
		const id = window.localStorage.getItem(SELECTED_INSTANCE_KEY);
		if (!id) return undefined;
		try {
			const raw = window.sessionStorage.getItem(`${CONVERSATION_CACHE_PREFIX}${id}`);
			if (raw) {
				const parsed = JSON.parse(raw);
				if (parsed?.instance?.id === id) return parsed;
			}
		} catch {}
		return undefined;
	});
	const [conversationStats, setConversationStats] = useState<ConversationStats>();
	const [todoState, setTodoState] = useState<TodoState>();
	const [providerBalance, setProviderBalance] = useState<{ currency: string; totalBalance: number } | null>();
	const [conversationModels, setConversationModels] = useState<ConversationModelOption[]>([]);
	const [capabilities, setCapabilities] = useState<ConversationCapabilities>();
	const [loadingCapabilities, setLoadingCapabilities] = useState(false);
	const [loadingConversationModels, setLoadingConversationModels] = useState(false);
	const [optimisticMessage, setOptimisticMessage] = useState<OptimisticUserMessage>();
	const [streamConnectedInstanceId, setStreamConnectedInstanceId] = useState<string>();
	const [conversationTitles, setConversationTitles] = useState<Record<string, string>>({});
	const [pendingConversationUiRequests, setPendingConversationUiRequests] = useState<PendingConversationUiRequest[]>(
		[],
	);
	const [respondingConversationUiRequestId, setRespondingConversationUiRequestId] = useState<string>();
	const extensionNotice = sessionState.extensionNotice;
	const setExtensionNotice = useCallback((next: ExtensionNotice | undefined | ((previous: ExtensionNotice | undefined) => ExtensionNotice | undefined)) => {
		applySession({ type: "notice-set", notice: resolveUpdater(next, sessionStateRef.current.extensionNotice) });
	}, [applySession]);
	const providerRetry = sessionState.providerRetry;
	const setProviderRetry = useCallback((next: ProviderRetry | undefined | ((previous: ProviderRetry | undefined) => ProviderRetry | undefined)) => {
		applySession({ type: "provider-retry-set", retry: resolveUpdater(next, sessionStateRef.current.providerRetry) });
	}, [applySession]);
	const [retryNowMs, setRetryNowMs] = useState(() => Date.now());
	const reportedDiagnosticsRef = useRef<Set<string>>(new Set());
	useEffect(() => {
		if (!providerRetry?.retryUntil) return;
		setRetryNowMs(Date.now());
		const timer = window.setInterval(() => {
			setRetryNowMs(Date.now());
		}, 1000);
		return () => window.clearInterval(timer);
	}, [providerRetry?.retryUntil]);
	useEffect(() => {
		if (!extensionNotice) return;
		const timer = setTimeout(() => {
			setExtensionNotice(undefined);
		}, 8000);
		return () => clearTimeout(timer);
	}, [extensionNotice]);
	/** info notify (e.g. TPS) shown under the latest assistant reply, not the top bar */
	const turnMeta = sessionState.turnMeta;
	const setTurnMeta = useCallback((next: { instanceId: string; message: string } | undefined | ((previous: { instanceId: string; message: string } | undefined) => { instanceId: string; message: string } | undefined)) => {
		applySession({ type: "turn-meta", meta: resolveUpdater(next, sessionStateRef.current.turnMeta) });
	}, [applySession]);
	const [composerDraftRequest, setComposerDraftRequest] = useState<{ id: string; text: string; images?: string[] }>();
	const [selectedInstanceId, setSelectedInstanceId] = useState<string | undefined>(() => {
		if (typeof window === "undefined") return undefined;
		return window.localStorage.getItem(SELECTED_INSTANCE_KEY) || undefined;
	});
	const [selectedTaskId, setSelectedTaskId] = useState<string>();
	const [selectedRunId, setSelectedRunId] = useState<string>();
	const [view, setView] = useState<View>(() => {
		if (typeof window === "undefined") return "chat";
		return initialView(window.location.hash, window.localStorage.getItem(VIEW_STORAGE_KEY));
	});
	const [taskFilter, setTaskFilter] = useState<TaskFilter>("all");
	const [taskQuery, setTaskQuery] = useState("");
	const [chatQuery, setChatQuery] = useState("");
	const [loading, setLoading] = useState<boolean>(() => {
		if (typeof window === "undefined") return true;
		return !window.localStorage.getItem(SNAPSHOT_CACHE_KEY);
	});
	const [initialLoadComplete, setInitialLoadComplete] = useState<boolean>(() => {
		if (typeof window === "undefined") return false;
		return Boolean(window.localStorage.getItem(SNAPSHOT_CACHE_KEY));
	});
	const [startupReady, setStartupReady] = useState(true);
	const [busy, setBusy] = useState<string>();
	const [error, setError] = useState<string>();
	const turnStreamErrorsRef = useRef(new Map<string, string>());
	// Track which instances are actively processing (agent_start → agent_settled)
	const [streamingInstances, setStreamingInstances] = useState<Set<string>>(new Set());
	const [dispatchingInstances, setDispatchingInstances] = useState<Set<string>>(new Set());
	const streamingInstancesRef = useRef(streamingInstances);
	const dispatchingInstancesRef = useRef(dispatchingInstances);
	const resyncPendingInstancesRef = useRef(new Set<string>());
	const resyncCooldownsRef = useRef(new Map<string, number>());
	streamingInstancesRef.current = streamingInstances;
	dispatchingInstancesRef.current = dispatchingInstances;
	/**
	 * Follow-ups the daemon answered with `status: "queued"` (D4b), keyed by
	 * instance: the message is parked behind the running turn. It exists because
	 * a parked message used to be indistinguishable from a sent one. The daemon
	 * owns the actual queue — this map is only that acknowledgement, and it is
	 * cleared as soon as the parked turn starts (agent_start), the queue is
	 * dropped/failed, or the run ends.
	 */
	const [queuedFollowUps, setQueuedFollowUps] = useState<Record<string, { position?: number; durable?: boolean; uncertain?: boolean }>>({});
	const queuedFollowUpsRef = useRef(queuedFollowUps);
	const queuedFollowUpRevisionsRef = useRef<Record<string, number>>({});
	const queuedFollowUpSyncsRef = useRef<Record<string, number>>({});
	const turnProgress = sessionState.turn;
	const setTurnProgress = useCallback((next: TurnProgress | undefined | ((previous: TurnProgress | undefined) => TurnProgress | undefined)) => {
		applySession({ type: "turn-set", turn: resolveUpdater(next, sessionStateRef.current.turn) });
	}, [applySession]);
	const [showCreateTask, setShowCreateTask] = useState(false);
	const [taskPrefill, setTaskPrefill] = useState<{ title?: string; prompt?: string; goalId?: string }>({});
	const [renamingConversation, setRenamingConversation] = useState<AgentInstance>();
	const [deletingConversation, setDeletingConversation] = useState<AgentInstance>();
	const [removingProject, setRemovingProject] = useState<DeleteProjectTarget>();
	const [quickSaveMemoryText, setQuickSaveMemoryText] = useState<string | null>(null);
	const [sidebarOpen, setSidebarOpen] = useState(true);
	const [contextOpen, setContextOpen] = useState(false);
	const [log, setLog] = useState<string>();
	const [taskRunTraceEvents, setTaskRunTraceEvents] = useState<TaskRunTraceEvent[]>([]);
	const logRequestId = useRef(0);
	const [workspaceMemory, setWorkspaceMemory] = useState<string[]>([]);
	const [workspaceSummary, setWorkspaceSummary] = useState<WorkspaceSummary>();
	// Tools that ended but whose result message has not arrived yet stay settled
	// briefly so the thread does not collapse between `tool_execution_end` and
	// the `toolResult` message that follows it.
	const runningTools = useMemo(() => selectRunningTools(sessionState), [sessionState]);
	const settledTools = useMemo(() => selectSettledTools(sessionState), [sessionState]);
	const toolDurations = sessionState.toolDurations;
	const setSettledTools = useCallback((next: SettledTool[] | ((previous: SettledTool[]) => SettledTool[])) => {
		const value = resolveUpdater(next, selectSettledTools(sessionStateRef.current));
		if (value.length === 0) { applySession({ type: "clear-settled" }); return; }
		// Rebuild the settled set from the caller's array (filters are the only other use).
		for (const id of Object.keys(sessionStateRef.current.settled)) {
			if (!value.some((tool) => tool.toolCallId === id)) applySession({ type: "settled-drop", toolCallId: id });
		}
	}, [applySession]);
	const [visionFallback, setVisionFallback] = useState<VisionFallbackConfig>();
	const [workspaceIntelligenceRuns, setWorkspaceIntelligenceRuns] = useState<string[]>([]);
	const [intelligenceDetail, setIntelligenceDetail] = useState<string>("");
	const [selectedIntelligenceRunId, setSelectedIntelligenceRunId] = useState<string>();
	const [conversationCommands, setConversationCommands] = useState<string[]>([]);
	const [memoryDraft, setMemoryDraft] = useState({ type: "project", key: "", value: "", body: "" });
	const [memoryScope, setMemoryScope] = useState<"project" | "global">("project");
	const [memoryMeta, setMemoryMeta] = useState<{
		lastMaintainAt?: string;
		sessionCountSinceMaintain?: number;
		lastLlmExtractAt?: string;
		lastIdleOrganizeAt?: string;
		projectCount?: number;
		globalCount?: number;
		archiveCount?: number;
		digestCount?: number;
		latestDigest?: string | null;
		hasVectors?: boolean;
		hasLexicon?: boolean;
		features?: {
			proactiveInject?: boolean;
			softExtractEveryTurn?: boolean;
			autoSessionDigest?: boolean;
			promoteUserToGlobal?: boolean;
			searchArchive?: boolean;
		};
	}>({});
	const [includeStopped, setIncludeStopped] = useState(true);
	const [userProfile, setUserProfile] = useState<{ nickname?: string; avatarEmoji?: string; avatarUrl?: string; updatedAt?: string }>({});
	const [showShortcutsDialog, setShowShortcutsDialog] = useState(false);
	const [previewFileRequest, setPreviewFileRequest] = useState<FilePreviewRequest | null>(null);

	const filePreviewContextValue = useMemo(() => ({
		openFilePreview: (request: FilePreviewRequest | string, line?: number) => {
			if (typeof request === "string") {
				setPreviewFileRequest({ path: request, lineStart: line });
			} else {
				setPreviewFileRequest(request);
			}
		},
	}), []);
	const [authDialog, setAuthDialog] = useState<{
		provider: string;
		url?: string;
		userCode?: string;
		status: "pending" | "completed" | "failed";
		message?: string;
	}>();
	// Stable first-seen order: once an instance gets an index it never changes
	const [conversationOrder, setConversationOrder] = useState<Record<string, number>>({});
	const [appMode, setAppMode] = useState<AppMode>(() => {
		if (typeof window === "undefined") return "chat";
		const stored = window.localStorage.getItem("aether-app-mode");
		return stored === "code" || stored === "personal" ? stored : "chat";
	});
	const [preferredMode, setPreferredMode] = useState<AgentMode>(() => {
		if (typeof window === "undefined") return "work";
		const stored = window.localStorage.getItem("aether-agent-mode");
		return stored === "code" || stored === "personal" ? stored : "work";
	});
	const [codeWorkspace, setCodeWorkspace] = useState<string | undefined>(() => {
		if (typeof window === "undefined") return undefined;
		return window.localStorage.getItem("aether-code-workspace") || undefined;
	});
	const selectedInstanceIdRef = useRef(selectedInstanceId);
	const runningToolsInstanceIdRef = useRef<string | undefined>(undefined);
		const conversationCacheRef = useRef<Record<string, ConversationSnapshot>>({});
		// Durable journal cursor per conversation: the last message entry the UI
		// already has, so a poll asks only for what came after it.
		const entryCursorRef = useRef<Record<string, string | undefined>>({});
		const routeInitializedRef = useRef(false);
		const settingsReturnViewRef = useRef<View>("today");
		const openSettings = useCallback(() => {
			if (view !== "capabilities") settingsReturnViewRef.current = view;
			setView("capabilities");
		}, [view]);
		const closeSettings = useCallback(() => {
			setView(settingsReturnViewRef.current);
		}, []);
		const refreshCurrentViewRef = useRef<() => Promise<void>>(async () => undefined);
	const turnStartTimesRef = useRef<Record<string, number>>({});
	// A final daemon settlement wins over a stale `isStreaming` bit from a later
	// snapshot. The next accepted turn start clears this fence for the session.
	const settledTurnInstancesRef = useRef(new Set<string>());
	const settledTurnKeysRef = useRef<Record<string, string>>({});
	const lastStreamActivityRef = useRef<Record<string, number>>({});
	const conversationReadVersionsRef = useRef<Record<string, number>>({});
	// Liveness is proven, never assumed. This records the last moment the daemon
	// actually answered a request; a frozen or killed daemon leaves the in-memory
	// `runningTools`/`isStreaming` flags stuck, so those flags must never be the
	// only thing gating recovery.
	/** Live token stream per instance, so text renders as it arrives instead of in
	 *  poll-sized chunks (the poll only runs every few seconds while streaming). */
	const liveStreamRef = useRef<Record<string, { text: string; turnKey?: string; pendingDelta?: string }>>({});
	const streamFlushFrameRef = useRef<number | undefined>(undefined);
	const flushPendingStreamText = useCallback((targetInstanceId?: string, final = false) => {
		if (streamFlushFrameRef.current !== undefined) {
			cancelAnimationFrame(streamFlushFrameRef.current);
			streamFlushFrameRef.current = undefined;
		}
		const ids = targetInstanceId ? [targetInstanceId] : Object.keys(liveStreamRef.current);
		const apply = () => {
			for (const id of ids) {
				const live = liveStreamRef.current[id];
				if (!live || !live.pendingDelta) continue;
				const delta = live.pendingDelta;
				const accumulatedText = live.text;
				const turnKey = live.turnKey ?? "active";
				live.pendingDelta = "";
				setConversation((current) =>
					appendStreamingMessageTextDelta(current, id, turnKey, accumulatedText, delta),
				);
			}
		};
		// Streaming text is cosmetic compared with typing, scrolling and tool state. Marking it
		// as a transition keeps the composer responsive while a long answer is arriving; the
		// final flush (text_end/message_end) stays synchronous so no character is left behind.
		if (final) apply();
		else startTransition(apply);
	}, []);
	const ambiguousSendRetriesRef = useRef<Record<string, AmbiguousSendRetry>>({});
	const sendStopGateRef = useRef(new SendStopGate());
	const dispatchRequestByInstanceRef = useRef<Record<string, string>>({});
	const clearRunningTools = useCallback((instanceId?: string): void => {
		if (
			instanceId !== undefined &&
			runningToolsInstanceIdRef.current &&
			runningToolsInstanceIdRef.current !== instanceId
		) {
			return;
		}
		runningToolsInstanceIdRef.current = undefined;
		// Only the RUNNING cards go now. The settled ones must survive their
		// 2.5s TTL: dropping them here collapses the thread right at settlement,
		// and the clamp-scroll fires before the ResizeObserver refreshes its
		// height snapshot — the follow logic misreads it as the user scrolling
		// up, and the view never jumps to the latest message.
		applySession({ type: "tools-clear" });
	}, [applySession]);
	/**
	 * Drop every local "this turn is running" marker for one instance. The daemon
	 * owns the authoritative run state, so both the settlement event and the
	 * reconciliation sweeper funnel through here.
	 */
	const settleLocalTurn = useCallback((instanceId: string, next?: Awaited<ReturnType<typeof desktopApi.getConversation>>): void => {
		delete lastStreamActivityRef.current[instanceId];
		clearRunningTools(instanceId);
		setStreamingInstances((prev) => {
			const remaining = new Set(prev);
			remaining.delete(instanceId);
			return remaining;
		});
		setDispatchingInstances((prev) => {
			const remaining = new Set(prev);
			remaining.delete(instanceId);
			return remaining;
		});
		setTurnProgress((current) => current?.instanceId === instanceId ? undefined : current);
		setOptimisticMessage((current) => current?.instanceId === instanceId ? undefined : current);
		setBusy((current) => current === "send-message" ? undefined : current);
		setPendingConversationUiRequests((current) => {
			const filtered = current.filter((item) => item.instanceId !== instanceId);
			return filtered.length === current.length ? current : filtered;
		});
		setConversation((current) => {
			if (current?.instance?.id !== instanceId) return current;
			if (!next) return { ...current, state: { ...current.state, isStreaming: false } };
			return { ...next, state: { ...next.state, isStreaming: false }, messages: settleInterruptedToolCalls(next.messages) };
		});
	}, [clearRunningTools]);

	const selectedConversationUiRequest = selectedInstanceId
		? pendingConversationUiRequests.find((item) => item.instanceId === selectedInstanceId)
		: undefined;
	const activeConversationUiRequest =
		(view === "chat" ? selectedConversationUiRequest : undefined) ?? pendingConversationUiRequests[0];
	const hasActiveOptimisticMessage = Boolean(
		optimisticMessage &&
		(optimisticMessage.instanceId === undefined || optimisticMessage.instanceId === selectedInstanceId),
	);
	const isStreaming = Boolean(
		(turnProgress && turnProgress.instanceId === selectedInstanceId && turnProgress.stage !== "settled" && turnProgress.stage !== "error") ||
		conversation?.state?.isStreaming ||
		hasActiveOptimisticMessage ||
		(selectedInstanceId && (streamingInstances.has(selectedInstanceId) || dispatchingInstances.has(selectedInstanceId))),
	);
	const isWorking = Boolean(isStreaming || busy === "send-message" || runningTools.length > 0);
	// What the thread shows: the tools that are running plus the ones that just
	// finished and are still waiting for their result message.
	const visibleTools = useMemo(() => [...runningTools, ...settledTools], [runningTools, settledTools]);

	const persistCacheTimerRef = useRef<number | undefined>(undefined);
	useEffect(() => {
		if (conversation) {
			conversationCacheRef.current[conversation.instance.id] = conversation;
			if (persistCacheTimerRef.current !== undefined) {
				window.clearTimeout(persistCacheTimerRef.current);
			}
			const currentConv = conversation;
			persistCacheTimerRef.current = window.setTimeout(() => {
				try {
					window.sessionStorage.setItem(
						`${CONVERSATION_CACHE_PREFIX}${currentConv.instance.id}`,
						JSON.stringify(currentConv),
					);
				} catch {}
			}, 1000);
		}
		return () => {
			if (persistCacheTimerRef.current !== undefined) {
				window.clearTimeout(persistCacheTimerRef.current);
			}
		};
	}, [conversation]);

	const refresh = useCallback(
		async (showLoading = false) => {
			if (showLoading) setLoading(true);
			try {
				const next = await desktopApi.getSnapshot({ includeStopped });
				setSnapshot(next);
				if (next.instances) {
					setConversationTitles((current) => {
						let changed = false;
						const updated = { ...current };
						for (const inst of next.instances) {
							if (inst.label && inst.label !== "新对话" && updated[inst.id] !== inst.label) {
								updated[inst.id] = inst.label;
								changed = true;
							}
						}
						return changed ? updated : current;
					});
				}
				try {
					window.localStorage.setItem(SNAPSHOT_CACHE_KEY, JSON.stringify(next));
				} catch {}
				setSelectedInstanceId((current) => {
					// Keep pinned selection if still present (including just-created online)
					if (current && next.instances.some((instance) => instance.id === current)) return current;
					// Prefer online; never auto-select stopped/error ghosts
					const online =
						next.instances.find((instance) => instance.status === "online") ??
						next.instances.find((instance) => instance.status === "starting");
					return online?.id;
				});
				setSelectedTaskId((current) => {
					if (current && next.tasks.some((task) => task.id === current)) return current;
					return next.tasks[0]?.id;
				});
				setError(undefined);
			} catch (caught) {
				setError(caught instanceof Error ? caught.message : String(caught));
			} finally {
				if (showLoading) {
					setLoading(false);
					setInitialLoadComplete(true);
				}
			}
		},
		[includeStopped],
	);

	useEffect(() => {
		// Check for OAuth callback from URL hash
		void supabase.handleOAuthCallbackFromHash().then((res) => {
			if (res?.user) {
				const meta = res.user.user_metadata;
				const nextNick =
					meta?.nickname ||
					meta?.user_name ||
					meta?.full_name ||
					meta?.name ||
					res.user.email?.split("@")[0] ||
					"用户";
				const nextAvatarUrl = meta?.avatar_url || meta?.picture || meta?.avatar || undefined;
				const nextAvatar = meta?.avatar_emoji || (nextAvatarUrl ? "" : "🐙");
				void saveUserProfile({ nickname: nextNick, avatarEmoji: nextAvatar, avatarUrl: nextAvatarUrl });
				setUserProfile({ nickname: nextNick, avatarEmoji: nextAvatar, avatarUrl: nextAvatarUrl });
			}
		});

		const processOAuthHash = (rawHash: string) => {
			if (!rawHash) return;
			void supabase.handleOAuthCallbackFromHash(rawHash).then((res) => {
				if (res?.user) {
					const meta = res.user.user_metadata;
					const nextNick =
						meta?.nickname ||
						meta?.user_name ||
						meta?.full_name ||
						meta?.name ||
						res.user.email?.split("@")[0] ||
						"用户";
					const nextAvatarUrl = meta?.avatar_url || meta?.picture || meta?.avatar || undefined;
					const nextAvatar = meta?.avatar_emoji || (nextAvatarUrl ? "" : (meta?.avatar_url?.includes("google") ? "🌐" : "🐙"));
					void saveUserProfile({ nickname: nextNick, avatarEmoji: nextAvatar, avatarUrl: nextAvatarUrl });
					setUserProfile({ nickname: nextNick, avatarEmoji: nextAvatar, avatarUrl: nextAvatarUrl });
				}
			});
		};

		// 1. Listen for native OAuth callback from local listener on http://127.0.0.1:5179
		const unlistenOAuth = desktopApi.onOAuthCallback?.((payload) => {
			if (payload?.hash) processOAuthHash(payload.hash);
		});

		// 2. Global bridge handler callable from the Electron OAuth callback.
		(window as any).__handleOAuthCallback = (hash: string) => {
			processOAuthHash(hash);
		};

		const handleDomOAuth = (e: any) => {
			if (e.detail?.hash) processOAuthHash(e.detail.hash);
		};
		window.addEventListener("aether:oauth-callback", handleDomOAuth);

		let disposed = false;
		if (desktopApi.isNative) {
			void desktopApi
				.getUserProfile()
				.then((profile) => {
					if (!disposed) setUserProfile(profile ?? {});
				})
				.catch(() => {});
		}
		return () => {
			disposed = true;
			if (typeof unlistenOAuth === "function") unlistenOAuth();
			delete (window as any).__handleOAuthCallback;
			window.removeEventListener("aether:oauth-callback", handleDomOAuth);
		};
	}, []);

	async function saveUserProfile(profile: { nickname?: string; avatarEmoji?: string; avatarUrl?: string }): Promise<void> {
		setBusy("save-profile");
		setError(undefined);
		try {
			const next = await desktopApi.saveUserProfile(profile);
			setUserProfile(next ?? {});
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : String(caught));
		} finally {
			setBusy(undefined);
		}
	}

	useEffect(() => {
		window.localStorage.setItem("aether-app-mode", appMode);
		// Sync preferredMode with appMode for new conversation creation
		setPreferredMode(appMode === "code" ? "code" : appMode === "personal" ? "personal" : "work");
	}, [appMode]);

	useEffect(() => {
		window.localStorage.setItem("aether-agent-mode", preferredMode);
	}, [preferredMode]);

	useEffect(() => {
		if (codeWorkspace) window.localStorage.setItem("aether-code-workspace", codeWorkspace);
		else window.localStorage.removeItem("aether-code-workspace");
	}, [codeWorkspace]);

	// Persist the selected conversation so a reload (Cmd/Ctrl+R) keeps focus
	// on the project you were working on instead of falling back to the
	// first online instance.
	useEffect(() => {
		if (selectedInstanceId) {
			window.localStorage.setItem(SELECTED_INSTANCE_KEY, selectedInstanceId);
			desktopApi.emitSelectConversation(selectedInstanceId);
		} else {
			window.localStorage.removeItem(SELECTED_INSTANCE_KEY);
		}
	}, [selectedInstanceId]);

	useEffect(() => {
		window.localStorage.setItem(VIEW_STORAGE_KEY, view);
		const nextHash = hashForView(view);
		if (window.location.hash !== nextHash) {
			if (routeInitializedRef.current) window.history.pushState(null, "", nextHash);
			else window.history.replaceState(null, "", nextHash);
		}
		routeInitializedRef.current = true;
	}, [view]);

	useEffect(() => {
		const syncViewFromRoute = () => {
			const nextView = viewFromHash(window.location.hash) ?? "today";
			const normalizedHash = hashForView(nextView);
			if (window.location.hash !== normalizedHash) {
				window.history.replaceState(null, "", normalizedHash);
			}
			setView(nextView);
		};
		window.addEventListener("hashchange", syncViewFromRoute);
		window.addEventListener("popstate", syncViewFromRoute);
		return () => {
			window.removeEventListener("hashchange", syncViewFromRoute);
			window.removeEventListener("popstate", syncViewFromRoute);
		};
	}, []);

	useEffect(() => {
		let disposed = false;
		void desktopApi
			.setupStatus()
			.then((status) => {
				if (disposed) return;
				setSetup({ checked: true, enabled: status.enabled, workspace: status.workspace });
			})
			.catch((_caught: unknown) => {
				if (disposed) return;
				setSetup({ checked: true, enabled: false });
				setInitialLoadComplete(true);
			});
		return () => {
			disposed = true;
		};
	}, []);

	useEffect(() => {
		void refresh(!initialLoadComplete);
		// Reconcile quickly while the daemon is starting, then back off; skip ticks while window is hidden.
		const intervalMs =
			snapshot.daemonRunning && snapshot.health?.sessionsIndexed ? (isStreaming ? 5_000 : 15_000) : 750;
		const timer = window.setInterval(() => {
			if (typeof document !== "undefined" && document.hidden && snapshot.daemonRunning) return;
			void refresh();
		}, intervalMs);
		const onVisible = () => {
			if (typeof document !== "undefined" && !document.hidden) void refresh();
		};
		document.addEventListener("visibilitychange", onVisible);
		return () => {
			window.clearInterval(timer);
			document.removeEventListener("visibilitychange", onVisible);
		};
	}, [refresh, isStreaming, snapshot.daemonRunning, snapshot.health?.sessionsIndexed]);

	// Open external links in the system browser. The webview does not handle
	// target="_blank" on its own, so an <a> in a rendered message either did nothing
	// or opened a bare in-app window. Anchors are intercepted here once for every
	// surface, instead of every renderer wiring it up separately.
	useEffect(() => {
		const handleClick = (event: MouseEvent) => {
			if (event.defaultPrevented || event.button !== 0) return;
			const anchor = (event.target as HTMLElement | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
			if (!anchor) return;
			const href = anchor.getAttribute("href") || "";
			if (!/^(https?:|mailto:)/i.test(href)) return;
			event.preventDefault();
			void desktopApi.openExternal(href).catch((caught: unknown) => {
				console.warn("Failed to open external link:", caught);
			});
		};
		document.addEventListener("click", handleClick);
		return () => document.removeEventListener("click", handleClick);
	}, []);

	useEffect(() => {
		let disposed = false;
		const loadInitialData = async (): Promise<void> => {
			try {
				const [profile, fallback] = await Promise.all([
					desktopApi.getUserProfile(),
					desktopApi.getVisionFallback(),
				]);
				if (disposed) return;
				setUserProfile(profile ?? {});
				setVisionFallback(fallback);
			} catch {}
		};

		void loadInitialData();
		return () => {
			disposed = true;
		};
	}, []);

	// Conversation stats + provider balance for the status bar.
	useEffect(() => {
		if (!selectedInstanceId) {
			setConversationStats(undefined);
			setProviderBalance(undefined);
			return;
		}
		let disposed = false;
		const poll = () =>
			desktopApi
				.getConversationStats(selectedInstanceId)
				.then((stats) => {
					if (!disposed) setConversationStats(stats);
				})
				.catch(() => {});
		poll();
		const intervalMs = isStreaming ? 3000 : 20000;
		const timer = window.setInterval(() => {
			if (typeof document !== "undefined" && document.hidden && !isStreaming) return;
			poll();
		}, intervalMs);
		return () => {
			disposed = true;
			window.clearInterval(timer);
		};
	}, [selectedInstanceId, isStreaming]);

	useEffect(() => {
		const provider = conversation?.state?.model?.provider;
		if (!provider) {
			setProviderBalance(undefined);
			return;
		}
		void desktopApi
			.getProviderBalance(provider)
			.then(setProviderBalance)
			.catch(() => setProviderBalance(undefined));
	}, [conversation?.state?.model?.provider]);

	// Task list panel: poll while a conversation is selected (todo changes come
	// from agent tool calls, which emit no dedicated desktop event).
	useEffect(() => {
		if (!selectedInstanceId || view !== "chat") {
			setTodoState(undefined);
			return;
		}
		let disposed = false;
		const poll = () =>
			void desktopApi
				.getSessionTodo(selectedInstanceId)
				.then((state) => {
					if (!disposed) setTodoState(state ?? undefined);
				})
				.catch(() => {});
		poll();
		const intervalMs = isStreaming ? 2000 : 15000;
		const timer = window.setInterval(() => {
			if (typeof document !== "undefined" && document.hidden && !isStreaming) return;
			poll();
		}, intervalMs);
		return () => {
			disposed = true;
			window.clearInterval(timer);
		};
	}, [selectedInstanceId, view, isStreaming]);

	useEffect(() => {
		if (!desktopApi.isNative) return;
		let disposed = false;
		let polling = false;
		const recoverPendingConfirmations = async () => {
			if (polling || disposed) return;
			polling = true;
			try {
				const result = await desktopApi.jevPendingConfirmations();
				if (disposed || !Array.isArray(result.confirmations)) return;
				const recovered = result.confirmations.flatMap(({ sessionId, event }) =>
					isRecord(event) ? [parseJevConfirmationRequest(sessionId, event)].filter((request): request is JevConfirmationRequest => Boolean(request)) : [],
				);
				setJevConfirmations((current) => {
					const active = current.filter((request) => request.expiresAt > Date.now());
					const known = new Set(active.map((request) => request.requestId));
					return [...active, ...recovered.filter((request) => request.expiresAt > Date.now() && !known.has(request.requestId))];
				});
			} catch {
				// The event stream remains primary; polling only recovers approvals missed during startup/reconnect.
			} finally {
				polling = false;
			}
		};
		void recoverPendingConfirmations();
		const recoveryTimer = window.setInterval(() => {
			if (typeof document === "undefined" || !document.hidden) void recoverPendingConfirmations();
		}, 1_000);
		const unlisten = desktopApi.onConversationEvent((payload) => {
			if (disposed || !isRecord(payload.event)) return;
			const event = payload.event;
			const eventType = typeof event.type === "string" ? event.type : undefined;
			if (eventType === "agent_start" || eventType === "turn_start") {
				settledTurnInstancesRef.current.delete(payload.instanceId);
			}
			if (eventType === "jev_confirmation_resolved") {
				setJevConfirmations((current) => current.filter((request) => request.requestId !== event.requestId));
				return;
			}
			if (eventType === "jev_confirmation_requested") {
				const request = parseJevConfirmationRequest(payload.instanceId, event);
				if (!request) return;
				setTurnProgress((current) => current?.instanceId === payload.instanceId
					? { ...current, label: "等待安全审批，请在确认卡片中选择允许或拒绝。" }
					: current);
				setJevConfirmations((current) => current.some((item) => item.requestId === request.requestId)
					? current
					: [...current, request]);
				return;
			}
			if (payload.instanceId === "task-scheduler") {
				void refresh();
				return;
			}
			if (eventType === "plan_updated") {
				window.dispatchEvent(new CustomEvent("aether:plan-event", { detail: (payload.event as Record<string, unknown>).plan }));
				return;
			}
			if (eventType === "subagent_event") {
				window.dispatchEvent(new CustomEvent("aether:subagent-event", { detail: (payload.event as Record<string, unknown>).task }));
				return;
			}
			if (eventType === "btw_event") {
				window.dispatchEvent(new CustomEvent("aether:btw-event", { detail: payload.event }));
				return;
			}
			if (eventType === "desktop_notification") {
				void refresh();
				setExtensionNotice({ id: crypto.randomUUID(), message: String(event.message ?? event.title ?? "任务状态已更新"), type: "info" });
				return;
			}
			if (payload.instanceId === "proactive") {
				// 主动服务事件（行动卡片 / 今日晨报）→ 广播给 Today 界面实时刷新
				window.dispatchEvent(new CustomEvent("aether:proactive", { detail: payload.event }));
				return;
			}
			const currentId = selectedInstanceIdRef.current;
			if (eventType === "stream_resync_required") {
				const sessionId = payload.instanceId === "*" ? currentId : payload.instanceId;
				if (!sessionId) return;
				// A lagging daemon may emit resync markers continuously. Coalesce
				// them so each session triggers at most one snapshot recovery per
				// second instead of flooding the IPC channel with duplicate reads.
				if (!claimConversationResync(resyncCooldownsRef.current, sessionId, Date.now())) return;
				// Receiving a resync marker proves the event stream is live again.
				// Without this, active sessions stay on the 250 ms reconnect poll.
				setStreamConnectedInstanceId(sessionId);
				syncQueuedFollowUps(sessionId);
				lastStreamActivityRef.current[sessionId] = Date.now();
				delete liveStreamRef.current[sessionId];
				const readVersion = beginConversationRead(conversationReadVersionsRef, sessionId);
				void desktopApi
					.getConversation(sessionId)
					.then((next) => {
						if (
							disposed ||
							selectedInstanceIdRef.current !== sessionId ||
							!isLatestConversationRead(conversationReadVersionsRef, sessionId, readVersion)
						) return;
						if (typeof next.state?.isDispatching === "boolean") {
							resyncPendingInstancesRef.current.delete(sessionId);
						}
						reconcileDispatchingFromSnapshot(sessionId, next.state?.isDispatching);
						// A snapshot taken while the daemon compacts history is incomplete: new messages
						// may be missing and the branch may be mid-rewrite. Accepting it here would
						// drop the freshly submitted user message, clear the optimistic copy that is
						// its only visible form, and leave nothing on screen until the next poll — // which is exactly the "message sent but not rendered for a minute" report.
						if (next.state?.isCompacting) return;
						if (!next.state?.isStreaming) clearRunningTools(sessionId);
						setConversation(next);
						setOptimisticMessage((pending) => pending?.instanceId === sessionId ? undefined : pending);
						setStreamingInstances((previous) => {
							const updated = new Set(previous);
							if (next.state?.isStreaming) updated.add(sessionId);
							else updated.delete(sessionId);
							return updated;
						});
						setTurnProgress(next.state?.isStreaming ? {
							instanceId: sessionId,
							stage: "thinking",
							label: "事件同步恢复，正在继续处理…",
							startedAt: sessionStateRef.current.turn?.instanceId === sessionId ? (sessionStateRef.current.turn?.startedAt ?? Date.now()) : Date.now(),
						} : undefined);
						syncQueuedFollowUps(sessionId, (snapshot) => {
							if (selectedInstanceIdRef.current !== sessionId) return;
							setConversation((current) => restoreStreamingMessage(next, snapshot, current));
							const now = Date.now();
						const resumedTools: RunningTool[] = (snapshot.tools ?? []).flatMap((tool) => {
							if (tool.status !== "running" || !tool.toolCallId || !tool.toolName) return [];
							return [{
								toolCallId: tool.toolCallId,
								toolName: tool.toolName,
								status: "running",
								args: tool.args,
								partialResult: tool.partialResult,
								startedAt: now,
								updatedAt: now,
							}];
						});
						runningToolsInstanceIdRef.current = resumedTools.length > 0 ? sessionId : undefined;
						applySession({ type: "tools-resumed", tools: resumedTools });
						if (typeof snapshot.running === "boolean") {
							setStreamingInstances((previous) => {
								const updated = new Set(previous);
								if (snapshot.running) updated.add(sessionId);
								else updated.delete(sessionId);
								return updated;
							});
							setTurnProgress((current) => {
								if (!snapshot.running) return current?.instanceId === sessionId ? undefined : current;
								const toolName = resumedTools[0]?.toolName;
								return {
									instanceId: sessionId,
									stage: toolName ? "tool" : "thinking",
									label: toolName ? `正在运行工具：${toolName}` : "事件同步恢复，正在继续处理…",
									startedAt: current?.instanceId === sessionId ? current.startedAt : now,
									step: snapshot.step,
									maxSteps: snapshot.maxSteps,
									toolName,
									toolCount: snapshot.tools?.length ?? current?.toolCount,
								};
							});
						}
						});
						void desktopApi.getConversationStats(sessionId).then((stats) => {
							if (!disposed && selectedInstanceIdRef.current === sessionId) setConversationStats(stats);
						});
					})
					.catch((caught: unknown) => {
						if (
							!disposed &&
							isLatestConversationRead(conversationReadVersionsRef, sessionId, readVersion)
						) setError(caught instanceof Error ? caught.message : String(caught));
					});
				return;
			}
			const isMatch = currentId && (payload.instanceId === currentId || payload.instanceId.includes(currentId) || currentId.includes(payload.instanceId));
			if (!isMatch) {
				// Keep sidebar streaming/dispatching indicators and UI request queue accurate
				// for background sessions even while the user views another page or chat.
				if (eventType === "agent_start" || eventType === "turn_retrying") {
					if (eventType === "agent_start") {
						clearQueuedFollowUp(payload.instanceId);
						syncQueuedFollowUps(payload.instanceId);
					}
					setStreamingInstances((prev) => new Set(prev).add(payload.instanceId));
				} else if (eventType === "dispatch_member_start") {
					const dispatchRequestId = dispatchRequestByInstanceRef.current[payload.instanceId];
					if (!dispatchRequestId || !sendStopGateRef.current.isRequested(dispatchRequestId)) {
						setDispatchingInstances((current) => new Set(current).add(payload.instanceId));
					}
				} else if (eventType === "dispatch_done") {
					setDispatchingInstances((current) => {
						const next = new Set(current);
						next.delete(payload.instanceId);
						return next;
					});
				} else if (eventType === "extension_ui_request") {
					const request = blockingConversationUiRequest(payload.event);
					if (request) {
						setPendingConversationUiRequests((current) =>
							current.some((pending) => pending.request.id === request.id)
								? current
								: [...current, { instanceId: payload.instanceId, request }],
						);
					}
				} else if (isTerminalTurnEvent(eventType, event.status)) {
					settledTurnInstancesRef.current.add(payload.instanceId);
					const turnKey = typeof payload.event.turnKey === "string" ? payload.event.turnKey : undefined;
					if (!isDuplicateTurnSettlement(turnKey, settledTurnKeysRef.current[payload.instanceId])) {
						if (turnKey) settledTurnKeysRef.current[payload.instanceId] = turnKey;
						delete liveStreamRef.current[payload.instanceId];
						delete turnStartTimesRef.current[payload.instanceId];
						delete lastStreamActivityRef.current[payload.instanceId];
						resyncPendingInstancesRef.current.delete(payload.instanceId);
						setStreamingInstances((prev) => {
							const next = new Set(prev);
							next.delete(payload.instanceId);
							return next;
						});
						setDispatchingInstances((prev) => {
							const next = new Set(prev);
							next.delete(payload.instanceId);
							return next;
						});
						setTurnProgress((current) => current?.instanceId === payload.instanceId ? undefined : current);
						setOptimisticMessage((current) => current?.instanceId === payload.instanceId ? undefined : current);
						setPendingConversationUiRequests((current) => {
							const filtered = current.filter((pending) => pending.instanceId !== payload.instanceId);
							return filtered.length === current.length ? current : filtered;
						});
						void refresh(false);
					}
				}
				return;
			}
			const assistantMessageEvent = isRecord(event.assistantMessageEvent)
				? {
						type:
							typeof event.assistantMessageEvent.type === "string"
								? event.assistantMessageEvent.type
								: undefined,
					}
				: undefined;

			// Consume the live token stream. Without this the assistant text only
			// advanced on the periodic poll, so it arrived in large chunks and the
			// reveal animation lurched trying to catch up every few seconds.
			const streamEvent = isRecord(event.assistantMessageEvent) ? event.assistantMessageEvent : undefined;
			const streamEventType = typeof streamEvent?.type === "string" ? streamEvent.type : undefined;
			if (eventType === "message_update" && streamEventType) {
				const streamInstanceId = payload.instanceId;
				const live = (liveStreamRef.current[streamInstanceId] ??= { text: "", pendingDelta: "" });
				const eventTurnKey = typeof event.turnKey === "string"
					? event.turnKey
					: typeof event.turnId === "string"
						? event.turnId
						: live.turnKey ?? String(turnStartTimesRef.current[streamInstanceId] ?? "active");
				if (live.turnKey !== eventTurnKey) {
					live.turnKey = eventTurnKey;
					live.text = "";
					live.pendingDelta = "";
				}
				if (streamEventType === "text_start") {
					live.text = "";
					live.pendingDelta = "";
					setConversation((current) => updateStreamingMessageText(current, streamInstanceId, eventTurnKey, ""));
				} else if (streamEventType === "text_delta") {
					const delta = typeof streamEvent?.delta === "string" ? streamEvent.delta : "";
					if (delta) {
						live.text += delta;
						live.pendingDelta = (live.pendingDelta ?? "") + delta;
						if (streamFlushFrameRef.current === undefined) {
							streamFlushFrameRef.current = requestAnimationFrame(() => {
								streamFlushFrameRef.current = undefined;
								flushPendingStreamText();
							});
						}
					}
				} else if (streamEventType === "text_end") {
					flushPendingStreamText(streamInstanceId, true);
				}
			} else if (
				eventType === "message_end" ||
				eventType === "turn_end" ||
				eventType === "agent_end"
			) {
				flushPendingStreamText(payload.instanceId, true);
			}

			setTurnProgress((current) =>
				reduceTurnProgress(current, {
					instanceId: payload.instanceId,
					type: eventType,
					assistantMessageEvent,
					toolName: event.toolName,
					step: typeof event.step === "number" ? event.step : undefined,
					maxSteps: typeof event.maxSteps === "number" ? event.maxSteps : undefined,
					model: typeof event.model === "string" ? event.model : undefined,
					error: event.error,
					reviewer: event.reviewer,
					status: event.status,
					attempt: event.attempt,
					toolCalls: event.toolCalls,
					budget: event.budget,
					level: event.level,
					message: event.message,
				}),
			);
			if (eventType === "turn_start") {
				turnStreamErrorsRef.current.delete(payload.instanceId);
			}
			if (isTerminalTurnEvent(eventType, event.status)) {
				const notice = terminalTurnNotice(event.status, event.reason);
				if (notice) setTurnMeta({ instanceId: payload.instanceId, message: notice });
				const turnError = turnStreamErrorsRef.current.get(payload.instanceId);
				turnStreamErrorsRef.current.delete(payload.instanceId);
				if (turnError) {
					setError((current) => shouldDismissInterruptedStreamError(event.status, turnError, current) ? undefined : current);
				}
				// The plan panel is a live run indicator, not a permanent artifact.
				window.dispatchEvent(new CustomEvent("aether:turn-settled", { detail: { sessionId: payload.instanceId, status: event.status } }));
			}
			if (payload.instanceId) {
				if (
					isTerminalTurnEvent(eventType, event.status) ||
					eventType === "stream_closed"
				) {
					delete lastStreamActivityRef.current[payload.instanceId];
				} else {
					// Any other event means the run is alive. The watchdog only recovers
					// after the stream has genuinely gone quiet.
					lastStreamActivityRef.current[payload.instanceId] = Date.now();
				}
			}
			if (eventType === "provider_retry_status") {
				if (payload.event.recovered === true) {
					setProviderRetry((current) => (current?.instanceId === payload.instanceId ? undefined : current));
					return;
				}
				const status = typeof payload.event.status === "number" ? payload.event.status : 429;
				const attempt = typeof payload.event.attempt === "number" ? payload.event.attempt : 1;
				const retryAfterSec = typeof payload.event.retryAfterSec === "number" ? payload.event.retryAfterSec : undefined;
				const retryUntil = typeof payload.event.retryUntil === "number"
					? payload.event.retryUntil
					: retryAfterSec
						? Date.now() + retryAfterSec * 1000
						: undefined;
				const message = typeof payload.event.message === "string"
					? payload.event.message
					: `模型触发 ${status}，正在自动第 ${attempt} 次重试`;
				setProviderRetry({
					instanceId: payload.instanceId,
					status,
					attempt,
					retryAfterSec,
					retryUntil,
					message,
				});
				return;
			}
			if (eventType === "pi_runtime_diagnostics") {
				const list = Array.isArray(payload.event.diagnostics) ? payload.event.diagnostics : [];
				for (const rawDiag of list) {
					if (!isRecord(rawDiag) || typeof rawDiag.message !== "string") continue;
					const diagType = rawDiag.type === "error" || rawDiag.type === "warning" ? rawDiag.type : "info";
					// Skill/resource diagnostics are emitted when every fresh Pi session loads its
					// resource loader. The same warning is global to the install, so don't resurface it
					// for each new conversation; distinct diagnostics still get their own notice.
					const dedupeKey = `${diagType}:${rawDiag.message}`;
					if (reportedDiagnosticsRef.current.has(dedupeKey)) continue;
					reportedDiagnosticsRef.current.add(dedupeKey);
					if (diagType === "info") {
						setTurnMeta({ instanceId: payload.instanceId, message: rawDiag.message });
					} else {
						setExtensionNotice({
							id: crypto.randomUUID(),
							type: diagType,
							message: rawDiag.message,
						});
					}
				}
				return;
			}
			if (eventType === "pi_session_notice") {
				const message = typeof payload.event.message === "string" ? payload.event.message.trim() : "";
				if (!message) return;
				const severity = payload.event.severity === "warning" ? "warning" : "info";
				if (severity === "warning") {
					setExtensionNotice({
						id: crypto.randomUUID(),
						type: "warning",
						message,
					});
				} else {
					setTurnMeta({ instanceId: payload.instanceId, message });
				}
				return;
			}
			if (eventType === "message_update" || eventType === "agent_end" || eventType === "turn_end" || eventType === "agent_settled" || eventType === "pi_turn_complete" || eventType === "pi_error" || eventType === "stream_error") {
				setProviderRetry((current) => (current?.instanceId === payload.instanceId ? undefined : current));
			}
			if (eventType === "extension_ui_request") {
				if (payload.event.method === "auth" && typeof payload.event.provider === "string") {
					setAuthDialog({
						provider: payload.event.provider,
						url: typeof payload.event.url === "string" ? payload.event.url : undefined,
						userCode: typeof payload.event.userCode === "string" ? payload.event.userCode : undefined,
						status:
							payload.event.status === "completed" || payload.event.status === "failed"
								? payload.event.status
								: "pending",
						message:
							typeof payload.event.message === "string"
								? payload.event.message
								: typeof payload.event.instructions === "string"
									? payload.event.instructions
									: undefined,
					});
					return;
				}
				if (payload.event.method === "notify" && typeof payload.event.message === "string") {
					const type: ExtensionNotice["type"] =
						payload.event.notifyType === "warning" || payload.event.notifyType === "error"
							? payload.event.notifyType
							: "info";
					// Stats / info go under the assistant message; only warn/error stay as top banners
					if (type === "info") {
						setTurnMeta({ instanceId: payload.instanceId, message: payload.event.message });
						return;
					}
					setExtensionNotice({
						id: typeof payload.event.id === "string" ? payload.event.id : crypto.randomUUID(),
						message: payload.event.message,
						type,
					});
					return;
				}
				if (payload.event.method === "set_editor_text" && typeof payload.event.text === "string") {
					setComposerDraftRequest({
						id: typeof payload.event.id === "string" ? payload.event.id : crypto.randomUUID(),
						text: payload.event.text,
					});
					return;
				}
				const request = blockingConversationUiRequest(payload.event);
				if (request) {
					setPendingConversationUiRequests((current) =>
						current.some((pending) => pending.request.id === request.id)
							? current
							: [...current, { instanceId: payload.instanceId, request }],
					);
				}
				return;
			}
			if (eventType === "rpc_ready") {
				setStreamConnectedInstanceId(payload.instanceId);
				// Queue state is reconciled on selection, reconnect and queue events.
				// Older daemons emit rpc_ready for every RPC, including the queue
				// query itself; querying here creates an unbounded feedback loop.
				return;
			}
			if (eventType === "stream_error" || eventType === "pi_error") {
				const error = payload.event.error ?? payload.event.message;
				if (typeof error === "string") {
					const message = formatAgentError(error);
					turnStreamErrorsRef.current.set(payload.instanceId, message);
					setError(message);
				}
				return;
			}
			if (eventType === "stream_closed") {
				const isBroadcast = payload.instanceId === "*";
				if (isBroadcast) {
					for (const id of streamingInstancesRef.current) resyncPendingInstancesRef.current.add(id);
					for (const id of dispatchingInstancesRef.current) resyncPendingInstancesRef.current.add(id);
					if (currentId) resyncPendingInstancesRef.current.add(currentId);
					for (const instanceId of Object.keys(queuedFollowUpsRef.current)) bumpQueuedFollowUpRevision(instanceId);
					updateQueuedFollowUps((current) => Object.fromEntries(
						Object.entries(current).map(([id, queued]) => [id, { ...queued, uncertain: true }]),
					));
					setStreamConnectedInstanceId(undefined);
					setPendingConversationUiRequests([]);
					return;
				}
				resyncPendingInstancesRef.current.add(payload.instanceId);
				setStreamConnectedInstanceId((current) => (current === payload.instanceId ? undefined : current));
				setPendingConversationUiRequests((current) =>
					current.filter((pending) => pending.instanceId !== payload.instanceId),
				);
				return;
			}
			if (eventType === "model_fallback_triggered") {
				setError(undefined);
				const readVersion = beginConversationRead(conversationReadVersionsRef, payload.instanceId);
				void desktopApi.getConversation(payload.instanceId).then((next) => {
					if (selectedInstanceIdRef.current === payload.instanceId && isLatestConversationRead(conversationReadVersionsRef, payload.instanceId, readVersion)) setConversation(next);
				});
				return;
			}
			// 对话内 @ 调度：每个被 @ 的 agent 的回答已经写进本对话的会话日志，
			// 收到事件后重新拉取即可按原顺序显示（用户消息 → 各 agent 回答）。
			if (eventType === "dispatch_member_start") {
				setError(undefined);
				const dispatchRequestId = dispatchRequestByInstanceRef.current[payload.instanceId];
				if (!dispatchRequestId || !sendStopGateRef.current.isRequested(dispatchRequestId)) {
					setDispatchingInstances((current) => new Set(current).add(payload.instanceId));
				}
				return;
			}
			if (eventType === "dispatch_member_done" || eventType === "dispatch_done") {
				if (eventType === "dispatch_done") {
					setDispatchingInstances((current) => {
						const next = new Set(current);
						next.delete(payload.instanceId);
						return next;
					});
				}
				const readVersion = beginConversationRead(conversationReadVersionsRef, payload.instanceId);
				void desktopApi.getConversation(payload.instanceId).then((next) => {
					if (selectedInstanceIdRef.current === payload.instanceId && isLatestConversationRead(conversationReadVersionsRef, payload.instanceId, readVersion)) setConversation(next);
				});
				return;
			}
			if (eventType === "rpc_ready") {
				setStreamConnectedInstanceId(payload.instanceId);
				return;
			}
			if (eventType === "turn_retrying") {
				const retryInstanceId = payload.instanceId;
				const userEntryId = typeof event.userEntryId === "string" ? event.userEntryId : undefined;
				const removedEntryIds = Array.isArray(event.removedEntryIds)
					? event.removedEntryIds.filter((id): id is string => typeof id === "string")
					: undefined;
				delete entryCursorRef.current[retryInstanceId];
				delete conversationCacheRef.current[retryInstanceId];
				liveStreamRef.current[retryInstanceId] = { text: "" };
				clearRunningTools(retryInstanceId);
				if (selectedInstanceIdRef.current === retryInstanceId) {
					setSettledTools([]);
					setTurnMeta(undefined);
					setError(undefined);
				}
				setStreamConnectedInstanceId(retryInstanceId);
				setStreamingInstances((prev) => new Set(prev).add(retryInstanceId));
				setConversation((current) => {
					if (!current || current.instance.id !== retryInstanceId) return current;
					const messages = applyTurnRetryingEvent(current.messages, { userEntryId, removedEntryIds });
					return {
						...current,
						lastEntryId: userEntryId ?? current.lastEntryId,
						state: { ...current.state, isStreaming: true, messageCount: messages.length },
						messages,
					};
				});
				return;
			}
			if (eventType === "agent_start") {
				setError(undefined);
				turnStartTimesRef.current[payload.instanceId] = Date.now();
				liveStreamRef.current[payload.instanceId] = {
					text: "",
					turnKey: typeof event.turnKey === "string" ? event.turnKey : undefined,
				};
				clearRunningTools();
				// A new turn started, so nothing is parked any more: the queued
				// follow-up either just became this turn, or a different turn won
				// the slot. Either way "排队中 #N" would now be a lie.
				clearQueuedFollowUp(payload.instanceId);
				syncQueuedFollowUps(payload.instanceId);
				setStreamConnectedInstanceId(payload.instanceId);
				setStreamingInstances((prev) => new Set(prev).add(payload.instanceId));
				setConversation((current) =>
					current?.instance?.id === payload.instanceId
						? { ...current, state: { ...current.state, isStreaming: true } }
						: current,
				);
				return;
			}
			if (eventType === "follow_up_dropped" || eventType === "follow_up_failed") {
				// These events describe one or more queue entries, not necessarily the
				// whole queue. A failed start is re-parked by the daemon, and dropping
				// one duplicate can leave later entries pending, so reconcile the badge
				// from the authoritative remaining count.
				syncQueuedFollowUps(payload.instanceId);
				setError(followUpQueueEventMessage(eventType, {
					count: typeof event.count === "number" ? event.count : undefined,
					reason: typeof event.reason === "string" ? event.reason : undefined,
					error: typeof event.error === "string" ? event.error : undefined,
				}));
				return;
			}
			const anyEvent = payload.event as Record<string, any> | undefined;
			if ((payload as any).type === "session_renamed" || anyEvent?.type === "session_renamed" || eventType === "session_renamed") {
				const sid = (payload as any).sessionId || payload.instanceId || anyEvent?.sessionId;
				const name = (payload as any).name || anyEvent?.name;
				if (sid && name) {
					setConversationTitles((current) => ({ ...current, [sid]: name }));
					setSnapshot((current) => ({
						...current,
						instances: current.instances.map((inst) =>
							inst.id === sid ? { ...inst, label: name } : inst,
						),
					}));
					setConversation((current) => {
						if (!current || current.instance.id !== sid) return current;
						return {
							...current,
							instance: { ...current.instance, label: name },
							state: { ...current.state, sessionName: name },
						};
					});
				}
				return;
			}
			if (isTerminalTurnEvent(eventType, event.status)) {
				settledTurnInstancesRef.current.add(payload.instanceId);
				const turnKey = typeof payload.event.turnKey === "string" ? payload.event.turnKey : undefined;
				if (isDuplicateTurnSettlement(turnKey, settledTurnKeysRef.current[payload.instanceId])) return;
				if (turnKey) settledTurnKeysRef.current[payload.instanceId] = turnKey;
				if (payload.event.status && payload.event.status !== "succeeded" && typeof payload.event.reason === "string") {
					setError(formatAgentError(payload.event.reason));
				}
				void desktopApi.getConversationCommands(payload.instanceId).then((commands) => {
					if (selectedInstanceIdRef.current === payload.instanceId) setConversationCommands(commands);
				}).catch(() => {});
				// The authoritative message arrives via the fetch below.
				delete liveStreamRef.current[payload.instanceId];
				// Settlement is authoritative for the whole conversation turn. A
				// dispatch can fail before `dispatch_done` is emitted, so clearing only
				// streaming state leaves the composer stuck in its dispatching state.
				resyncPendingInstancesRef.current.delete(payload.instanceId);
				clearRunningTools(payload.instanceId);
				setTurnProgress((current) => current?.instanceId === payload.instanceId ? undefined : current);
				setPendingConversationUiRequests((current) => {
					const filtered = current.filter((pending) => pending.instanceId !== payload.instanceId);
					return filtered.length === current.length ? current : filtered;
				});
				setStreamingInstances((prev) => {
					const next = new Set(prev);
					next.delete(payload.instanceId);
					return next;
				});
				setDispatchingInstances((prev) => {
					const next = new Set(prev);
					next.delete(payload.instanceId);
					return next;
				});
				setBusy((current) => current === "send-message" ? undefined : current);
				setOptimisticMessage((current) =>
					current?.instanceId === payload.instanceId || !current?.instanceId ? undefined : current,
				);
				setConversation((current) =>
					current?.instance?.id === payload.instanceId
						? { ...current, state: { ...current.state, isStreaming: false } }
						: current,
				);
				const startTime = turnStartTimesRef.current[payload.instanceId];
				delete turnStartTimesRef.current[payload.instanceId];
				const duration = startTime ? Date.now() - startTime : 0;
				const isUnfocused = typeof document !== "undefined" && (document.hidden || !document.hasFocus());
				if (desktopCapabilities.desktopNotifications) {
					void desktopApi.notifyTaskCompleted?.({
						message: payload.event.status === "succeeded"
							? "对话任务已完成"
							: `对话任务${payload.event.status === "cancelled" ? "已取消" : "执行失败"}${payload.event.reason ? `：${String(payload.event.reason).slice(0, 180)}` : ""}`,
						title: payload.event.status === "succeeded" ? "AetherOS 任务完成" : "AetherOS 任务需要关注",
						durationMs: duration,
						force: isUnfocused || payload.event.status !== "succeeded",
					});
				}
				const readVersion = beginConversationRead(conversationReadVersionsRef, payload.instanceId);
				void desktopApi
					.getConversation(payload.instanceId)
					.then((next) => {
							if (!disposed && selectedInstanceIdRef.current === payload.instanceId && isLatestConversationRead(conversationReadVersionsRef, payload.instanceId, readVersion)) {
								next.messages = settleInterruptedToolCalls(next.messages);
								next.state = { ...next.state, isStreaming: false };
								setConversation(next);
							}
					})
					.catch((caught: unknown) => {
						if (!disposed && isLatestConversationRead(conversationReadVersionsRef, payload.instanceId, readVersion)) setError(caught instanceof Error ? caught.message : String(caught));
					});
				void desktopApi.getConversationStats(payload.instanceId).then((stats) => {
					if (!disposed && selectedInstanceIdRef.current === payload.instanceId) setConversationStats(stats);
				});
				void refresh(false);
				return;
			}
			if (eventType === "tool_execution_start" || eventType === "tool_execution_update") {
				const toolCallId = typeof payload.event.toolCallId === "string" ? payload.event.toolCallId : undefined;
				const toolName = typeof payload.event.toolName === "string" ? payload.event.toolName : undefined;
				if (!toolCallId || !toolName || selectedInstanceIdRef.current !== payload.instanceId) return;
				runningToolsInstanceIdRef.current = payload.instanceId;
				const now = Date.now();
				if (eventType === "tool_execution_update") {
					applySession({ type: "tool-update", toolCallId, toolName, args: (payload.event as { args?: unknown }).args, partialResult: (payload.event as { partialResult?: unknown }).partialResult, now });
				} else {
					applySession({ type: "tool-start", toolCallId, toolName, args: (payload.event as { args?: unknown }).args, now });
				}
				return;
			}
			if (eventType === "tool_execution_end") {
				const toolCallId = typeof payload.event.toolCallId === "string" ? payload.event.toolCallId : undefined;
				if (toolCallId && selectedInstanceIdRef.current === payload.instanceId) {
					// Keep the card on screen until its result message arrives: settling
					// bridges the gap and the thread does not collapse under the user.
					applySession({ type: "tool-end", toolCallId, now: Date.now() });
				}
				return;
			}
			if (eventType === "message_update") {
				const amEvent = (payload.event as Record<string, any>).assistantMessageEvent;
				// Text was already consumed by the turn-scoped live stream above.
				if (amEvent?.type === "text_start" || amEvent?.type === "text_delta") return;
				if (amEvent) {
					setConversation((current) => {
						if (!current || current.instance.id !== payload.instanceId) return current;
						const messages = [...current.messages];
						let last = messages[messages.length - 1];
						const isPersistedMessage = Boolean(last?.entryId && !last.entryId.startsWith(LIVE_STREAM_ENTRY_PREFIX));
						if (!last || last.role !== "assistant" || isPersistedMessage) {
							last = { role: "assistant", content: [] };
							messages.push(last);
						} else {
							last = { ...last };
							messages[messages.length - 1] = last;
						}
						const content = Array.isArray(last.content) ? [...last.content] : [];
						const idx = typeof amEvent.contentIndex === "number" ? amEvent.contentIndex : 0;
						while (content.length <= idx) {
							content.push(
								amEvent.type === "thinking_delta" || amEvent.type === "thinking_start" || amEvent.type === "reasoning_delta" || amEvent.type === "reasoning_start"
									? { type: "thinking", thinking: "" }
									: amEvent.type === "toolcall_start" || amEvent.type === "toolcall_delta" || amEvent.type === "toolcall_end"
									? { type: "toolCall", id: amEvent.id ?? "", name: amEvent.toolName ?? "", arguments: {} }
									: { type: "text", text: "" },
							);
						}
						const block = { ...(content[idx] as Record<string, any>) };
						if (amEvent.type === "text_delta" && typeof amEvent.delta === "string") {
							block.type = "text";
							block.text = (block.text || "") + amEvent.delta;
						} else if (
							(amEvent.type === "thinking_delta" || amEvent.type === "reasoning_delta") &&
							(typeof amEvent.delta === "string" || typeof amEvent.reasoning_delta === "string")
						) {
							block.type = "thinking";
							const chunk = typeof amEvent.delta === "string" ? amEvent.delta : amEvent.reasoning_delta;
							block.thinking = (block.thinking || "") + chunk;
						} else if (amEvent.type === "thinking_end" || amEvent.type === "reasoning_end") {
							block.type = "thinking";
							if (typeof amEvent.content === "string") {
								block.thinking = amEvent.content;
							}
						} else if (amEvent.type === "toolcall_start") {
							block.type = "toolCall";
							block.id = amEvent.id || block.id;
							block.name = amEvent.toolName || block.name;
							block.arguments = amEvent.arguments ?? block.arguments ?? {};
						} else if (amEvent.type === "toolcall_delta" && typeof amEvent.delta === "string") {
							block.type = "toolCall";
							block.rawDelta = (block.rawDelta || "") + amEvent.delta;
							try {
								block.arguments = JSON.parse(block.rawDelta);
							} catch {}
						} else if (amEvent.type === "toolcall_end" && amEvent.toolCall) {
							block.type = "toolCall";
							block.id = amEvent.toolCall.id || block.id;
							block.name = amEvent.toolCall.name || block.name;
							block.arguments = amEvent.toolCall.arguments ?? block.arguments ?? {};
						}
						content[idx] = block;
						last.content = content;

						// Circuit Breaker: detect repetitive degeneration loop (on both text output and thinking reasoning)
						const textToCheck = block.type === "text" ? block.text : block.type === "thinking" ? block.thinking : "";
						if (textToCheck && textToCheck.length >= 80) {
							const loop = detectRepetitionLoop(textToCheck);
							if (loop.isLoop && loop.repeatedPattern && (loop.count ?? 0) >= 8) {
								void desktopApi.abortConversation(payload.instanceId, "circuit_breaker");
								const phase = block.type === "thinking" ? "思考推理过程" : "输出过程";
								setError(
									`⚠️ 检测到模型在${phase}陷入重复死循环（“${loop.repeatedPattern}” 连续重复出现），已自动为您熔断截停！已阻止不必要的 Token 消耗。建议切换至 medium 思考档位或换用更大参数模型。`,
								);
								setStreamingInstances((prev) => {
									const next = new Set(prev);
									next.delete(payload.instanceId);
									return next;
								});
								clearRunningTools(payload.instanceId);
								if (block.type === "text") {
									block.text = `${block.text}\n\n> ⚠️ *[AetherOS 智能熔断]* 检测到模型输出陷入自回归复读死循环，已自动终止生成，保护您的 Token 与上下文。`;
								} else if (block.type === "thinking") {
									block.thinking = `${block.thinking}\n\n> ⚠️ *[AetherOS 智能熔断]* 检测到模型在思考过程中陷入死循环，已自动熔断截停。`;
								}
								return {
									...current,
									state: { ...current.state, isStreaming: false },
									messages,
								};
							}
						}

						return {
							...current,
							state: { ...current.state, isStreaming: true, messageCount: messages.length },
							messages,
						};
					});
				}
				return;
			}
			if (
				(eventType !== "message_start" && eventType !== "message_end") ||
				!isConversationMessage(payload.event.message)
			) {
				return;
			}
			const incoming = payload.event.message;
			if (incoming.role === "user") {
				setOptimisticMessage((current) =>
					current &&
					(current.instanceId === undefined || current.instanceId === payload.instanceId) &&
					conversationContentMatches(current.message.content, incoming.content)
						? undefined
						: current,
				);
			}
		setConversation((current) => {
			if (!current || current.instance.id !== payload.instanceId) return current;
			const messages = mergeConversationMessage(current.messages, incoming, eventType === "message_end");
			// The tool's result has landed, so its settled card has served its
			// purpose — retire it now instead of waiting out the grace period.
			if (incoming.role === "toolResult" && incoming.toolCallId) {
				setSettledTools((current) =>
					current.filter((tool) => tool.toolCallId !== incoming.toolCallId),
				);
			}
			return {
				...current,
				state: {
					...current.state,
					isStreaming: eventType === "message_start" ? true : Boolean(current.state?.isStreaming),
					messageCount: messages.length,
				},
				messages,
			};
		});
		});
		return () => {
			disposed = true;
			window.clearInterval(recoveryTimer);
			unlisten();
		};
	}, []);
	// Safety net: a pending confirmation must never block a turn invisibly, so the
	// renderer polls the daemon even though the daemon also pushes the event.
	useEffect(() => {
		if (!desktopApi.isNative) return;
		let disposed = false;
		const poll = async () => {
			try {
				const result = await desktopApi.listPendingApprovals(selectedInstanceIdRef.current ?? undefined);
				if (disposed || !Array.isArray(result?.approvals)) return;
				const incoming = result.approvals.flatMap((approval) => {
					const expiresAt = Date.parse(approval.expiresAt);
					if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return [];
					return [{
						requestId: approval.requestId,
						sessionId: approval.sessionId,
						toolName: approval.toolName,
						prompt: approval.prompt,
						reasons: Array.isArray(approval.reasons) ? approval.reasons.filter((reason): reason is string => typeof reason === "string") : [],
						arguments: approval.arguments,
						riskScore: typeof approval.riskScore === "number" ? approval.riskScore : 0,
						allowRemember: approval.allowRemember !== false,
						expiresAt,
					}];
				});
				setJevConfirmations((current) => mergePendingApprovals(current, incoming));
			} catch {
				// The daemon may be mid-restart; the next tick retries.
			}
			// `ask_user` and extension dialogs block the turn the same way, and their event can
			// be missed too, so they are recovered (and pruned once closed) through the same poll.
			try {
				const requestedScope = selectedInstanceIdRef.current ?? undefined;
				const pendingUi = await desktopApi.listPendingUiRequests(requestedScope);
				if (disposed || !Array.isArray(pendingUi?.requests)) return;
				const recovered = pendingUi.requests.flatMap(({ sessionId: owner, event }) => {
					const request = blockingConversationUiRequest(event);
					return request ? [{ instanceId: owner, request }] : [];
				});
				const recoveredIds = new Set(recovered.map((item) => item.request.id));
				setPendingConversationUiRequests((current) => {
					const next = current.filter((pending) => {
						if (requestedScope && pending.instanceId !== requestedScope) return true;
						return recoveredIds.has(pending.request.id);
					});
					for (const item of recovered) {
						if (next.some((pending) => pending.request.id === item.request.id)) continue;
						next.push(item);
					}
					const unchanged =
						next.length === current.length &&
						next.every((item, index) => item.request.id === current[index]?.request.id);
					return unchanged ? current : next;
				});
			} catch {
				// Ignored: the event path may still deliver it.
			}
		};
		void poll();
		const timer = window.setInterval(poll, 3000);
		return () => { disposed = true; window.clearInterval(timer); };
	}, []);

	useEffect(() => {
		if (jevConfirmations.length === 0) return;
		const interval = setInterval(() => {
			const now = Date.now();
			setJevConfirmations((current) => {
				const active = current.filter((request) => request.expiresAt > now);
				return active.length === current.length ? current : active;
			});
		}, 1000);
		return () => clearInterval(interval);
	}, [jevConfirmations.length]);
	// Retire settled tools once their grace period passed. The result message
	// normally arrives first and removes them earlier; this is the backstop for
	// a tool that ended without a result message ever showing up.
	useEffect(() => {
		if (settledTools.length === 0) return;
		const interval = setInterval(() => {
			applySession({ type: "settle-expired", now: Date.now() });
		}, 500);
		return () => clearInterval(interval);
	}, [settledTools.length]);
	const respondToJevConfirmation = useCallback(async (request: (typeof jevConfirmations)[number], approved: boolean, remember = false) => {
		setRespondingJevConfirmation(request.requestId);
		try {
			const response = await desktopApi.jevRespondConfirmation(request.sessionId, request.requestId, approved, remember);
			setJevConfirmations((current) => current.filter((item) => item.requestId !== request.requestId));
			if (!response.accepted) setError("确认请求已过期或 Agent 已停止；该操作没有执行。");
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : String(caught));
		} finally {
			setRespondingJevConfirmation(undefined);
		}
	}, []);

	// Inactivity Watchdog. A quiet stream is NOT proof the run ended: a model can
	// think, or a tool can run, for far longer than any local timeout without
	// emitting an event. So ask the daemon (which owns the real run state) before
	// recovering — otherwise the UI declares "stopped" while the agent is working.
	useEffect(() => {
		const QUIET_MS = 30_000;
		const interval = setInterval(() => {
			const activeId = selectedInstanceIdRef.current ?? selectedInstanceId;
			if (!activeId) return;

			const now = Date.now();
			const hasRunningTools = runningTools.length > 0;
			const pendingStartedAt = optimisticMessage?.instanceId === activeId
				? optimisticMessage.message.timestamp
				: undefined;
			const hasStaleSendBusy = busy === "send-message" && pendingStartedAt !== undefined &&
				now - pendingStartedAt > QUIET_MS;
			const hasActiveProgress = Boolean(
				turnProgress &&
				turnProgress.instanceId === activeId &&
				turnProgress.stage !== "settled" &&
				turnProgress.stage !== "error",
			);
			const isMarkedStreaming = streamingInstances.has(activeId) ||
				dispatchingInstances.has(activeId) ||
				Boolean(conversation?.state?.isStreaming) ||
				hasActiveProgress ||
				hasStaleSendBusy;
			if (!isMarkedStreaming && !hasRunningTools) return;

			// Otherwise ask the daemon (which owns the real run state): a quiet
			// stream is not proof the run ended — a model or a tool can stay silent
			// for a long time while still working.
			const lastActivity = lastStreamActivityRef.current[activeId] ?? pendingStartedAt;
			if (lastActivity && now - lastActivity <= QUIET_MS) return;

			// Re-arm first so overlapping ticks cannot pile up requests.
			lastStreamActivityRef.current[activeId] = now;
			const readVersion = beginConversationRead(conversationReadVersionsRef, activeId);
			void desktopApi
				.getConversation(activeId)
				.then((next) => {
					if (!isLatestConversationRead(conversationReadVersionsRef, activeId, readVersion)) return;
					if (
						resyncPendingInstancesRef.current.has(activeId) &&
						typeof next.state?.isDispatching !== "boolean"
					) return;
					resyncPendingInstancesRef.current.delete(activeId);
					reconcileDispatchingFromSnapshot(activeId, next.state?.isDispatching);
					const isAliveAndStreaming = Boolean(next?.state?.isStreaming && next?.instance?.status !== "stopped");
					if (isAliveAndStreaming) return; // still running — leave the UI alone
					settleLocalTurn(activeId, next);
				})
				.catch(() => {});
		}, 1500);

		return () => clearInterval(interval);
	}, [streamingInstances, dispatchingInstances, conversation, runningTools.length, busy, optimisticMessage, selectedInstanceId, turnProgress, clearRunningTools, settleLocalTurn]);

	// A settlement event can be lost (daemon restart, dropped socket, aborted turn),
	// and the quiet-time watchdog above only reconciles the selected instance. Sweep
	// every instance the UI still marks as running and let the daemon settle it.
	useEffect(() => {
		const activeProgressInstanceId =
			turnProgress && turnProgress.stage !== "settled" && turnProgress.stage !== "error"
				? turnProgress.instanceId
				: undefined;
		if (streamingInstances.size === 0 && dispatchingInstances.size === 0 && !activeProgressInstanceId) return;
		let disposed = false;
		const misses = new Map<string, number>();
		const sweep = async () => {
			const candidates = new Set([
				...streamingInstancesRef.current,
				...dispatchingInstancesRef.current,
				...(activeProgressInstanceId ? [activeProgressInstanceId] : []),
			]);
			for (const instanceId of candidates) {
				if (disposed) return;
				try {
					const next = await desktopApi.getConversation(instanceId);
					if (disposed) return;
					const streak = reconcileStaleTurnStreak(misses.get(instanceId), Boolean(next.state?.isStreaming));
					if (!streak.settle) {
						if (streak.misses === 0) misses.delete(instanceId);
						else misses.set(instanceId, streak.misses);
						continue;
					}
					misses.delete(instanceId);
					settleLocalTurn(instanceId, next);
				} catch {
					// The daemon may be restarting; the next sweep retries.
				}
			}
		};
		const timer = window.setInterval(() => { void sweep(); }, 4000);
		return () => { disposed = true; window.clearInterval(timer); };
	}, [streamingInstances, dispatchingInstances, turnProgress, settleLocalTurn]);

	useEffect(() => {
		if (!activeConversationUiRequest) return;
		const { request } = activeConversationUiRequest;
		const timeout = "timeout" in request ? request.timeout : undefined;
		if (timeout === undefined) return;
		const timer = window.setTimeout(() => {
			setPendingConversationUiRequests((current) => current.filter((pending) => pending.request.id !== request.id));
		}, timeout);
		return () => window.clearTimeout(timer);
	}, [activeConversationUiRequest]);

	useEffect(() => {
		if (!desktopApi.isNative || !selectedInstanceId) return;
		let disposed = false;
		void desktopApi
			.watchConversation(selectedInstanceId)
			.then((connected) => {
				if (!disposed) {
					setStreamConnectedInstanceId(connected ? selectedInstanceId : undefined);
				}
			})
			.catch((caught: unknown) => {
				if (!disposed) {
					setStreamConnectedInstanceId((current) => (current === selectedInstanceId ? undefined : current));
					setError(caught instanceof Error ? caught.message : String(caught));
				}
			});
		return () => {
			disposed = true;
			setStreamConnectedInstanceId((current) => (current === selectedInstanceId ? undefined : current));
			clearRunningTools(selectedInstanceId);
			// This effect owns the daemon subscription. The conversation polling
			// effect reruns for stream-state changes and must never unsubscribe it.
			void desktopApi.stopWatchingConversation(selectedInstanceId);
		};
	}, [selectedInstanceId]);

	useEffect(() => {
		if (!selectedInstanceId) {
			setConversation(undefined);
			return;
		}
		let disposed = false;
		let timer: number | undefined;
		const instanceId = selectedInstanceId;
		const cached =
			conversationCacheRef.current[instanceId] ??
			(() => {
				try {
					const raw = window.sessionStorage.getItem(`${CONVERSATION_CACHE_PREFIX}${instanceId}`);
					if (raw) {
						const parsed = JSON.parse(raw);
						if (parsed?.instance?.id === instanceId) return parsed;
					}
				} catch {}
				return undefined;
			})();
		if (cached) {
			conversationCacheRef.current[instanceId] = cached;
			if (cached.lastEntryId) entryCursorRef.current[instanceId] = cached.lastEntryId;
			setConversation(cached);
		}
		const poll = async () => {
			let delay = 4_000;
			const readVersion = beginConversationRead(conversationReadVersionsRef, instanceId);
			const requestedCursor = entryCursorRef.current[instanceId];
			try {
				const next = await desktopApi.getConversation(instanceId, requestedCursor);
				if (!isLatestConversationRead(conversationReadVersionsRef, instanceId, readVersion)) {
					if (!disposed) timer = window.setTimeout(poll, 0);
					return;
				}
				if (
					resyncPendingInstancesRef.current.has(instanceId) &&
					typeof next.state?.isDispatching !== "boolean"
				) {
					delay = 1_000;
					return;
				}
				resyncPendingInstancesRef.current.delete(instanceId);
				if (next.lastEntryId) entryCursorRef.current[instanceId] = next.lastEntryId;
				const pending = optimisticMessage?.instanceId === instanceId ? optimisticMessage : undefined;
				const cursorFallback = Boolean(requestedCursor && !next.incremental);
				const knownEntryIds = new Set(
					cursorFallback
						? (conversationCacheRef.current[instanceId]?.messages ?? [])
							.map((message) => message.entryId)
							.filter((id): id is string => Boolean(id))
						: [],
				);
				const knownMessages = cursorFallback
					? conversationCacheRef.current[instanceId]?.messages ?? []
					: [];
				const pendingMessages = next.incremental
					? next.messages
					: cursorFallback
						? next.messages
						: next.messages.slice(pending?.baselineMessageCount ?? 0);
				const messageAccepted = pending
					? hasNewMatchingUserMessage(
						pendingMessages,
						pending.message.content,
						knownEntryIds,
						conversationContentMatches,
						knownMessages,
						pending.message.timestamp,
					)
					: false;
				const streamConnected = streamConnectedInstanceId === instanceId;
				// Same rule as the resync path: a mid-compaction snapshot is unreliable about what is in
				// the journal. Keep what is on screen, retry sooner, and do not settle the optimistic
				// message — it is the only copy of the user's words while the journal is being rewritten.
				if (next.state?.isCompacting) {
					if (!disposed) timer = window.setTimeout(poll, 1_000);
					return;
				}
				const settledSinceLastStart = settledTurnInstancesRef.current.has(instanceId);
				const serverStreaming = Boolean(next.state?.isStreaming) && !settledSinceLastStart;
				delay = (pending && !messageAccepted) || (serverStreaming && !streamConnected) ? 250 : 15_000;
				if (!disposed) {
					reconcileDispatchingFromSnapshot(instanceId, settledSinceLastStart ? false : next.state?.isDispatching);
					const isServerStopped = next.instance?.status === "stopped";
					if (settledSinceLastStart && next.state?.isStreaming) {
						next.state = { ...next.state, isStreaming: false };
					}
					const isActivelyStreaming = shouldShowConversationStreaming({
						serverStreaming,
						serverStopped: isServerStopped,
						locallyStreaming: streamingInstances.has(instanceId) ||
							dispatchingInstances.has(instanceId) ||
							resyncPendingInstancesRef.current.has(instanceId),
						awaitingSubmission: Boolean(pending && !messageAccepted),
						settledSinceLastStart,
					});
					if (isServerStopped || !isActivelyStreaming) {
						next.messages = settleInterruptedToolCalls(next.messages);
					}
					// An incremental reply is a fragment; caching it would truncate the
					// conversation on the next mount.
					if (!next.incremental) conversationCacheRef.current[instanceId] = next;
					setConversation((current) => {
						if (!isLatestConversationRead(conversationReadVersionsRef, instanceId, readVersion)) return current;
						if (next.replaced && current && current.instance.id === next.instance.id) {
							const messages = replaceConversationMessages(
								current.messages,
								next.messages,
								Boolean(next.state?.isStreaming),
							);
							return {
								...next,
								state: { ...next.state, isStreaming: isActivelyStreaming },
								messages: isActivelyStreaming ? messages : settleInterruptedToolCalls(messages),
							};
						}
						if (next.incremental && current && current.instance.id === next.instance.id) {
							return {
								...next,
								state: { ...next.state, isStreaming: isActivelyStreaming },
								messages: isActivelyStreaming
									? mergeIncrementalConversationMessages(
										current.messages,
										next.messages,
										Boolean(next.state?.isStreaming),
									)
									: settleInterruptedToolCalls(mergeIncrementalConversationMessages(
										current.messages,
										next.messages,
										Boolean(next.state?.isStreaming),
									)),
							};
						}
						if (requestedCursor && current && current.instance.id === next.instance.id) {
							const messages = mergeConversationResyncMessages(
								current.messages,
								next.messages,
								Boolean(next.state?.isStreaming),
							);
							const reconciled = {
								...next,
								state: { ...next.state, isStreaming: isActivelyStreaming },
								messages: isActivelyStreaming ? messages : settleInterruptedToolCalls(messages),
							};
							return reconciled;
						}
						if (!current || current.instance.id !== next.instance.id) {
							return isServerStopped ? { ...next, state: { ...next.state, isStreaming: false } } : next;
						}
						if (isActivelyStreaming) {
							if (current.messages.length > next.messages.length) {
								// Only carry forward volatile live/unpersisted messages during
								// streaming; never resurrect superseded journaled entries that
								// disappeared after a branch rollback/retry.
								const volatileTail = current.messages
									.slice(next.messages.length)
									.filter((message) => !message.entryId || message.entryId.startsWith(LIVE_STREAM_ENTRY_PREFIX));
								return {
									...next,
									state: { ...next.state, isStreaming: true },
									messages: volatileTail.length > 0 ? [...next.messages, ...volatileTail] : next.messages,
								};
							}
							const lastCurrent = current.messages[current.messages.length - 1];
							const lastNext = next.messages[next.messages.length - 1];
							if (shouldKeepLocalStreamingAssistant(lastCurrent, lastNext)) {
								const merged = [...next.messages];
								merged[merged.length - 1] = lastCurrent;
								return {
									...next,
									state: { ...next.state, isStreaming: true },
									messages: merged,
								};
							}
							return {
								...next,
								state: { ...next.state, isStreaming: true },
							};
						}
						const targetState = isServerStopped ? { ...next.state, isStreaming: false } : next.state;
						// If idle and messages count, last message timestamp/role, and state are identical:
						// return current to preserve object identity and completely prevent React re-rendering!
						if (
							current.messages.length === next.messages.length &&
							!hasToolCallStateChanged(current.messages, next.messages) &&
							current.state?.sessionName === targetState?.sessionName &&
							current.state?.isStreaming === targetState?.isStreaming &&
							current.instance.status === next.instance.status
						) {
							const curLast = current.messages[current.messages.length - 1];
							const nextLast = next.messages[next.messages.length - 1];
							if (
								(!curLast && !nextLast) ||
								(curLast?.role === nextLast?.role && curLast?.timestamp === nextLast?.timestamp)
							) {
								return current;
							}
						}
						return { ...next, state: targetState };
					});
					if (isServerStopped || !isActivelyStreaming) {
						if (streamingInstances.has(instanceId)) {
							setStreamingInstances((prev) => {
								const nextSet = new Set(prev);
								nextSet.delete(instanceId);
								return nextSet;
							});
						}
						if (isServerStopped || next.state?.isDispatching !== true) {
							setDispatchingInstances((prev) => {
								if (!prev.has(instanceId)) return prev;
								const nextSet = new Set(prev);
								nextSet.delete(instanceId);
								return nextSet;
							});
						}
						clearRunningTools(instanceId);
						setTurnProgress((current) => current?.instanceId === instanceId ? undefined : current);
						setOptimisticMessage((current) =>
							current?.instanceId === instanceId || !current?.instanceId ? undefined : current,
						);
						if (isServerStopped) {
							setPendingConversationUiRequests((current) => {
								const filtered = current.filter((item) => item.instanceId !== instanceId);
								return filtered.length === current.length ? current : filtered;
							});
						}
					}
					if (messageAccepted) {
						setOptimisticMessage((current) => (current === pending ? undefined : current));
					}
					const sessionName = next.state?.sessionName;
					if (sessionName) {
						setConversationTitles((current) => ({ ...current, [next.instance.id]: sessionName }));
					}
					setError(undefined);
				}
			} catch (caught) {
				const msg = caught instanceof Error ? caught.message : String(caught);
				if (
					!disposed &&
					isLatestConversationRead(conversationReadVersionsRef, instanceId, readVersion)
				) {
					// Dead instance: stop polling and drop selection so we don't spam Unknown instance
					if (/Unknown instance|对话已失效|已删除/i.test(msg)) {
						setConversation(undefined);
						setError(msg.includes("新建") ? msg : `对话已失效。请点 + 新建对话。`);
						setSelectedInstanceId((current) => (current === instanceId ? undefined : current));
						setSnapshot((current) => ({
							...current,
							instances: current.instances.filter((entry) => entry.id !== instanceId),
						}));
						return;
					}
					setError(msg);
				}
			}
			if (!disposed) timer = window.setTimeout(poll, delay);
		};
		void poll();
		return () => {
			disposed = true;
			if (timer !== undefined) window.clearTimeout(timer);
		};
	}, [selectedInstanceId, optimisticMessage, streamConnectedInstanceId, streamingInstances]);

	useEffect(() => {
		clearRunningTools();
	}, [clearRunningTools, selectedInstanceId]);

	const loadConversationModels = useCallback(async (instanceId: string): Promise<void> => {
		setLoadingConversationModels(true);
		try {
			const models = await desktopApi.getConversationModels(instanceId);
			if (selectedInstanceIdRef.current === instanceId) {
				setConversationModels(normalizeConversationModels(models));
			}
		} catch (caught: unknown) {
			if (selectedInstanceIdRef.current === instanceId) {
				setError(caught instanceof Error ? caught.message : String(caught));
			}
		} finally {
			if (selectedInstanceIdRef.current === instanceId) setLoadingConversationModels(false);
		}
	}, []);

	useEffect(() => {
		setConversationModels([]);
		if (!selectedInstanceId) {
			setLoadingConversationModels(false);
			return;
		}
		void loadConversationModels(selectedInstanceId);
	}, [selectedInstanceId, loadConversationModels]);

	useEffect(() => {
		const handleModelProvidersChanged = () => {
			const instanceId = selectedInstanceIdRef.current;
			if (instanceId) void loadConversationModels(instanceId);
			void desktopApi
				.getVisionFallback()
				.then(setVisionFallback)
				.catch(() => undefined);
		};
		window.addEventListener("aether:model-providers-changed", handleModelProvidersChanged);
		window.addEventListener("aether:app-settings-changed", handleModelProvidersChanged);
		return () => {
			window.removeEventListener("aether:model-providers-changed", handleModelProvidersChanged);
			window.removeEventListener("aether:app-settings-changed", handleModelProvidersChanged);
		};
	}, [loadConversationModels]);

	useEffect(() => {
		void desktopApi
			.getVisionFallback()
			.then(setVisionFallback)
			.catch(() => undefined);
	}, []);

	const loadCapabilities = useCallback(async (instanceId?: string, reload = false): Promise<void> => {
		setLoadingCapabilities(true);
		setError(undefined);
		try {
			const next = reload
				? await desktopApi.reloadConversationCapabilities(instanceId)
				: await desktopApi.getConversationCapabilities(instanceId);
			if ((selectedInstanceIdRef.current ?? undefined) === instanceId) setCapabilities(next);
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : String(caught));
		} finally {
			if ((selectedInstanceIdRef.current ?? undefined) === instanceId) setLoadingCapabilities(false);
		}
	}, []);

	useEffect(() => {
		if (view !== "capabilities") {
			setLoadingCapabilities(false);
			return;
		}
		void loadCapabilities(selectedInstanceId ?? undefined);
	}, [selectedInstanceId, view, loadCapabilities]);

	const tasks = useMemo(() => {
		const normalized = taskQuery.trim().toLowerCase();
		return snapshot.tasks.filter((task) => {
			if (taskFilter !== "all" && task.status !== taskFilter) return false;
			return !normalized || `${task.title} ${task.prompt} ${task.cwd ?? ""}`.toLowerCase().includes(normalized);
		});
	}, [snapshot.tasks, taskFilter, taskQuery]);

	// Register any new instances so their position is fixed once and for all
	const knownIds = new Set(Object.keys(conversationOrder));
	const newIds = snapshot.instances.filter((i) => !knownIds.has(i.id));
	if (newIds.length > 0) {
		let seq = Object.keys(conversationOrder).length;
		const additions: Record<string, number> = {};
		for (const inst of newIds) additions[inst.id] = seq++;
		setConversationOrder((prev) => ({ ...prev, ...additions }));
	}
	const conversationList = useMemo(() => {
		const normalized = chatQuery.trim().toLowerCase();
		const filtered = snapshot.instances.filter((instance) => {
			// 群聊成员和 swarm 临时子代理会话只服务内部协同，不混进用户项目或普通会话列表。
			if (instance.id.startsWith("crew-session-")) return false;
			if (instance.label?.startsWith("swarm · ")) return false;
			if (instance.cwd?.replaceAll("\\", "/").includes("/swarm/worktrees/")) return false;
			return (
				!normalized ||
				`${instanceTitle(instance, conversationTitles[instance.id])} ${instance.cwd}`
					.toLowerCase()
					.includes(normalized)
			);
		});
		const isProject = (instance: AgentInstance) => instance.mode === "code";
		const projectFiltered = filtered.filter(isProject);
		const chatFiltered = filtered.filter((i) => !isProject(i));
		const sortByOrder = (a: AgentInstance, b: AgentInstance) =>
			(conversationOrder[a.id] ?? Infinity) - (conversationOrder[b.id] ?? Infinity);
		const rankedProjects = projectFiltered.slice().sort(sortByOrder);
		const rankedChat = chatFiltered.slice().sort(sortByOrder);
		const totalAll = rankedProjects.length + rankedChat.length;
		return {
			conversations: rankedChat,
			projects: rankedProjects,
			totalCount: totalAll,
			truncated: false,
		};
	}, [snapshot.instances, conversationTitles, chatQuery, conversationOrder]);
	const conversations = conversationList.conversations;

	const selectedTask = snapshot.tasks.find((task) => task.id === selectedTaskId);
	const taskRuns = (selectedTaskId
		? snapshot.runs.filter((run) => (run.taskId || (run as any).task_id) === selectedTaskId)
		: []
	).sort((left, right) => {
		const toSortable = (value: unknown): number => {
			if (typeof value === "number") return value;
			if (typeof value === "string") {
				const parsed = Date.parse(value);
				return Number.isNaN(parsed) ? 0 : parsed;
			}
			return 0;
		};
		const leftTime = toSortable(left.createdAt ?? (left as any).created_at);
		const rightTime = toSortable(right.createdAt ?? (right as any).created_at);
		return rightTime - leftTime;
	});
	const selectedRun = snapshot.runs.find((run) => run.id === selectedRunId) ?? taskRuns[0];
	const activeConversation = conversation?.instance?.id === selectedInstanceId ? conversation : undefined;
	const selectedAgentInstance =
		activeConversation?.instance ?? snapshot.instances.find((instance) => instance.id === selectedInstanceId);
	const activeAgentMode = selectedAgentInstance?.mode ?? preferredMode;
	const currentInstance = snapshot.instances.find((instance) => instance.id === selectedInstanceId);
	const activeCodeWorkspace =
		selectedAgentInstance?.mode === "code" ? selectedAgentInstance.cwd : (codeWorkspace ?? setup.workspace);
	const selectedWorkspace =
		activeConversation?.instance?.cwd ?? currentInstance?.cwd;
	const operationView =
		view === "memory" || view === "intelligence" || view === "daemon" || view === "git";

	const { gitStatus, gitLoading, loadGitStatus } = useGitStatus(selectedWorkspace ?? setup.workspace);
	useEffect(() => {
		setAgentOSLiveSession({
			instanceId: selectedInstanceId ?? undefined,
			workspace: selectedWorkspace ?? setup.workspace,
			isStreaming: Boolean(selectedInstanceId && isStreaming),
			runningTools: selectedInstanceId ? visibleTools : [],
		});
	}, [selectedInstanceId, selectedWorkspace, setup.workspace, isStreaming, visibleTools]);

	useEffect(() => {
		if (!selectedWorkspace) {
			setWorkspaceSummary(undefined);
			return;
		}
		let disposed = false;
		void desktopApi
			.getWorkspaceSummary(selectedWorkspace)
			.then((summary) => {
				if (!disposed) setWorkspaceSummary(summary);
			})
			.catch((caught: unknown) => {
				if (!disposed) {
					setWorkspaceSummary(undefined);
					setError(caught instanceof Error ? caught.message : String(caught));
				}
			});
		return () => {
			disposed = true;
		};
	}, [selectedWorkspace]);

	// Load agent slash commands for chat hub (not only intelligence page)
	useEffect(() => {
		if (!selectedInstanceId) {
			setConversationCommands([]);
			return;
		}
		let disposed = false;
		void desktopApi
			.getConversationCommands(selectedInstanceId)
			.then((commands) => {
				if (!disposed) setConversationCommands(commands);
			})
			.catch(() => {
				if (!disposed) setConversationCommands([]);
			});
		return () => {
			disposed = true;
		};
	}, [selectedInstanceId]);

	useEffect(() => {
		if (!selectedWorkspace) {
			if (view === "memory" || view === "chat") setWorkspaceMemory([]);
			if (view === "intelligence") {
				setWorkspaceIntelligenceRuns([]);
				setSelectedIntelligenceRunId(undefined);
				setIntelligenceDetail("");
			}
			return;
		}
		let disposed = false;
		const loadWorkspaceSurface = async (): Promise<void> => {
			try {
				if (view === "memory" || view === "chat") {
					const [entries, meta] = await Promise.all([
						desktopApi.listMemoryIndex(selectedWorkspace, memoryScope),
						desktopApi.memoryMeta(selectedWorkspace),
					]);
					if (!disposed) {
						setWorkspaceMemory(entries);
						setMemoryMeta({
							...meta.meta,
							projectCount: meta.projectCount,
							globalCount: meta.globalCount,
							archiveCount: meta.archiveCount,
							digestCount: meta.digestCount,
							latestDigest: meta.latestDigest,
							hasVectors: meta.hasVectors,
							hasLexicon: meta.hasLexicon,
							features: meta.features,
						});
					}
					return;
				}
				if (view !== "intelligence") return;
				const runs = await desktopApi.listIntelligenceRuns(selectedWorkspace);
				if (disposed) return;
				setWorkspaceIntelligenceRuns(runs);
				const latestRunId = runs[runs.length - 1];
				setSelectedIntelligenceRunId(latestRunId);
				if (!latestRunId) {
					setIntelligenceDetail("");
					return;
				}
				const detail = await desktopApi.readIntelligenceRun(selectedWorkspace, latestRunId);
				if (!disposed) setIntelligenceDetail(detail);
			} catch (caught) {
				if (!disposed) setError(caught instanceof Error ? caught.message : String(caught));
			}
		};
		const timer = view === "chat" ? window.setTimeout(() => void loadWorkspaceSurface(), 1_000) : undefined;
		if (timer === undefined) void loadWorkspaceSurface();
		return () => {
			disposed = true;
			if (timer !== undefined) window.clearTimeout(timer);
		};
	}, [view, selectedWorkspace, memoryScope]);

	async function perform(key: string, action: () => Promise<unknown>): Promise<boolean> {
		setBusy(key);
		setError(undefined);
		try {
		const result = await action();
		if (!isSuccessfulActionResult(result)) throw new Error("操作返回失败");
			await refresh();
			return true;
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : String(caught));
			return false;
		} finally {
			setBusy(undefined);
		}
	}

	async function createConversation(mode: AgentMode = preferredMode, requestedWorkspace?: string): Promise<void> {
		setBusy("new-conversation");
		setError(undefined);
		try {
			// Strict workspace boundary:
			// - Project sessions (`code`) MUST explicitly bind to a chosen project directory.
			// - General chats (`work` / `personal`) MUST NOT inherit any previous project's cwd;
			//   leaving `cwd` undefined lets the daemon place them in the dedicated chat directory.
			let workspace: string | undefined;
			if (mode === "code") {
				workspace = requestedWorkspace ?? (selectedAgentInstance?.mode === "code" ? selectedAgentInstance.cwd : codeWorkspace);
				if (!workspace) {
					workspace = await desktopApi.selectWorkspace(codeWorkspace);
					if (!workspace) return;
				}
			}
			const instance = await desktopApi.createConversation({ mode, cwd: workspace });
			setPreferredMode(mode);
			if (mode === "code") setCodeWorkspace(instance.cwd);
			// Pin selection before any refresh can race and wipe it
			selectedInstanceIdRef.current = instance.id;
			setSelectedInstanceId(instance.id);
			setConversation(createEmptyConversationSnapshot(instance));
			setOptimisticMessage(undefined);
			setView("chat");
			setSnapshot((current) => ({
				...current,
				daemonRunning: true,
				instances: [
					{
						id: instance.id,
						status: instance.status === "stopped" ? "online" : (instance.status ?? "online"),
						mode: instance.mode,
						cwd: instance.cwd,
						label: instance.label,
						sessionId: instance.sessionId,
						sessionFile: instance.sessionFile,
					},
					...current.instances.filter((entry) => entry.id !== instance.id),
				],
			}));
			// Deferred soft refresh — never clear the new selection if list lags
			window.setTimeout(() => {
				void refresh().catch(() => undefined);
			}, 400);
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : String(caught));
		} finally {
			setBusy(undefined);
		}
	}

	async function forkConversationFromPoint(options: {
		upToEntryId?: string;
		excludeTarget?: boolean;
		initialPrompt?: string;
		images?: ImageContent[];
	}): Promise<void> {
		const sourceId = selectedInstanceIdRef.current ?? selectedInstanceId;
		if (!sourceId) return;
		setBusy("new-conversation");
		setError(undefined);
		try {
			const forked = await desktopApi.forkConversation({
				sourceInstanceId: sourceId,
				upToEntryId: options.upToEntryId,
				excludeTarget: options.excludeTarget,
			});
			selectedInstanceIdRef.current = forked.id;
			setSelectedInstanceId(forked.id);
			setConversation(undefined);
			setOptimisticMessage(undefined);
			setView("chat");
			if (forked.label) {
				setConversationTitles((current) => ({ ...current, [forked.id]: forked.label! }));
			}
			setSnapshot((current) => ({
				...current,
				daemonRunning: true,
				instances: [
					{
						id: forked.id,
						status: "online",
						mode: forked.mode,
						cwd: forked.cwd,
						label: forked.label,
						sessionId: forked.sessionId,
						sessionFile: forked.sessionFile,
						createdAt: forked.createdAt,
						lastSeenAt: forked.lastSeenAt,
					},
					...current.instances.filter((entry) => entry.id !== forked.id),
				],
			}));
			const loaded = await desktopApi.getConversation(forked.id).catch(() => undefined);
			if (loaded && selectedInstanceIdRef.current === forked.id) {
				setConversation(loaded);
			}
			setBusy(undefined);
			if (options.initialPrompt?.trim() || (options.images && options.images.length > 0)) {
				await sendMessage(options.initialPrompt ?? "", options.images ?? [], [], forked.id);
			} else {
				window.setTimeout(() => {
					void refresh().catch(() => undefined);
				}, 300);
			}
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : String(caught));
			setBusy(undefined);
		}
	}

	async function sendMessage(
		message: string,
		images: ImageContent[],
		documents: DocumentAttachment[] = [],
		targetInstanceId = selectedInstanceId,
	): Promise<void> {
		setTurnMeta(undefined);
		setBusy("send-message");
		setError(undefined);
		if (targetInstanceId) settledTurnInstancesRef.current.delete(targetInstanceId);
		const prompt = messageWithDocuments(message, documents);
		const selectedConversation = conversation?.instance?.id === targetInstanceId ? conversation : undefined;
		const retryCandidate = targetInstanceId ? ambiguousSendRetriesRef.current[targetInstanceId] : undefined;
		const pending: OptimisticUserMessage = {
			instanceId: targetInstanceId,
			submissionId: reusableSubmissionId(retryCandidate, prompt, images) ?? crypto.randomUUID(),
			baselineMessageCount: selectedConversation?.messages.length ?? 0,
			message: {
				role: "user",
				content: images.length > 0 ? [{ type: "text", text: prompt }, ...images] : prompt,
				timestamp: Date.now(),
			},
		};
		sendStopGateRef.current.begin(pending.submissionId, targetInstanceId);
		setOptimisticMessage(pending);
		setTurnProgress(submittedTurnProgress(targetInstanceId ?? "pending"));
		let instanceId = targetInstanceId;
		try {
			if (!instanceId) {
				const newMode = appMode === "code" ? "code" : appMode === "personal" ? "personal" : "work";
				let workspace =
					newMode === "code"
						? (selectedAgentInstance?.mode === "code" ? selectedAgentInstance.cwd : codeWorkspace)
						: undefined;
				if (newMode === "code" && !workspace) {
					workspace = await desktopApi.selectWorkspace(codeWorkspace);
					if (!workspace) throw new Error("请选择一个项目后再发送。");
					setCodeWorkspace(workspace);
				}
				if (sendStopGateRef.current.isRequested(pending.submissionId)) {
					throw new Error("发送已停止，草稿已保留。");
				}
				const instance = await desktopApi.createConversation({ mode: newMode, cwd: workspace });
				instanceId = instance.id;
				settledTurnInstancesRef.current.delete(instance.id);
				sendStopGateRef.current.attach(pending.submissionId, instance.id);
				selectedInstanceIdRef.current = instance.id;
				setSnapshot((current) => ({
					...current,
					daemonRunning: true,
					instances: [
						{
							id: instance.id,
							status: instance.status ?? "online",
							mode: instance.mode,
							cwd: instance.cwd,
							label: instance.label,
							sessionId: instance.sessionId,
							sessionFile: instance.sessionFile,
						},
						...current.instances.filter((entry) => entry.id !== instance.id),
					],
				}));
				setSelectedInstanceId(instance.id);
				setTurnProgress((current) =>
					current?.instanceId === "pending" ? { ...current, instanceId: instance.id } : current,
				);
				setConversation(createEmptyConversationSnapshot(instance, { isStreaming: true }));
				setOptimisticMessage((current) =>
					current === pending ? { ...current, instanceId: instance.id } : current,
				);
				setView("chat");
			}
			if (!instanceId) throw new Error("未选择对话。");
			const activeInstanceId = instanceId;
			let sessionName: string | undefined;
			if (pending.baselineMessageCount === 0) {
				const cleanMsg = message.replace(/^[/@#*\s]+/, "").replace(/\s+/g, " ").trim();
				if (/ephemeral\s*subagent/i.test(cleanMsg) || cleanMsg.includes("Ephemeral") || cleanMsg.startsWith("【Ephemeral")) {
					const objMatch = cleanMsg.match(/(?:Objective|目标)[:：]\s*([^\n\r.]+)/i);
					const roleMatch = cleanMsg.match(/(?:Role|角色)[:：]\s*([^\n\r]+)/i);
					sessionName = objMatch ? `审计: ${objMatch[1].trim().slice(0, 20)}` : roleMatch ? `子任务: ${roleMatch[1].trim().slice(0, 20)}` : "后台审计任务";
				} else {
					sessionName = (cleanMsg || documents[0]?.name || "Image conversation").slice(0, 32);
				}
			}
			if (sessionName) {
				setConversationTitles((current) => ({ ...current, [activeInstanceId]: sessionName }));
				setSnapshot((current) => ({
					...current,
					instances: current.instances.map((inst) =>
						inst.id === activeInstanceId ? { ...inst, label: sessionName } : inst,
					),
				}));
			}
			if (desktopApi.isNative) {
				const connected = await desktopApi.watchConversation(activeInstanceId);
				setStreamConnectedInstanceId(connected ? activeInstanceId : undefined);
			}
			// Stop may have arrived while creating the session or subscribing to its
			// event stream. Do not admit a prompt after that request has completed.
			if (sendStopGateRef.current.isRequested(pending.submissionId)) {
				throw new Error("发送已停止，草稿已保留。");
			}
			lastStreamActivityRef.current[activeInstanceId] = Date.now();
			setStreamingInstances((prev) => new Set(prev).add(activeInstanceId));
			const reply = await desktopApi.sendMessage(
				activeInstanceId,
				prompt,
				images,
				pending.submissionId,
				sessionName,
			);
			const stopRequestedDuringSend = sendStopGateRef.current.consume(pending.submissionId);
			delete ambiguousSendRetriesRef.current[activeInstanceId];
			// Admission refused after repeated crash repairs. Do not leave the
			// optimistic message looking like a successful send.
			if (reply && typeof reply === "object" && reply.status === "restart_limited") {
				throw new Error(reply.error ?? "连续启动失败，已停止自动重试；可手动强制继续。");
			}
			if (reply && typeof reply === "object" && ["failed", "cancelled", "interrupted"].includes(String(reply.status))) {
				throw new Error(reply.error ?? (reply.status === "interrupted" ? "这条消息在守护进程重启时中断了，请确认对话记录后重新发送。" : "这条消息未能完成。"));
			}
			if (stopRequestedDuringSend) {
				// The first abort can beat prompt admission on the daemon socket. Follow
				// the successful admission with another abort so Stop cannot lose that race.
				try {
					await desktopApi.abortConversation(activeInstanceId, "user_action");
				} catch (caught) {
					setError(`停止请求尚未确认：${caught instanceof Error ? caught.message : String(caught)}`);
					const readVersion = beginConversationRead(conversationReadVersionsRef, activeInstanceId);
					void desktopApi.getConversation(activeInstanceId).then((next) => {
						if (!isLatestConversationRead(conversationReadVersionsRef, activeInstanceId, readVersion)) return;
						if (selectedInstanceIdRef.current === activeInstanceId) setConversation(next);
						setStreamingInstances((current) => {
							const updated = new Set(current);
							if (next.state?.isStreaming && next.instance?.status !== "stopped") updated.add(activeInstanceId);
							else updated.delete(activeInstanceId);
							return updated;
						});
					}).catch(() => {});
				}
			}
		} catch (caught) {
			const stopRequestedDuringFailure = sendStopGateRef.current.consume(pending.submissionId);
			let stopError: string | undefined;
			if (stopRequestedDuringFailure && instanceId) {
				try {
					await desktopApi.abortConversation(instanceId, "user_action");
				} catch (abortError) {
					stopError = abortError instanceof Error ? abortError.message : String(abortError);
				}
			}
			if (instanceId) {
				const targetId = instanceId;
				setStreamingInstances((prev) => {
					const next = new Set(prev);
					next.delete(targetId);
					return next;
				});
				clearRunningTools(targetId);
			}
			setTurnProgress(undefined);
			setOptimisticMessage((current) =>
				current === pending || current?.message === pending.message ? undefined : current,
			);
			const messageText = caught instanceof Error ? caught.message : String(caught);
			if (
				instanceId &&
				!stopRequestedDuringFailure &&
				shouldRetryIpcCall("send_message", { submissionId: pending.submissionId }, messageText)
			) {
				const retryInstanceId = instanceId;
				const retry = {
					submissionId: pending.submissionId,
					prompt,
					images,
					expiresAt: Date.now() + 5 * 60_000,
				};
				ambiguousSendRetriesRef.current[retryInstanceId] = retry;
				window.setTimeout(() => {
					if (ambiguousSendRetriesRef.current[retryInstanceId]?.submissionId === retry.submissionId) {
						delete ambiguousSendRetriesRef.current[retryInstanceId];
					}
				}, 5 * 60_000);
			} else if (instanceId) {
				delete ambiguousSendRetriesRef.current[instanceId];
			}
			if (stopError) setError(`发送结果不确定，停止请求也未确认：${stopError}`);
			else if (!stopRequestedDuringFailure && !/已停止|aborted|abort/i.test(messageText)) setError(messageText);
			throw caught;
		} finally {
			sendStopGateRef.current.finish(pending.submissionId);
			setBusy(undefined);
		}
	}

	async function retryLastTurn(targetEntryId?: string): Promise<void> {
		const instanceId = selectedInstanceIdRef.current ?? selectedInstanceId;
		if (!instanceId) return;
		if (streamingInstances.has(instanceId) || dispatchingInstances.has(instanceId)) return;
		const rollbackConversation = conversation?.instance?.id === instanceId ? conversation : undefined;
		const rollbackCursor = entryCursorRef.current[instanceId];
		const rollbackCache = conversationCacheRef.current[instanceId];
		const submissionId = crypto.randomUUID();
		settledTurnInstancesRef.current.delete(instanceId);
		setTurnMeta(undefined);
		setBusy("send-message");
		setError(undefined);
		sendStopGateRef.current.begin(submissionId, instanceId);
		clearRunningTools(instanceId);
		setSettledTools([]);
		liveStreamRef.current[instanceId] = { text: "" };
		delete entryCursorRef.current[instanceId];
		delete conversationCacheRef.current[instanceId];
		setConversation((current) => {
			if (!current || current.instance.id !== instanceId) return current;
			const trimmed = trimMessagesAfterLastUser(current.messages);
			return {
				...current,
				lastEntryId: trimmed[trimmed.length - 1]?.entryId,
				state: { ...current.state, isStreaming: true, messageCount: trimmed.length },
				messages: trimmed,
			};
		});
		setTurnProgress(submittedTurnProgress(instanceId));
		try {
			if (desktopApi.isNative) {
				const connected = await desktopApi.watchConversation(instanceId);
				setStreamConnectedInstanceId(connected ? instanceId : undefined);
			}
			if (sendStopGateRef.current.isRequested(submissionId)) {
				throw new Error("重试已停止。");
			}
			lastStreamActivityRef.current[instanceId] = Date.now();
			setStreamingInstances((prev) => new Set(prev).add(instanceId));
			const journalTargetEntryId =
				targetEntryId && !targetEntryId.startsWith(LIVE_STREAM_ENTRY_PREFIX)
					? targetEntryId
					: undefined;
			const reply = await desktopApi.retryLastTurn({
				instanceId,
				submissionId,
				...(journalTargetEntryId ? { targetEntryId: journalTargetEntryId } : {}),
			});
			const stopRequestedDuringRetry = sendStopGateRef.current.consume(submissionId);
			if (reply && typeof reply === "object" && reply.status === "restart_limited") {
				throw new Error(reply.error ?? "连续启动失败，已停止自动重试；可手动强制继续。");
			}
			if (reply && typeof reply === "object" && ["failed", "cancelled", "interrupted"].includes(String(reply.status))) {
				throw new Error(reply.error ?? "重试未能完成。");
			}
			if (stopRequestedDuringRetry) {
				try {
					await desktopApi.abortConversation(instanceId, "user_action");
				} catch (caught) {
					setError(`停止请求尚未确认：${caught instanceof Error ? caught.message : String(caught)}`);
					const readVersion = beginConversationRead(conversationReadVersionsRef, instanceId);
					void desktopApi.getConversation(instanceId).then((next) => {
						if (!isLatestConversationRead(conversationReadVersionsRef, instanceId, readVersion)) return;
						if (selectedInstanceIdRef.current === instanceId) setConversation(next);
						setStreamingInstances((current) => {
							const updated = new Set(current);
							if (next.state?.isStreaming && next.instance?.status !== "stopped") updated.add(instanceId);
							else updated.delete(instanceId);
							return updated;
						});
					}).catch(() => {});
				}
			}
		} catch (caught) {
			const stopRequestedDuringFailure = sendStopGateRef.current.consume(submissionId);
			let stopError: string | undefined;
			if (stopRequestedDuringFailure) {
				try {
					await desktopApi.abortConversation(instanceId, "user_action");
				} catch (abortError) {
					stopError = abortError instanceof Error ? abortError.message : String(abortError);
				}
			}
			setStreamingInstances((prev) => {
				const next = new Set(prev);
				next.delete(instanceId);
				return next;
			});
			clearRunningTools(instanceId);
			setTurnProgress(undefined);
			if (rollbackCursor !== undefined) entryCursorRef.current[instanceId] = rollbackCursor;
			if (rollbackCache !== undefined) conversationCacheRef.current[instanceId] = rollbackCache;
			if (rollbackConversation) {
				setConversation((current) =>
					current?.instance?.id === instanceId ? rollbackConversation : current,
				);
			}
			const messageText = caught instanceof Error ? caught.message : String(caught);
			if (stopError) setError(`重试结果不确定，停止请求也未确认：${stopError}`);
			else if (!stopRequestedDuringFailure && !/已停止|aborted|abort/i.test(messageText)) setError(messageText);
			throw caught;
		} finally {
			sendStopGateRef.current.finish(submissionId);
			setBusy(undefined);
		}
	}

	async function sendTodayPrompt(prompt: string): Promise<void> {
		try {
			await sendMessage(prompt, []);
			setView("chat");
		} catch (caught) {
			// sendMessage may already have navigated to chat while creating a
			// conversation, so this notice must outlive the Today surface.
			setError(`发送失败，今日草稿已保留，可返回「今日」重试：${caught instanceof Error ? caught.message : String(caught)}`);
			throw caught;
		}
	}

	async function dispatchConversation(message: string, targets: { label: string; model: string }[]): Promise<void> {
		const instanceId = selectedInstanceIdRef.current ?? selectedInstanceId;
		if (!instanceId) throw new Error("未选择对话。");
		settledTurnInstancesRef.current.delete(instanceId);
		const requestId = crypto.randomUUID();
		dispatchRequestByInstanceRef.current[instanceId] = requestId;
		sendStopGateRef.current.begin(requestId, instanceId);
		setDispatchingInstances((current) => new Set(current).add(instanceId));
		try {
			await desktopApi.conversationDispatch(instanceId, message, targets);
			if (sendStopGateRef.current.consume(requestId)) {
				try {
					await desktopApi.abortConversation(instanceId, "user_action");
				} catch (caught) {
					throw new Error(`停止请求尚未确认：${caught instanceof Error ? caught.message : String(caught)}`);
				}
				throw new Error("发送已停止，草稿已保留。");
			}
		} catch (caught) {
			if (sendStopGateRef.current.consume(requestId)) {
				try {
					await desktopApi.abortConversation(instanceId, "user_action");
				} catch (abortError) {
					setError(`调度结果不确定，停止请求也未确认：${abortError instanceof Error ? abortError.message : String(abortError)}`);
				}
			}
			setDispatchingInstances((current) => {
				const next = new Set(current);
				next.delete(instanceId);
				return next;
			});
			throw caught;
		} finally {
			sendStopGateRef.current.finish(requestId);
			if (dispatchRequestByInstanceRef.current[instanceId] === requestId) {
				delete dispatchRequestByInstanceRef.current[instanceId];
			}
		}
	}

	async function steerMessage(message: string, images: ImageContent[] = [], documents: DocumentAttachment[] = []): Promise<void> {
		const instanceId = selectedInstanceIdRef.current ?? selectedInstanceId;
		if (!instanceId) throw new Error("未选择对话。");
		const requestId = crypto.randomUUID();
		sendStopGateRef.current.begin(requestId, instanceId);
		try {
			if (sendStopGateRef.current.isRequested(requestId)) throw new Error("发送已停止，草稿已保留。");
			await desktopApi.steerConversation(instanceId, messageWithDocuments(message, documents), images);
			if (sendStopGateRef.current.consume(requestId)) {
				try {
					await desktopApi.abortConversation(instanceId, "user_action");
				} catch (abortError) {
					throw new Error(`停止请求尚未确认：${abortError instanceof Error ? abortError.message : String(abortError)}`);
				}
				throw new Error("发送已停止，草稿已保留。");
			}
		} catch (caught) {
			let stopError: string | undefined;
			if (sendStopGateRef.current.consume(requestId)) {
				try {
					await desktopApi.abortConversation(instanceId, "user_action");
				} catch (abortError) {
					stopError = abortError instanceof Error ? abortError.message : String(abortError);
				}
			}
			const messageText = caught instanceof Error ? caught.message : String(caught);
			if (stopError) setError(`发送结果不确定，停止请求也未确认：${stopError}`);
			else if (!/已停止|aborted|abort/i.test(messageText)) setError(messageText);
			throw caught;
		} finally {
			sendStopGateRef.current.finish(requestId);
		}
	}

	async function followUpMessage(message: string, images: ImageContent[] = [], documents: DocumentAttachment[] = []): Promise<void> {
		const instanceId = selectedInstanceIdRef.current ?? selectedInstanceId;
		if (!instanceId) throw new Error("未选择对话。");
		const requestId = crypto.randomUUID();
		sendStopGateRef.current.begin(requestId, instanceId);
		try {
			if (sendStopGateRef.current.isRequested(requestId)) throw new Error("发送已停止，草稿已保留。");
			const reply = await desktopApi.followUpConversation(instanceId, messageWithDocuments(message, documents), images);
			if (sendStopGateRef.current.consume(requestId)) {
				try {
					await desktopApi.abortConversation(instanceId, "user_action");
				} catch (abortError) {
					throw new Error(`停止请求尚未确认：${abortError instanceof Error ? abortError.message : String(abortError)}`);
				}
				syncQueuedFollowUps(instanceId);
				throw new Error("发送已停止，草稿已保留。");
			}
			// D4b: `follow_up` answers with `started` when the turn begins now and
			// `queued` + position when it is parked behind the running turn. A full
			// queue throws above and becomes the error banner — never a silent
			// success. Only `queued` needs a surface here: `started` is covered by
			// the ordinary streaming indicator.
			const outcome = parseFollowUpReply(reply);
			if (outcome.status === "queued") {
				bumpQueuedFollowUpRevision(instanceId);
				updateQueuedFollowUps((current) => ({
					...current,
					[instanceId]: { position: outcome.position, durable: outcome.durable },
				}));
			} else {
				clearQueuedFollowUp(instanceId);
			}
		} catch (caught) {
			let stopError: string | undefined;
			if (sendStopGateRef.current.consume(requestId)) {
				try {
					await desktopApi.abortConversation(instanceId, "user_action");
				} catch (abortError) {
					stopError = abortError instanceof Error ? abortError.message : String(abortError);
				}
			}
			// A rejected follow-up (for example, a full queue) says nothing about
			// messages already parked in the daemon. Reconcile the badge from the
			// authoritative queue snapshot instead of hiding those pending turns.
			syncQueuedFollowUps(instanceId);
			const messageText = caught instanceof Error ? caught.message : String(caught);
			if (stopError) setError(`发送结果不确定，停止请求也未确认：${stopError}`);
			else setError(messageText);
			throw caught;
		} finally {
			sendStopGateRef.current.finish(requestId);
		}
	}

	/**
	 * Drop the "排队中 #N" acknowledgement for one instance. Local-only: it says
	 * nothing about the daemon's queue, which is the single owner of that state.
	 */
	function clearQueuedFollowUp(instanceId: string): void {
		bumpQueuedFollowUpRevision(instanceId);
		updateQueuedFollowUps((current) => {
			if (!(instanceId in current)) return current;
			const next = { ...current };
			delete next[instanceId];
			return next;
		});
	}

	function updateQueuedFollowUps(
		update: (current: Record<string, { position?: number; durable?: boolean; uncertain?: boolean }>) =>
			Record<string, { position?: number; durable?: boolean; uncertain?: boolean }>,
	): void {
		const next = update(queuedFollowUpsRef.current);
		queuedFollowUpsRef.current = next;
		setQueuedFollowUps(next);
	}

	function bumpQueuedFollowUpRevision(instanceId: string): number {
		const revision = (queuedFollowUpRevisionsRef.current[instanceId] ?? 0) + 1;
		queuedFollowUpRevisionsRef.current[instanceId] = revision;
		return revision;
	}

	/** Reconcile the local acknowledgement with the daemon's live queue. */
	function syncQueuedFollowUps(
		instanceId: string,
		onSnapshot?: (snapshot: ConversationWatchSnapshot) => void,
	): void {
		const revision = queuedFollowUpRevisionsRef.current[instanceId] ?? 0;
		const sync = (queuedFollowUpSyncsRef.current[instanceId] ?? 0) + 1;
		queuedFollowUpSyncsRef.current[instanceId] = sync;
		void desktopApi.getConversationWatchState(instanceId).then((state) => {
			if (selectedInstanceIdRef.current !== instanceId) return;
			if (!shouldApplyFollowUpSnapshot(
				revision,
				queuedFollowUpRevisionsRef.current[instanceId] ?? 0,
				sync,
				queuedFollowUpSyncsRef.current[instanceId] ?? 0,
			)) return;
			const snapshot = state?.snapshot;
			if (!snapshot) return;
			const pending = snapshot.pendingFollowUps;
			if (typeof pending === "number") {
				bumpQueuedFollowUpRevision(instanceId);
				updateQueuedFollowUps((current) => {
					const reconciled = reconcileQueuedFollowUp(current[instanceId], pending);
					if (!reconciled) {
						if (!(instanceId in current)) return current;
						const next = { ...current };
						delete next[instanceId];
						return next;
					}
					return { ...current, [instanceId]: reconciled };
				});
			}
			onSnapshot?.(snapshot);
		}).catch(() => {});
	}

	function selectConversation(instanceId: string): void {
		const cached = conversationCacheRef.current[instanceId];
		setOptimisticMessage(undefined);
		setTurnProgress(undefined);
		setTurnMeta(undefined);
		clearRunningTools();
		selectedInstanceIdRef.current = instanceId;
		if (cached) reconcileDispatchingFromSnapshot(instanceId, cached.state?.isDispatching);
		setConversation(cached);
		setSelectedInstanceId(instanceId);
		// An idle session may still have parked work after a failed start. Events
		// for unselected sessions are ignored, so always reconcile on selection.
		syncQueuedFollowUps(instanceId);
	}

	function reconcileDispatchingFromSnapshot(instanceId: string, isDispatching: boolean | null | undefined): void {
		// A pre-acceptance snapshot must not erase the optimistic in-flight state.
		if (typeof isDispatching !== "boolean" || dispatchRequestByInstanceRef.current[instanceId]) return;
		setDispatchingInstances((current) => {
			if (current.has(instanceId) === isDispatching) return current;
			const next = new Set(current);
			if (isDispatching) next.add(instanceId);
			else next.delete(instanceId);
			return next;
		});
	}

	function abortConversation(reason = "user_action"): void {
		const instanceId = selectedInstanceIdRef.current;
		const pendingSends = sendStopGateRef.current.request(instanceId);
		if (!instanceId) {
			// A first prompt may still be creating its session. Mark it stopped now;
			// sendMessage will see the gate before it submits that prompt.
			setOptimisticMessage(undefined);
			setTurnProgress(undefined);
			if (pendingSends === 0) setBusy((current) => (current === "send-message" ? undefined : current));
			return;
		}
		const wasStreaming = streamingInstances.has(instanceId) || dispatchingInstances.has(instanceId) ||
			(conversation?.instance?.id === instanceId && Boolean(conversation.state?.isStreaming));
		const previouslyQueued = queuedFollowUpsRef.current[instanceId];
		console.log(`[App:abortConversation] Triggered for instance ${instanceId}, reason: ${reason}`);
		// Stopping drops the daemon's queue for this session, so the parked-message
		// badge has to go with it (the daemon also emits `follow_up_dropped`).
		clearQueuedFollowUp(instanceId);
		setStreamingInstances((prev) => {
			const next = new Set(prev);
			next.delete(instanceId);
			return next;
		});
		setDispatchingInstances((prev) => {
			const next = new Set(prev);
			next.delete(instanceId);
			return next;
		});
		setOptimisticMessage(undefined);
		setTurnProgress(undefined);
		clearRunningTools(instanceId);
		if (pendingSends === 0) setBusy((current) => (current === "send-message" ? undefined : current));
		setConversation((current) => {
			if (!current || current.instance.id !== instanceId) return current;
			const next = { ...current, state: { ...current.state, isStreaming: false } };
			conversationCacheRef.current[instanceId] = next;
			return next;
		});
		void desktopApi.abortConversation(instanceId, reason).catch((caught: unknown) => {
			// The optimistic stop is only final if the daemon accepted it. If IPC
			// failed, restore authoritative turn state and any still-parked work.
			if (wasStreaming) {
				lastStreamActivityRef.current[instanceId] = Date.now();
				setStreamingInstances((current) => new Set(current).add(instanceId));
				if (dispatchingInstances.has(instanceId)) {
					setDispatchingInstances((current) => new Set(current).add(instanceId));
				}
			}
			if (previouslyQueued) {
				bumpQueuedFollowUpRevision(instanceId);
				updateQueuedFollowUps((current) => ({
					...current,
					[instanceId]: { ...previouslyQueued, uncertain: true },
				}));
			}
			const readVersion = beginConversationRead(conversationReadVersionsRef, instanceId);
			void desktopApi.getConversation(instanceId).then((next) => {
				if (!isLatestConversationRead(conversationReadVersionsRef, instanceId, readVersion)) return;
				if (selectedInstanceIdRef.current === instanceId) setConversation(next);
				setStreamingInstances((current) => {
					const updated = new Set(current);
					if (next.state?.isStreaming && next.instance?.status !== "stopped") updated.add(instanceId);
					else updated.delete(instanceId);
					return updated;
				});
				if (next.state?.isStreaming && next.instance?.status !== "stopped") {
					lastStreamActivityRef.current[instanceId] = Date.now();
				}
			}).catch(() => {});
			syncQueuedFollowUps(instanceId);
			setError(caught instanceof Error ? caught.message : String(caught));
		});
	}

	async function changeConversationMode(mode: AgentMode): Promise<void> {
		if (selectedAgentInstance?.mode === mode || (!selectedAgentInstance && preferredMode === mode)) return;
		let workspace: string | undefined;
		if (mode === "code") {
			workspace = await desktopApi.selectWorkspace(codeWorkspace ?? selectedAgentInstance?.cwd ?? setup.workspace);
			if (!workspace) return;
			setCodeWorkspace(workspace);
		}
		setPreferredMode(mode);
		if (selectedAgentInstance) await createConversation(mode, workspace);
	}

	async function changeCodeWorkspace(): Promise<void> {
		const workspace = await desktopApi.selectWorkspace(
			selectedAgentInstance?.cwd ?? codeWorkspace ?? setup.workspace,
		);
		if (!workspace) return;
		setCodeWorkspace(workspace);
		setPreferredMode("code");
		if (selectedAgentInstance) await createConversation("code", workspace);
	}

	async function handleSwitchConversationWorkspace(targetCwd?: string): Promise<void> {
		const instanceId = selectedInstanceId;
		if (!instanceId) return;
		try {
			const res = await desktopApi.setConversationWorkspace(instanceId, targetCwd);
			const newCwd = targetCwd ? (res?.cwd || targetCwd) : undefined;
			setSnapshot((current) => ({
				...current,
				instances: current.instances.map((entry) =>
					entry.id === instanceId ? { ...entry, cwd: newCwd } : entry,
				),
			}));
			setConversation((current) => {
				if (!current || current.instance.id !== instanceId) return current;
				return {
					...current,
					instance: {
						...current.instance,
						cwd: newCwd,
					},
				};
			});
			// Git state follows the rendered workspace; do not refresh via an old closure.
			if (!newCwd) setWorkspaceSummary(undefined);
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : String(caught));
		}
	}

	function handleModeChange(nextMode: AppMode): void {
		setAppMode(nextMode);
		setView("chat");
		const targetAgentMode = nextMode === "code" ? "code" : nextMode === "personal" ? "personal" : "work";
		setPreferredMode(targetAgentMode);
		if (selectedAgentInstance?.mode === targetAgentMode) return;
		// Find the most recent conversation matching the target view
		const candidates = snapshot.instances.filter((i) => {
			if (i.status === "error") return false;
			return i.mode === targetAgentMode;
		});
		const match = candidates
			.sort((a, b) => (conversationOrder[a.id] ?? Infinity) - (conversationOrder[b.id] ?? Infinity))
			.at(-1);
		if (match) {
			selectedInstanceIdRef.current = match.id;
			setConversation(conversationCacheRef.current[match.id]);
			setSelectedInstanceId(match.id);
			setView("chat");
		} else {
			selectedInstanceIdRef.current = undefined;
			setSelectedInstanceId(undefined);
			setConversation(undefined);
		}
	}

	async function renameSelectedConversation(name: string): Promise<void> {
		if (!renamingConversation) return;
		const instance = renamingConversation;
		const trimmedName = name.trim();
		setRenamingConversation(undefined);
		setConversationTitles((current) => ({ ...current, [instance.id]: trimmedName }));
		setSnapshot((prev) => ({
			...prev,
			instances: prev.instances.map((inst) =>
				inst.id === instance.id ? { ...inst, label: trimmedName } : inst,
			),
		}));
		setConversation((current) =>
			current?.instance.id === instance.id
				? {
						...current,
						instance: { ...current.instance, label: trimmedName },
						state: { ...current.state, sessionName: trimmedName },
					}
				: current,
		);
		await perform("rename-conversation", () => desktopApi.renameConversation(instance.id, trimmedName));
	}

	function exportSelectedConversation(): void {
		if (!conversation) {
			setError("没有可导出的对话。");
			return;
		}
		exportAndDownloadConversation(conversation);
	}

	const handleNewConversation = useCallback(() => {
		const isCode = appMode === "code";
		const targetAgentMode: AgentMode = isCode ? "code" : "work";
		const targetAppMode: AppMode = isCode ? "code" : "chat";
		const targetWorkspace = isCode
			? (selectedAgentInstance?.mode === "code" ? selectedAgentInstance.cwd : codeWorkspace)
			: undefined;
		setAppMode(targetAppMode);
		setPreferredMode(targetAgentMode);
		clearRunningTools();
		void createConversation(targetAgentMode, targetWorkspace);
	}, [appMode, codeWorkspace, selectedAgentInstance, clearRunningTools, createConversation]);
	const appEventHandlersRef = useRef({
		onNewConversation: handleNewConversation,
		selectConversation,
		sendMessage,
	});
	appEventHandlersRef.current = { onNewConversation: handleNewConversation, selectConversation, sendMessage };

	const handleKeyboardAbort = useCallback((source: "escape" | "cmd_dot") => {
		const el = typeof document !== "undefined" ? document.activeElement : null;
		const activeDesc = el ? `${el.tagName.toLowerCase()}${el.className ? "." + String(el.className).split(" ")[0] : ""}` : "none";
		abortConversation(`keyboard_${source} (focused: ${activeDesc})`);
	}, []);

	const handleButtonAbort = useCallback(() => {
		abortConversation("click_stop_button");
	}, []);

	useGlobalKeybindings({
		onNewConversation: handleNewConversation,
		onToggleSidebar: supportsMainNavigation(view) ? () => setSidebarOpen((prev) => !prev) : undefined,
		onAbort: handleKeyboardAbort,
		onOpenSettings: openSettings,
		onExportMarkdown: exportSelectedConversation,
		onToggleGit: () => setView((prev) => (prev === "git" ? "chat" : "git")),
		onOpenShortcuts: () => setShowShortcutsDialog((prev) => !prev),
		onToggleTheme: () => toggleThemeMode(),
		isWorking,
	});

	useEffect(() => {
		initTheme();
	}, []);

	useEffect(() => {
		const unsubNavigate = desktopApi.onNavigate((targetView) => {
			if (isView(targetView)) {
				setView(normalizeView(targetView));
			}
		});
		const unsubNew = desktopApi.onNewConversation(() => {
			appEventHandlersRef.current.onNewConversation();
			setView("chat");
		});
		const unsubPrefill = desktopApi.onComposerPrefill?.((draft) => {
			setView("chat");
			setComposerDraftRequest({
				id: Date.now().toString(),
				text: draft.text,
				images: draft.images,
			});
		});
		const unsubSend = desktopApi.onSendMessage?.((payload) => {
			setView("chat");
			void appEventHandlersRef.current.sendMessage(payload.text, payload.images || []).catch(() => undefined);
		});
		const unsubSelect = (window as any).aether?.onSelectConversation?.((id: string) => {
			appEventHandlersRef.current.selectConversation(id);
			setView("chat");
		});
		return () => {
			unsubNavigate();
			unsubSelect?.();
			unsubNew();
			unsubPrefill?.();
			unsubSend?.();
		};
	}, []);

	async function deleteSelectedConversation(): Promise<void> {
		if (!deletingConversation) return;
		const instanceId = deletingConversation.id;
		const targetToDelete = deletingConversation;

		// Immediately dismiss dialog and optimistically remove conversation from state
		setDeletingConversation(undefined);
		draftStore.clearDraft(instanceId);
		setConversationTitles((current) => {
			const next = { ...current };
			delete next[instanceId];
			return next;
		});
		setPendingConversationUiRequests((current) => current.filter((pending) => pending.instanceId !== instanceId));
		setSnapshot((prev) => ({
			...prev,
			instances: prev.instances.filter((inst) => inst.id !== instanceId),
		}));
		if (selectedInstanceId === instanceId) {
			setConversation(undefined);
			setOptimisticMessage(undefined);
			setSelectedInstanceId((current) => {
				if (current !== instanceId) return current;
				const remaining = snapshot.instances.filter((inst) => inst.id !== instanceId);
				return remaining[0]?.id;
			});
		}

		const success = await perform("delete-conversation", () => desktopApi.deleteConversation(instanceId));
		if (!success) {
			// Rollback on failure
			setSnapshot((prev) => ({
				...prev,
				instances: [...prev.instances, targetToDelete],
			}));
		}
	}

	async function removeSelectedProject(): Promise<void> {
		if (!removingProject) return;
		const target = removingProject;
		const targetIds = new Set(target.instances.map((i) => i.id));
		const backupInstances = [...target.instances];

		// Immediately dismiss dialog and optimistically clean up state
		setRemovingProject(undefined);

		// Clear drafts for all project sessions


		// Clean up titles and pending conversation UI requests
		setConversationTitles((current) => {
			const next = { ...current };
			for (const inst of target.instances) {
				delete next[inst.id];
			}
			return next;
		});
		setPendingConversationUiRequests((current) =>
			current.filter((pending) => !targetIds.has(pending.instanceId)),
		);

		// Optimistically filter instances from snapshot
		setSnapshot((prev) => ({
			...prev,
			instances: prev.instances.filter((inst) => !targetIds.has(inst.id)),
		}));

		// If active session belonged to this project, switch away cleanly
		if (selectedInstanceId && targetIds.has(selectedInstanceId)) {
			setConversation(undefined);
			setOptimisticMessage(undefined);
			setSelectedInstanceId((current) => {
				if (!current || !targetIds.has(current)) return current;
				const remaining = snapshot.instances.filter((inst) => !targetIds.has(inst.id));
				return remaining[0]?.id;
			});
		}

		// Reset codeWorkspace if it pointed to the removed project
		if (codeWorkspace === target.cwd) {
			setCodeWorkspace(undefined);
			window.localStorage.removeItem("aether-code-workspace");
		}

		// Concurrently remove each conversation from daemon
		setBusy("remove-project");
		const results = await Promise.allSettled(target.instances.map(async (inst) => {
const deleted = await desktopApi.deleteConversation(inst.id);
if (!deleted) throw new Error("delete_conversation returned false");
return deleted;
}));
		setBusy(undefined);

		const failedIds = new Set(results ? results.flatMap((result, index) => result.status === "rejected" ? [target.instances[index].id] : []) : target.instances.map((inst) => inst.id));
		for (const inst of target.instances) if (!failedIds.has(inst.id)) draftStore.clearDraft(inst.id);
		if (failedIds.size) {
			setSnapshot((prev) => ({ ...prev, instances: [...prev.instances.filter((inst) => !failedIds.has(inst.id)), ...backupInstances.filter((inst) => failedIds.has(inst.id))] }));
			setError(`${failedIds.size} 个会话删除失败，已保留其草稿和会话`);
			if (codeWorkspace === target.cwd) { setCodeWorkspace(target.cwd); window.localStorage.setItem("aether-code-workspace", target.cwd); }
		}
	}

	async function loadLog(run: TaskRun, stream: "stdout" | "stderr"): Promise<void> {
		const requestId = ++logRequestId.current;
		setSelectedRunId(run.id);
		setLog(undefined);
		setBusy(`log-${stream}`);
		try {
			const result = await desktopApi.readRunLog(run.id, stream);
			if (requestId === logRequestId.current) setLog(result);
		} catch (caught) {
			if (requestId === logRequestId.current) setError(caught instanceof Error ? caught.message : String(caught));
		} finally {
			if (requestId === logRequestId.current) setBusy(undefined);
		}
	}

	const loadTaskRunTrace = useCallback(async (runId: string): Promise<void> => {
		try {
			const result = await desktopApi.listTaskRunTraceEvents(runId);
			setTaskRunTraceEvents(result.events);
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : String(caught));
		}
	}, []);

	async function updateConversationConfiguration(
		key: string,
		action: (instanceId: string) => Promise<ConversationState>,
	): Promise<void> {
		if (!selectedInstanceId) return;
		const instanceId = selectedInstanceId;
		setBusy(key);
		setError(undefined);
		try {
			const state = await action(instanceId);
			setConversation((current) => {
				if (!current || current.instance?.id !== instanceId) return current;
				const mergedState: ConversationState =
					typeof state === "object" && state !== null
						? {
								...current.state,
								...state,
								model: (state as any).model
									? { ...current.state?.model, ...(state as any).model }
									: current.state?.model,
						  }
						: current.state;
				return { ...current, state: mergedState };
			});
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : String(caught));
		} finally {
			setBusy(undefined);
		}
	}

	async function respondToConversationUi(response: ConversationUiResponse): Promise<void> {
		const pending = pendingConversationUiRequests.find((item) => item.request.id === response.id);
		if (!pending || respondingConversationUiRequestId) return;
		setRespondingConversationUiRequestId(response.id);
		setError(undefined);
		try {
			await desktopApi.respondConversationUi(pending.instanceId, response);
			setPendingConversationUiRequests((current) => current.filter((item) => item.request.id !== response.id));
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : String(caught));
		} finally {
			setRespondingConversationUiRequestId(undefined);
		}
	}

	async function mutateCapabilities(
		key: string,
		action: (instanceId: string) => Promise<ConversationCapabilities>,
	): Promise<void> {
		const instanceId = selectedInstanceId ?? "";
		setBusy(key);
		setError(undefined);
		try {
			const next = await action(instanceId);
			setCapabilities(next);
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : String(caught));
		} finally {
			setBusy(undefined);
		}
	}

	async function refreshMemory(): Promise<void> {
		if (!selectedWorkspace && memoryScope === "project") {
			setError("Select a conversation workspace first.");
			return;
		}
		setBusy("memory-refresh");
		setError(undefined);
		try {
			const cwd = selectedWorkspace || (await desktopApi.defaultWorkspace());
			const [entries, meta] = await Promise.all([
				desktopApi.listMemoryIndex(cwd, memoryScope),
				desktopApi.memoryMeta(cwd),
			]);
			setWorkspaceMemory(entries);
			setMemoryMeta({
				...meta.meta,
				projectCount: meta.projectCount,
				globalCount: meta.globalCount,
				archiveCount: meta.archiveCount,
				digestCount: meta.digestCount,
				latestDigest: meta.latestDigest,
				hasVectors: meta.hasVectors,
				hasLexicon: meta.hasLexicon,
				features: meta.features,
			});
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : String(caught));
		} finally {
			setBusy(undefined);
		}
	}

	async function runMemoryMaintain(): Promise<void> {
		const cwd = selectedWorkspace || (await desktopApi.defaultWorkspace().catch(() => undefined));
		if (!cwd) {
			setError("先选中一个对话或工作区。");
			return;
		}
		if (await perform("memory-maintain", () => desktopApi.maintainMemory(cwd))) {
			await refreshMemory();
		}
	}

	async function saveMemory(): Promise<void> {
		if (!selectedWorkspace && memoryScope === "project") {
			setError("先选中一个对话，再写入记忆。");
			return;
		}
		const cwd = selectedWorkspace || (await desktopApi.defaultWorkspace());
		const body = memoryDraft.body?.trim() || memoryDraft.value;
		if (
			await perform("write-memory", () =>
				desktopApi.writeMemoryEntry(cwd, memoryDraft.type, memoryDraft.key, memoryDraft.value, body, memoryScope),
			)
		) {
			await refreshMemory();
			setMemoryDraft((current) => ({ ...current, key: "", value: "", body: "" }));
		}
	}

	async function saveMemoryEntry(memoryType: string, key: string, value: string): Promise<void> {
		if (!selectedWorkspace && memoryScope === "project") {
			setError("先选中一个对话，再写入记忆。");
			return;
		}
		const cwd = selectedWorkspace || (await desktopApi.defaultWorkspace());
		if (
			await perform("write-memory", () =>
				desktopApi.writeMemoryEntry(cwd, memoryType, key, value, value, memoryScope),
			)
		) {
			await refreshMemory();
		}
	}

	function rememberFromChat(text: string): void {
		const body = text.trim();
		if (!body) {
			setError("没有可记住的内容。");
			return;
		}
		setQuickSaveMemoryText(body);
	}

	function openTaskFromChat(prompt: string): void {
		const trimmed = prompt.trim();
		const title = trimmed.length === 0 ? "" : trimmed.length > 40 ? `${trimmed.slice(0, 38)}…` : trimmed;
		setTaskPrefill({ title, prompt: trimmed });
		setShowCreateTask(true);
	}

	async function deleteMemory(memoryType: string, key: string): Promise<void> {
		const cwd = selectedWorkspace || (await desktopApi.defaultWorkspace().catch(() => undefined));
		if (!cwd) return;
		if (await perform("delete-memory", () => desktopApi.deleteMemoryEntry(cwd, memoryType, key, memoryScope))) {
			await refreshMemory();
		}
	}

	async function refreshIntelligence(): Promise<void> {
		if (!selectedWorkspace) {
			setError("Select a conversation workspace first.");
			return;
		}
		setBusy("intelligence-refresh");
		setError(undefined);
		try {
			const [runs, commands] = await Promise.all([
				desktopApi.listIntelligenceRuns(selectedWorkspace),
				selectedInstanceId ? desktopApi.getConversationCommands(selectedInstanceId) : Promise.resolve([]),
			]);
			setWorkspaceIntelligenceRuns(runs);
			setConversationCommands(commands);
			const currentRunId =
				selectedIntelligenceRunId && runs.includes(selectedIntelligenceRunId)
					? selectedIntelligenceRunId
					: runs[runs.length - 1];
			setSelectedIntelligenceRunId(currentRunId);
			setIntelligenceDetail(
				currentRunId ? await desktopApi.readIntelligenceRun(selectedWorkspace, currentRunId) : "",
			);
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : String(caught));
		} finally {
			setBusy(undefined);
		}
	}

	async function loadIntelligenceRun(runId: string): Promise<void> {
		if (!selectedWorkspace) return;
		setSelectedIntelligenceRunId(runId);
		setBusy("intelligence-detail");
		setError(undefined);
		try {
			setIntelligenceDetail(await desktopApi.readIntelligenceRun(selectedWorkspace, runId));
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : String(caught));
		} finally {
			setBusy(undefined);
		}
	}

	function openCapabilityPrompt(prompt: string): void {
		setComposerDraftRequest({ id: crypto.randomUUID(), text: prompt });
		setView("chat");
	}

	async function refreshCurrentViewData(): Promise<void> {
		if (view === "capabilities") {
			await loadCapabilities(selectedInstanceId ?? undefined, true);
			return;
		}
		if (view === "memory") {
			await refreshMemory();
			return;
		}
		if (view === "intelligence") {
			await refreshIntelligence();
			return;
		}
		await refresh();
		if (view !== "chat") return;
		const instanceId = selectedInstanceIdRef.current;
		if (!instanceId) return;
		const readVersion = beginConversationRead(conversationReadVersionsRef, instanceId);
		try {
			const next = await desktopApi.getConversation(instanceId);
			if (!isLatestConversationRead(conversationReadVersionsRef, instanceId, readVersion)) return;
			if (!next.state?.isStreaming && !streamingInstances.has(instanceId)) {
				next.messages = next.messages.map((m) => {
					if (!m.toolCalls?.some((tc) => tc.status === "running")) return m;
					return {
						...m,
						toolCalls: m.toolCalls.map((tc) =>
							tc.status === "running" ? { ...tc, status: "error", result: "Aborted." } : tc
						),
					};
				});
			}
			if (selectedInstanceIdRef.current === instanceId) setConversation(next);
		} catch (caught) {
			if (isLatestConversationRead(conversationReadVersionsRef, instanceId, readVersion)) {
				setError(caught instanceof Error ? caught.message : String(caught));
			}
		}
	}

	refreshCurrentViewRef.current = refreshCurrentViewData;

	useEffect(() => {
		const unsubRefresh = desktopApi.onRefreshData(() => {
			void refreshCurrentViewRef.current();
		});
		const unsubDaemonStatus = desktopApi.onDaemonStatus?.((status) => {
			if (status === "connected") {
				void refreshCurrentViewRef.current();
			}
		});
		return () => {
			unsubRefresh();
			unsubDaemonStatus?.();
		};
	}, []);


	let pageContent: ReactNode = null;
	let mainContent: ReactNode;
	if (view === "today") {
		// Agent OS 主屏：世界状态（我知道 / 我在做 / 我建议），Chat 退居为指令仪器。
		pageContent = (
			<NowSurface
				workspace={selectedWorkspace ?? setup.workspace}
				gitStatus={gitStatus}
				gitLoading={gitLoading}
				userProfile={userProfile}
				instanceId={selectedInstanceId ?? undefined}
					onNavigate={(next) => setView(next)}
					onSendPrompt={sendTodayPrompt}
					sending={busy === "send-message"}
					onRefreshGit={() => void loadGitStatus()}
					onOpenSettings={openSettings}
				/>
		);
	} else if (view === "capabilities") {
		pageContent = (
			<CapabilitiesSurface
				conversation={conversation}
				capabilities={capabilities}
				loading={loadingCapabilities}
				busy={busy}
				onClose={closeSettings}
				onCapabilitiesChange={setCapabilities}
				onReload={async () => {
					await loadCapabilities(selectedInstanceId ?? undefined, true);
					await desktopApi.getSnapshot().then(setSnapshot).catch(() => {});
				}}
				onUseSkill={(name) => openCapabilityPrompt(`/skill:${name} `)}
				onInstallPackage={(marketPackage) => {
					const isPackageSource =
						marketPackage.source.startsWith("npm:") || marketPackage.source.startsWith("git:");
					if (marketPackage.kind === "skills" && !isPackageSource) {
						const skillId = marketPackage.id.replace(/^skill-/, "");
						void mutateCapabilities(`install-market-${marketPackage.id}`, (instanceId) =>
							desktopApi.installSkill({
								id: skillId,
								name: marketPackage.name,
								description: marketPackage.description,
								content: marketPackage.skillContent,
								instanceId: instanceId || undefined,
							}),
						);
						return;
					}
					void mutateCapabilities(`install-market-${marketPackage.id}`, (instanceId) =>
						desktopApi.installConversationPackage(instanceId || undefined, marketPackage.source),
					);
				}}
				onInstallSkill={(skill) => {
					const skillId = skill.id.replace(/^skill-/, "");
					void mutateCapabilities(`install-market-${skill.id}`, (instanceId) =>
						desktopApi.installSkill({
							id: skillId,
							name: skill.name,
							description: skill.description,
							content: skill.skillContent,
							instanceId: instanceId || undefined,
						}),
					);
				}}
				onRemoveSkill={(id) => {
					const skillId = id.replace(/^skill-/, "").replace(/^skill:/, "");
					void mutateCapabilities(`remove-skill-${skillId}`, (instanceId) =>
						desktopApi.removeSkill({ id: skillId, instanceId: instanceId || undefined }),
					);
				}}
				onRemovePackage={(source) => {
					if (source.startsWith("skill:")) {
						const skillId = source.replace(/^skill:/, "");
						void mutateCapabilities(`remove-skill-${skillId}`, (instanceId) =>
							desktopApi.removeSkill({ id: skillId, instanceId: instanceId || undefined }),
						);
						return;
					}
					void mutateCapabilities(`remove-${source}`, (instanceId) =>
						desktopApi.removeConversationPackage(instanceId || undefined, source),
					);
				}}
			/>
		);
	} else if (view === "git") {
		pageContent = (
			<GitSurface
				cwd={selectedWorkspace ?? setup.workspace}
				gitStatus={gitStatus}
				loading={gitLoading}
				onRefresh={() => void loadGitStatus()}
				onClose={() => setView("chat")}
			/>
		);
	} else if (view === "tasks") {
		pageContent = (
			<TasksSurface
				tasks={tasks}
				taskCount={snapshot.tasks.length}
				selectedTask={selectedTask}
				taskRuns={taskRuns}
				selectedRun={selectedRun}
				traceEvents={taskRunTraceEvents}
				filter={taskFilter}
				query={taskQuery}
				log={log}
				busy={busy}
				onFilterChange={setTaskFilter}
				onQueryChange={setTaskQuery}
				onSelectTask={(taskId) => {
					setSelectedTaskId(taskId);
					setSelectedRunId(undefined);
					setLog(undefined);
				}}
				onSelectRun={(runId) => {
					setSelectedRunId(runId);
					setLog(undefined);
				}}
				onNew={() => setShowCreateTask(true)}
				onOpenSidebar={() => setSidebarOpen(true)}
				onClose={() => setView("chat")}
				onRun={(taskId) => perform("run", () => desktopApi.runTask(taskId))}
				onResume={(runId) => perform("resume", () => desktopApi.resumeTaskRun(runId))}
				onPause={(taskId, paused) => perform("pause", () => desktopApi.setTaskPaused(taskId, paused))}
				onDelete={(taskId) => perform("delete", () => desktopApi.deleteTask(taskId))}
				onCancel={(runId) => perform("cancel", () => desktopApi.cancelRun(runId))}
				onLoadLog={loadLog}
				onLoadTrace={loadTaskRunTrace}
			/>
		);
	} else if (view === "memory") {
		pageContent = (
			<MemorySurface
				workspace={selectedWorkspace}
				entries={workspaceMemory}
				draft={memoryDraft}
				scope={memoryScope}
				meta={memoryMeta}
				busy={busy}
				onOpenSidebar={() => setSidebarOpen(true)}
				onClose={() => setView("chat")}
				onRefresh={() => void refreshMemory()}
				onScopeChange={(scope) => {
					setMemoryScope(scope);
					queueMicrotask(() => void refreshMemory());
				}}
				onMaintain={() => void runMemoryMaintain()}
				onDraftChange={(field, value) => setMemoryDraft((current) => ({ ...current, [field]: value }))}
				onSave={() => void saveMemory()}
				onSaveEntry={(memoryType, key, value) => void saveMemoryEntry(memoryType, key, value)}
				onDelete={(memoryType, key) => void deleteMemory(memoryType, key)}
			/>
		);
	} else if (view === "intelligence") {
		pageContent = (
			<IntelligenceSurface
				workspace={selectedWorkspace}
				runs={workspaceIntelligenceRuns}
				commands={conversationCommands}
				selectedRunId={selectedIntelligenceRunId}
				detail={intelligenceDetail}
				busy={busy}
				onOpenSidebar={() => setSidebarOpen(true)}
				onClose={() => setView("chat")}
				onRefresh={() => void refreshIntelligence()}
				onSelectRun={(runId) => void loadIntelligenceRun(runId)}
			/>
		);
	} else if (view === "daemon") {
		pageContent = (
			<DaemonSurface
				snapshot={snapshot}
				busy={busy}
				onOpenSidebar={() => setSidebarOpen(true)}
				onClose={() => setView("chat")}
				onStart={() => void perform("daemon-start", desktopApi.startDaemon)}
				onStop={() => void perform("daemon-stop", desktopApi.stopDaemon)}
				onRestart={() => void perform("daemon-restart", desktopApi.restartDaemon)}
				onStopInstance={(instanceId) =>
					void perform("stop-instance", () => desktopApi.stopInstance(instanceId))
				}
				onPruneStopped={() => void perform("prune-stopped", desktopApi.pruneStoppedInstances)}
			/>
		);
	} else if (view === "goals") {
		pageContent = (
			<GoalsSurface
				workspace={selectedWorkspace}
				tasks={snapshot.tasks}
				taskRuns={snapshot.runs}
				onSelectTask={(taskId) => {
					setSelectedTaskId(taskId);
					setSelectedRunId(undefined);
					setView("tasks");
				}}
				onCreateGoalTask={(goalId) => {
					setTaskPrefill({ goalId });
					setShowCreateTask(true);
				}}
				onStartGoalWork={(goalTitle) => {
					setView("chat");
					setComposerDraftRequest({
						id: crypto.randomUUID(),
						text: `请针对主线目标【${goalTitle}】制定推进方案并开始执行。`,
					});
				}}
				onClose={() => setView("today")}
			/>
		);
	} else if (view === "projects") {
		pageContent = (
						<ProjectsSurface
							projects={conversationList.projects}
							conversationTitles={conversationTitles}
							activeWorkspace={selectedWorkspace}
				onOpenProject={(instanceId) => {
					setView("chat");
					const project = snapshot.instances.find((instance) => instance.id === instanceId);
					setAppMode("code");
					setPreferredMode("code");
					if (project?.cwd) setCodeWorkspace(project.cwd);
					selectConversation(instanceId);
				}}
				onNewProjectSession={(workspace) => {
					setView("chat");
					setAppMode("code");
					setPreferredMode("code");
					setCodeWorkspace(workspace);
					clearRunningTools();
					void createConversation("code", workspace);
				}}
				onSelectProjectFolder={async () => {
					const ws = await desktopApi.selectWorkspace(selectedWorkspace);
					if (ws) {
						setView("chat");
						setAppMode("code");
						setPreferredMode("code");
						setCodeWorkspace(ws);
						clearRunningTools();
						void createConversation("code", ws);
					}
				}}
			/>
		);
	} else if (view === "activity") {
		pageContent = (
			<ActivitySurface
				cwd={selectedWorkspace ?? setup.workspace}
				gitStatus={gitStatus}
				loading={gitLoading}
				onRefresh={() => void loadGitStatus()}
				onClose={() => setView("today")}
			/>
		);
	} else if (view === "agent") {
		pageContent = (
			<AgentSurface
				safetyStatus={null}
				snapshot={snapshot}
				selectedInstanceId={selectedInstanceId}
				onClose={() => setView("today")}
				onNavigate={(next) => setView(next as View)}
			/>
		);
	}

	const inlineConversationUiRequest =
		view === "chat" ? selectedConversationUiRequest : undefined;

	mainContent = (
		<ReferenceWorkspacePreview
			activeView={view}
			customContent={
				pageContent ? (
					<Suspense fallback={<div className="surface-loading-fallback">正在加载页面…</div>}>
						{pageContent}
					</Suspense>
				) : null
			}
			pendingUiRequest={inlineConversationUiRequest?.request}
			respondingUiRequest={
				inlineConversationUiRequest
					? respondingConversationUiRequestId === inlineConversationUiRequest.request.id
					: false
			}
			onRespondUiRequest={respondToConversationUi}
			projectInstances={conversationList.projects}
			chatInstances={conversations}
			selectedInstanceId={selectedInstanceId}
			conversation={conversation}
			conversationTitles={conversationTitles}
			workspaceSummary={workspaceSummary}
			runningTools={visibleTools}
			taskRuns={snapshot.runs}
			toolDurations={toolDurations}
			turnProgress={turnProgress}
			turnMeta={turnMeta && turnMeta.instanceId === selectedInstanceId ? turnMeta.message : undefined}
			todoState={todoState}
			optimisticMessage={
				optimisticMessage &&
				(optimisticMessage.instanceId === undefined || optimisticMessage.instanceId === selectedInstanceId)
					? optimisticMessage.message
					: undefined
			}
			memoryEntries={workspaceMemory}
			memoryCount={memoryMeta.projectCount ?? workspaceMemory.length}
			stats={conversationStats}
			providerBalance={providerBalance}
			modelOptions={conversationModels}
			visionFallback={visionFallback}
			loadingModels={loadingConversationModels}
			configuring={busy === "set-model" || busy === "set-thinking"}
			sending={busy === "send-message"}
			dispatching={Boolean(selectedInstanceId && dispatchingInstances.has(selectedInstanceId))}
			streaming={isStreaming}
			queuedFollowUp={selectedInstanceId ? queuedFollowUps[selectedInstanceId] : undefined}
			appMode={appMode}
			sidebarOpen={sidebarOpen}
			userProfile={userProfile}
			onToggleSidebar={() => setSidebarOpen((prev) => !prev)}
			onCollapseSidebar={() => setSidebarOpen(false)}
			onSelectConversation={(instanceId) => {
				// 打开具体会话 → 进入对话面板（Today 已是 Agent OS 主屏，不再等同 Chat）
				setView("chat");
				setAppMode("chat");
				setPreferredMode("work");
				selectConversation(instanceId);
			}}
			onOpenProject={(instanceId) => {
				setView("chat");
				const project = snapshot.instances.find((instance) => instance.id === instanceId);
				setAppMode("code");
				setPreferredMode("code");
				if (project?.cwd) setCodeWorkspace(project.cwd);
				selectConversation(instanceId);
			}}
			onNewProjectSession={(workspace) => {
				setView("chat");
				setAppMode("code");
				setPreferredMode("code");
				setCodeWorkspace(workspace);
				clearRunningTools();
				void createConversation("code", workspace);
			}}
			onNewConversation={() => {
				setView("chat");
				setAppMode("chat");
				setPreferredMode("work");
				clearRunningTools();
				void createConversation("work");
			}}
			onForkConversation={forkConversationFromPoint}
			onOpenSettings={openSettings}
			onOpenShortcuts={() => setShowShortcutsDialog((prev) => !prev)}
			onSend={sendMessage}
			onRetry={retryLastTurn}
			onDispatch={dispatchConversation}
			onSteer={steerMessage}
			onFollowUp={followUpMessage}
			onAbort={handleButtonAbort}
			onRenameConversation={(target) => {
				const inst = target ?? selectedAgentInstance;
				if (inst) setRenamingConversation(inst);
			}}
			onExportConversation={exportSelectedConversation}
			onDeleteConversation={(target) => {
				const inst = target ?? selectedAgentInstance;
				if (inst) setDeletingConversation(inst);
			}}
			onRemoveProject={(target) => {
				setRemovingProject(target);
			}}
			onRemember={(text) => rememberFromChat(text)}
			onCreateTaskFromChat={openTaskFromChat}
			onModelChange={(model) =>
				void updateConversationConfiguration("set-model", async (instanceId) => {
					const res = await desktopApi.setConversationModel(instanceId, model.provider, model.id);
					if (modelSupportsReasoning(model)) {
						const highest = getHighestThinkingLevel(model);
						await desktopApi.setConversationThinkingLevel(instanceId, highest).catch(() => {});
					}
					return {
						...res,
						model: {
							provider: model.provider,
							id: model.id,
							name: model.name,
							contextWindow: model.contextWindow,
							maxTokens: model.maxTokens,
							reasoning: modelSupportsReasoning(model),
						},
					} as ConversationState;
				})
			}
			onThinkingLevelChange={(level) =>
				void updateConversationConfiguration("set-thinking", (instanceId) =>
					desktopApi.setConversationThinkingLevel(instanceId, level),
				)
			}
			onAppModeChange={handleModeChange}
			slashCommands={conversationCommands}
			gitStatus={gitStatus}
			gitLoading={gitLoading}
			onRefreshGit={loadGitStatus}
			onOpenGit={() => setView("git")}
			onNavigate={(next) => setView(next)}
			onSwitchWorkspace={handleSwitchConversationWorkspace}
			prefillDraft={composerDraftRequest}
		/>
	);


	return (
		<FilePreviewContext.Provider value={filePreviewContextValue}>
			{jevConfirmations.length > 0 && <div className="jev-confirmation-stack" aria-live="assertive">
				{jevConfirmations.map((request) => <JevConfirmationCard
					key={request.requestId}
					request={request}
					busy={respondingJevConfirmation === request.requestId}
					now={Date.now()}
					onRespond={(approved, remember) => void respondToJevConfirmation(request, approved, remember)}
				/>)}
			</div>}
			{providerRetry && providerRetry.instanceId === selectedInstanceId && (
				<div className="pi-provider-retry-pill" role="status" aria-live="polite">
					<span className="pi-provider-retry-dot" aria-hidden="true" />
					<span>{providerRetry.message}</span>
					{providerRetry.retryUntil && providerRetry.retryUntil > retryNowMs && (
						<span className="pi-provider-retry-countdown">
							剩余 {Math.max(1, Math.ceil((providerRetry.retryUntil - retryNowMs) / 1000))}s
						</span>
					)}
					<button
						type="button"
						className="icon-button quiet"
						title="隐藏重试提示"
						aria-label="隐藏重试提示"
						onClick={() => setProviderRetry(undefined)}
					>
						<X size={13} />
					</button>
				</div>
			)}
			{extensionNotice && (
				<div className={`notice-banner ${extensionNotice.type}`} style={{ position: "fixed", top: 12, right: 24, zIndex: 9999, maxWidth: 460 }}>
					<Bell size={15} />
					<span>{extensionNotice.message}</span>
					<button
						className="icon-button quiet"
						title="关闭通知"
						aria-label="关闭通知"
						onClick={() => setExtensionNotice(undefined)}
					>
						<X size={15} />
					</button>
				</div>
			)}
			{error && (
				<div className="error-banner" style={{ position: "fixed", top: 12, right: 24, zIndex: 9999, maxWidth: 460 }}>
					<span>{error}</span>
					<button
						className="icon-button quiet"
						title="关闭错误"
						aria-label="关闭错误"
						onClick={() => setError(undefined)}
					>
						<X size={15} />
					</button>
				</div>
			)}
			{mainContent}

			{showCreateTask && (
				<CreateTaskDialog
					busy={busy === "create-task"}
					initialTitle={taskPrefill.title}
					initialPrompt={taskPrefill.prompt}
					initialGoalId={taskPrefill.goalId}
					initialCwd={selectedWorkspace ?? ""}
					onClose={() => {
						setShowCreateTask(false);
						setTaskPrefill({});
					}}
					onCreate={async (input) => {
						if (await perform("create-task", () => desktopApi.createTask(input))) {
							setShowCreateTask(false);
							setTaskPrefill({});
						}
					}}
				/>
			)}

			{quickSaveMemoryText !== null && (
				<QuickSaveMemoryDialog
					initialText={quickSaveMemoryText}
					workspace={selectedWorkspace}
					busy={busy === "write-memory"}
					onClose={() => setQuickSaveMemoryText(null)}
					onSave={async (entry) => {
						const cwd =
							(entry.scope === "project" ? selectedWorkspace : undefined) ||
							(await desktopApi.defaultWorkspace().catch(() => ""));
						if (
							await perform("write-memory", () =>
								desktopApi.writeMemoryEntry(
									cwd,
									entry.type,
									entry.key,
									entry.value,
									entry.body,
									entry.scope,
								),
							)
						) {
							await refreshMemory();
							setExtensionNotice({
								id: `mem-${Date.now()}`,
								type: "info",
								message: `已记入长期记忆 [${entry.scope === "global" ? "全局" : "项目"}]: ${entry.key}`,
							});
						}
					}}
				/>
			)}

			{renamingConversation && (
				<RenameConversationDialog
					conversation={renamingConversation}
					busy={busy === "rename-conversation"}
					onClose={() => setRenamingConversation(undefined)}
					onRename={renameSelectedConversation}
				/>
			)}


			{authDialog && (
				<ProviderAuthDialog
					auth={authDialog}
					busy={false}
					onClose={() => setAuthDialog(undefined)}
					onOpenUrl={(url) => {
						void desktopApi.openExternal(url).catch((caught: unknown) => {
							setError(caught instanceof Error ? caught.message : String(caught));
						});
					}}
					onDone={() => setAuthDialog(undefined)}
				/>
			)}

			{deletingConversation && (
				<DeleteConversationDialog
					conversation={deletingConversation}
					busy={busy === "delete-conversation"}
					onClose={() => setDeletingConversation(undefined)}
					onDelete={deleteSelectedConversation}
				/>
			)}

			{removingProject && (
				<DeleteProjectDialog
					target={removingProject}
					busy={busy === "remove-project"}
					onClose={() => setRemovingProject(undefined)}
					onDelete={removeSelectedProject}
				/>
			)}

			<ShortcutsDialog
				isOpen={showShortcutsDialog}
				onClose={() => setShowShortcutsDialog(false)}
			/>

			{activeConversationUiRequest && !inlineConversationUiRequest && (
				<ConversationUiDialog
					key={activeConversationUiRequest.request.id}
					request={activeConversationUiRequest.request}
					busy={respondingConversationUiRequestId === activeConversationUiRequest.request.id}
					onRespond={respondToConversationUi}
				/>
			)}

			{previewFileRequest && (
				<FilePreviewDialog
					request={previewFileRequest}
					workspace={selectedWorkspace ?? codeWorkspace ?? setup.workspace}
					onClose={() => setPreviewFileRequest(null)}
				/>
			)}
		</FilePreviewContext.Provider>
	);
}
