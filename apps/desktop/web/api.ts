import { isMacOS } from "./lib/platform";
import { shouldRetryIpcCall } from "./lib/ipc-retry-policy";
import type { FollowUpReply } from "./lib/follow-up-queue";
import type { SwarmActivitySnapshot, SwarmAdoption, SwarmSnapshot, SwarmWorktreeInfo } from "./lib/swarm-types";
import type { SpeechInputEvent } from "./lib/speech-recognition";
import type {
	AppSettings,
	ActionCardRecord,
	PersonalMemoryRecord,
	PersonalGoalRecord,
	MemoryGraphSnapshot,
	SleepConsolidationResult,
	TodayBriefing,
	SafetyStatus,
	DecisionMetrics,
	DiscreteDecisionAction,
} from "./lib/app-types";
import type { AppAuthState, AppCatalogEntry, HomeDigest, PendingApproval } from "./types";

export type CapabilitySecurityRecords = {
	principals: Array<{ id: string; kind: "user" | "agent" | "system"; ownerId: string | null; createdAt: string; disabledAt: string | null; displayName?: string | null }>;
	mandates: Array<{ id: string; principalId: string; ownerId: string; sessionId?: string; parentMandateId?: string | null; source: string; objectiveDigest: string; workspaceRoot: string; policyRevision: number; state: string; issuedAt: string; expiresAt: string; closedAt?: string }>;
	grants: Array<{ id: string; principalId: string; mandateId: string; mandateSource: string; workspaceRoot: string; capability: string; scopePath: string; issuerId: string; issuedAt: string; expiresAt: string; revokedAt?: string; revokeReason?: string }>;
	actions: Array<{ id: string; mandateId: string; capability: string; action: string; resource: string; argumentsDigest: string; policyRevision: number; state: string; decisionReason: string; requestedAt: string; decidedAt: string | null; completedAt: string | null }>;
	approvals: Array<{ id: string; authorizationId: string; sessionId: string; toolName: string; riskScore: number; state: string; requestedAt: string; expiresAt: string; decidedAt?: string }>;
	audit: Array<{ id: string; actorId: string; eventType: string; resourceId: string | null; details: Record<string, unknown>; createdAt: string }>;
};

export type GatewayExecutionHistoryRecord = {
	id: string;
	status: "running" | "succeeded" | "failed" | "cancelled" | "interrupted";
	mandateId: string | null;
	sessionId: string | null;
	workspaceRoot: string | null;
	createdAt: string;
	updatedAt: string;
	result: { success: boolean; message: string; result: string | null; tokensUsed: number; durationMs: number } | null;
};

export type WorldObservationInput = import("../../node-daemon/src/contracts").WorldObservationInputContract;

export type WorldEntityRecord = {
	id: string;
	entityType: string;
	displayName?: string | null;
	lastObservedAt?: string;
	attributes?: Array<{ attribute: string; value: unknown; observedAt?: string }>;
};

export type WorkspaceWorldSummary = {
	workspace: string;
	displayName: string;
	observedAt: string;
	comparedWith?: string;
	attributes: Record<string, unknown>;
	changes: Array<{ attribute: string; from: unknown; to: unknown }>;
	relations?: Array<{ predicate: "has_active_session"; objectType: "agent_session"; count: number }>;
};

export type WorldRetentionPolicy = {
	entityType: string;
	authorizationScope: string;
	retentionMs: number;
	updatedAt: string;
};

export type WorldLiveSnapshot = {
	memory: {
		totalBytes: number;
		freePercent: number;
		sampleSource: string;
		topProcesses: Array<{ name: string; pid: number; rssMb: number; processCount: number }>;
		observedAt: string;
	} | null;
	disk: {
		totalGb: number;
		availableGb: number;
		usedPercent: number;
		mountPoint: string;
		observedAt: string;
	} | null;
	battery: {
		hasBattery: boolean;
		percent: number | null;
		charging: boolean;
		powerSource: "ac" | "battery" | "unknown";
		observedAt: string;
	} | null;
	frontmostApp: {
		appName: string;
		observedAt: string;
	} | null;
	recentDownloads: {
		count: number;
		files: Array<{ name: string; path: string; sizeBytes: number; modifiedAt: string }>;
		observedAt: string;
	} | null;
	workspaces: WorkspaceWorldSummary[];
	recentObservations: Array<{
		id: string;
		source: string;
		entityId: string;
		entityType: string;
		displayName: string;
		authorizationScope: string;
		observedAt: string;
	}>;
	entityCount: number;
	updatedAt: string;
};

export type RuntimeTriggerRule = {
	id?: string;
	name: string;
	topic: string;
	match?: Record<string, unknown>;
	action?: Record<string, unknown>;
	debounceMs?: number;
	cooldownMs?: number;
	enabled?: boolean;
	revision?: number;
};
import type {
	AgentInstance,
	AgnesImageRequest,
	AgnesImageResult,
	AgnesMediaCapabilities,
	AgnesVideoRequest,
	AgnesVideoResult,
	ArchivedMemoryEntry,
	AutoPilotTask,
	AvailableModel,
	ConversationCapabilities,
	ConversationModelOption,
	ConversationSnapshot,
	ConversationState,
	ConversationStats,
	ConversationUiResponse,
	CreateConversationInput,
	CreateTaskInput,
	CustomMarketplaceRepoRecord,
	DesktopSnapshot,
	DocumentTextExtractionInput,
	DocumentTextExtractionResult,
	FetchedMarketplaceRepo,
	GitBranch,
	GitFileChange,
	GitFileStatus,
	GitStatusResult,
	ImageContent,
	ImportSkillResult,
	McpConnectorAudit,
	McpServerFormConfig,
	McpServerProbeResult,
	MediaSaveInput,
	ModelProbeResult,
	ModelProviderConfig,
	PortProcessInfo,
	ProviderPingResult,
	SkillContentDetail,
	SystemTelemetryData,
	TaskDefinition,
	TaskRun,
	TaskRunTraceEvent,
	TaskStepRun,
	ThinkingLevel,
	TodoState,
	VisionFallbackConfig,
	VisionFallbackModel,
	WorkspaceFileContent,
	WorkspaceSummary,
	ProjectPreviewDetection,
	ProjectPreviewState,
} from "./types";

export type DaemonStatus = "connected" | "reconnecting" | "disconnected";

export interface UserProfile {
	nickname?: string;
	avatar?: string;
	avatarEmoji?: string;
	avatarUrl?: string;
	synced?: boolean;
	updatedAt?: string;
	userRole?: string;
	userHabits?: string;
	assistantName?: string;
	assistantRole?: string;
	tone?: "concise" | "professional" | "friendly" | "custom";
	customTonePrompt?: string;
	codeStyle?: string;
	responseLanguage?: string;
}

type AetherBridge = {
	isNative: boolean;
	invoke: (channel: string, args?: unknown) => Promise<unknown>;
	onConversationEvent: (handler: (payload: { instanceId: string; event: unknown }) => void) => () => void;
	onRefreshData: (handler: () => void) => () => void;
	onSpeechEvent: (handler: (event: SpeechInputEvent) => void) => () => void;
	onDaemonRestartDeferred: (handler: () => void) => () => void;
	onDaemonStatus?: (handler: (status: DaemonStatus) => void) => () => void;
	onNavigate?: (handler: (view: string, extra?: unknown) => void) => () => void;
	onNewConversation?: (handler: () => void) => () => void;
	onComposerPrefill?: (handler: (draft: { text: string; images?: string[] }) => void) => () => void;
	onSendMessage?: (handler: (payload: { text: string; images?: any[] }) => void) => () => void;
	onAutoPilotEvent?: (handler: (payload: { task: AutoPilotTask }) => void) => () => void;
	onRuntimeUpdateProgress?: (handler: (progress: RuntimeUpdateProgress) => void) => () => void;
	onOAuthCallback?: (handler: (payload: { hash: string }) => void) => () => void;
	onSelectConversation?: (handler: (instanceId: string) => void) => () => void;
	emitSelectConversation?: (instanceId: string) => void;
	onIslandState?: (handler: (payload: { expanded: boolean }) => void) => () => void;
	onThemeSync?: (handler: (payload: { mode: string; flavor?: string }) => void) => () => void;
};

function bridge(): AetherBridge | undefined {
	if (typeof window === "undefined") return undefined;
	return (window as unknown as { aether?: AetherBridge }).aether;
}

const isNative = Boolean(bridge()?.isNative);

