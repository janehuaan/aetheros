export type TaskStatus = "active" | "paused" | "completed";
export type RunStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled" | "interrupted";
export type InstanceStatus = "starting" | "online" | "stopping" | "stopped" | "error";
export type AgentMode = "work" | "code" | "personal";
export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export type TaskSchedule = { kind: "once"; runAt: string; timezone?: string; action?: "notify" | "command"; command?: string } | { kind: "cron"; expression: string; timezone?: string; action?: "notify" | "command"; command?: string };

export interface TaskStepDefinition {
	id: string;
	title?: string;
	prompt: string;
	dependsOn?: string[];
}

export interface TaskDefinition {
	id: string;
	title: string;
	prompt: string;
	cwd?: string;
	schedule: TaskSchedule;
	status: TaskStatus;
	createdAt: string;
	updatedAt: string;
	nextRunAt?: string;
	steps?: TaskStepDefinition[];
	maxConcurrentSteps?: number;
	goalId?: string | null;
	goalTitle?: string | null;
}

export interface TaskRun {
	id: string;
	taskId: string;
	status: RunStatus;
	trigger: "manual" | "scheduled" | "superagent";
	createdAt: string;
	startedAt?: string;
	finishedAt?: string;
	pid?: number;
	exitCode?: number;
	result?: string;
	error?: string;
	resumeFromRunId?: string | null;
	totalTokensUsed?: number;
	totalToolCallsUsed?: number;
	maxTotalTokens?: number;
	maxToolCalls?: number;
	maxDurationMs?: number;
	limitReason?: string | null;
	usageRecorded?: boolean;
	maxMemoryMb?: number;
	peakRssBytes?: number;
	maxCpuSeconds?: number;
	totalCpuMillisUsed?: number;
	stdoutPath?: string;
	stderrPath?: string;
}

export interface TaskStepRun {
	id: string;
	runId: string;
	stepId: string;
	status: "running" | "succeeded" | "failed" | "cancelled" | string;
	startedAt?: string;
	finishedAt?: string;
	exitCode?: number;
	error?: string;
}

export interface TaskRunTraceEvent {
	id: string;
	runId: string;
	stepRunId?: string | null;
	sequence: number;
	type: string;
	summary: string;
	details: Record<string, string | number | boolean>;
	createdAt: string;
}

export interface DaemonHealth {
	version?: string;
	uptimeMs?: number;
	socketPath?: string;
	sessionsIndexed?: boolean;
	tasksActive?: number;
	tasksPaused?: number;
	runsRunning?: number;
	runsQueued?: number;
}

export interface InstanceStats {
	total: number;
	active: number;
	stopped: number;
	shown: number;
	includeStopped: boolean;
}

export interface DesktopSnapshot {
	daemonRunning: boolean;
	instances: AgentInstance[];
	instanceStats?: InstanceStats;
	tasks: TaskDefinition[];
	runs: TaskRun[];
	health?: DaemonHealth;
}

export interface CreateTaskInput {
	title: string;
	prompt: string;
	cwd?: string;
	schedule: TaskSchedule;
	goalId?: string;
	steps?: TaskStepDefinition[];
}

export interface AgentInstance {
	id: string;
	status: InstanceStatus;
	mode: AgentMode;
	cwd?: string;
	label?: string;
	sessionId?: string;
	sessionFile?: string;
	radiusPiId?: string;
	createdAt?: string;
	lastSeenAt?: string;
}

export interface WorkspaceSummary {
	fileCount: number;
	files: string[];
	truncated: boolean;
}

export interface WorkspaceFileContent {
	path: string;
	text: string;
}

export interface DocumentTextExtractionInput {
	name: string;
	mimeType: string;
	data: string;
}

export interface DocumentTextExtractionResult {
	text: string;
}

export interface RunningTool {
	toolCallId: string;
	toolName: string;
	status: "running" | "updating" | "completed" | "failed";
	args?: unknown;
	partialResult?: unknown;
	result?: unknown;
	startedAt: number;
	updatedAt: number;
	completedAt?: number;
	isError?: boolean;
}