function cleanIpcError(error: unknown): Error {
	const raw = error instanceof Error ? error.message : String(error ?? "Unknown IPC error");
	const cleaned = raw.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, "").trim();
	if (error instanceof Error && cleaned === error.message) return error;
	return new Error(cleaned || raw);
}

async function call<T>(channel: string, args?: unknown, maxRetries = 4): Promise<T> {
	const api = bridge();
	if (!api) throw new Error("AetherOS desktop bridge unavailable. Launch with Electron.");

	let delay = 350;
	for (let attempt = 0; attempt <= maxRetries; attempt++) {
		try {
			return (await api.invoke(channel, args)) as T;
		} catch (error: any) {
			const message = error?.message || String(error);
			if (shouldRetryIpcCall(channel, args, message) && attempt < maxRetries) {
				await new Promise((resolve) => setTimeout(resolve, delay));
				delay *= 2;
				continue;
			}
			throw cleanIpcError(error);
		}
	}
	throw new Error(`IPC call ${channel} failed after retries`);
}

export interface CloudSyncStatus {
	configured: boolean;
	signedIn: boolean;
	authRequired: boolean;
	lastSyncAt?: string | null;
	lastError?: string | null;
	partial?: string;
	pushed: number;
	pulled: number;
	passphraseSet: boolean;
}

export interface ConversationWatchSnapshot {
	pendingFollowUps?: number;
	running?: boolean;
	turnId?: string | number;
	turnKey?: string;
	step?: number;
	maxSteps?: number;
	streamingText?: string;
	streamingReasoning?: string;
	tools?: Array<{
		toolCallId?: string;
		toolName?: string;
		args?: unknown;
		status?: string;
		partialResult?: unknown;
		result?: unknown;
		isError?: boolean;
	}>;
}

export interface LanStatus {
	/** Whether the LAN WebSocket server is enabled in app_settings.json. */
	enabled: boolean;
	port: number;
	pairedDevices: number;
	/** The pending pairing code, or null when none has been issued. */
	code: string | null;
}

export interface JevConfirmationResponse {
	accepted: boolean;
}

export interface RetryLastTurnReply {
	type: "retry";
	status: "started" | "duplicate" | "failed" | "cancelled" | "interrupted" | "restart_limited";
	submissionId: string;
	sessionId: string;
	userEntryId: string;
	removedEntryIds: string[];
	error?: string;
}

export const desktopApi = {
	restoreMemoryRevision: (memoryId:string,revisionId:string,cwd:string,version:string) => call<{ok:boolean}>("restore_memory_revision",{memoryId,revisionId,cwd,version}),
	memoryGovernance: (cwd: string) => call<Array<{id:string;key:string;type:string;scope:string;version:string;ownerAgent:string|null;visibility:string|null;agents:string[];revisions:number}>>("memory_governance",{cwd}),
	setMemoryAccess: (memoryId:string,ownerAgent:string,visibility:string,agents:string[]) => call<{ok:boolean}>("set_memory_access",{memoryId,ownerAgent,visibility,agents}),
	memoryRevisionHistory: (memoryId:string,cwd:string) => call<Array<{id:string;value:string;body:string|null;confidence:number|null;recordedAt:string;revisionNumber:number;attributionType:string;attributionScope:string;attributionScopeId:string|null;evidenceJson:string}>>("memory_revision_history",{memoryId,cwd}),
	isNative,
	getSnapshot: (opts?: { includeStopped?: boolean }) =>
		call<DesktopSnapshot>("get_snapshot", { includeStopped: Boolean(opts?.includeStopped) }),
	getConversation: (instanceId: string, sinceEntryId?: string) =>
		call<ConversationSnapshot>("get_conversation", { instanceId, sinceEntryId }),
	getConversationStats: (instanceId: string) => call<ConversationStats>("get_conversation_stats", { instanceId }),
	getProviderBalance: (provider: string) =>
		call<{ currency: string; totalBalance: number } | null>("get_provider_balance", { provider }),
	getSessionTodo: (instanceId: string) => call<TodoState | null>("get_session_todo", { instanceId }),
	// Real journal entries (last N), not a stub: each row is
	// `{ seq, timestamp, type, role, summary, truncated }`.
	getSessionEvents: (instanceId: string, limit = 20) => call<any[]>("get_session_events", { instanceId, limit }),
	getConversationModels: (instanceId: string) =>
		call<ConversationModelOption[]>("get_conversation_models", { instanceId }),
	getConversationCapabilities: (instanceId?: string) =>
		call<ConversationCapabilities>("get_conversation_capabilities", instanceId ? { instanceId } : {}),
	getMcpConfiguration: () => call<{ content: string }>("get_mcp_config"),
	listMcpServers: () => call<{ servers: McpServerFormConfig[]; diagnostics: string[] }>("list_mcp_servers"),
	saveMcpConfiguration: (content: string, instanceId?: string) =>
		call<ConversationCapabilities>("save_mcp_config", { content, instanceId }),
	upsertMcpServer: (server: McpServerFormConfig, previousName?: string, instanceId?: string) =>
		call<ConversationCapabilities>("upsert_mcp_server", { server, previousName, instanceId }),
	deleteMcpServer: (serverName: string, instanceId?: string) =>
		call<ConversationCapabilities>("delete_mcp_server", { serverName, instanceId }),
	toggleMcpServer: (serverName: string, enabled: boolean, instanceId?: string) =>
		call<ConversationCapabilities>("toggle_mcp_server", { serverName, enabled, instanceId }),
	testMcpServer: (serverName: string, instanceId?: string) =>
		call<McpServerProbeResult>("test_mcp_server", { serverName, instanceId }, 1),
	auditMcpConnectors: (instanceId?: string, options?: { perServerTimeoutMs?: number; probe?: boolean }) =>
		call<McpConnectorAudit>("audit_mcp_connectors", { instanceId, ...options }, 5),
	mcpPoolHealth: () =>
		call<{ poolSize: number; entries: Array<{ key: string; warm: boolean; activeLeases: number; toolCount: number; broken: boolean; hasIdleTimer: boolean }>; cooldowns: Array<{ key: string; error: string; retryAt: number }> }>("mcp_pool_health"),
	authorizeMcpServer: (serverName: string) =>
		call<{ status: "authorized" | "redirect"; authorizeUrl?: string }>("authorize_mcp_server", { serverName }, 1),
	clearMcpAuthorization: (serverName: string) => call<boolean>("clear_mcp_authorization", { serverName }, 1),
	listAppCatalog: () => call<{ apps: AppCatalogEntry[]; redirectUri?: string }>("list_app_catalog"),
	getHomeDigest: (params?: { forceRefresh?: boolean }) =>
		call<HomeDigest>("home_digest", params, 2),
	listPendingApprovals: (sessionId?: string) =>
		call<{ approvals: PendingApproval[]; diagnostics?: { sockets: number; globalSubscribers: number; watchingHomeDigest: number } }>(
			"list_pending_approvals",
			{ instanceId: sessionId },
			2,
		),
	listPendingUiRequests: (sessionId?: string) =>
		call<{ requests: Array<{ sessionId: string; event: Record<string, unknown> }> }>(
			"list_pending_ui_requests",
			{ instanceId: sessionId },
			2,
		),
	watchHomeDigest: () => call<boolean>("home_digest_watch", undefined, 1),
	unwatchHomeDigest: () => call<boolean>("home_digest_unwatch", undefined, 1),
	saveAppCredentials: (appId: string, clientId: string, clientSecret?: string) =>
		call<{ apps: AppCatalogEntry[] }>("save_app_credentials", { appId, clientId, clientSecret }),
	saveAppMailbox: (appId: string, account: string, authCode: string) =>
		call<{ apps: AppCatalogEntry[] }>("save_app_mailbox", { appId, account, authCode }),
	saveAppToken: (appId: string, token: string) =>
		call<{ apps: AppCatalogEntry[] }>("save_app_token", { appId, token }),
	authorizeApp: (appId: string) => call<{ authorizeUrl: string; redirectUri: string }>("authorize_app", { appId }),
	connectRemoteApp: (appId: string) =>
		call<{ status: "authorized" | "redirect"; authorizeUrl?: string; opened?: boolean; openError?: string }>("connect_remote_app", { appId }, 1),
	openExternalUrl: (url: string) => call<boolean>("open_external_url", { url }),
	appAuthorizationStatus: (appId: string) => call<{ state: AppAuthState; error?: string }>("app_authorization_status", { appId }),
	disconnectApp: (appId: string) => call<{ apps: AppCatalogEntry[] }>("disconnect_app", { appId }),
	reloadConversationCapabilities: (instanceId?: string) =>
		call<ConversationCapabilities>("reload_conversation_capabilities", instanceId ? { instanceId } : {}),
	installConversationPackage: (instanceId: string | undefined, source: string, local = false) =>
		call<ConversationCapabilities>("install_conversation_package", { instanceId, source, local }, 1),
	removeConversationPackage: (instanceId: string | undefined, source: string, local = false) =>
		call<ConversationCapabilities>("remove_conversation_package", { instanceId, source, local }, 1),
	setPackageEnabled: (source: string, enabled: boolean, instanceId?: string) =>
		call<ConversationCapabilities>("set_package_enabled", { source, enabled, instanceId }),
	setExtensionEnabled: (target: string, enabled: boolean, instanceId?: string) =>
		call<ConversationCapabilities>("set_extension_enabled", { target, enabled, instanceId }),
	installSkill: (data: { id: string; name: string; description: string; content?: string; instanceId?: string }) =>
		call<ConversationCapabilities>("install_skill", data),
	removeSkill: (data: { id: string; instanceId?: string }) =>
		call<ConversationCapabilities>("remove_skill", data),
	readSkillContent: (data: { id?: string; filePath?: string; instanceId?: string }) =>
		call<SkillContentDetail>("read_skill_content", data),
	setSkillEnabled: (skillName: string, enabled: boolean, instanceId?: string) =>
		call<ConversationCapabilities>("set_skill_enabled", { skillName, enabled, instanceId }),
	importSkillFromUrl: (data: { source: string; id?: string; instanceId?: string }) =>
		call<ImportSkillResult>("import_skill_from_url", data, 1),
	fetchMarketplaceRepo: (url: string) =>
		call<FetchedMarketplaceRepo>("fetch_marketplace_repo", { url }, 1),
	getMarketplaceRepos: () =>
		call<CustomMarketplaceRepoRecord[]>("get_marketplace_repos"),
	saveMarketplaceRepos: (repos: CustomMarketplaceRepoRecord[]) =>
		call<CustomMarketplaceRepoRecord[]>("save_marketplace_repos", { repos }),
	setConversationModel: (instanceId: string, provider: string, modelId: string) =>
		call<ConversationState>("set_conversation_model", { instanceId, provider, modelId }),
	setConversationThinkingLevel: (instanceId: string, level: ThinkingLevel) =>
		call<ConversationState>("set_conversation_thinking_level", { instanceId, level }),
	createConversation: (input: CreateConversationInput) =>
		call<AgentInstance>("create_conversation", {
			label: input.label,
			cwd: input.cwd,
			mode: input.mode,
			inMemory: input.inMemory,
			ephemeral: input.ephemeral,
			pet: input.pet,
		}),
	selectWorkspace: async (defaultPath?: string): Promise<string | undefined> => {
		// Native folder selection currently uses AppleScript. Other systems retain
// workspace creation through an explicit path, not a non-functional picker.
const res = isMacOS
? await call<string | null | undefined>("select_workspace", { defaultPath })
: window.prompt("请输入项目工作区的绝对路径（当前平台暂不支持原生文件夹选择器）", defaultPath ?? "");
		return typeof res === "string" && res.trim().length > 0 ? res : undefined;
	},
	getWorkspaceSummary: (cwd: string) => call<WorkspaceSummary>("get_workspace_summary", { cwd }),
	readWorkspaceFile: (cwd: string, path: string) => call<WorkspaceFileContent>("read_workspace_file", { cwd, path }),
	previewDetect: (cwd?: string) => call<ProjectPreviewDetection>("preview_detect", { cwd }),
	previewStatus: (cwd?: string) => call<ProjectPreviewState>("preview_status", { cwd }),
	previewStart: (input: {
		cwd?: string;
		mode?: "static" | "command";
		command?: string;
		staticRoot?: string;
		entryFile?: string;
		port?: number;
	}) => call<ProjectPreviewState>("preview_start", input),
	previewStop: (cwd?: string) => call<ProjectPreviewState>("preview_stop", { cwd }),
	previewTunnelStart: (input: { cwd?: string; targetUrl?: string }) =>
		call<ProjectPreviewState>("preview_tunnel_start", input),
	previewTunnelStop: (cwd?: string) => call<ProjectPreviewState>("preview_tunnel_stop", { cwd }),
	capturePreviewRegion: (rect: { x: number; y: number; width: number; height: number }) =>
		call<{ mimeType: string; data: string; width: number; height: number }>("capture_preview_region", rect, 0),
	openFileInEditor: (filePath: string, cwd?: string) =>
		call<{ success: boolean; error?: string }>("open_file_in_editor", { filePath, cwd }),
	extractDocumentText: (input: DocumentTextExtractionInput) =>
		call<DocumentTextExtractionResult>("extract_document_text", input),
	sendMessage: (instanceId: string, message: string, images: ImageContent[], submissionId: string, sessionName?: string) =>
		call<boolean | { status?: string; code?: string; error?: string }>("send_message", {
			instanceId,
			message,
			images,
			submissionId,
			sessionName,
		}, 1),
	retryLastTurn: (input: { instanceId: string; submissionId?: string; targetEntryId?: string }) =>
		call<RetryLastTurnReply>("retry_last_turn", input, 1),
	steerConversation: (instanceId: string, message: string, images: ImageContent[] = []) =>
		call<boolean>("steer_conversation", { instanceId, message, images }),
	followUpConversation: (instanceId: string, message: string, images: ImageContent[] = []) =>
		// The daemon says whether the turn started or was parked (`status`/`position`),
		// and rejects the call when the per-session queue is full. Both sides of that
		// answer are contract, so the reply is returned as-is instead of a boolean.
		call<FollowUpReply | boolean>("follow_up_conversation", { instanceId, message, images }),
	abortConversation: (instanceId: string, reason?: string) => call<boolean>("abort_conversation", { instanceId, reason }),
	compactConversation: (instanceId: string, customInstructions?: string) =>
		call<unknown>("compact_conversation", { instanceId, customInstructions }),
	renameConversation: (instanceId: string, name: string) =>
		call<AgentInstance>("rename_conversation", { instanceId, name }),
	forkConversation: (input: {
		sourceInstanceId: string;
		upToEntryId?: string;
		excludeTarget?: boolean;
		name?: string;
	}) => call<AgentInstance & { copiedEntries?: number }>("fork_conversation", input),
	setConversationWorkspace: (instanceId: string, cwd?: string) =>
		call<{ ok: boolean; cwd: string }>("set_conversation_workspace", { instanceId, cwd }),
	deleteConversation: (instanceId: string) => call<boolean>("delete_conversation", { instanceId }),
	watchConversation: (instanceId: string) => call<boolean>("watch_conversation_stream", { instanceId }),
	getConversationWatchState: (instanceId: string) =>
		call<{ snapshot?: ConversationWatchSnapshot }>("watch_conversation", { instanceId }),
	stopWatchingConversation: (instanceId: string) => call<boolean>("stop_conversation_stream", { instanceId }),
	stopConversationStream: (instanceId: string) => call<boolean>("stop_conversation_stream", { instanceId }),
	respondConversationUi: (instanceId: string, response: ConversationUiResponse) =>
		call<boolean>("respond_conversation_ui", { instanceId, response }),
	createTask: (input: CreateTaskInput) => call<TaskDefinition>("create_task", { input }),
	setTaskPaused: (taskId: string, paused: boolean) => call<TaskDefinition>("set_task_paused", { taskId, paused }),
	deleteTask: (taskId: string) => call<boolean>("delete_task", { taskId }),
	runTask: (taskId: string) => call<TaskRun>("run_task", { taskId }),
	resumeTaskRun: (runId: string) => call<TaskRun>("resume_task_run", { runId }),
	cancelRun: (runId: string) => call<TaskRun>("cancel_run", { runId }),
	listTaskStepRuns: (runId: string) => call<{ stepRuns: TaskStepRun[] }>("step_runs", { runId }),
	listTaskRunTraceEvents: (runId: string) => call<{ events: TaskRunTraceEvent[] }>("task_run_events", { runId }),
	resolveTaskStepReview: (stepRunId: string, resolution: "completed" | "retry", note = "") => call<{ stepRunId: string; status: string; resolution: string }>("resolve_task_step_review", { stepRunId, resolution, note }),
	readRunLog: (runId: string, stream: "stdout" | "stderr") => call<string>("read_run_log", { runId, stream }),
	startDaemon: () => call<boolean>("start_daemon"),
	stopDaemon: () => call<boolean>("stop_daemon"),
	restartDaemon: () => call<boolean>("restart_daemon"),
	pruneStoppedInstances: () => call<{ deleted: number; total: number }>("prune_stopped_instances"),
	listMemoryIndex: (cwd: string, scope: "project" | "global" = "project") =>
		call<string[]>("list_memory_index", { cwd, scope }),
	writeMemoryEntry: (
		cwd: string,
		memoryType: string,
		key: string,
		value: string,
		body?: string,
		scope: "project" | "global" = "project",
	) => call<boolean>("write_memory_entry", { cwd, memoryType, key, value, body, scope }),
	deleteMemoryEntry: (cwd: string, memoryType: string, key: string, scope: "project" | "global" = "project") =>
		call<boolean>("delete_memory_entry", { cwd, memoryType, key, scope }),

	// Personal Agent OS APIs
		listPersonalMemories: (category?: string, minImportance?: number, limit = 50, offset = 0) =>
			call<{ memories: PersonalMemoryRecord[]; total?: number }>("list_personal_memories", { category, minImportance, limit, offset }),
	upsertPersonalMemory: (memory: PersonalMemoryRecord) =>
		call<{ success: boolean; id: string }>("upsert_personal_memory", { memory }),
	deletePersonalMemory: (id: string) =>
		call<{ success: boolean }>("delete_personal_memory", { id }),
	getMemoryGraph: (options?: { limitEntities?: number; limitEdges?: number; limitLog?: number }) =>
		call<MemoryGraphSnapshot>("get_memory_graph", options ?? {}),
	deleteMemoryEdge: (edgeId: string) =>
		call<{ success: boolean }>("delete_memory_edge", { edgeId }),
	runMemorySleepConsolidation: () =>
		call<SleepConsolidationResult>("run_memory_sleep_consolidation", {}),
	recordProactiveHabitMemory: (input: { content: string; category?: string; appName?: string; host?: string; tags?: string[] }) =>
		call<{ added: number; updated: number; edgesUpserted: number; memoryIds: string[] }>("record_proactive_habit_memory", input),
	pruneSynthesizedSkills: () =>
		call<{ ok: boolean; removed: number; kept: number; removedNames: string[] }>("prune_synthesized_skills", {}),
	deleteMemorySkill: (name: string) =>
		call<{ ok: boolean; deleted: boolean }>("delete_memory_skill", { name }),

	listPersonalGoals: (status?: string, limit = 50) =>
		call<{ goals: PersonalGoalRecord[] }>("list_personal_goals", { status, limit }),
	upsertPersonalGoal: (goal: PersonalGoalRecord) =>
		call<{ success: boolean; id: string }>("upsert_personal_goal", { goal }),
	updatePersonalGoalProgress: (id: string, progress: number, status?: string) =>
		call<{ success: boolean }>("update_personal_goal_progress", { id, progress, status }),
	deletePersonalGoal: (id: string) =>
		call<{ success: boolean }>("delete_personal_goal", { id }),
	getTodayBriefing: () =>
		call<TodayBriefing>("get_today_briefing"),
	tailscaleStatus: () => call<TailscaleStatus>("tailscale_status", undefined, 2),
	tailscaleStart: (hostname = "aetheros", port = 8765) => call<TailscaleStatus>("tailscale_start", { hostname, port }, 2),
	tailscaleStop: () => call<{ running: boolean }>("tailscale_stop", undefined, 2),
	getIntelStream: (limit = 80) => call<{ messages: IntelStreamMessage[]; lastPushAt?: string }>("intel_stream", { limit }),
	replyIntel: (text: string) => call<{ message: IntelStreamMessage }>("intel_reply", { text }),
	getTechFeed: (params?: { topic?: "all" | "ai-agent" | "ai" | "tech"; forceRefresh?: boolean; limit?: number }) =>
		call<TechFeedResponse>("get_tech_feed", params),
	listActionCards: (status?: string, limit = 50) =>
		call<{ cards: ActionCardRecord[] }>("list_action_cards", { status, limit }),
	dismissActionCard: (id: string) =>
			call<{ success: boolean }>("dismiss_action_card", { id }),
		executeActionCard: (id: string) =>
			call<{ success: boolean; message: string; tokensUsed?: number; durationMs?: number }>("execute_action_card", { id }),

	// 对话内多 agent 调度：@ 单个 / @所有人，回答写回当前对话的日志
	conversationDispatch: (conversationId: string, text: string, mentions: { model: string; label: string }[]) =>
		call<{ accepted: boolean }>("conversation_dispatch", { conversationId, text, mentions }),
	superagentSubmit: (conversationId: string, text: string, cwd: string, profileId: "coding" | "review" | "auto" = "auto") =>
		call<{ accepted: boolean; ticket: { id: string; title: string }; profileId?: "coding" | "review"; routeReason?: string }>("superagent_submit", { conversationId, text, cwd, profileId }),
	listSuperagentWorkerProfiles: () => call<{ profiles: Array<{ id: "coding" | "review"; label: string; instruction: string }> }>("list_superagent_worker_profiles"),
	saveSuperagentWorkerProfiles: (profiles: Partial<Record<"coding" | "review", { label: string; instruction: string }>>) =>
		call<{ profiles: Array<{ id: "coding" | "review"; label: string; instruction: string }> }>("save_superagent_worker_profiles", { profiles }),
	ackSuperagentNotification: (sequence: number, threadId: string) => call<{ acknowledged: boolean }>("ack_superagent_notification", { sequence, threadId }),
	listSuperagentNotifications: (after = 0) => call<{ notifications: Array<{ sequence: number; threadId: string; payload: string; acknowledged: boolean }> }>("list_superagent_notifications", { after }),
	manageSuperagentInput: (ticketId: string, text: string, inputId: string) => call<{ accepted: boolean }>("superagent_manage_input", { ticketId, text, inputId }),
	closeSuperagentTicket: (ticketId: string) => call<{ success: boolean }>("superagent_close_ticket", { ticketId }),
	listSuperagentEvaluations: () => call<{ evaluations: Array<{ id: string; threadId: string; source: string; state: string; result?: string | null; policyRevision: number; policyJson?: string; title?: string | null; text?: string | null; verification?: Record<string, boolean> | null }> }>("list_superagent_evaluations"),
	promoteSuperagentEvaluation: (evalId: string) => call<{ accepted: boolean; ticket: { id: string; title: string }; assignmentId: string }>("superagent_promote_evaluation", { evalId }),
	reviewSuperagentEvaluation: (evalId: string, dismiss = false) => call<{ success: boolean }>("superagent_review_evaluation", { evalId, dismiss }),
	superagentFollowUp: (conversationId: string, ticketId: string, text: string, inputId: string) =>
		call<{ accepted: boolean; inputId: string; duplicate: boolean; input?: { state: string; result?: string | null } }>("superagent_follow_up", { conversationId, ticketId, text, inputId }),
	listSuperagentTickets: (state?: string) =>
		call<{ tickets: Array<{
			ticket: { id: string; title: string; threadId: string; source: string; state: string; assignmentState: string; cwd?: string };
			assignment?: { id: string; state: string; cwd: string; report?: string; taskId?: string; taskRunId?: string };
			error?: string | null;
			inputs?: Array<{ id: string; body: string; state: string; result?: string | null }>;
			revision?: number;
			progress?: { phase: string; message: string; status: string; updatedAt?: string } | null;
			report?: { status: string; summary: string; question?: string | null } | null;
		}> }>("list_superagent_tickets", { state }),
	stopSuperagentTicket: (ticketId: string) =>
		call<{ success: boolean; ticketId: string }>("stop_superagent_ticket", { ticketId }),

	// 原生 swarm：协调者会话即 coordinator，成员是各自独立的会话，板上协作 + park/wake
	swarmSnapshot: (sessionId: string) => call<SwarmSnapshot>("swarm_snapshot", { sessionId }),
	swarmActivity: (sessionId: string) => call<SwarmActivitySnapshot>("swarm_activity", { sessionId }),
	swarmStatus: (sessionId: string) =>
		call<{ title: string; head: number; self: string; members: Array<{ name: string; role: string; phase: string; wakeMode: string; model: string | null; channels: string[]; conversationId: string; lastReadSeq: number; unread: number }> }>("swarm_status", { sessionId }),
	swarmAdd: (sessionId: string, member: string, brief: string, extra: { model?: string; channels?: string[] } = {}) =>
		call<{ name: string; conversationId: string; channels: string[]; briefSeq: number }>("swarm_add", { sessionId, member, brief, ...extra }, 2),
	swarmKill: (sessionId: string, member: string) => call<{ name: string; killed: true }>("swarm_kill", { sessionId, member }),
	swarmWorktrees: (sessionId: string) => call<{ worktrees: Record<string, SwarmWorktreeInfo> }>("swarm_worktrees", { sessionId }),
	listSwarmAdoptions: (limit = 20) => call<{ adoptions: SwarmAdoption[] }>("swarm_adoptions", { limit }),
	swarmAdopt: (sessionId: string, member: string) => call<{ ok: boolean; message: string }>("swarm_adopt", { sessionId, member }, 2),
	swarmDiscard: (sessionId: string, member: string) => call<{ ok: boolean; message: string }>("swarm_discard", { sessionId, member }, 2),
	swarmPost: (sessionId: string, text: string, channel?: string) =>
		call<{ seq: number; agent: string; channel: string }>("swarm_post", { sessionId, text, ...(channel ? { channel } : {}) }),
	swarmRead: (sessionId: string, options: { since?: number; channel?: string; limit?: number } = {}) =>
		call<{ head: number; posts: Array<{ seq: number; agent: string; text: string; at: string; kind: string; channel?: string }> }>("swarm_read", { sessionId, ...options }),

	// 让「个人层主动执行」真正穿透统一网关（受权限 / 预算 / 熔断约束）
	executeThroughGateway: (context: string, action = "proactive:card", isReadOnly = true, sessionId?: string, executionId = crypto.randomUUID()) =>
		call<{ success: boolean; message: string; tokensUsed: number; durationMs: number; executionId?: string; status?: string; mandateId?: string | null; duplicate?: boolean }>(
			"execute_through_gateway",
			{
				request: {
					executionId,
					goalId: null,
					action,
					...(sessionId ? { sessionId } : {}),
					priority: "normal",
					context,
					permission: isReadOnly ? "read_only" : "write",
					isReadOnly,
					hasUserConfirmation: false,
					estimatedTokens: 2000,
					constraint: {
						timeoutMs: 60000,
						memoryLimitMb: 512,
						retryBudget: 0,
						concurrencyLimit: 3,
						outputLimitBytes: 4 * 1024 * 1024,
						toolCallLimit: 15,
						recursiveAgentDepth: 2,
						globalKillSwitch: false,
					},
				},
			},
		),

	// v1.1 Safety, Reliability & Gateway APIs
	getSafetyStatus: () =>
		call<SafetyStatus>("get_safety_status"),
	setGlobalKillSwitch: (enabled: boolean) =>
		call<{ enabled: boolean; abortedActions: number }>("set_global_kill_switch", { enabled }),
	getCapabilitySecurityRecords: (limit = 100) =>
		call<CapabilitySecurityRecords>("security_records", { limit }),
	listGatewayExecutions: (limit = 20) =>
		call<{ executions: GatewayExecutionHistoryRecord[] }>("list_gateway_executions", { limit }),
	revokeCapabilityGrant: (grantId: string, reason?: string) =>
		call<{ revoked: boolean }>("revoke_capability_grant", { grantId, ...(reason ? { reason } : {}) }),
	recordWorldObservation: (observation: WorldObservationInput) =>
		call<{ observationId: string; entityId: string; duplicate: boolean; revision: number }>("world_record_observation", { observation }),
	getWorldEntity: (entityId: string) =>
		call<WorldEntityRecord | null>("world_get_entity", { entityId }),
	getWorkspaceWorldState: (workspace: string) =>
		call<WorldEntityRecord | null>("world_get_workspace_state", { workspace }),
	listWorkspaceWorldSummaries: (limit = 50) =>
		call<WorkspaceWorldSummary[]>("world_list_workspace_summaries", { limit }),
	getWorldLiveSnapshot: (options?: { refresh?: boolean; limit?: number }) =>
		call<WorldLiveSnapshot>("world_get_live_snapshot", options ?? {}),
	listWorldObservations: (options?: { entityId?: string; limit?: number }) =>
		call<Record<string, unknown>[]>("world_list_observations", options ?? {}),
	listWorldRetentionPolicies: () =>
		call<WorldRetentionPolicy[]>("world_retention_list_policies"),
	upsertWorldRetentionPolicy: (policy: Omit<WorldRetentionPolicy, "updatedAt">) =>
		call<WorldRetentionPolicy>("world_retention_upsert_policy", { policy }),
	deleteWorldRetentionPolicy: (entityType: string, authorizationScope: string) =>
		call<{ deleted: boolean }>("world_retention_delete_policy", { entityType, authorizationScope }),
	linkWorldIdentity: (input: { sourceNamespace: string; sourceKey: string; entityId: string; confidence?: number; evidenceObservationId?: string }) =>
		call<{ linkId: string }>("world_link_identity", input),
	revokeWorldIdentityLink: (linkId: string, reason?: string) =>
		call<{ revoked: boolean }>("world_revoke_identity_link", { linkId, ...(reason ? { reason } : {}) }),
	listRuntimeEvents: (limit = 100) =>
		call<Record<string, unknown>[]>("list_runtime_events", { limit }),
	listRuntimeTriggerRules: () =>
		call<RuntimeTriggerRule[]>("runtime_trigger_list_rules"),
	upsertRuntimeTriggerRule: (rule: RuntimeTriggerRule) =>
		call<RuntimeTriggerRule>("runtime_trigger_upsert_rule", { rule }),
	deleteRuntimeTriggerRule: (ruleId: string) =>
		call<{ deleted: boolean }>("runtime_trigger_delete_rule", { ruleId }),
	evaluateDecision: (metrics: Partial<DecisionMetrics>) =>
		call<{ action: DiscreteDecisionAction; discreteAction: DiscreteDecisionAction; metrics: DecisionMetrics }>("evaluate_decision", { metrics }),
	rollbackPreference: (id: string, revisionId:string, version:string) =>
		call<{ success: boolean; rolledBackId: string }>("rollback_preference", { id, revisionId, version }),
	classifyUserReaction: (feedback: string, isRepetitive = false) =>
		call<{ category: string }>("classify_user_reaction", { feedback, isRepetitive }),

	memoryMeta: (cwd: string) =>
		call<{
			meta: {
				lastMaintainAt?: string;
				sessionCountSinceMaintain?: number;
				lastLlmExtractAt?: string;
				lastIdleOrganizeAt?: string;
			};
			projectCount: number;
			globalCount: number;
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
		}>("memory_meta", { cwd }),
	maintainMemory: (cwd: string) =>
		call<{
			project: { before: number; after: number; merged: number; pruned: number };
			global: { before: number; after: number; merged: number; pruned: number };
		}>("maintain_memory", { cwd }),
	listArchivedMemory: (cwd?: string, scope: "project" | "global" = "project") =>
		call<ArchivedMemoryEntry[]>("list_archived_memory", { cwd, scope }),
	restoreArchivedMemory: (cwd: string | undefined, scope: "project" | "global", entry: { type: string; key: string; value: string; body?: string }) =>
		call<any>("restore_archived_memory", { cwd, scope, entry }),
	getMemoryHub: (cwd?: string) =>
		call<{
			summary: string;
			handbook: string;
			rolloutSummaries: Array<{ slug: string; fileName: string; date: string; content: string }>;
			skills: Array<{
				name: string;
				content: string;
				description?: string;
				origin?: "curated" | "synthesized" | "custom";
				synthesized?: boolean;
			}>;
			stats: { pending: number; running: number; completed: number; failed: number; unconsolidatedStage1: number };
			recentJobs: any[];
		}>("get_memory_hub", { cwd }),
	saveMemoryHandbook: (content: string, cwd?: string) =>
		call<{ ok: boolean }>("save_memory_handbook", { content, cwd }),
	triggerMemoryConsolidation: (force = true) =>
		call<{ ok: boolean; summaries?: number; skillsSynthesized?: number; skillsPruned?: number }>("trigger_memory_consolidation", { force, synthesizeSkills: force }),
	harnessEvolveReadonly: (
		task: string,
		cwd: string,
		scope = "general",
		taskLabel = "read-only task",
		evaluationCriteria?: { must_contain: string[]; must_not_contain: string[] },
	) =>
		call<{
			experimentId: string;
			scope: string;
			state: "selected";
			selectedId: string;
			selectionReason?: string;
			durationMs: number;
			adoptionRequired: boolean;
		}>("harness_evolve_readonly", { task, cwd, scope, taskLabel, evaluationCriteria }),
	listHarnessExperiments: (scope?: string) =>
		call<{ experiments: Array<Record<string, unknown>> }>("harness_experiments", { scope }),
	getHarnessExperiment: (experimentId: string) =>
		call<Record<string, unknown>>("harness_experiment", { experimentId }),
	acceptHarnessSkill: (experimentId: string) =>
		call<{ accepted: boolean; filePath: string }>("harness_accept", { experimentId }),
	runHarnessBenchmark: (experimentId: string, manifestPath: string, cwd: string) =>
		call<{
			report: {
				benchmark_id: string;
				baseline_score: number;
				candidate_score: number;
				score_delta: number;
				baseline_pass_rate: number;
				candidate_pass_rate: number;
				task_results: Array<{ task_id: string; baseline_score?: number; candidate_score?: number; baseline_passed?: boolean; candidate_passed?: boolean }>;
			};
			reportPath: string;
		}>("harness_benchmark_run", { experimentId, manifestPath, cwd }),
	listOfficialHarnessTasks: (config: Record<string, unknown>) =>
		call<{ tasks: Array<{ id: string; domain: string }> }>("harness_official_tasks", { config }),
	runOfficialHarnessBenchmark: (experimentId: string, taskId: string, config: Record<string, unknown>) =>
		call<{ report: { outcomes: Array<{ variant: string; status: string; error?: string; score?: { normalized: number }; reports?: Array<[string, { normalized: number }]> }> }; reportPath: string }>("harness_official_run", { experimentId, taskId, config }),
	listIntelligenceRuns: (cwd: string) => call<string[]>("list_intelligence_runs", { cwd }),
	readIntelligenceRun: (cwd: string, runId: string) => call<string>("read_intelligence_run", { cwd, runId }),
	stopInstance: (instanceId: string) => call<boolean>("stop_instance", { instanceId }),
	getConversationCommands: (instanceId: string) => call<string[]>("get_conversation_commands", { instanceId }),
	setupStatus: () => call<{ enabled: boolean; agentDir: string; workspace: string; repoRoot: string }>("setup_status"),
	defaultWorkspace: () => call<string>("default_workspace"),
	getModelProviders: () => call<Record<string, ModelProviderConfig>>("get_model_providers"),
	getModelCatalog: (instanceId: string) => call<AvailableModel[]>("get_model_catalog", { instanceId }),
	getAvailableModels: (instanceId: string) => call<AvailableModel[]>("get_available_models", { instanceId }),
	getProviderAuthStatus: (instanceId: string) =>
		call<Array<{ provider: string; type?: string; source?: string; configured: boolean }>>(
			"get_provider_auth_status",
			{ instanceId },
		),
	providerLogin: (instanceId: string, provider: string, authType: "oauth" | "api_key") =>
		call<{ provider: string; type: string }>("provider_login", { instanceId, provider, authType }),
	providerLogout: (instanceId: string, provider: string) => call<boolean>("provider_logout", { instanceId, provider }),
	openExternal: (url: string) => call<boolean>("open_external", { url }),
	listenOAuthCallback: (state: string) => call<boolean>("listen_oauth_callback", { state }),
	getUserProfile: () => call<UserProfile>("get_user_profile"),
	saveUserProfile: (profile: Partial<UserProfile>) => call<UserProfile>("save_user_profile", profile),
	getVisionFallback: () => call<VisionFallbackConfig>("get_vision_fallback"),
	getVisionFallbackModels: () => call<VisionFallbackModel[]>("get_vision_fallback_models"),
	configureVisionFallback: async (input: { apiKey?: string; enabled: boolean; model?: string }) => {
		const result = await call<VisionFallbackConfig>("configure_vision_fallback", input);
		window.dispatchEvent(new Event("aether:model-providers-changed"));
		return result;
	},
	saveModelProvider: async (providerId: string, config: ModelProviderConfig) => {
		const result = await call<boolean>("save_model_provider", { providerId, config });
		window.dispatchEvent(new Event("aether:model-providers-changed"));
		return result;
	},
	deleteModelProvider: async (providerId: string) => {
		const result = await call<boolean>("delete_model_provider", { providerId });
		window.dispatchEvent(new Event("aether:model-providers-changed"));
		return result;
	},
	fetchProviderRemoteModels: async (input: { providerId?: string; baseUrl?: string; apiKey?: string }) => {
		const result = await call<{ success: boolean; count: number; models: any[] }>("fetch_provider_remote_models", input);
		window.dispatchEvent(new Event("aether:model-providers-changed"));
		return result;
	},
	pingModelProvider: (
		params: { providerId?: string; baseUrl?: string; apiKey?: string } | string,
		options?: { baseUrl?: string; apiKey?: string; api?: string }
	) => {
		const payload =
			typeof params === "string"
				? { providerId: params, baseUrl: options?.baseUrl || "", apiKey: options?.apiKey }
				: params;
		return call<ProviderPingResult>("ping_model_provider", payload);
	},
	probeModelCapabilities: (params: { providerId?: string; modelId: string; baseUrl?: string; apiKey?: string }) =>
		call<ModelProbeResult>("probe_model_capabilities", params),
	batchProbeProviderModels: (params: { providerId: string; modelIds?: string[]; baseUrl?: string; apiKey?: string }) =>
		call<{ results: ModelProbeResult[]; count: number }>("batch_probe_provider_models", params),
	getMediaCapabilities: () => call<AgnesMediaCapabilities>("get_media_capabilities"),
	generateImage: (input: AgnesImageRequest) => call<AgnesImageResult>("generate_image", input),
	createVideo: (input: AgnesVideoRequest) => call<AgnesVideoResult>("create_video", input),
	getVideo: (videoId: string) => call<AgnesVideoResult>("get_video", { videoId }),
	saveMedia: (input: MediaSaveInput) => call<string | undefined>("save_media", input),
	startSpeechRecognition: (sessionId: string, language: string) =>
		call<boolean>("start_speech_recognition", { sessionId, language }),
	stopSpeechRecognition: (sessionId: string) => call<boolean>("stop_speech_recognition", { sessionId }),
	notifyTaskCompleted: (opts?: { message?: string; title?: string; durationMs?: number; force?: boolean }) =>
		call<boolean>("notify_task_completed", opts),
	setNativeTheme: (theme: "system" | "dark" | "light", flavor?: string) =>
		call<boolean>("set_native_theme", { theme, flavor }),
	getPetWindowState: () => call<boolean>("get_pet_window_state").catch(() => false),
	setPetWindowVisible: (visible: boolean) =>
		call<boolean>(visible ? "show_pet_window" : "hide_pet_window"),
	getAppSettings: () => call<AppSettings>("get_app_settings"),
	updateAppSettings: async (patch: Partial<AppSettings>) => {
		const result = await call<AppSettings>("update_app_settings", patch);
		window.dispatchEvent(new Event("aether:app-settings-changed"));
		return result;
	},
	// Git operations
	getGitStatus: (cwd?: string) => call<GitStatusResult>("git_status", { cwd }),
	getGitDiff: (opts?: { cwd?: string; path?: string; staged?: boolean }) =>
		call<{ diff: string; error?: string }>("git_diff", opts),
	gitStage: (opts?: { cwd?: string; paths?: string[]; all?: boolean }) =>
		call<{ ok: boolean; error?: string }>("git_stage", opts),
	gitUnstage: (opts?: { cwd?: string; paths?: string[]; all?: boolean }) =>
		call<{ ok: boolean; error?: string }>("git_unstage", opts),
	gitDiscard: (opts: { cwd?: string; paths: string[] }) =>
		call<{ ok: boolean; error?: string }>("git_discard", opts),
	gitCommit: (opts: { cwd?: string; message: string; stageAll?: boolean }) =>
		call<{ ok: boolean; output?: string; error?: string }>("git_commit", opts),
	getGitBranches: (cwd?: string) =>
		call<{ current: string; branches: GitBranch[]; error?: string }>("git_branches", { cwd }),
	gitCheckout: (opts: { cwd?: string; branch: string; create?: boolean }) =>
		call<{ ok: boolean; currentBranch?: string; error?: string }>("git_checkout", opts),
	gitSync: (opts: { cwd?: string; action: "pull" | "push" | "sync" }) =>
		call<{ ok: boolean; output?: string; error?: string }>("git_sync", opts),
	gitInit: (cwd?: string) =>
		call<{ ok: boolean; output?: string; error?: string }>("git_init", { cwd }),
	gitResolveConflict: (opts: { cwd?: string; path: string; strategy: "ours" | "theirs" }) =>
		call<{ ok: boolean; status?: GitStatusResult; error?: string }>("git_resolve_conflict", opts),
	applyDiffHunks: (opts: { cwd?: string; filename: string; hunks: any[] }) =>
		call<{ success: boolean; appliedCount?: number; error?: string }>("apply_diff_hunks", opts),
	spawnSubagent: (opts: { goal: string; role?: string; cwd?: string; timeout_secs?: number; sessionId?: string; requestId?: string; parentRequestId?: string }) =>
		call<{ success: boolean; role?: string; goal?: string; summary?: string; error?: string }>("spawn_subagent", opts),
	cancelSubagent: (requestId: string) => call<{ cancelled: boolean }>("cancel_subagent", { requestId }),

	// ── System Operations ───────────────────────────────────────────────
	getSystemTelemetry: () =>
		call<SystemTelemetryData>("system_get_telemetry"),
	listListeningPorts: (port?: number) =>
		call<PortProcessInfo[]>("system_list_ports", { port }),
	killPort: (port: number) =>
		call<{ success: boolean; killed: number[] }>("system_kill_port", { port }),
	captureScreen: (opts?: { target?: "fullscreen" | "window"; savePath?: string }) =>
		call<{ path: string; dataUrl?: string }>("system_capture_screen", opts),
	getActiveApp: () =>
		call<{ name: string; title: string; url?: string }>("system_get_active_app"),
	manageClipboard: (opts: { action: "read" | "write"; text?: string }) =>
		call<{ text?: string; hasImage?: boolean; ok?: boolean; length?: number }>("system_manage_clipboard", opts),
	toggleHud: () =>
		call<boolean>("toggle_hud_window"),

	// ── Codebase Symbol Graph ──────────────────────────────────────────
	searchCodeSymbols: (opts: { cwd?: string; query: string; kind?: string; limit?: number }) =>
		call<{ symbols: any[]; totalCount: number; totalIndexed: number; filesIndexed: number }>(
			"search_code_symbols",
			opts,
		),
	getCodeSymbolReferences: (opts: { cwd?: string; symbol: string }) =>
		call<{ symbol: string; references: Array<{ filePath: string; line: number; lineContent: string }>; count: number }>(
			"get_symbol_references",
			opts,
		),

	onConversationEvent: (handler: (payload: { instanceId: string; event: unknown }) => void) => {
		const api = bridge();
		if (!api) return () => undefined;
		return api.onConversationEvent(handler);
	},
	onRefreshData: (handler: () => void) => {
		const api = bridge();
		if (!api) return () => undefined;
		return api.onRefreshData(handler);
	},
	onSpeechEvent: (handler: (event: SpeechInputEvent) => void) => {
		const api = bridge();
		if (!api) return () => undefined;
		return api.onSpeechEvent(handler);
	},
	onDaemonRestartDeferred: (handler: () => void) => {
		const api = bridge();
		if (!api) return () => undefined;
		return api.onDaemonRestartDeferred(handler);
	},
	onDaemonStatus: (handler: (status: DaemonStatus) => void) => {
		const api = bridge();
		if (!api?.onDaemonStatus) return () => undefined;
		return api.onDaemonStatus(handler);
	},
	onNavigate: (handler: (view: string, extra?: unknown) => void) => {
		const api = bridge();
		if (!api?.onNavigate) return () => undefined;
		return api.onNavigate(handler);
	},
	onNewConversation: (handler: () => void) => {
		const api = bridge();
		if (!api?.onNewConversation) return () => undefined;
		return api.onNewConversation(handler);
	},
	onComposerPrefill: (handler: (draft: { text: string; images?: string[] }) => void) => {
		const api = bridge();
		if (!api?.onComposerPrefill) return () => undefined;
		return api.onComposerPrefill(handler);
	},
	onSendMessage: (handler: (payload: { text: string; images?: any[] }) => void) => {
		const api = bridge();
		if (!api?.onSendMessage) return () => undefined;
		return api.onSendMessage(handler);
	},
	onOAuthCallback: (handler: (payload: { hash: string }) => void) => {
		const api = bridge();
		if (!api?.onOAuthCallback) return () => undefined;
		return api.onOAuthCallback(handler);
	},
	onSelectConversation: (handler: (instanceId: string) => void) => {
		const api = bridge();
		if (!api?.onSelectConversation) return () => undefined;
		return api.onSelectConversation(handler);
	},
	emitSelectConversation: (instanceId: string) => {
		const api = bridge();
		api?.emitSelectConversation?.(instanceId);
	},
	onIslandState: (handler: (payload: { expanded: boolean }) => void) => {
		const api = bridge();
		if (!api?.onIslandState) return () => undefined;
		return api.onIslandState(handler);
	},
	onThemeSync: (handler: (payload: { mode: string; flavor?: string }) => void) => {
		const api = bridge();
		if (!api?.onThemeSync) return () => undefined;
		return api.onThemeSync(handler);
	},

	// ── Auto-Pilot Autonomous Delivery & Self-Healing Loop ──────────────────────────
	startAutoPilotTask: (opts: { cwd?: string; prompt: string; testCommand?: string; maxIterations?: number; subagentId?: string; parentRequestId?: string }) =>
		call<AutoPilotTask>("start_autopilot_task", opts),
	listSubagents: () => call<{ tasks: Array<{ id: string; parentId: string | null; kind: "readonly" | "write" | "swarm"; title: string; status: "running" | "done" | "failed"; startedAt: number; finishedAt?: number; summary?: string; nodes: Array<{ id: string; parentId: string | null; kind: "task" | "tool" | "message" | "step"; title: string; detail?: string; status: "running" | "done" | "failed"; isError?: boolean; at: number }> }> }>("list_subagents"),
	getAutoPilotStatus: (opts: { taskId: string }) =>
		call<{ task: AutoPilotTask | null }>("get_autopilot_status", opts),
	mergeAutoPilotTask: (opts: { taskId: string }) =>
		call<{ success: boolean; error?: string }>("merge_autopilot_task", opts),
	discardAutoPilotTask: (opts: { taskId: string }) =>
		call<{ success: boolean; error?: string }>("discard_autopilot_task", opts),
	continueAutoPilotTask: (opts: { taskId: string; additionalIterations?: number }) =>
		call<AutoPilotTask>("continue_autopilot_task", opts),
	onAutoPilotEvent: (handler: (payload: { task: AutoPilotTask }) => void) => {
		const api = bridge();
		if (!api?.onAutoPilotEvent) return () => undefined;
		return api.onAutoPilotEvent(handler);
	},
	focusMainWindow: () => call<boolean>("focus_main_window"),
	setIslandExpanded: (expanded: boolean, mode?: "idle" | "working" | "expanded" | "attention") =>
		call<boolean>("set_island_expanded", { expanded, mode }),
	openMainFromIsland: () => call<boolean>("open_main_from_island"),
	toggleIslandWindow: () => call<boolean>("toggle_island_window"),
	showIslandWindow: () => call<boolean>("show_island_window"),
	hideIslandWindow: () => call<boolean>("hide_island_window"),

	// ── Cloud account data sync ──────────────────────────────────────────────
	cloudSetAuth: (input: {
		url: string;
		anonKey: string;
		accessToken: string;
		expiresAt: number;
	}) => call<CloudSyncStatus>("cloud_set_auth", input),
	cloudClearAuth: () => call<{ signedIn: boolean }>("cloud_clear_auth"),
	cloudSetPassphrase: (passphrase: string) =>
		call<CloudSyncStatus>("cloud_set_passphrase", { passphrase }),
	cloudClearPassphrase: () => call<CloudSyncStatus>("cloud_clear_passphrase"),
	cloudRegisterProject: (path: string) =>
		call<{ registered: boolean }>("cloud_register_project", { path }),
	cloudSyncNow: () => call<CloudSyncStatus>("cloud_sync_now"),
	cloudStatus: () => call<CloudSyncStatus>("cloud_status"),

	// ── LAN remote (phone pairing over the local network) ────────────────────
	lanStatus: () => call<LanStatus>("lan_status"),
	lanBeginPairing: () => call<{ code: string; expiresInSec: number }>("lan_begin_pairing"),
	lanSetEnabled: (enabled: boolean) => call<LanStatus>("lan_set_enabled", { enabled }),
	lanRevokeDevices: () => call<{ revoked: boolean }>("lan_revoke_devices"),

	jevRespondConfirmation: (sessionId: string, requestId: string, approved: boolean, remember = false) =>
		call<JevConfirmationResponse>("jev_respond_confirmation", { sessionId, requestId, approved, remember }),
	jevPendingConfirmations: () =>
		call<{ confirmations: Array<{ sessionId: string; event: unknown }> }>("jev_pending_confirmations"),
	clearRememberedToolApprovals: () => call<{ cleared: number }>("clear_remembered_tool_approvals"),

	// ── Kernel Runtime Hot-Update & Diagnostics ──────────────────────────────
	getRuntimeInfo: () => call<RuntimeInfo>("runtime_get_info"),
	checkRuntimeUpdate: () => call<RuntimeUpdateCheckResult>("runtime_check_update"),
	downloadAndApplyRuntime: (assetUrl: string) =>
		call<{ success: boolean; version?: string; error?: string }>("runtime_download_apply", { assetUrl }),
	installLocalRuntime: (zipPath: string) =>
		call<{ success: boolean; version?: string; error?: string }>("runtime_install_local", { zipPath }),
	selectRuntimeZipFile: () => call<string | null>("runtime_select_zip_file"),
	rollbackRuntime: () => call<{ success: boolean; error?: string }>("runtime_rollback"),
	onRuntimeUpdateProgress: (handler: (progress: RuntimeUpdateProgress) => void) => {
		const api = bridge();
		if (!api?.onRuntimeUpdateProgress) return () => undefined;
		return api.onRuntimeUpdateProgress(handler);
	},

	// ── Jev System 1 Decision Engine ──
	getJevStatus: () => call<JevStatus>("jev_status"),
	routePrompt: (prompt: string, hasWorkspace = true) =>
		call<JevRouteDecision>("jev_route", { prompt, has_workspace: hasWorkspace }),
	checkCommand: (command: string) => call<JevGateVerdict>("jev_check_command", { command }),
	processOutput: (output: string) => call<{ compressed: unknown; leak: unknown }>("jev_process_output", { output }),
	evaluateTask: (goal: string, command: string, output: string, successes = 1) =>
		call<{ should_stop: boolean; confidence: number; rationale: string }>("jev_evaluate_task", {
			goal,
			command,
			output,
			successes,
		}),
	jev: {
		getStatus: () => call<JevStatus>("jev_status"),
		routePrompt: (prompt: string, hasWorkspace = true) =>
			call<JevRouteDecision>("jev_route", { prompt, has_workspace: hasWorkspace }),
		checkCommand: (command: string) => call<JevGateVerdict>("jev_check_command", { command }),
		processOutput: (output: string) => call<{ compressed: unknown; leak: unknown }>("jev_process_output", { output }),
		evaluateTask: (goal: string, command: string, output: string, successes = 1) =>
			call<{ should_stop: boolean; confidence: number; rationale: string }>("jev_evaluate_task", {
				goal,
				command,
				output,
				successes,
			}),
		triggerDreaming: () => call<JevDreamerResult>("jev_trigger_dreaming"),
		getDreamerStatus: () => call<JevDreamerStatus>("jev_dreamer_status"),
		clearBlocks: () => call<{ cleared: boolean }>("jev_clear_blocks"),
	},
};