export interface ConversationMessage {
	role: string;
	/** Stable journal entry id, so the next poll can ask only for newer lines. */
	entryId?: string;
	content: unknown;
	timestamp?: number;
	toolName?: string;
	toolCallId?: string;
	isError?: boolean;
	errorMessage?: string;
	reasoning?: string;
	/** Live tool-call status, updated via tool_execution_* stream events. */
	toolCalls?: Array<{ id: string; name: string; status: "running" | "completed" | "error"; result?: string }>;
	/** Legacy alias kept for cached snapshots. */
	runningToolCalls?: Array<{ id: string; name: string; output?: string }> | null;
	usage?: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		cost?: { total: number };
	};
	/** Long-term memory notes recalled for this turn. */
	recalledMemories?: Array<{ type: string; key: string; value: string }>;
}

export interface ConversationStats {
	sessionFile?: string;
	sessionId: string;
	userMessages: number;
	assistantMessages: number;
	toolCalls: number;
	toolResults: number;
	totalMessages: number;
	tokens: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		total: number;
	};
	cost: number;
	contextUsage?: {
		tokens: number;
		contextWindow: number;
		percent: number;
	};
	compaction?: {
		reserveTokens: number;
		keepRecentTokens: number;
	};
}

export type TodoStatus = "pending" | "in_progress" | "completed";

export interface TodoEvidence {
	kind: "verification" | "review" | "diff" | "files" | "manual";
	summary: string;
	command?: string;
	paths?: string[];
}

export interface TodoItem {
	content: string;
	status: TodoStatus;
	activeForm?: string;
	level?: 0 | 1;
	result?: string;
	evidence?: TodoEvidence[];
}

export interface TodoState {
	updatedAt: string;
	sessionId?: string;
	todos: TodoItem[];
}

export interface ImageContent {
	type: "image";
	data: string;
	mimeType: string;
}

export interface ConversationState {
	model?: {
		provider?: string;
		id?: string;
		name?: string;
		contextWindow?: number;
		maxTokens?: number;
		reasoning?: boolean;
	};
	thinkingLevel: ThinkingLevel;
	isStreaming: boolean;
	isDispatching?: boolean | null;
	/** The daemon is rewriting history right now; snapshots taken during this window are incomplete. */
	/** The daemon is rewriting history right now; snapshots taken during this window are incomplete. */
	isCompacting: boolean;
	sessionId: string;
	sessionName?: string;
	messageCount: number;
	pendingMessageCount: number;
}

export interface ConversationSnapshot {
	instance: AgentInstance;
	state: ConversationState;
	messages: ConversationMessage[];
	/** Last journal message entry in this reply; the next poll's cursor. */
	lastEntryId?: string;
	/** True when `messages` contains only entries after the supplied cursor. */
	incremental?: boolean;
	/** True when the active branch was rolled back/replaced (e.g. AI retry) and `messages` is the full authoritative branch. */
	replaced?: boolean;
}

export interface ConversationModelOption {
	provider: string;
	id: string;
	name: string;
	reasoning: boolean;
	supportsImages: boolean;
	thinkingLevels: ThinkingLevel[];
	contextWindow?: number;
	maxTokens?: number;
	isDefault?: boolean;
}

export interface CapabilitySourceInfo {
	path: string;
	source: string;
	scope: "user" | "project" | "temporary";
	origin: "package" | "top-level";
	baseDir?: string;
}

export interface CapabilitySkill {
	name: string;
	title?: string;
	description: string;
	filePath: string;
	disableModelInvocation: boolean;
	enabled?: boolean;
	editable?: boolean;
	removable?: boolean;
	sourceLabel?: string;
	sourceInfo: CapabilitySourceInfo;
}

export interface CapabilityExtension {
	id?: string;
	name?: string;
	path: string;
	enabled?: boolean;
	commands: string[];
	tools: string[];
	sourceInfo: CapabilitySourceInfo;
}

export interface CapabilityTool {
	name: string;
	description: string;
	active: boolean;
	sourceInfo: CapabilitySourceInfo;
}

export interface ConfiguredPackage {
	source: string;
	kind?: "npm" | "git";
	name?: string;
	scope: "user" | "project";
	filtered: boolean;
	enabled?: boolean;
	installedPath?: string;
	version?: string;
	description?: string;
	skillCount?: number;
	extensionCount?: number;
	mcpBinNames?: string[];
}

export interface CapabilityDiagnostic {
	resource: "skill" | "extension";
	type: "warning" | "error" | "collision";
	message: string;
	path?: string;
}

export type McpTransport = "stdio" | "http" | "streamable-http" | "sse";

export interface McpServerSummary {
	name: string;
	status: "configured" | "disabled" | "starting" | "connected" | "disconnected" | "approval_required" | "error";
	toolCount: number;
	error?: string;
	toolNames?: string[];
	transport?: McpTransport;
	enabled?: boolean;
	exposure?: "direct" | "deferred";
	command?: string;
	args?: string[];
	url?: string;
	envKeys?: string[];
	headerKeys?: string[];
	timeoutMs?: number;
}

/** 后台等待确认的高风险工具调用；事件可能丢失，界面会轮询它兜底。 */
export interface PendingApproval {
	requestId: string;
	sessionId: string;
	toolName: string;
	prompt: string;
	reasons: string[];
	arguments?: unknown;
	riskScore: number;
	allowRemember?: boolean;
	expiresAt: string;
}

/** 主页「消息」卡：来自已连接服务（邮件 / GitHub / 日历）的最新条目。 */
export type HomeDigestKind = "mail" | "github" | "calendar";

export interface HomeDigestItem {
	id: string;
	kind: HomeDigestKind;
	source: string;
	title: string;
	from?: string;
	url?: string;
	at?: string;
	unread?: boolean;
}

export interface HomeDigest {
	items: HomeDigestItem[];
	counts: { mail: number; github: number; calendar: number };
	unreadCount: number;
	fetchedAt: string;
	errors: Record<string, string>;
}

/** 第三方应用授权（OAuth 或邮箱授权码）在设置里的展示形态。 */
export type AppAuthState = "unconfigured" | "authorizing" | "connected" | "expired" | "error";

export interface AppCatalogEntry {
	id: string;
	name: string;
	category: "mail" | "productivity" | "developer";
	kind: "oauth" | "password" | "token";
	scopes: string[];
	accountHint?: string;
	mount?: "stdio-mail" | "stdio-google" | "remote-mcp";
	state: AppAuthState;
	hasCredentials: boolean;
	needsClientId: boolean;
	available: boolean;
	authMode?: "dcr" | "client-oauth" | "token";
	via?: "oauth" | "imap" | "mcp-oauth" | "token";
	mountedName?: string;
	account?: string;
	expiresAt?: string;
	error?: string;
}

export interface McpServerFormConfig {
	name: string;
	transport?: McpTransport;
	command?: string;
	args?: string[];
	env?: Record<string, string>;
	url?: string;
	headers?: Record<string, string>;
	enabled?: boolean;
	disabled?: boolean;
	exposure?: "direct" | "deferred";
	timeoutMs?: number;
}

export interface McpServerProbeResult {
	ok: boolean;
	name: string;
	status: McpServerSummary["status"];
	toolCount: number;
	toolNames: string[];
	tools: Array<{ name: string; description: string }>;
	latencyMs: number;
	error?: string;
}

export interface McpConnectorAuditServer {
	name: string;
	enabled: boolean;
	exposure?: "direct" | "deferred";
	transport: string;
	status: McpServerSummary["status"];
	toolCount: number;
	toolNames: string[];
	latencyMs: number;
	probe?: { tool: string; ok: boolean; ms: number; error?: string };
	error?: string;
}

export interface McpConnectorAudit {
	auditAt: string;
	cwd: string;
	pool: {
		poolSize: number;
		entries: Array<{ key: string; warm: boolean; activeLeases: number; toolCount: number; broken: boolean; hasIdleTimer: boolean }>;
		cooldowns: Array<{ key: string; error: string; retryAt: number }>;
	};
	servers: McpConnectorAuditServer[];
	summary: { total: number; connected: number; failed: number; warmFromPool: number };
}