export interface JevBlockRecord {
	timestamp: number;
	command: string;
	action: string;
	reason: string;
	risk: number;
}

export interface JevAuditEvent {
	eventId: string;
	timestamp: number;
	backend?: string;
	sessionId?: string;
	toolCallId?: string;
	toolName?: string;
	action: string;
	subject: string;
	reason: string;
	risk: number;
}

export interface JevDreamRecord {
	timestamp: number;
	sessionsEvaluated: number;
	totalNodes: number;
	optimalBeta: number;
	paretoReward: number;
	decisionRounds: number;
	parallelismEfficiency: number;
	discoveryQuality?: number;
	totalChurn?: number;
	counterfactualSpeedup?: number;
	contextualBetas?: Record<string, number>;
}

export interface JevTelemetry {
	blockedCommands: number;
	userConfirmedCommands: number;
	confirmationRequests: number;
	autoPatchedCommands: number;
	secretsRedacted: number;
	estimatedTokensSaved: number;
	loopBreaks: number;
	recentBlocks: JevBlockRecord[];
	auditEvents: JevAuditEvent[];
	recentDreams: JevDreamRecord[];
}

export interface JevDreamerResult {
	status: "success" | "skipped";
	reason?: string;
	message?: string;
	cooldown_remaining_secs?: number;
	sessions_evaluated: number;
	search_method?: "deterministic_grid";
	tested_beta_candidates?: number;
	search_resolution?: number;
	reward_aggregation?: "equal_mean_per_session";
	cache_hits?: number;
	cache_misses?: number;
	total_nodes_replayed: number;
	optimal_beta: number;
	contextual_betas?: Record<string, number>;
	latest_metrics?: {
		discovery_quality: number;
		total_probes: number;
		decision_rounds: number;
		parallelism_efficiency: number;
		pareto_reward: number;
		counterfactual_speedup?: number;
		total_churn?: number;
	};
}