export interface SkillContentDetail {
	id: string;
	name: string;
	description: string;
	filePath: string;
	content: string;
	editable: boolean;
	removable: boolean;
	enabled: boolean;
	sourceLabel: string;
}

export interface ImportSkillResult {
	imported: Array<{ id: string; name: string; description: string }>;
	capabilities: ConversationCapabilities;
}

export interface CustomMarketplaceRepoRecord {
	id: string;
	name: string;
	fullName: string;
	url: string;
	description: string;
	type: "mcp" | "skills" | "plugins" | "all";
	typeName: string;
	stars?: string;
	featured?: boolean;
	tags: string[];
	itemsCount?: string;
}

export interface DiscoveredRepoItem {
	id: string;
	kind: "skills" | "mcp" | "plugins";
	name: string;
	description: string;
	source: string;
	importUrl?: string;
	path: string;
	tags: string[];
}

export interface FetchedMarketplaceRepo {
	repoUrl: string;
	owner: string;
	repo: string;
	defaultBranch: string;
	description: string;
	stars: number;
	items: DiscoveredRepoItem[];
}

export interface ConversationCapabilities {
	skills: CapabilitySkill[];
	extensions: CapabilityExtension[];
	tools: CapabilityTool[];
	packages: ConfiguredPackage[];
	diagnostics: CapabilityDiagnostic[];
	mcp: {
		configured: boolean;
		loaded: boolean;
		packageSources: string[];
		extensionPaths: string[];
		commands: string[];
		tools: string[];
		servers: McpServerSummary[];
		diagnostics?: string[];
	};
}

export interface ConversationRpcEvent {
	instanceId: string;
	event: unknown;
}

export interface ConversationUiOptionDetail {
	label: string;
	description?: string;
	recommended?: boolean;
}

export type UiBlockedKind = "permission" | "question" | "auth";

export type ConversationUiRequest =
	| {
			type: "extension_ui_request";
			id: string;
			method: "select";
			title: string;
			description?: string;
			options: string[];
			optionDetails?: ConversationUiOptionDetail[];
			multiSelect?: boolean;
			allowCustom?: boolean;
			blockedKind?: UiBlockedKind;
			timeout?: number;
	  }
	| { type: "extension_ui_request"; id: string; method: "confirm"; title: string; message: string; blockedKind?: UiBlockedKind; timeout?: number }
	| {
			type: "extension_ui_request";
			id: string;
			method: "input";
			title: string;
			description?: string;
			placeholder?: string;
			blockedKind?: UiBlockedKind;
			timeout?: number;
	  }
	| { type: "extension_ui_request"; id: string; method: "editor"; title: string; prefill?: string; blockedKind?: UiBlockedKind }
	| {
			type: "extension_ui_request";
			id: string;
			method: "notify";
			message: string;
			notifyType?: "info" | "warning" | "error";
	  }
	| { type: "extension_ui_request"; id: string; method: "set_editor_text"; text: string };

export type ConversationUiResponse =
	| { id: string; value: string }
	| { id: string; confirmed: boolean }
	| { id: string; cancelled: true };

export interface CreateConversationInput {
	mode: AgentMode;
	label?: string;
	cwd?: string;
	inMemory?: boolean;
	/** Perception thread: hidden from chat lists and destroyed once it answers. */
	ephemeral?: boolean;
	/** Pet-window conversation: a real chat that must not claim the main window's selection. */
	pet?: boolean;
}

export interface ModelDefinition {
	id: string;
	name: string;
	api?: string;
	baseUrl?: string;
	reasoning?: boolean;
	input?: string[];
	cost?: {
		input?: number;
		output?: number;
		cacheRead?: number;
		cacheWrite?: number;
	};
	contextWindow?: number;
	maxTokens?: number;
	headers?: Record<string, string>;
}

export interface ModelProviderConfig {
	name?: string;
	enabled?: boolean;
	baseUrl?: string;
	apiKey?: string;
	api?: string;
	headers?: Record<string, string>;
	authHeader?: boolean;
	contextWindow?: number;
	models?: ModelDefinition[];
}

export interface ModelProbeResult {
	modelId: string;
	ok: boolean;
	latencyMs: number;
	contextWindow: number;
	maxTokens: number;
	reasoning: boolean;
	input: string[];
	error?: string;
	probedAt: number;
	details?: {
		visionSupport: boolean;
		detectedMaxTokens?: number;
		detectedContext?: number;
		reasoningTokensDetected?: boolean;
	};
}

/** A single model from the pi.dev catalog (get_available_models), with cost metadata. */
export interface AvailableModel {
	provider: string;
	id: string;
	name: string;
	api?: string;
	baseUrl?: string;
	reasoning?: boolean;
	input?: string[];
	cost?: {
		input?: number;
		output?: number;
		cacheRead?: number;
		cacheWrite?: number;
	};
	contextWindow?: number;
	maxTokens?: number;
	isDefault?: boolean;
}

/** Auth status for one provider, surfaced by get_provider_auth_status. */
export interface ProviderAuthStatus {
	provider: string;
	type?: string;
	source?: string;
	configured: boolean;
}

export interface VisionFallbackConfig {
	enabled: boolean;
	configured: boolean;
	provider: string;
	model: string;
}

export interface VisionFallbackModel {
	id: string;
	name: string;
	inputPrice: number;
	outputPrice: number;
	priceLabel: string;
}

export type AgnesImageSize = "1K" | "2K" | "3K" | "4K";
export type AgnesImageRatio = "1:1" | "3:4" | "4:3" | "16:9" | "9:16" | "2:3" | "3:2" | "21:9";
export type AgnesVideoStatus = "queued" | "in_progress" | "completed" | "failed";

export interface AgnesMediaCapabilities {
	configured: boolean;
	imageModel: string;
	videoModel: string;
}

export interface AgnesImageRequest {
	prompt: string;
	size: AgnesImageSize;
	ratio: AgnesImageRatio;
	returnBase64?: boolean;
	images?: string[];
}

export interface AgnesGeneratedImage {
	url?: string;
	data?: string;
	mimeType?: string;
	revisedPrompt?: string;
}

export interface AgnesImageResult {
	model: string;
	created?: number;
	images: AgnesGeneratedImage[];
}

export interface AgnesVideoRequest {
	prompt: string;
	width: number;
	height: number;
	numFrames: number;
	frameRate: number;
	image?: string;
	negativePrompt?: string;
	seed?: number;
}

export interface AgnesVideoResult {
	model: string;
	taskId?: string;
	videoId: string;
	status: AgnesVideoStatus;
	progress: number;
	createdAt?: number;
	completedAt?: number;
	seconds?: string;
	size?: string;
	url?: string;
	sizeMapping?: unknown;
	error?: unknown;
}

export interface MediaSaveInput {
	url?: string;
	data?: string;
	mimeType?: string;
	filename?: string;
}

export type MediaComposerMode = "chat" | "image" | "video";
export type GeneratedMediaStatus = "generating" | AgnesVideoStatus;

export interface GeneratedMediaItem {
	id: string;
	kind: "image" | "video";
	prompt: string;
	model: string;
	createdAt: number;
	status: GeneratedMediaStatus;
	progress?: number;
	settings: string;
	image?: AgnesGeneratedImage;
	video?: AgnesVideoResult;
	error?: string;
}

export type GitFileStatus = "modified" | "added" | "deleted" | "renamed" | "untracked" | "conflicted";

export interface GitFileChange {
	path: string;
	status: GitFileStatus;
	staged: boolean;
	oldPath?: string;
}

export interface GitStatusResult {
	isRepo: boolean;
	branch: string;
	upstream?: string;
	ahead: number;
	behind: number;
	files: GitFileChange[];
	error?: string;
}

export interface GitBranch {
	name: string;
	current: boolean;
}

export interface ArchivedMemoryEntry {
	type: string;
	key: string;
	value: string;
	body?: string;
	reason?: string;
	archivedAt: string;
	scope: "project" | "global";
}