export interface JevDreamerStatus {
	enabled: boolean;
	optimal_beta: number;
	last_dream_time_ms?: number | null;
	search_method?: "deterministic_grid";
	search_candidates?: number;
	search_resolution?: number;
	loop_breaker_threshold?: number;
	contextual_betas?: Record<string, number>;
	last_metrics?: {
		discovery_quality: number;
		total_probes: number;
		decision_rounds: number;
		parallelism_efficiency: number;
		pareto_reward: number;
		counterfactual_speedup?: number;
		total_churn?: number;
	};
}

export interface JevStatus {
	status: "Ready" | "WarmingUp" | "Degraded";
	engine: string;
	ready: boolean;
	modelLoaded?: boolean;
	policy?: {
		defenseMode: "bypass" | "strict" | "confirm_all" | "token_saver";
		safetyGate: boolean;
		leakHunter: boolean;
		tokenCompressor: boolean;
		loopBreaker: boolean;
		stopDecider: boolean;
		source: string;
		reload: "live";
	};
	coverage?: {
		contractVersion: number;
		native: boolean;
		pi: boolean;
		piDurable: boolean;
	};
	telemetry?: JevTelemetry;
}

export interface JevRouteDecision {
	mode: "chat" | "code";
	recommended_tier: "fast" | "thinking" | "max";
	confidence: number;
	requires_workspace: boolean;
	reason: string;
}