export interface ProviderPingResult {
	ok: boolean;
	latencyMs: number;
	status: number;
	message: string;
	modelCount?: number;
	resolvedBaseUrl?: string;
}

export interface SystemTelemetryData {
	cpu: {
		model: string;
		cores: number;
		loadAvg: number[];
		/** Present only on the legacy flat telemetry shape. */
		usagePercent?: number;
	};
	memory: {
		totalGb: number;
		usedGb: number;
		freeGb: number;
		usagePercent: number;
	};
	disk?: {
		totalGb: number;
		usedGb: number;
		freeGb: number;
		usagePercent: number;
	};
	battery?: {
		hasBattery: boolean;
		percentage?: number;
		charging?: boolean;
		source?: string;
	};
}

export interface PortProcessInfo {
	command: string;
	pid: number;
	user: string;
	node: string;
	port: number;
}

// ── AutoPilot & Symbol Graph Types ──────────────────────────────────────────
export type AutoPilotStatus =
	| "idle"
	| "queued"
	| "creating_worktree"
	| "planning"
	| "executing"
	| "testing"
	| "diagnosing"
	| "ready_for_review"
	| "merged"
	| "discarded"
	| "cancelled"
	| "failed";

export type AutoPilotStepStatus = "pending" | "running" | "passed" | "failed" | "skipped";

export interface AutoPilotStep {
	id: string;
	name: string;
	status: AutoPilotStepStatus;
	detail?: string;
	startedAt?: string;
	finishedAt?: string;
	error?: string;
}

export interface DiscoveredIssue {
	dimension: "typecheck" | "test" | "lint" | "build";
	command: string;
	exitCode: number;
	output: string;
	summary: string;
}

export interface VerificationPipeline {
	typecheckCommand?: string;
	testCommand?: string;
	lintCommand?: string;
	buildCommand?: string;
}

export interface AutoPilotTask {
	taskId: string;
	cwd: string;
	prompt: string;
	worktreePath: string;
	branch: string;
	baseBranch: string;
	status: AutoPilotStatus;
	currentIteration: number;
	maxIterations: number;
	totalTokensUsed?: number;
	totalToolCalls?: number;
	maxTotalTokens?: number;
	maxTotalToolCalls?: number;
	deadlineAt?: string;
	steps: AutoPilotStep[];
	testCommand?: string;
	verificationPipeline?: VerificationPipeline;
	discoveredIssues?: DiscoveredIssue[];
	totalIssuesResolved?: number;
	diff?: string;
	changedFiles?: string[];
	sessionId?: string;
	logs?: string[];
	createdAt?: string;
	updatedAt?: string;
	error?: string;
	summary?: string;
}

export type SymbolKind = "function" | "class" | "interface" | "type" | "enum" | "variable" | "struct" | "trait";

export interface CodeSymbol {
	name: string;
	kind: SymbolKind;
	filePath: string;
	line: number;
	exportScope?: "export" | "default" | "local";
	signature?: string;
}

export interface PreviewLogEntry {
	ts: number;
	stream: "stdout" | "stderr" | "system";
	text: string;
}

export interface ProjectPreviewDetection {
	cwd: string;
	detectedKind: "node-dev" | "static-html" | "python-web" | "unknown";
	framework: string;
	suggestedMode: "static" | "command";
	suggestedCommand?: string;
	packageScripts: Array<{ name: string; command: string; script: string }>;
	staticRoot?: string;
	entryFile?: string;
	htmlFiles: string[];
	hasCloudflared: boolean;
}

export interface PreviewTunnelState {
	status: "idle" | "starting" | "running" | "error";
	provider?: "cloudflared" | "localhost.run";
	targetUrl?: string;
	publicUrl?: string;
	error?: string;
	startedAt?: number;
}

export interface ProjectPreviewState {
	cwd: string;
	status: "idle" | "starting" | "running" | "error" | "stopped";
	mode?: "static" | "command";
	command?: string;
	staticRoot?: string;
	entryFile?: string;
	url?: string;
	port?: number;
	pid?: number;
	startedAt?: number;
	error?: string;
	logs: PreviewLogEntry[];
	tunnel: PreviewTunnelState;
}