export interface JevGateVerdict {
	action: "allow" | "warn" | "require_confirmation" | "deny" | "modify_command";
	reasons?: string[];
	reason?: string;
	prompt?: string;
	risk_score?: number;
	safe_command?: string;
}

export interface RuntimeInfo {
	currentVersion: string;
	piVersion?: string;
	buildTime?: string;
	gitCommit?: string;
	isHotUpdated: boolean;
	runtimePath: string;
	builtInVersion?: string;
	builtInPath: string;
}

export interface RuntimeUpdateCheckResult {
	hasUpdate: boolean;
	currentVersion: string;
	latestVersion?: string;
	releaseNotes?: string;
	publishedAt?: string;
	assetName?: string;
	assetUrl?: string;
	assetSize?: number;
}

export type TailscaleStatus = {
	running: boolean;
	hostname?: string;
	ip?: string;
	url?: string;
	authUrl?: string;
	error?: string;
};

export type IntelStreamMessage = {
	id: string;
	role: "assistant" | "user";
	content: string;
	createdAt: string;
	kind?: "digest" | "hourly" | "breaking";
};

export type TechFeedCategory = "ai-agent" | "ai" | "tech";
export type TechFeedTopic = "all" | TechFeedCategory;
export type TechFeedKind = "news" | "paper" | "repo";

export interface TechFeedItem {
	id: string;
	title: string;
	url: string;
	source: string;
	category: TechFeedCategory;
	kind: TechFeedKind;
	company?: string;
	publishedAt: string;
	score?: number;
	commentsCount?: number;
	summary?: string;
	stars?: number;
	language?: string;
	relevance?: number;
	matchReasons?: string[];
}

export interface TechFeedResponse {
	items: TechFeedItem[];
	fetchedAt: string;
	sources: string[];
	partialError?: string;
	unavailable?: string[];
	interests?: Array<{ id: string; label: string; weight: number }>;
}

export interface RuntimeUpdateProgress {
	stage: "downloading" | "extracting" | "verifying" | "restarting" | "completed" | "error";
	percent: number;
	message?: string;
}
