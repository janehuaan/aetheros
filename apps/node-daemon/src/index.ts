import { setForegroundContext } from "./foreground-context.js";
import { activeTaskRuns } from "./task-runtime-control.js";
import { createConnection, createServer, type Socket } from "node:net";
import { createHash, randomUUID } from "node:crypto";
import { appendFile, chmod, mkdir, readFile, readdir, realpath, rm, stat } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { PROTOCOL_VERSION, parseClientRequest, type ClientRequest, type ServerMessage, type SessionInfo } from "./protocol.js";
import { routePrompt } from "./prompt-routing.js";
import { sessionEventReplay } from "./event-replay.js";
import { dataDir, socketPath } from "./paths.js";
import { daemonLogPath, logDaemonEvent } from "./daemon-log.js";
import { createWorkspaceWorktree, listWorkspaceWorktrees, mergeWorkspaceWorktree, removeWorkspaceWorktree } from "./workspace-worktree.js";
import { initializeNodeDatabase, pruneMaintenanceTables, pruneStaleRunArtifacts } from "./database.js";
import { deleteMcpServer, importPiMcpConfiguration, listMcpServerConfigs, readMcpConfigurationText, saveMcpConfigurationText, setMcpServerEnabled, upsertMcpServer } from "./mcp-config.js";
import { appAuthorizationStatus, appMcpMount, appOAuthRedirectUri, appRemoteMount, authorizeRemoteApp, beginAppAuthorization, disconnectApp, listAppCatalog, saveAppCredentials, saveAppToken, saveMailboxAccount, setAppMountHandlers, setLegacyAppReader } from "./app-auth.js";
import { admitGatewayExecution, attachGatewayExecutionMandate, finishGatewayExecution, getGatewayExecution, listGatewayExecutions, recoverInterruptedGatewayExecutions, type GatewayExecution } from "./gateway-execution-ops.js";
import { APPROVAL_TTL_MS, assertActionAuthorizationExecutable, authorizeAction, beginExecutionMandate, claimActionAuthorizationExecutable, closeExecutionMandate, createSecurityApprovalRequest, digestActionArguments, extendMandateForAuthorization, finishSecurityApprovalRequest, getApprovalRequest, listCapabilitySecurityRecords, listPendingApprovalRequests, markApprovalReusable, recoverInterruptedMandates, registerMandateRevocationHandler, reuseDurableApproval, revokeCapabilityGrant, updateActionAuthorization, type DurableApproval } from "./authorization-ops.js";
import { createWorldIdentityLink, deleteWorldRetentionPolicy, getWorldEntity, getWorldLiveSnapshot, listRuntimeEvents, listWorkspaceWorldSummaries, listWorldObservations, listWorldRetentionPolicies, pruneExpiredWorldObservations, recordWorldObservation, revokeWorldIdentityLink, upsertWorldRetentionPolicy, worldEntityIdFor } from "./world-model-ops.js";
import { refreshWorldSensorsNow, startWorldSensors } from "./world-sensors.js";
import { clearRememberedToolApprovals } from "./authorization-ops.js";
import { tryAutomaticToolApproval } from "./approval-policy.js";
import { closeConversationTraceDatabase, recordConversationTraceEvent } from "./conversation-trace-ops.js";
import { createRuntimeCommand, executeIdempotentRuntimeCommand, recoverPendingRuntimeCommands, startRuntimeEventDispatcher, subscribeRuntimeEvent, subscribeRuntimeSignal } from "./runtime-events.js";
import { deleteRuntimeTriggerRule, evaluateRuntimeTriggerEvent, listRuntimeTriggerRules, startRuntimeTriggerEvaluator, upsertRuntimeTriggerRule } from "./trigger-ops.js";
import { executeRuntimeTriggerAction } from "./runtime-trigger-actions.js";
import { appendAgentMessage, appendCompaction, deleteAgentHistory, forkJournalAtEntry, getConversation, getSessionEvents, inspectLastUserTurnForRetry, readAgentHistory, readSessionTitleSeed, rollbackToLastUserMessage } from "./journal.js";
import { compactPiHistory, listPendingPiUiRequests, listPiCommands, respondToPiUi, runPiTurn } from "./agent/pi.js";
import { writeTurnAudit } from "./agent/turn-audit.js";
import { drainPiWorkerPool, enablePiWorkerPool, evictWarmInteractiveWorker, registerIdleSessionEventHandler } from "./agent/pi-worker-host.js";
import { invalidateAetherModelRuntimeCache } from "./agent/pi-completion.js";
import { disposeMcpPool, prewarmMcpPool, testMcpServerConnection, auditMcpConnectors, getMcpPoolHealth } from "./agent/mcp-tools.js";
import { beginMcpAuthorization, clearMcpOAuth, pendingMcpAuthorizeUrl, setMcpOAuthAuthorizedHandler } from "./mcp-oauth.js";
import { detectProjectPreview, disposeAllPreviews, getProjectPreviewStatus, startPreviewTunnel, startProjectPreview, stopPreviewTunnel, stopProjectPreview } from "./preview-ops.js";
import { autoCompactIfNeeded, trimLaneHistory } from "./agent/auto-compact.js";
import { resolveAutomaticThinkingLevel } from "./agent/auto-thinking.js";
import { loadAetherPiModelConfig, parseModelReference } from "./agent/model-config.js";
import { configureVisionFallback, deleteModelProvider, getAppSettings, getProviderModelConfig, getUserProfile, getVisionFallback, saveModelProvider, saveUserProfile, setConversationModel, setConversationThinkingLevel, updateAppSettings } from "./conversation-config.js";
import { applyDiffHunks as applyWorkspaceDiffHunks, defaultChatWorkspacePath, defaultWorkspacePath, getGitStatus, getRepositoryMap, getSymbolReferences, getWorkspaceSummary, gitOperation, indexWorkspaceCode, readWorkspaceFile, searchCodeSymbols, searchWorkspaceCode } from "./workspace.js";
import { advanceTaskSchedule, cancelTaskRun, claimTaskResume, claimTaskRun, createStepRun, listQueuedTaskRuns, createTask as createStoredTask, deleteTask as deleteStoredTask, finishStepRun, finishTaskRun, getTask as getStoredTask, getTaskRunResourceBudget, getTaskStepCheckpointLineage, listDueTasks, listStepRuns, listTaskRunTraceEvents, listTasks as listStoredTasks, readRunLog, recordTaskRunCpuMillis, recordTaskRunMemorySample, recordTaskRunTraceEvent, recordTaskRunUsage, recoverInterruptedTaskRuns, resolveTaskStepReview, setTaskPaused as setStoredTaskPaused } from "./task-ops.js";
import { runTaskShellCommand } from "./task-command.js";
import { DEFAULT_PI_RUN_BUDGET } from "./agent/run-governance.js";
import { restoreMemoryRevision, memoryGovernanceRecords, configureMemoryAccess, memoryRevisionHistory, deleteMemoryEntry, deleteMemorySkill, getMemoryHub, listArchivedMemory, maintainMemory, pruneLowQualitySynthesizedSkills, pruneStaleRolloutSummaries, readMemoryHandbook, recordConversationMemory, restoreArchivedMemory, saveMemoryHandbook, triggerMemoryConsolidation, writeMemoryEntry } from "./memory-ops.js";
import { backfillMemoryVectors, disposeSemanticEncoder, getSemanticMemoryStatus, wasSemanticEncoderLoaded } from "./semantic-memory.js";
import {
	fetchMarketplacePackageUrl,
	fetchMarketplaceRepoCatalog,
	getConversationCapabilities,
	getCustomMarketplaceRepos,
	importSkillFromSource,
	installConversationPackage,
	installSkill,
	readSkillContent,
	removeConversationPackage,
	removeSkill,
	saveCustomMarketplaceRepos,
	setExtensionEnabled,
	setPackageEnabled,
	setSkillEnabled,
	type CustomMarketplaceRepoRecord,
} from "./capability-ops.js";
import { getTodayBriefing } from "./proactive-ops.js";
import { getTechFeed } from "./tech-feed-ops.js";
import { appendIntelReply, pushIntel, readIntelStream, runIntelPushCycle, type IntelPushResult } from "./intel-push.js";
import { tailscaleStart, tailscaleStatus, tailscaleStop } from "./tailscale-ops.js";
import { getHomeDigest, watchHomeDigest } from "./home-digest.js";
import { runEvolutionScan, runEvolutionRegressionScan } from "./evolution-ops.js";
import { executeEvolutionProposal } from "./evolution-execution.js";
import { checkJevCommand, checkJevFilePath, evaluateJevTask, processJevOutput } from "./jev-ops.js";
import { getJevDreamerStatus, startJevDreamScheduler, triggerJevDreaming } from "./jev-dreamer.js";
import { addSubagentNode, createSubagent, getSubagentTree, setSubagentPublisher, updateSubagent } from "./subagent-registry.js";
import { clearJevRuntimeBlocks, getJevRuntimeTelemetry, recordJevAuditEvent } from "./jev-runtime.js";
import { finishGatewayAction, getSafetyStatus, initializePersistedGlobalKillSwitch, initializePersistedTokenBudget, reserveGatewayAction, setPersistedGlobalKillSwitch } from "./safety-ops.js";
import { executeReadOnlyGatewayAction } from "./gateway-read-ops.js";
import { evaluateDecision } from "./decision-ops.js";
import { acceptHarnessSkill, evolveHarness, runHarnessBenchmark } from "./harness-ops.js";
import { listOfficialHarnessTasks, runOfficialHarnessBenchmark } from "./official-harness-ops.js";
import { predictNextMessage } from "./composer-predictions.js";
import { evaluateProactiveTrigger } from "./proactive-brain.js";
import {
	containsSensitiveSecret,
	getMemoryGraphSnapshot,
	getPendingTurnsSinceSleep,
	recordProactiveHabitMemory,
	resetPendingTurnsSinceSleep,
	retractMemoryEdge,
	runMemorySleepConsolidationAsync,
	scheduleAutoMemoryExtraction,
	type TurnMemoryEvent,
} from "./mem-engine.js";
import { cloudClearAuth, cloudClearPassphrase, cloudRegisterProject, cloudSetAuth, cloudSetPassphrase, cloudStatus, cloudSyncNow, startCloudSyncLoop } from "./cloud-ops.js";
import { continueAutoPilot, discardAutoPilot, dispatchTicketTaskRun, getAutoPilotStatus, mergeAutoPilot, prepareTicketTaskRecovery, queueTicketTaskRun, recoverAutoPilotTasks, recoverQueuedAutoPilotTasks, setAutoPilotTaskPublisher, startAutoPilot, stopAutoPilotTask } from "./autopilot-ops.js";
import { installProviderStreamTrace } from "./provider-stream-trace.js";
import { getConfiguredWorkerProfiles, saveWorkerProfileIdentities } from "./worker-profile-config.js";
import { createVideo, generateImage, getMediaCapabilities, getVideo } from "./media-ops.js";
import { batchProbeProviderModels, fetchProviderRemoteModels, getProviderAuthStatus, pingModelProvider, probeModelCapabilities, providerLogin, providerLogout } from "./provider-ops.js";
import { acknowledgeSuperagentNotification, closeSuperagentTicket, enqueueSuperagentFollowUp, ensureTicketMonitor, listSuperagentEvaluations, listSuperagentNotifications, listSuperagentTickets, manageSuperagentInput, recoverInterruptedSuperagentTickets, recoverQueuedSuperagentTickets, reviewSuperagentEvaluation, stopSuperagentTicket, submitSuperagentTicket, promoteSuperagentEvaluation } from "./work-ops.js";
import { createFilesystemCapabilityTools, type JevApprovalRequest } from "./agent/capability-gateway.js";
import { beginCoordinatorTurn, memberTools, parkCoordinatorIfSwarmExists, pruneOrphanSwarmArtifacts, routeSwarmCommand, setSwarmSessionEventEmitter, settleCoordinatorTurn, swarmAcknowledge, swarmActivity, swarmCoordinatorModel, swarmAdopt, swarmAdoptions, swarmAdd, swarmDiscard, swarmKill, swarmPark, swarmPost, swarmRead, swarmRelease, swarmSnapshot, swarmStatus, swarmWait, swarmWorktrees, withSwarmTools } from "./swarm-ops.js";
import { beginLanPairing, getLanStatus, publishLanEvent, revokeLanDevices, setLanEnabled, startLanServer, stopLanServer } from "./lan.js";
import type { PiSessionControl } from "./agent/pi.js";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { claimActionCardExecution, deletePersonalGoal, deletePersonalMemory, dismissActionCard, finishActionCardExecution, getActionCard, listActionCards, listMemoryEntries, listPersonalGoals, listPersonalMemories, listTasks, updatePersonalGoalProgress, upsertPersonalGoal, upsertPersonalMemory } from "./storage.js";
import type { ImageContent } from "@earendil-works/pi-ai";
import { forgetApprovalSocket, replayPendingApprovalEvents, type PendingApprovalEvent } from "./approval-event-replay.js";
import { admitConversationSubmission, claimInterruptedConversationSubmission, getConversationSubmission, recoverInterruptedConversationSubmissions, setConversationSubmissionStatus } from "./submission-ops.js";
import {
	backfillUnnamedSessionTitles,
	createSession as persistNewSession,
	deleteSession as removeSessionMetadata,
	deriveSessionTitleFromPrompt,
	isEphemeralSwarmSession,
	listSessions as readSessionSnapshot,
	pruneStaleEphemeralSessions,
	renameSession as renameStoredSession,
	touchSession,
	updateSessionWorkspace as updateStoredWorkspace,
	updateSessionModel as updateStoredModel,
	updateSessionThinkingLevel as updateStoredThinkingLevel,
} from "./sessions.js";

// An authorized app becomes a normal MCP entry, so the agent reaches it through tools.
setAppMountHandlers({
	onMount: async (appId) => {
		const mount = await appMcpMount(appId);
		if (!mount) return;
		await upsertMcpServer(mount, String(mount.name));
		await disposeMcpPool();
		evictWarmInteractiveWorker();
	},
	onUnmount: async (appId) => {
		const mount = await appMcpMount(appId);
		const name = mount ? String(mount.name) : appId;
		await deleteMcpServer(name);
		await deleteMcpServer(appId);
		await disposeMcpPool();
		evictWarmInteractiveWorker();
	},
});

// Mailboxes configured before the authorization center already work through their own
// MCP entry; adopt them as "connected" instead of asking the user to re-enter codes.
setLegacyAppReader(async (appId) => {
	const { servers } = await listMcpServerConfigs();
	const entry = servers.find((server) => server.name.toLowerCase() === appId.toLowerCase());
	if (!entry) return null;
	const account = entry.env?.EMAIL_USER;
	if (!account || !entry.env?.EMAIL_PASS) return null;
	return { account, serverName: entry.name };
});

// Remote MCP authorization completes in the browser; reconnect immediately afterwards.
setMcpOAuthAuthorizedHandler(() => {
	void disposeMcpPool();
	evictWarmInteractiveWorker();
});

const productionSocketPath = join(dataDir, "aether.sock");
const startedAt = Date.now();
const runtimeRootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function loadKernelRuntimeMetadata(): {
	version: string;
	piVersion?: string;
	buildTime?: string;
	gitCommit?: string;
	protocolVersion?: number;
	runtimePath: string;
	runtimeSource?: string;
} {
	let version = "0.1.0-node-preview";
	let piVersion: string | undefined;
	let buildTime: string | undefined;
	let gitCommit: string | undefined;
	let protocolVersion: number | undefined;
	const manifestPath = join(runtimeRootDir, "manifest.json");
	if (existsSync(manifestPath)) {
		try {
			const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
			if (typeof manifest.version === "string" && manifest.version.trim()) version = manifest.version.trim();
			if (typeof manifest.piVersion === "string") piVersion = manifest.piVersion;
			if (typeof manifest.buildTime === "string") buildTime = manifest.buildTime;
			if (typeof manifest.gitCommit === "string") gitCommit = manifest.gitCommit;
			if (typeof manifest.protocolVersion === "number") protocolVersion = manifest.protocolVersion;
		} catch { /* ignore malformed manifest */ }
	}
	return {
		version,
		piVersion,
		buildTime,
		gitCommit,
		protocolVersion,
		runtimePath: process.env.AETHER_RUNTIME_DIR || runtimeRootDir,
		runtimeSource: process.env.AETHER_RUNTIME_SOURCE,
	};
}

const kernelRuntimeMeta = loadKernelRuntimeMetadata();
const MAX_FRAME_CHARS = 64 * 1024 * 1024;
const server = createServer((socket) => handleConnection(socket));
const subscriptions = new Map<Socket, Set<string>>();
type ActiveTurn = { controller: AbortController; control?: PiSessionControl; submissionIds: Set<string>; kind?: "gateway"; tools?: Map<string, { toolCallId: string; toolName: string; status: "running" | "updating" }> };
const activeTurns = new Map<string, ActiveTurn>();
const pendingJevApprovals = new Map<string, PendingApprovalEvent & { resolve: (approved: boolean, remember?: boolean) => void }>();
const activeSubagents = new Map<string, AbortController>();
const activeDispatches = new Map<string, AbortController>();
/** Sessions whose history is being compacted right now; their journals are temporarily incoherent. */
const compactingSessions = new Set<string>();

/** A failed status write must never mask the terminal event or leave a submission stuck "running". */
function recordTrackedSubmissionStatus(sessionId: string, submissionIds: Iterable<string>, status: "succeeded" | "failed" | "cancelled" | "interrupted", reason?: string): void {
	for (const submissionId of submissionIds) {
		try { setConversationSubmissionStatus(sessionId, submissionId, status, reason); }
		catch (error) { console.error(`[submission] could not record ${status} for ${submissionId}: ${error instanceof Error ? error.message : String(error)}`); }
	}
}

/** Track that a session's journal is temporarily read-unsafe while its history compacts. */
async function runTrackedCompaction<T>(sessionId: string, op: () => Promise<T>): Promise<T> {
	compactingSessions.add(sessionId);
	try { return await op(); }
	finally { compactingSessions.delete(sessionId); }
}

let taskSchedulerBusy = false;
let taskSchedulerTimer: NodeJS.Timeout | undefined;
let intelPushTimer: NodeJS.Timeout | undefined;

type TaskStepDefinition = { id: string; title: string; prompt: string; dependsOn: string[] };

const MAX_TURN_MEMORY_EVENTS = 20;
const MAX_TURN_MEMORY_EVENT_SUMMARY_CHARS = 500;

function recordTurnMemoryEvent(events: TurnMemoryEvent[], kind: TurnMemoryEvent["kind"], summary: string): void {
	if (events.length >= MAX_TURN_MEMORY_EVENTS) return;
	const trimmed = summary.replace(/\s+/g, " ").trim().slice(0, MAX_TURN_MEMORY_EVENT_SUMMARY_CHARS);
	if (!trimmed || containsSensitiveSecret(trimmed)) return;
	events.push({ kind, summary: trimmed });
}

function summarizeTurnPayload(value: unknown): string {
	if (value === undefined || value === null) return "";
	if (typeof value === "string") return value;
	try {
		return JSON.stringify(value) ?? "";
	} catch {
		return String(value);
	}
}

function collectTurnMemoryEvent(events: TurnMemoryEvent[], event: { type?: string; toolName?: unknown; args?: unknown; isError?: unknown; result?: unknown; reason?: unknown }): void {
	if (event.type === "tool_execution_start" && typeof event.toolName === "string") {
		recordTurnMemoryEvent(events, "tool_call", `${event.toolName} ${summarizeTurnPayload(event.args)}`);
	} else if (event.type === "tool_execution_end" && typeof event.toolName === "string") {
		const isError = event.isError === true;
		recordTurnMemoryEvent(events, isError ? "tool_effect" : "tool_result", `${event.toolName} ${isError ? "error" : "ok"} ${summarizeTurnPayload(event.result)}`);
	} else if (event.type === "compaction_end" && typeof event.reason === "string") {
		recordTurnMemoryEvent(events, "context_snapshot", `context compacted (${event.reason})`);
	}
}

async function requestJevApproval(sessionId: string, request: JevApprovalRequest, controller: AbortController): Promise<boolean> {
	const { signal } = controller;
	if (signal.aborted) return Promise.resolve(false);
	const automatic = await tryAutomaticToolApproval(request, sessionId);
	if (signal.aborted) return false;
	if (automatic !== undefined) return automatic;
	// A resumed turn re-issues the same call under a fresh mandate: reuse the
	// human decision (exact session + tool + arguments digest) instead of asking again.
	if (reuseDurableApproval(request.authorizationId, sessionId, request.toolName)) return true;
	const requestId = randomUUID();
	// Human decisions outlive turns by default (24h); deployments may shorten or
	// lengthen the wait with `approval.ttlMs`, bounded to one week.
	const approvalSettings = (await getAppSettings()).approval as Record<string, unknown> | undefined;
	const configuredTtl = typeof approvalSettings?.ttlMs === "number" && Number.isFinite(approvalSettings.ttlMs) ? approvalSettings.ttlMs : APPROVAL_TTL_MS;
	const approvalTimeoutMs = Math.max(1_000, Math.min(configuredTtl, 7 * 24 * 60 * 60 * 1000));
	const expiresAt = new Date(Date.now() + approvalTimeoutMs).toISOString();
	// Waiting for the human is a legal task state that may outlive the mandate's
	// default TTL; keep the waiting mandate (and its grants) alive until the deadline.
	extendMandateForAuthorization(request.authorizationId, expiresAt);
	createSecurityApprovalRequest({
		id: requestId, authorizationId: request.authorizationId, sessionId, toolName: request.toolName,
		prompt: request.prompt, riskScore: request.riskScore, expiresAt,
		argumentsJson: JSON.stringify(request.arguments ?? null),
		reasonsJson: JSON.stringify(request.reasons ?? []),
		resumePayloadJson: JSON.stringify({ authorizationId: request.authorizationId, toolName: request.toolName }),
	});
	return new Promise((resolve) => {
		let settled = false;
		const finish = (approved: boolean, state: "approved" | "denied" | "expired" = approved ? "approved" : "denied", remember = false) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal.removeEventListener("abort", onAbort);
			pendingJevApprovals.delete(requestId);
			try {
				const persisted = finishSecurityApprovalRequest(requestId, state, approved && remember && request.allowRemember !== false);
				emitSessionEvent(sessionId, { type: "jev_confirmation_resolved", requestId, state: approved && !persisted ? "expired" : state });
				resolve(approved && persisted);
			} catch (error) {
				console.error(`[security] approval decision persistence failed: ${error instanceof Error ? error.message : String(error)}`);
				emitSessionEvent(sessionId, { type: "jev_confirmation_resolved", requestId, state: "denied" });
				resolve(false);
			}
		};
		const onAbort = () => finish(false, "expired");
		// The deadline ends the wait, not the turn: the tool call reports a denial and
		// the model can decide what to do next. Only an explicit stop aborts the turn.
		const timer = setTimeout(() => { finish(false, "expired"); }, approvalTimeoutMs);
		const event = {
			type: "jev_confirmation_requested", requestId, toolName: request.toolName,
			prompt: request.prompt, reasons: request.reasons, arguments: request.arguments,
			allowRemember: request.allowRemember !== false,
			riskScore: request.riskScore, expiresAt,
		};
		pendingJevApprovals.set(requestId, { sessionId, event, deliveredTo: new Set(), resolve: (approved, remember) => finish(approved, approved ? "approved" : "denied", remember) });
		signal.addEventListener("abort", onAbort, { once: true });
		if (signal.aborted) { onAbort(); return; }
		emitSessionEvent(sessionId, event);
	});
}

function respondToJevApproval(sessionId: string, requestId: string, approved: boolean, remember = false): boolean {
	const pending = pendingJevApprovals.get(requestId);
	if (pending) {
		if (pending.sessionId !== sessionId) return false;
		pending.resolve(approved, remember);
		return true;
	}
	// The waiting turn may be gone (daemon restart, dropped worker): the decision is
	// durable, so record it and resume the task from its journal checkpoint.
	const durable = getApprovalRequest(requestId);
	if (!durable || durable.sessionId !== sessionId || durable.state !== "pending") return false;
	const persisted = finishSecurityApprovalRequest(requestId, approved ? "approved" : "denied", remember);
	emitSessionEvent(sessionId, { type: "jev_confirmation_resolved", requestId, state: !persisted ? "expired" : approved ? "approved" : "denied" });
	if (approved && persisted) {
		markApprovalReusable(requestId);
		void resumeSuspendedApproval(requestId);
	}
	return persisted;
}

function durableApprovalEvent(approval: DurableApproval): Record<string, unknown> {
	let argumentsValue: unknown = null;
	try { argumentsValue = approval.argumentsJson ? JSON.parse(approval.argumentsJson) : null; } catch { argumentsValue = approval.argumentsJson; }
	let reasons: unknown = [];
	try { reasons = approval.reasonsJson ? JSON.parse(approval.reasonsJson) : []; } catch { reasons = []; }
	return {
		type: "jev_confirmation_requested", requestId: approval.requestId, toolName: approval.toolName,
		prompt: approval.prompt, reasons, arguments: argumentsValue, allowRemember: true,
		riskScore: approval.riskScore, expiresAt: approval.expiresAt, sessionId: approval.sessionId,
	};
}

/** Live approvals first, then durable ones the process no longer holds in memory. */
function collectPendingApprovalEvents(scope?: string): Array<Record<string, unknown>> {
	const now = Date.now();
	const events: Array<Record<string, unknown>> = [...pendingJevApprovals.values()]
		.filter((approval) => {
			if (scope && approval.sessionId !== scope) return false;
			const expiresAt = typeof (approval.event as { expiresAt?: unknown }).expiresAt === "string" ? Date.parse((approval.event as { expiresAt: string }).expiresAt) : Number.NaN;
			return Number.isFinite(expiresAt) && expiresAt > now;
		})
		.map((approval) => ({ ...(approval.event as Record<string, unknown>), sessionId: approval.sessionId }));
	const seen = new Set(events.map((event) => event.requestId));
	for (const approval of listPendingApprovalRequests(scope)) {
		if (!seen.has(approval.requestId)) events.push(durableApprovalEvent(approval));
	}
	return events;
}

/**
 * Append honest tool results for trailing tool calls the journal never answered.
 * A turn that stopped while waiting for approval leaves the call without a result,
 * and every provider rejects that transcript on the next request.
 */
async function repairDanglingToolCalls(sessionId: string): Promise<void> {
	const history = await readAgentHistory(sessionId);
	const answered = new Set<string>();
	for (const message of history) {
		const record = message as unknown as Record<string, unknown>;
		if (record.role === "toolResult" && typeof record.toolCallId === "string") answered.add(record.toolCallId);
	}
	for (let i = history.length - 1; i >= 0; i -= 1) {
		const record = history[i] as unknown as Record<string, unknown>;
		if (record.role === "user" || record.role === "toolResult") break;
		if (record.role !== "assistant" || !Array.isArray(record.content)) continue;
		for (const block of record.content) {
			const call = block as Record<string, unknown>;
			if ((call.type !== "toolCall" && call.type !== "tool_use") || typeof call.id !== "string" || answered.has(call.id)) continue;
			await appendAgentMessage(sessionId, {
				role: "toolResult", toolCallId: call.id, toolName: typeof call.name === "string" ? call.name : "tool",
				content: [{ type: "text", text: "This call waited for user approval and did not execute. The user has since approved it; retry the same call if it is still needed." }],
				isError: true, timestamp: Date.now(),
			} as unknown as AgentMessage);
			answered.add(call.id);
		}
	}
}

async function resumeSuspendedApproval(requestId: string, attempt = 0): Promise<void> {
	const approval = getApprovalRequest(requestId);
	if (!approval || approval.state !== "approved") return;
	const session = (await readSessions()).find((item) => item.sessionId === approval.sessionId);
	if (!session) return;
	if (activeTurns.has(approval.sessionId) || activeDispatches.has(approval.sessionId)) {
		// The session is busy with another turn; retry shortly instead of dropping the
		// human's approval on the floor.
		if (attempt < 150) setTimeout(() => { void resumeSuspendedApproval(requestId, attempt + 1); }, 2_000);
		else console.warn(`[approval] session ${approval.sessionId} stayed busy; approval ${requestId} remains reusable`);
		return;
	}
	await repairDanglingToolCalls(approval.sessionId);
	const history = await readAgentHistory(approval.sessionId);
	const prompt = `[系统] 用户已批准之前挂起的工具调用：${approval.toolName}（参数摘要 ${approval.argumentsDigest.slice(0, 12)}）。请继续完成原任务；如需再次执行该操作，请原样重试同一调用（参数保持一致），系统会直接放行，不会再次询问。`;
	const submissionId = randomUUID();
	try {
		admitConversationSubmission({ sessionId: approval.sessionId, submissionId, payloadDigest: createHash("sha256").update(prompt).digest("hex") });
		setConversationSubmissionStatus(approval.sessionId, submissionId, "running");
		await resumeInterruptedConversationSubmission(approval.sessionId, submissionId, prompt, [], history);
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		emitSessionEvent(approval.sessionId, { type: "pi_error", message: `审批已通过，但恢复任务失败：${reason}` });
	}
}

function orderTaskSteps(value: unknown): TaskStepDefinition[] {
	if (value === undefined || value === null) return [];
	if (!Array.isArray(value)) throw new Error("Task steps must be an array");
	const steps = value.map((raw, index): TaskStepDefinition => {
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`Invalid task step at index ${index}`);
		const step = raw as Record<string, unknown>;
		const id = typeof step.id === "string" ? step.id.trim() : "";
		const prompt = typeof step.prompt === "string" ? step.prompt.trim() : "";
		if (!id || !prompt) throw new Error(`Task step ${index + 1} requires an id and prompt`);
		return {
			id,
			title: typeof step.title === "string" && step.title.trim() ? step.title.trim() : id,
			prompt,
			dependsOn: Array.isArray(step.dependsOn) ? step.dependsOn.filter((item): item is string => typeof item === "string") : [],
		};
	});
	const ids = new Set<string>();
	for (const step of steps) {
		if (ids.has(step.id)) throw new Error(`Duplicate task step id: ${step.id}`);
		ids.add(step.id);
	}
	for (const step of steps) for (const dependency of step.dependsOn) {
		if (!ids.has(dependency)) throw new Error(`Task step ${step.id} depends on unknown step ${dependency}`);
	}
	const ordered: TaskStepDefinition[] = [];
	const completed = new Set<string>();
	while (ordered.length < steps.length) {
		const next = steps.find((step) => !completed.has(step.id) && step.dependsOn.every((dependency) => completed.has(dependency)));
		if (!next) throw new Error("Task steps contain a dependency cycle");
		ordered.push(next);
		completed.add(next.id);
	}
	return ordered;
}

function boundedTaskCheckpoint(messages: AgentMessage[], fallbackText: string): AgentMessage[] {
	if (Buffer.byteLength(JSON.stringify(messages)) <= 2 * 1024 * 1024) return messages;
	return [{ role: "user", content: `[Earlier step checkpoint abbreviated to fit the 2 MiB recovery limit.]\n${fallbackText.slice(-40_000)}`, timestamp: Date.now() }];
}

function taskTurnBudget(runId: string): { maxDurationMs: number; maxToolCalls: number; maxTotalTokens: number; maxMemoryMb: number; maxCpuSeconds: number } {
	const resources = getTaskRunResourceBudget(runId);
	const remainingMs = resources.maxDurationMs - resources.elapsedMs;
	const remainingTools = resources.maxToolCalls - resources.totalToolCallsUsed;
	const remainingTokens = resources.maxTotalTokens - resources.totalTokensUsed;
	const remainingCpuSeconds = resources.maxCpuSeconds - resources.totalCpuMillisUsed / 1000;
	if (remainingMs <= 0) throw new Error(`Task run exceeded its ${resources.maxDurationMs}ms duration quota`);
	if (remainingTools <= 0) throw new Error(`Task run exceeded its ${resources.maxToolCalls}-tool-call quota`);
	if (remainingTokens <= 0) throw new Error(`Task run exceeded its ${resources.maxTotalTokens}-token quota`);
	if (remainingCpuSeconds <= 0) throw new Error(`Task run exceeded its ${resources.maxCpuSeconds} CPU-second quota`);
	return {
		maxDurationMs: Math.min(DEFAULT_PI_RUN_BUDGET.maxDurationMs, remainingMs),
		maxToolCalls: Math.min(DEFAULT_PI_RUN_BUDGET.maxToolCalls, remainingTools),
		maxTotalTokens: Math.min(DEFAULT_PI_RUN_BUDGET.maxTotalTokens, remainingTokens),
		maxMemoryMb: resources.maxMemoryMb,
		maxCpuSeconds: remainingCpuSeconds,
	};
}

function taskLimitReason(message: string): string | undefined {
	if (/token budget|token quota/i.test(message)) return "token_budget";
	if (/tool-call budget|tool-call quota/i.test(message)) return "tool_call_budget";
	if (/time budget|duration quota/i.test(message)) return "duration_budget";
	if (/RSS limit|memory budget/i.test(message)) return "memory_budget";
	if (/CPU-second budget|CPU-time quota/i.test(message)) return "cpu_budget";
	return undefined;
}

async function runTaskWorker(task: Record<string, unknown>, runId: string, controller: AbortController, resumeFromRunId?: string): Promise<void> {
	const cwd = typeof task.cwd === "string" ? task.cwd : process.cwd();
	const runDir = join(dataDir, "runs");
	const stdoutPath = join(runDir, `${runId}.stdout.log`);
	const stderrPath = join(runDir, `${runId}.stderr.log`);
	await mkdir(runDir, { recursive: true, mode: 0o700 });
	activeTaskRuns.set(runId, controller);
	recordTaskTrace(runId, "", { type: "task_run_started" });
	try {
		const prompt = typeof task.prompt === "string" ? task.prompt.trim() : "";
		const schedule = task.schedule as { action?: unknown; command?: unknown; kind?: unknown } | undefined;
		if (schedule?.action === "notify") {
			finishTaskRun(runId, { status: "succeeded", result: prompt, exitCode: 0 });
			recordTaskTrace(runId, "", { type: "task_run_succeeded" });
			emitSessionEvent(runId, { type: "desktop_notification", title: String(task.title), message: prompt, taskId: task.id });
			return;
		}
		if (schedule?.action === "command") {
			const command = typeof schedule.command === "string" ? schedule.command.trim() : "";
			if (!command) throw new Error("Command task has no command");
			const resources = getTaskRunResourceBudget(runId);
			const result = await runTaskShellCommand({
				command,
				cwd,
				stdoutPath,
				stderrPath,
				signal: controller.signal,
				timeoutMs: Math.max(1_000, resources.maxDurationMs - resources.elapsedMs),
			});
			if (result.exitCode === 0) {
				finishTaskRun(runId, { status: "succeeded", result: result.output, exitCode: 0 });
				recordTaskTrace(runId, "", { type: "task_run_succeeded" });
				emitSessionEvent(runId, { type: "desktop_notification", title: "任务完成", message: `${String(task.title)}${result.output ? `\n${result.output.slice(-200)}` : ""}`, taskId: task.id });
			} else {
				finishTaskRun(runId, { status: "failed", error: `Command exited with code ${result.exitCode}`, result: result.output, exitCode: result.exitCode });
				recordTaskTrace(runId, "", { type: "task_run_failed" });
				emitSessionEvent(runId, { type: "desktop_notification", title: "任务执行失败", message: `${String(task.title)}\n退出码 ${result.exitCode}`, taskId: task.id });
			}
			return;
		}
		const steps = orderTaskSteps(task.steps);
		const checkpoints = resumeFromRunId ? new Map(getTaskStepCheckpointLineage(resumeFromRunId).map((step) => [step.stepId, step])) : new Map();
		if (steps.length === 0 && !prompt) throw new Error("Task prompt is empty");
		const tools = await createFilesystemCapabilityTools(cwd);
		const modelText = typeof task.model === "string" ? task.model : undefined;
		// A task configured before a model was renamed must still run: fall back to the catalogue
		// default instead of failing in ~6s with "model not found", which reads to the user as a
		// task that never executed at all.
		let model: { providerId: string; modelId: string } | string | undefined;
		if (modelText) {
			const config = await loadAetherPiModelConfig();
			const resolved = parseModelReference(modelText, config.providers);
			if (resolved) model = resolved;
			else {
				const fallback = typeof config.defaultModel === "string" ? parseModelReference(config.defaultModel, config.providers) : config.defaultModel;
				model = fallback;
				console.warn(`[task] model '${modelText}' is no longer in the catalogue; running '${typeof model === "string" ? model : JSON.stringify(model)}' instead`);
			}
		}
		const summaries: string[] = [];
		let lastMemorySampleAt = 0;
		let peakMemorySample = 0;
		let lastPersistedMemoryPeak = 0;
		const persistMemoryPeak = () => {
			if (peakMemorySample <= lastPersistedMemoryPeak) return;
			lastPersistedMemoryPeak = peakMemorySample;
			recordTaskRunMemorySample(runId, peakMemorySample);
		};
		const reportMemorySample = (rssBytes: number) => {
			peakMemorySample = Math.max(peakMemorySample, rssBytes);
			const now = Date.now();
			if (now - lastMemorySampleAt < 5_000 && peakMemorySample - lastPersistedMemoryPeak < 16 * 1024 * 1024) return;
			lastMemorySampleAt = now;
			persistMemoryPeak();
		};
		const createCpuSampleReporter = () => {
			let lastCpuMillis = 0;
			return (cpuSeconds: number) => {
				const currentCpuMillis = Math.max(lastCpuMillis, Math.trunc(cpuSeconds * 1000));
				const delta = currentCpuMillis - lastCpuMillis;
				lastCpuMillis = currentCpuMillis;
				if (delta > 0) recordTaskRunCpuMillis(runId, delta);
			};
		};
		if (steps.length === 0) {
			const checkpoint = checkpoints.get("__task__");
			if (checkpoint?.status === "succeeded") summaries.push("Single-prompt task step was verified complete before resume.");
			else {
				const stepRunId = createStepRun(runId, "__task__");
				try {
					const { maxMemoryMb, maxCpuSeconds, ...turnBudget } = taskTurnBudget(runId);
					const result = await runPiTurn({ cwd, prompt, tools, codingMode: true, executionSource: "task_runtime", signal: controller.signal, uiSessionId: stepRunId, stepRunId, budget: turnBudget, maxMemoryMb, maxCpuSeconds, onMemorySample: reportMemorySample, onCpuSample: createCpuSampleReporter(), onUsage: (usage) => recordTaskRunUsage(runId, usage), ...(model ? { model } : {}), onEvent: (event) => { recordTaskTrace(runId, stepRunId, event); emitSessionEvent(runId, event); } });
					persistMemoryPeak();
					summaries.push(result.text);
					await appendFile(stdoutPath, `${result.text}\n`, { encoding: "utf8", mode: 0o600 });
					finishStepRun(stepRunId, "succeeded", undefined, boundedTaskCheckpoint(result.newMessages, result.text));
				} catch (error) {
					persistMemoryPeak();
					finishStepRun(stepRunId, controller.signal.aborted ? "cancelled" : "failed", error instanceof Error ? error.message : String(error));
					throw error;
				}
			}
		} else {
			await appendFile(stdoutPath, `--- Task workflow: ${steps.length} steps ---\n`, { encoding: "utf8", mode: 0o600 });
			let history: AgentMessage[] = [];
			for (const [index, step] of steps.entries()) {
				if (controller.signal.aborted) throw controller.signal.reason ?? new Error("Task run cancelled");
				const checkpoint = checkpoints.get(step.id);
				if (checkpoint?.status === "succeeded") {
					history = [...history, ...(checkpoint.resultMessages as AgentMessage[])];
					summaries.push(`Step '${step.title}' was verified complete before resume.`);
					await appendFile(stdoutPath, `\n>>> [Step ${index + 1}/${steps.length}: ${step.title} (${step.id})] skipped; restored from verified checkpoint <<<\n`, { encoding: "utf8", mode: 0o600 });
					continue;
				}
				const stepRunId = createStepRun(runId, step.id);
				await appendFile(stdoutPath, `\n>>> [Step ${index + 1}/${steps.length}: ${step.title} (${step.id})] <<<\nPrompt: ${step.prompt}\n\n`, { encoding: "utf8", mode: 0o600 });
				try {
					const { maxMemoryMb, maxCpuSeconds, ...turnBudget } = taskTurnBudget(runId);
					const result = await runPiTurn({ cwd, prompt: step.prompt, tools, codingMode: true, executionSource: "task_runtime", history, signal: controller.signal, uiSessionId: stepRunId, stepRunId, budget: turnBudget, maxMemoryMb, maxCpuSeconds, onMemorySample: reportMemorySample, onCpuSample: createCpuSampleReporter(), onUsage: (usage) => recordTaskRunUsage(runId, usage), ...(model ? { model } : {}), onEvent: (event) => { recordTaskTrace(runId, stepRunId, event); emitSessionEvent(runId, event); } });
					persistMemoryPeak();
					const output = result.text.trim();
					summaries.push(`Step '${step.title}': ${output}`);
					await appendFile(stdoutPath, `${output}\n`, { encoding: "utf8", mode: 0o600 });
					finishStepRun(stepRunId, "succeeded", undefined, boundedTaskCheckpoint(result.newMessages, output));
					history = [...history, { role: "user", content: step.prompt, timestamp: Date.now() }, ...result.newMessages];
				} catch (error) {
					persistMemoryPeak();
					const reason = error instanceof Error ? error.message : String(error);
					const cancelled = controller.signal.aborted;
					finishStepRun(stepRunId, cancelled ? "cancelled" : "failed", reason);
					await appendFile(stderrPath, `\n[Step ${step.title} ${cancelled ? "Cancelled" : "Failed"}] ${reason}\n`, { encoding: "utf8", mode: 0o600 });
					throw new Error(`Step '${step.title}' ${cancelled ? "cancelled" : "failed"}: ${reason}`);
				}
			}
		}
		const summary = summaries.join("\n\n");
		finishTaskRun(runId, { status: "succeeded", result: summary, exitCode: 0 });
		recordTaskTrace(runId, "", { type: "task_run_succeeded" });
		emitSessionEvent(runId, { type: "desktop_notification", title: "任务完成", message: String(task.title), taskId: task.id });
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		await appendFile(stderrPath, `${message}\n`, { encoding: "utf8", mode: 0o600 }).catch(() => undefined);
		const limitReason = taskLimitReason(message);
		finishTaskRun(runId, controller.signal.aborted ? { status: "cancelled", error: message, exitCode: -1 } : { status: "failed", error: message, exitCode: 1, ...(limitReason ? { limitReason } : {}) });
		recordTaskTrace(runId, "", { type: controller.signal.aborted ? "task_run_cancelled" : "task_run_failed" });
		emitSessionEvent(runId, { type: "desktop_notification", title: controller.signal.aborted ? "任务已取消" : "任务执行失败", message: `${String(task.title)}\n${message.slice(0, 200)}`, taskId: task.id });
	} finally {
		activeTaskRuns.delete(runId);
		try { advanceTaskSchedule(String(task.id ?? "")); }
		catch (error) { console.error(`[task-scheduler] could not advance ${String(task.id ?? "")}: ${error instanceof Error ? error.message : String(error)}`); }
	}
}

function notifyIntelPush(result: IntelPushResult | null): void {
	if (!result) return;
	const first = result.items[0];
	const title = result.kind === "breaking"
		? "Aether 情报 · 值得一看"
		: result.items.length
			? `Aether 情报 · ${result.items.length} 条`
			: "Aether 情报 · 今日邮箱";
	const body = result.kind === "breaking"
		? first?.title ?? "有一条新的相关资讯"
		: result.items.length
			? result.items.slice(0, 3).map((item) => item.title).join("；")
			: "邮箱摘要已更新，打开今日查看";
	emitGlobalEvent({ type: "desktop_notification", title, body, view: "today" });
	logDaemonEvent("info", `[intel-push] ${result.kind} message=${result.messageId} items=${result.items.length}`);
}

async function dispatchDueTasks(): Promise<void> {
	if (taskSchedulerBusy) return;
	taskSchedulerBusy = true;
	try {
		for (const task of listDueTasks()) {
			const taskId = String(task.id ?? "");
			try {
				const { run, claimedFromQueue } = claimTaskRun(taskId, "scheduled");
				if (claimedFromQueue) void runTaskWorker(task, String(run.id), new AbortController());
			} catch (error) {
				console.error(`[task-scheduler] failed to dispatch ${taskId}: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
	} catch (error) {
		console.error(`[task-scheduler] polling failed: ${error instanceof Error ? error.message : String(error)}`);
	} finally { taskSchedulerBusy = false; }
}

/**
 * Project an internal Pi event onto the wire shape clients consume.
 *
 * `message_update` carries the *entire accumulated assistant message* on every token delta. Sending
 * that unchanged is quadratic: a 10 KB answer streamed in 2,000 deltas becomes ~10 MB per client,
 * and Pi awaits this listener on the agent loop's critical path. Clients only read
 * `assistantMessageEvent` for live updates and the final `message_end` for the finished message.
 */
function projectWireEvent(event: unknown): unknown {
	if (!event || typeof event !== "object") return event;
	const record = event as Record<string, unknown>;
	if (record.type !== "message_update") return event;
	const { message: _discardedMessage, ...rest } = record;
	return rest;
}

function emitSessionEvent(sessionId: string, event: unknown, localOnly = false): void {
	const turn = activeTurns.get(sessionId);
	if (turn && event && typeof event === "object") {
		const tool = event as { type?: string; toolCallId?: string; toolName?: string };
		if (typeof tool.toolCallId === "string" && typeof tool.toolName === "string") {
			if (tool.type === "tool_execution_end") turn.tools?.delete(tool.toolCallId);
			else if (tool.type === "tool_execution_start" || tool.type === "tool_execution_update") {
				turn.tools ??= new Map();
				turn.tools.set(tool.toolCallId, {
					toolCallId: tool.toolCallId,
					toolName: tool.toolName,
					status: tool.type === "tool_execution_update" ? "updating" : "running",
				});
			}
		}
	}
	try { recordConversationTraceEvent(sessionId, event); }
	catch (error) { console.warn(`[conversation-trace] failed to persist lifecycle event: ${error instanceof Error ? error.message : String(error)}`); }
	const wireEvent = projectWireEvent(event);
	const seq = sessionEventReplay.remember(sessionId, wireEvent);
	const message: ServerMessage = { type: "event", sessionId, seq, event: wireEvent };
	const frame = `${JSON.stringify(message)}\n`;
	const approvalEvent = event && typeof event === "object" ? event as { type?: unknown; requestId?: unknown } : undefined;
	const pendingApproval = approvalEvent?.type === "jev_confirmation_requested" && typeof approvalEvent.requestId === "string"
		? pendingJevApprovals.get(approvalEvent.requestId)
		: undefined;
	const globalNotification = approvalEvent?.type === "desktop_notification" || approvalEvent?.type === "jev_confirmation_requested" || approvalEvent?.type === "jev_confirmation_resolved";
	for (const [socket, sessionIds] of subscriptions) {
		if ((sessionIds.has(sessionId) || (globalNotification && sessionIds.has("*"))) && !socket.destroyed) {
			socket.write(frame);
			pendingApproval?.deliveredTo.add(socket);
		}
	}
	if (!localOnly) publishLanEvent(sessionId, wireEvent);
}

setSwarmSessionEventEmitter(emitSessionEvent);
/**
 * Home-surface subscribers. Renderer requests arrive over short-lived sockets, so the
 * watcher is reference-counted by request instead of bound to a connection.
 */
let homeDigestWatchCount = 0;
let stopHomeDigestWatch: (() => void) | undefined;

/** Push a daemon event that belongs to no single conversation (sessionId "*"). */
function emitGlobalEvent(event: unknown): void {
	const frame = `${JSON.stringify({ type: "event", sessionId: "*", event })}\n`;
	for (const [socket, sessionIds] of subscriptions) {
		if (sessionIds.has("*") && !socket.destroyed) socket.write(frame);
	}
}

function watchHomeDigestGlobally(): void {
	homeDigestWatchCount += 1;
	if (stopHomeDigestWatch) return;
	stopHomeDigestWatch = watchHomeDigest((digest) => emitGlobalEvent({ type: "home_digest", digest }));
}

function unwatchHomeDigestGlobally(): void {
	homeDigestWatchCount = Math.max(0, homeDigestWatchCount - 1);
	if (homeDigestWatchCount > 0) return;
	stopHomeDigestWatch?.();
	stopHomeDigestWatch = undefined;
}



function recordTaskTrace(runId: string, stepRunId: string, event: unknown): void {
	try { recordTaskRunTraceEvent(runId, stepRunId, event); }
	catch (error) { console.warn(`[task-trace] failed to persist lifecycle event: ${error instanceof Error ? error.message : String(error)}`); }
}

async function readSessions(): Promise<SessionInfo[]> {
	return (await readSessionSnapshot()).map((session) => ({
			...session,
		running: activeTurns.has(session.sessionId) || activeDispatches.has(session.sessionId),
		dispatching: activeDispatches.has(session.sessionId),
	}));
}

async function runConversationDispatch(sessionId: string, message: string, mentions: Array<{ model: string; label: string }>, cwd: string, controller: AbortController): Promise<void> {
	try {
		await appendAgentMessage(sessionId, { role: "user", content: message, timestamp: Date.now() });
		void touchSession(sessionId, { name: deriveSessionTitleFromPrompt(message), onlyIfUnnamed: true })
			.then(({ session, renamed }) => {
				if (renamed && session.name) emitSessionEvent(sessionId, { type: "session_renamed", sessionId, name: session.name });
			})
			.catch(() => undefined);
		emitSessionEvent(sessionId, { type: "dispatch_member_start", label: "你", sessionId: "user" });
		const config = await loadAetherPiModelConfig();
		const results = await Promise.all(mentions.map(async ({ model, label }) => {
			if (controller.signal.aborted) return;
			emitSessionEvent(sessionId, { type: "dispatch_member_start", label, model });
			try {
				const modelRef = parseModelReference(model, config.providers);
				if (!modelRef) throw new Error(`Unknown model: ${model}`);
					const prompt = `You are a delegated agent named ${label}. Answer the user's request independently and concisely. Do not claim you changed files.\n\nUser request:\n${message}`;
					const execution = await executeReadOnlyGatewayAction({
						executionId: `dispatch:${sessionId}:${randomUUID()}`,
						sessionId,
						cwd,
						action: `agent-dispatch:${label}`,
						context: prompt,
						model: modelRef,
						signal: controller.signal,
						constraint: { timeoutMs: 60_000 },
						estimatedTokens: 2_048,
						onCheckpointMessage: async (assistantMessage) => { if (assistantMessage.role !== "system") await appendAgentMessage(sessionId, assistantMessage); },
					});
				if (controller.signal.aborted) return;
					if (!execution.success) throw new Error(execution.message);
					const answer = execution.message.trim() || "（此 agent 未返回文本）";
				const content = `**${label} · ${model}**\n\n${answer}`;
				emitSessionEvent(sessionId, { type: "dispatch_member_done", label, model, failed: false, text: content });
			} catch (error) {
				if (controller.signal.aborted) return;
				const reason = error instanceof Error ? error.message : String(error);
				const content = `**${label} · ${model}**\n\n（${reason}）`;
				emitSessionEvent(sessionId, { type: "dispatch_member_done", label, model, failed: true, text: content });
			}
		}));
		void results;
	} catch (error) {
		if (!controller.signal.aborted) emitSessionEvent(sessionId, { type: "pi_error", message: error instanceof Error ? error.message : String(error) });
	} finally {
		activeDispatches.delete(sessionId);
		emitSessionEvent(sessionId, { type: "dispatch_done", cancelled: controller.signal.aborted });
	}
}

async function startLanPrompt(sessionId: string, prompt: string): Promise<Record<string, unknown>> {
	const session = (await readSessions()).find((item) => item.sessionId === sessionId);
	if (!session) throw new Error(`unknown session: ${sessionId}`);
	if (activeTurns.has(sessionId) || activeDispatches.has(sessionId)) throw new Error("session is already processing");
	const controller = new AbortController();
	const turn: ActiveTurn = { controller, submissionIds: new Set() };
	activeTurns.set(sessionId, turn);
	try {
		const history = await readAgentHistory(sessionId);
		const modelConfig = await loadAetherPiModelConfig();
		const modelChoice = session.model ? parseModelReference(session.model, modelConfig.providers) ?? session.model : undefined;
		await appendAgentMessage(sessionId, { role: "user", content: prompt, timestamp: Date.now() });
		void (async () => {
			try {
				const tools = await withSwarmTools(sessionId, await createFilesystemCapabilityTools(session.cwd));
				const turnModel = await selectTurnModel(prompt, modelChoice, Boolean(session.cwd));
		const result = await runPiTurn({ cwd: session.cwd, prompt, history, tools, codingMode: true, ...(turnModel ? { model: turnModel } : {}), ...(session.thinkingLevel ? { thinkingLevel: session.thinkingLevel } : {}), requestToolApproval: (request) => requestJevApproval(sessionId, request, controller), signal: controller.signal, onSessionControl: (control) => { turn.control = control; }, onEvent: (event) => emitSessionEvent(sessionId, event), uiSessionId: sessionId, onUiRequest: (event) => emitSessionEvent(sessionId, event) });
				for (const message of result.newMessages) await appendAgentMessage(sessionId, message);
				await recordConversationMemory({ sessionId, cwd: session.cwd, userPrompt: prompt, assistantAnswer: result.text }).catch((error) => console.warn(`[memory] could not save continuity digest for ${sessionId}: ${error instanceof Error ? error.message : String(error)}`));
				emitSessionEvent(sessionId, { type: "pi_turn_complete", text: result.text });
				emitSessionEvent(sessionId, { type: "agent_settled", status: "succeeded" });
			} catch (error) {
				const reason = error instanceof Error ? error.message : String(error);
				emitSessionEvent(sessionId, { type: "pi_error", message: reason });
				emitSessionEvent(sessionId, { type: "agent_settled", status: "failed", reason });
			} finally { activeTurns.delete(sessionId); }
		})();
		return { type: "prompt", status: "started", sessionId };
	} catch (error) {
		activeTurns.delete(sessionId);
		throw error;
	}
}

function extractUserPromptParts(userMessage: AgentMessage): { prompt: string; images: ImageContent[] } {
	if (userMessage.role !== "user") return { prompt: "", images: [] };
	const blocks: Array<{ type?: string; text?: unknown; [key: string]: unknown }> = Array.isArray(userMessage.content)
		? userMessage.content as unknown as Array<{ type?: string; text?: unknown; [key: string]: unknown }>
		: [{ type: "text", text: userMessage.content }];
	const prompt = blocks.filter((block) => block.type === "text" && typeof block.text === "string").map((block) => String(block.text)).join("");
	const images = blocks.filter((block) => block.type === "image") as unknown as ImageContent[];
	return { prompt, images };
}

function getRecoverableSubmissionPrompt(history: AgentMessage[], expectedDigest: string): { prompt: string; images: ImageContent[] } | undefined {
	const checkpoint = history.at(-1);
	if (!checkpoint || (checkpoint.role !== "user" && checkpoint.role !== "toolResult")) return undefined;
	const userMessage = [...history].reverse().find((message) => message.role === "user");
	if (!userMessage) return undefined;
	const { prompt, images } = extractUserPromptParts(userMessage);
	const digest = createHash("sha256").update(JSON.stringify({ prompt, images })).digest("hex");
	return digest === expectedDigest ? { prompt, images } : undefined;
}

/** Continue a durable Pi transcript only when its last checkpoint is a user or completed tool result. */
async function resumeInterruptedConversationSubmission(sessionId: string, submissionId: string, prompt: string, images: ImageContent[], history: AgentMessage[]): Promise<void> {
	const session = (await readSessions()).find((item) => item.sessionId === sessionId);
	if (!session) {
		setConversationSubmissionStatus(sessionId, submissionId, "failed", "The conversation no longer exists.");
		return;
	}
	if (activeTurns.has(sessionId) || activeDispatches.has(sessionId)) {
		recordTrackedSubmissionStatus(sessionId, [submissionId], "interrupted", "Another turn started before the interrupted submission resumed.");
		return;
	}
	const controller = new AbortController();
	const turn: ActiveTurn = { controller, submissionIds: new Set([submissionId]) };
	activeTurns.set(sessionId, turn);
	try {
		const modelConfig = await loadAetherPiModelConfig();
		const modelChoice = session.model ? parseModelReference(session.model, modelConfig.providers) ?? session.model : undefined;
		const tools = await withSwarmTools(sessionId, await createFilesystemCapabilityTools(session.cwd));
		const result = await runPiTurn({
			cwd: session.cwd,
			prompt,
			images,
			history,
			tools,
			continueFromCheckpoint: true,
			codingMode: true,
			...(modelChoice ? { model: modelChoice } : {}),
			...(session.thinkingLevel ? { thinkingLevel: session.thinkingLevel } : {}),
			requestToolApproval: (approval) => requestJevApproval(sessionId, approval, controller),
			signal: controller.signal,
			onCheckpointMessage: async (message) => { if (message.role !== "system") await appendAgentMessage(sessionId, message); },
			onSessionControl: (control) => { turn.control = control; },
			onEvent: (event) => emitSessionEvent(sessionId, event),
			uiSessionId: sessionId,
			onUiRequest: (event) => emitSessionEvent(sessionId, event),
		});
		await recordConversationMemory({ sessionId, cwd: session.cwd, userPrompt: prompt, assistantAnswer: result.text }).catch((error) => console.warn(`[memory] could not save continuity digest for ${sessionId}: ${error instanceof Error ? error.message : String(error)}`));
		setConversationSubmissionStatus(sessionId, submissionId, "succeeded");
		emitSessionEvent(sessionId, { type: "pi_turn_complete", text: result.text, resumed: true });
		emitSessionEvent(sessionId, { type: "agent_settled", status: "succeeded" });
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		setConversationSubmissionStatus(sessionId, submissionId, controller.signal.aborted ? "cancelled" : "failed", reason);
		emitSessionEvent(sessionId, { type: "pi_error", message: reason });
		emitSessionEvent(sessionId, { type: "agent_settled", status: "failed", reason });
	} finally {
		activeTurns.delete(sessionId);
	}
}

function parseImages(value: unknown): ImageContent[] {
	if (!Array.isArray(value)) return [];
	const images: ImageContent[] = [];
	let totalBytes = 0;
	for (const item of value) {
		if (images.length >= 8 || !item || typeof item !== "object") break;
		const image = item as Record<string, unknown>;
		if (image.type !== "image" || typeof image.data !== "string" || typeof image.mimeType !== "string") continue;
		if (!image.mimeType.startsWith("image/") || image.data.length === 0 || image.data.length > 8 * 1024 * 1024) continue;
		totalBytes += image.data.length;
		if (totalBytes > 24 * 1024 * 1024) break;
		images.push({ type: "image", data: image.data, mimeType: image.mimeType });
	}
	return images;
}

/** Deterministic read-only fast path: no model, no tool schema, no runtime context. */
async function tryFastReadOnlyIntent(prompt: string, cwd: string): Promise<{ tool: string; text: string } | null> {
	const trimmed = prompt.trim();
	if (!trimmed || trimmed.length > 500 || /\n/.test(trimmed)) return null;
	const root = await realpath(resolve(cwd)).catch(() => null);
	if (!root) return null;
	const inside = (target: string): boolean => {
		const rel = relative(root, target);
		return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
	};
	const expand = (raw: string): string => {
		const value = raw.trim().replace(/^["'`]|["'`]$/g, "").replace(/^~(?=$|\/)/, process.env.HOME ?? "~");
		return resolve(root, value);
	};
	const readMatch = /^(?:\/read|读取|查看文件|打开文件|看一下|看下|read)\s+(?:文件\s*)?(.+)$/i.exec(trimmed);
	const lsMatch = /^(?:\/ls|\/list|列出|目录|list|ls)(?:\s+(.*))?$/i.exec(trimmed);
	const targetToken = (readMatch?.[1] ?? lsMatch?.[1] ?? "").trim();
	if (readMatch) {
		if (!targetToken || (!/[\/.]/.test(targetToken) && !existsSync(expand(targetToken)))) return null;
		const target = await realpath(expand(targetToken)).catch(() => null);
		if (!target || !inside(target)) return null;
		const info = await stat(target).catch(() => null);
		if (!info?.isFile()) return null;
		const raw = await readFile(target, "utf8").catch(() => null);
		if (raw === null) return null;
		const text = raw.length > 32_000 ? `${raw.slice(0, 32_000)}\n\n[快速通道已截断，完整内容请用 read 工具]` : raw;
		return { tool: "read", text: `**快速通道 · read** \`${relative(root, target) || "."}\`\n\n${text}` };
	}
	if (lsMatch) {
		const target = targetToken ? await realpath(expand(targetToken)).catch(() => null) : root;
		if (!target || !inside(target)) return null;
		const info = await stat(target).catch(() => null);
		if (!info?.isDirectory()) return null;
		const entries = await readdir(target, { withFileTypes: true }).catch(() => null);
		if (!entries) return null;
		const lines = entries.sort((a, b) => a.name.localeCompare(b.name)).slice(0, 200).map((entry) => `${entry.isDirectory() ? "📁" : "  "} ${entry.name}${entry.isDirectory() ? "/" : ""}`);
		return { tool: "ls", text: `**快速通道 · ls** \`${relative(root, target) || "."}\`\n\n${lines.join("\n")}${entries.length > 200 ? `\n… 还有 ${entries.length - 200} 项` : ""}` };
	}
	return null;
}

/**
 * Pick the configured fast model only when the user opted in with `fastModelForChat`.
 *
 * Measured through the Magpie gateway, the cheap model answered a one-line prompt in
 * 0.9-1.0s and the session model in 0.7-0.8s: there was no latency to win, while multi-step
 * engineering turns got worse answers and more tool calls. Chat routing is therefore opt-in
 * instead of the default.
 */
async function selectTurnModel(prompt: string, modelChoice: string | { providerId: string; modelId: string } | undefined, hasWorkspace: boolean): Promise<string | { providerId: string; modelId: string } | undefined> {
	try {
		const settings = await getAppSettings();
		const fastRef = typeof settings.fastModel === "string" && settings.fastModel.trim() ? settings.fastModel.trim() : undefined;
		if (!fastRef || settings.fastModelForChat !== true) return modelChoice;
		const route = routePrompt(prompt, hasWorkspace) as { recommended_tier?: unknown };
		if (route.recommended_tier !== "fast") return modelChoice;
		const config = await loadAetherPiModelConfig();
		const resolved = parseModelReference(fastRef, config.providers);
		// parseModelReference has a last-resort split on "/" that returns a provider
		// that may not exist; only switch when the provider+model really is configured.
		const usable = resolved && config.providers.some((provider) => provider.providerId === resolved.providerId && provider.models.some((model) => model.id === resolved.modelId));
		return usable ? resolved : modelChoice;
	} catch {
		return modelChoice;
	}
}

function respond(socket: Socket, id: string, data: unknown): void {
	const message: ServerMessage = { type: "response", id, ok: true, data };
	socket.write(`${JSON.stringify(message)}\n`);
}

function fail(socket: Socket, id: string, message: string): void {
	const response: ServerMessage = { type: "response", id, ok: false, error: message };
	socket.write(`${JSON.stringify(response)}\n`);
}

function handleConnection(socket: Socket): void {
	subscriptions.set(socket, new Set());
	socket.on("close", () => { subscriptions.delete(socket); forgetApprovalSocket(socket, pendingJevApprovals.values()); });
	// Electron renderer reloads can close IPC requests while SQLite/app ops are
	// still finishing. Treat a peer disconnect as a per-connection failure.
	socket.on("error", () => { subscriptions.delete(socket); forgetApprovalSocket(socket, pendingJevApprovals.values()); });
	socket.setEncoding("utf8");
	let pending = "";
	socket.on("data", (chunk: string) => {
		pending += chunk;
		if (pending.length > MAX_FRAME_CHARS) {
			fail(socket, "", "request frame exceeds 64 MB");
			socket.destroy();
			return;
		}
		for (;;) {
			const newline = pending.indexOf("\n");
			if (newline < 0) break;
			const line = pending.slice(0, newline).trim();
			pending = pending.slice(newline + 1);
			if (line) void handleRequest(socket, line);
		}
	});
}

async function handleRequest(socket: Socket, line: string): Promise<void> {
	let request: ClientRequest;
	try {
		request = parseClientRequest(JSON.parse(line) as unknown);
	} catch {
		fail(socket, "", "invalid JSON request");
		return;
	}
	const id = request.id;
	try {
		switch (request.type) {
			case "health": {
				const sessions = (await readSessions()).filter((s) => !isEphemeralSwarmSession(s));
				respond(socket, id, {
					ok: true,
					pid: process.pid,
					version: kernelRuntimeMeta.version,
					piVersion: kernelRuntimeMeta.piVersion,
					buildTime: kernelRuntimeMeta.buildTime,
					gitCommit: kernelRuntimeMeta.gitCommit,
					runtimePath: kernelRuntimeMeta.runtimePath,
					runtimeSource: kernelRuntimeMeta.runtimeSource,
					// Lets the desktop verify the kernel it adopted speaks its wire contract.
					protocolVersion: PROTOCOL_VERSION,
					cliMtimeMs: 0,
					cliPath: "",
					sessionCount: sessions.length,
					runningCount: activeTurns.size,
					uptimeMs: Date.now() - startedAt,
				});
				break;
			}
			case "list_sessions": {
				const sessions = (await readSessions()).filter((s) => !isEphemeralSwarmSession(s));
				respond(socket, id, { sessions });
				break;
			}
			case "create_session": {
				// Return the created row: ephemeral sessions are filtered out of `list_sessions`,
				// so the caller cannot look its own session up afterwards.
				const session = await persistNewSession(request);
				respond(socket, id, { sessionId: session.sessionId, session });
				break;
			}
			case "rename_session": {
				const session = await renameStoredSession(request.sessionId, request.name);
				respond(socket, id, { session });
				break;
			}
			case "fork_session": {
				if (activeTurns.has(request.sourceSessionId) || activeDispatches.has(request.sourceSessionId) || compactingSessions.has(request.sourceSessionId)) {
					throw new Error("cannot fork a session while it is running or compacting");
				}
				compactingSessions.add(request.sourceSessionId);
				try {
					const allSessions = await readSessions();
					const source = allSessions.find((item) => item.sessionId === request.sourceSessionId);
					if (!source) throw new Error(`unknown session: ${request.sourceSessionId}`);
					const baseName = (typeof request.name === "string" && request.name.trim())
						? request.name.trim()
						: source.name?.trim()
							? `分支 · ${source.name.trim().replace(/^分支\s*·\s*/, "")}`.slice(0, 32)
							: "分支会话";
					const created = await persistNewSession({
						cwd: source.cwd,
						mode: source.mode,
						model: source.model,
						name: baseName,
					});
					if (source.thinkingLevel) {
						await updateStoredThinkingLevel(created.sessionId, source.thinkingLevel).catch(() => undefined);
					}
					const { copiedEntries } = await forkJournalAtEntry(request.sourceSessionId, created.sessionId, {
						upToEntryId: typeof request.upToEntryId === "string" ? request.upToEntryId : undefined,
						excludeTarget: request.excludeTarget === true,
					});
					const fresh = (await readSessions()).find((item) => item.sessionId === created.sessionId) ?? created;
					respond(socket, id, { sessionId: created.sessionId, session: fresh, copiedEntries });
				} finally {
					compactingSessions.delete(request.sourceSessionId);
				}
				break;
			}
			case "update_session_workspace": {
				const session = await updateStoredWorkspace(request.sessionId, request.cwd);
				respond(socket, id, { session });
				break;
			}
			case "delete_session": {
					if (activeTurns.has(request.sessionId) || activeDispatches.has(request.sessionId)) throw new Error("cannot delete a session with an active turn");
				evictWarmInteractiveWorker(request.sessionId);
				const deleted = await removeSessionMetadata(request.sessionId);
				sessionEventReplay.forget(request.sessionId);
				if (deleted) await deleteAgentHistory(request.sessionId);
				respond(socket, id, { deleted, sessionId: request.sessionId });
				break;
			}
			case "subscribe": {
				subscriptions.get(socket)?.add(request.sessionId);
				respond(socket, id, { subscribed: true, sessionId: request.sessionId });
				replayPendingApprovalEvents(request.sessionId, socket, pendingJevApprovals.values());
				if (typeof request.sinceSeq === "number" && Number.isFinite(request.sinceSeq)) {
					const sinceSeq = Math.max(0, Math.trunc(request.sinceSeq));
					sessionEventReplay.replay(request.sessionId, sinceSeq, (frame) => { if (!socket.destroyed) socket.write(frame); });
				}
				break;
			}
			case "unsubscribe": {
				subscriptions.get(socket)?.delete(request.sessionId);
				respond(socket, id, { subscribed: false, sessionId: request.sessionId });
				break;
			}
			case "stop_session": {
				const turn = activeTurns.get(request.sessionId);
				const dispatch = activeDispatches.get(request.sessionId);
				if (!turn && !dispatch) throw new Error("session is not running");
				turn?.controller.abort(new Error("Stopped by user"));
				dispatch?.abort(new Error("Stopped by user"));
				respond(socket, id, { stopped: true, sessionId: request.sessionId });
				break;
			}
			case "rpc": {
				const command = request.command as Record<string, unknown>;
				if (!command || typeof command !== "object" || Array.isArray(command)) {
					throw new Error("rpc command must be an object");
				}
				if (command.type === "abort") {
					const turn = activeTurns.get(request.sessionId);
					const dispatch = activeDispatches.get(request.sessionId);
					turn?.controller.abort(new Error("Aborted by user"));
					dispatch?.abort(new Error("Aborted by user"));
					respond(socket, id, { aborted: Boolean(turn || dispatch), sessionId: request.sessionId });
					break;
				}
				if (activeDispatches.has(request.sessionId)) throw new Error("conversation dispatch is already running");
				if (activeTurns.get(request.sessionId)?.kind === "gateway") throw new Error("conversation is executing a gateway action");
				if (command.type === "retry") {
					const session = (await readSessions()).find((item) => item.sessionId === request.sessionId);
					if (!session) throw new Error(`unknown session: ${request.sessionId}`);
					const submissionId = typeof command.submissionId === "string" && command.submissionId.trim()
						? command.submissionId.trim()
						: randomUUID();
					const targetEntryId = typeof command.targetEntryId === "string" && command.targetEntryId.trim()
						? command.targetEntryId.trim()
						: undefined;
					const inspection = await inspectLastUserTurnForRetry(request.sessionId);
					const payloadDigest = createHash("sha256")
						.update(JSON.stringify({ type: "retry", userEntryId: inspection.userEntryId, targetEntryId: targetEntryId ?? null }))
						.digest("hex");
					const prior = getConversationSubmission(request.sessionId, submissionId);
					if (prior) {
						if (prior.payloadDigest !== payloadDigest) throw new Error("Conversation submission id was reused with different content");
						respond(socket, id, {
							type: "retry",
							status: "duplicate",
							duplicate: true,
							submissionId,
							sessionId: request.sessionId,
							userEntryId: inspection.userEntryId,
							removedEntryIds: [],
							...(prior.error ? { error: prior.error } : {}),
						});
						break;
					}
					if (activeTurns.has(request.sessionId)) throw new Error("session is already processing");
					if (inspection.hasTrailingCompaction) throw new Error("Cannot retry across a compaction boundary");
					if (targetEntryId && !inspection.trailingMessageIds.has(targetEntryId)) {
						throw new Error("Can only retry the latest assistant turn");
					}
					const admission = admitConversationSubmission({ sessionId: request.sessionId, submissionId, payloadDigest });
					if (admission.duplicate) {
						respond(socket, id, {
							type: "retry",
							status: "duplicate",
							duplicate: true,
							submissionId,
							sessionId: request.sessionId,
							userEntryId: inspection.userEntryId,
							removedEntryIds: [],
							...(admission.submission.error ? { error: admission.submission.error } : {}),
						});
						break;
					}
					const controller = new AbortController();
					const turn: ActiveTurn = { controller, submissionIds: new Set([submissionId]) };
					activeTurns.set(request.sessionId, turn);
					try {
						const rollback = await rollbackToLastUserMessage(request.sessionId, { targetEntryId, reason: "retry" });
						const { prompt, images } = extractUserPromptParts(rollback.userMessage);
						const storedModel = session.model;
						const modelChoice = typeof command.model === "string" ? command.model
							: storedModel ? parseModelReference(storedModel, (await loadAetherPiModelConfig()).providers) ?? storedModel
							: undefined;
						setConversationSubmissionStatus(request.sessionId, submissionId, "running");
						emitSessionEvent(request.sessionId, {
							type: "turn_retrying",
							sessionId: request.sessionId,
							userEntryId: rollback.userEntryId,
							removedEntryIds: rollback.removedEntryIds,
							submissionId,
						});
						respond(socket, id, {
							type: "retry",
							status: "started",
							submissionId,
							sessionId: request.sessionId,
							userEntryId: rollback.userEntryId,
							removedEntryIds: rollback.removedEntryIds,
						});
						const routed = prompt.trim() ? await routeSwarmCommand(request.sessionId, prompt) : { kind: "none" as const };
						if (routed.kind === "status" || routed.kind === "guard") {
							setConversationSubmissionStatus(request.sessionId, submissionId, "succeeded");
							emitSessionEvent(request.sessionId, { type: "pi_turn_complete", text: routed.text });
							emitSessionEvent(request.sessionId, { type: "agent_settled", status: "succeeded" });
							activeTurns.delete(request.sessionId);
							break;
						}
						const swarmDispatch = routed.kind === "requirement";
						const contextPrompt = routed.kind === "requirement" ? routed.brief : prompt;
						void (async () => {
							try {
								const turnMemoryEvents: TurnMemoryEvent[] = [];
								const retryHistory = swarmDispatch
									? trimLaneHistory(rollback.history, { maxChars: 24_000 }).history
									: await runTrackedCompaction(request.sessionId, () =>
										autoCompactIfNeeded(request.sessionId, { ...session, model: typeof modelChoice === "string" ? modelChoice : modelChoice ? `${modelChoice.providerId}/${modelChoice.modelId}` : session.model }, rollback.history, {
											prompt: contextPrompt,
											onEvent: (event) => emitSessionEvent(request.sessionId, event),
										}));
								const tools = swarmDispatch
									? await memberTools(request.sessionId)
									: await withSwarmTools(request.sessionId, await createFilesystemCapabilityTools(session.cwd));
								await beginCoordinatorTurn(request.sessionId).catch(() => undefined);
								const autoThinking = (await getAppSettings()).autoThinking === true;
								const turnThinkingLevel = !swarmDispatch && autoThinking
									? resolveAutomaticThinkingLevel({ prompt, imageCount: images.length, historyMessages: retryHistory.length })
									: session.thinkingLevel;
								const turnModel = await selectTurnModel(contextPrompt, modelChoice, Boolean(session.cwd));
								const result = await runPiTurn({
									cwd: session.cwd,
									prompt: contextPrompt,
									images,
									history: retryHistory,
									tools,
									continueFromCheckpoint: true,
									codingMode: !swarmDispatch,
									...(swarmDispatch ? { providedToolsOnly: true, budget: { maxTotalTokens: 128_000 } } : {}),
									model: (swarmDispatch ? await swarmCoordinatorModel("dispatch") : undefined) ?? turnModel,
									...(!swarmDispatch && turnThinkingLevel ? { thinkingLevel: turnThinkingLevel } : {}),
									requestToolApproval: (approval) => {
										recordTurnMemoryEvent(turnMemoryEvents, "approval", `approval requested: ${approval.toolName}`);
										return requestJevApproval(request.sessionId, approval, controller).then((approved) => {
											recordTurnMemoryEvent(turnMemoryEvents, "approval", `approval ${approval.toolName}: ${approved ? "approved" : "denied"}`);
											return approved;
										});
									},
									signal: controller.signal,
									onCheckpointMessage: async (message) => {
										if (message.role === "system") return;
										await appendAgentMessage(request.sessionId, message);
									},
									onSessionControl: (control) => { turn.control = control; },
									onEvent: (event) => {
										collectTurnMemoryEvent(turnMemoryEvents, event);
										emitSessionEvent(request.sessionId, event);
									},
									uiSessionId: request.sessionId,
									onUiRequest: (event) => emitSessionEvent(request.sessionId, event),
								});
								const swarmSummary = await settleCoordinatorTurn(request.sessionId, {
									onEvent: (event) => emitSessionEvent(request.sessionId, event),
								}).catch((error) => {
									console.warn(`[swarm] could not settle coordinator turn for ${request.sessionId}: ${error instanceof Error ? error.message : String(error)}`);
									return null;
								});
								const finalText = swarmSummary ?? result.text;
								for (const trackedId of turn.submissionIds) recordTrackedSubmissionStatus(request.sessionId, [trackedId], "succeeded");
								emitSessionEvent(request.sessionId, { type: "pi_turn_complete", text: finalText });
								emitSessionEvent(request.sessionId, { type: "agent_settled", status: "succeeded" });
								void recordConversationMemory({ sessionId: request.sessionId, cwd: session.cwd, userPrompt: prompt || "[image attachment]", assistantAnswer: finalText }).catch((error) => console.warn(`[memory] could not save continuity digest for ${request.sessionId}: ${error instanceof Error ? error.message : String(error)}`));
								if (!isEphemeralSwarmSession(session) && prompt) {
									scheduleAutoMemoryExtraction({ sessionId: request.sessionId, cwd: session.cwd, userPrompt: prompt, assistantAnswer: finalText, events: turnMemoryEvents });
								}
							} catch (error) {
								await parkCoordinatorIfSwarmExists(request.sessionId).catch(() => undefined);
								const reason = error instanceof Error ? error.message : String(error);
								for (const trackedId of turn.submissionIds) recordTrackedSubmissionStatus(request.sessionId, [trackedId], controller.signal.aborted ? "cancelled" : "failed", reason);
								emitSessionEvent(request.sessionId, {
									type: "pi_error",
									message: reason,
								});
								emitSessionEvent(request.sessionId, { type: "agent_settled", status: "failed", reason });
							} finally {
								activeTurns.delete(request.sessionId);
							}
						})();
					} catch (error) {
						activeTurns.delete(request.sessionId);
						for (const trackedId of turn.submissionIds) recordTrackedSubmissionStatus(request.sessionId, [trackedId], "failed", error instanceof Error ? error.message : String(error));
						throw error;
					}
					break;
				}
				if (!["prompt", "follow_up", "steer"].includes(String(command.type))) {
					throw new Error(`unsupported Pi command: ${String(command.type)}`);
				}
				const prompt = typeof command.message === "string" ? command.message : "";
				if (!prompt.trim()) throw new Error("prompt command requires a non-empty message");
				const promptReceivedAt = Date.now();
				const images = parseImages(command.images);
				const submissionId = command.type === "prompt"
					? (typeof command.submissionId === "string" && command.submissionId.trim() ? command.submissionId.trim() : randomUUID())
					: undefined;
				const payloadDigest = submissionId
					? createHash("sha256").update(JSON.stringify({ prompt, images })).digest("hex")
					: undefined;
				if (submissionId && payloadDigest) {
					const prior = getConversationSubmission(request.sessionId, submissionId);
					if (prior) {
						if (prior.payloadDigest !== payloadDigest) throw new Error("Conversation submission id was reused with different content");
						if (prior.status === "interrupted") {
							if (activeTurns.has(request.sessionId)) {
								respond(socket, id, { type: "prompt", status: "started", duplicate: true, submissionId, sessionId: request.sessionId });
								break;
							}
							const history = await readAgentHistory(request.sessionId);
							const safeCheckpoint = getRecoverableSubmissionPrompt(history, payloadDigest);
							if (!safeCheckpoint) {
								respond(socket, id, { type: "prompt", status: "interrupted", duplicate: true, submissionId, error: "中断点位于未完成的 assistant/tool 调用。请先检查工作区和授权动作记录，确认结果后再重新发送。", sessionId: request.sessionId });
								break;
							}
							if (claimInterruptedConversationSubmission(request.sessionId, submissionId)) {
								void resumeInterruptedConversationSubmission(request.sessionId, submissionId, safeCheckpoint.prompt, safeCheckpoint.images, history);
							}
							respond(socket, id, { type: "prompt", status: "started", duplicate: true, resumed: true, submissionId, sessionId: request.sessionId });
							break;
						}
						const status = prior.status === "succeeded" ? "already_completed"
							: prior.status === "failed" || prior.status === "cancelled" ? prior.status : "started";
						respond(socket, id, { type: "prompt", status, duplicate: true, submissionId, ...(prior.error ? { error: prior.error } : {}), sessionId: request.sessionId });
						break;
					}
				}
				if (compactingSessions.has(request.sessionId)) throw new Error("session is compacting; retry shortly");
				const currentTurn = activeTurns.get(request.sessionId);
				if (currentTurn) {
					const behavior = command.type === "steer" ? "steer"
						: command.type === "follow_up" || command.whenBusy === "queue" ? "followUp"
						: command.whenBusy === "steer" ? "steer"
						: undefined;
					if (!behavior) throw new Error("session is already processing");
					if (!currentTurn.control) throw new Error("Pi session is still starting; retry shortly");
					if (submissionId && payloadDigest) {
						const admission = admitConversationSubmission({ sessionId: request.sessionId, submissionId, payloadDigest });
						if (admission.duplicate) {
							const prior = admission.submission;
						const status = prior.status === "succeeded" ? "already_completed"
							: prior.status === "failed" || prior.status === "cancelled" || prior.status === "interrupted" ? prior.status : "started";
							respond(socket, id, { type: "prompt", status, duplicate: true, submissionId, ...(prior.error ? { error: prior.error } : {}), sessionId: request.sessionId });
							break;
						}
						currentTurn.submissionIds.add(submissionId);
						setConversationSubmissionStatus(request.sessionId, submissionId, "running");
					}
					let disposition: string;
					try {
						disposition = behavior === "steer"
							? await currentTurn.control.steer(prompt, images)
							: await currentTurn.control.followUp(prompt, images);
					} catch (error) {
						if (submissionId && payloadDigest) {
							currentTurn.submissionIds.delete(submissionId);
							setConversationSubmissionStatus(request.sessionId, submissionId, "failed", error instanceof Error ? error.message : String(error));
						}
						throw error;
					}
					respond(socket, id, { type: command.type, status: disposition, sessionId: request.sessionId });
					break;
				}
				if (command.type === "steer") throw new Error("cannot steer a session that is not running");
				const session = (await readSessions()).find((item) => item.sessionId === request.sessionId);
				if (!session) throw new Error(`unknown session: ${request.sessionId}`);
				const requestedSessionName = typeof command.sessionName === "string" && command.sessionName.trim()
					? command.sessionName.trim()
					: deriveSessionTitleFromPrompt(prompt);
				void touchSession(request.sessionId, { name: requestedSessionName, onlyIfUnnamed: true })
					.then(({ session: updated, renamed }) => {
						if (renamed && updated.name) {
							emitSessionEvent(request.sessionId, { type: "session_renamed", sessionId: request.sessionId, name: updated.name });
						}
					})
					.catch(() => undefined);
				if (submissionId && payloadDigest) {
					const admission = admitConversationSubmission({ sessionId: request.sessionId, submissionId, payloadDigest });
					if (admission.duplicate) {
						const prior = admission.submission;
						const status = prior.status === "succeeded" ? "already_completed"
							: prior.status === "failed" || prior.status === "cancelled" || prior.status === "interrupted" ? prior.status : "started";
						respond(socket, id, { type: "prompt", status, duplicate: true, submissionId, ...(prior.error ? { error: prior.error } : {}), sessionId: request.sessionId });
						break;
					}
				}

				const controller = new AbortController();
				const turn: ActiveTurn = { controller, submissionIds: new Set(submissionId ? [submissionId] : []) };
				// The busy check above happened before several awaits; re-check atomically with the set.
				if (activeTurns.has(request.sessionId) || activeDispatches.has(request.sessionId) || compactingSessions.has(request.sessionId)) throw new Error("session is already processing");
				activeTurns.set(request.sessionId, turn);
				try {
					let history = await readAgentHistory(request.sessionId);
					const storedModel = session.model;
					const modelChoice = typeof command.model === "string" ? command.model
						: storedModel ? parseModelReference(storedModel, (await loadAetherPiModelConfig()).providers) ?? storedModel
						: undefined;
					const submittedMessage: AgentMessage = {
						role: "user",
						content: [...images, { type: "text", text: prompt }],
						timestamp: Date.now(),
					};
					const submittedEntryId = await appendAgentMessage(request.sessionId, submittedMessage);
					let initialUserEventPending = true;
					if (submissionId) setConversationSubmissionStatus(request.sessionId, submissionId, "running");
					respond(socket, id, { type: "prompt", status: "started", ...(submissionId ? { submissionId } : {}), sessionId: request.sessionId });
					const fastIntent = images.length === 0 ? await tryFastReadOnlyIntent(prompt, session.cwd) : null;
					if (fastIntent) {
						const assistantMessage = { role: "assistant" as const, content: [{ type: "text" as const, text: fastIntent.text }], timestamp: Date.now() };
						const entryId = await appendAgentMessage(request.sessionId, assistantMessage as AgentMessage);
						if (submissionId) setConversationSubmissionStatus(request.sessionId, submissionId, "succeeded");
						emitSessionEvent(request.sessionId, { type: "agent_start" });
						emitSessionEvent(request.sessionId, { type: "message_start", message: { ...assistantMessage, entryId } });
						emitSessionEvent(request.sessionId, { type: "message_end", message: { ...assistantMessage, entryId } });
						emitSessionEvent(request.sessionId, { type: "turn_end", message: { ...assistantMessage, entryId }, toolResults: [] });
						emitSessionEvent(request.sessionId, { type: "agent_end" });
						emitSessionEvent(request.sessionId, { type: "pi_turn_complete", text: fastIntent.text });
						emitSessionEvent(request.sessionId, { type: "agent_settled", status: "succeeded" });
						activeTurns.delete(request.sessionId);
						break;
					}
					// /swarm <需求> 交给协调者，由它决定拆几个 agent；/swarm 单条只报状态。
					const routed = await routeSwarmCommand(request.sessionId, prompt);
					if (routed.kind === "status" || routed.kind === "guard") {
						if (submissionId) setConversationSubmissionStatus(request.sessionId, submissionId, "succeeded");
						emitSessionEvent(request.sessionId, { type: "pi_turn_complete", text: routed.text });
						emitSessionEvent(request.sessionId, { type: "agent_settled", status: "succeeded" });
						activeTurns.delete(request.sessionId);
						break;
					}
					const swarmDispatch = routed.kind === "requirement";
					const turnPrompt = routed.kind === "requirement" ? routed.brief : prompt;
					// Daemon-side pre-turn work (compaction, tools, coordinator) is separate from the run itself.
					const turnAcceptedAt = Date.now();
					let compactionMs = 0;
					let toolsMs = 0;
					let coordinatorMs = 0;
					void (async () => {
						try {
							const turnMemoryEvents: TurnMemoryEvent[] = [];
							const settingsStartedAt = Date.now();
							let settingsMs = 0;
							const appSettingsPromise = getAppSettings().then((settings) => {
								settingsMs = Date.now() - settingsStartedAt;
								return settings;
							});
							// A conversation that outgrew the budget is compacted before the turn, so the
							// request carries a summarized history instead of megabytes of transcript.
							let phaseStartedAt = Date.now();
							history = swarmDispatch ? trimLaneHistory(history, { maxChars: 24_000 }).history : await runTrackedCompaction(request.sessionId, () =>
								autoCompactIfNeeded(request.sessionId, { ...session, model: typeof modelChoice === "string" ? modelChoice : modelChoice ? `${modelChoice.providerId}/${modelChoice.modelId}` : session.model }, history, {
									prompt: turnPrompt,
									appSettings: appSettingsPromise,
									onEvent: (event) => emitSessionEvent(request.sessionId, event),
								}));
							compactionMs = Date.now() - phaseStartedAt;
							phaseStartedAt = Date.now();
							const tools = swarmDispatch
								? await memberTools(request.sessionId)
								: await withSwarmTools(request.sessionId, await createFilesystemCapabilityTools(session.cwd));
							toolsMs = Date.now() - phaseStartedAt;
							phaseStartedAt = Date.now();
							await beginCoordinatorTurn(request.sessionId).catch(() => undefined);
							coordinatorMs = Date.now() - phaseStartedAt;
							const appSettings = await appSettingsPromise;
							writeTurnAudit({
								kind: "submit",
								sessionId: request.sessionId,
								admissionMs: turnAcceptedAt - promptReceivedAt,
								preTurnMs: Date.now() - turnAcceptedAt,
								compactionMs,
								settingsMs,
								toolsMs,
								coordinatorMs,
								historyMessages: history.length,
								toolCount: tools.length,
								swarmDispatch,
							});
							const autoThinking = appSettings.autoThinking === true;
							const turnThinkingLevel = !swarmDispatch && autoThinking
								? resolveAutomaticThinkingLevel({ prompt, imageCount: images.length, historyMessages: history.length })
								: session.thinkingLevel;
							const turnModel = await selectTurnModel(turnPrompt, modelChoice, Boolean(session.cwd));
							const result = await runPiTurn({
								cwd: session.cwd,
								prompt: turnPrompt,
								images,
								history,
								tools,
								codingMode: !swarmDispatch,
								...(swarmDispatch ? { providedToolsOnly: true, budget: { maxTotalTokens: 128_000 } } : {}),
								model: (swarmDispatch ? await swarmCoordinatorModel("dispatch") : undefined) ?? turnModel,
								...(!swarmDispatch && turnThinkingLevel ? { thinkingLevel: turnThinkingLevel } : {}),
								requestToolApproval: (approval) => {
									recordTurnMemoryEvent(turnMemoryEvents, "approval", `approval requested: ${approval.toolName}`);
									return requestJevApproval(request.sessionId, approval, controller).then((approved) => {
										recordTurnMemoryEvent(turnMemoryEvents, "approval", `approval ${approval.toolName}: ${approved ? "approved" : "denied"}`);
										return approved;
									});
								},
								signal: controller.signal,
								onCheckpointMessage: async (message) => {
									if (message.role === "system") return;
									await appendAgentMessage(request.sessionId, message);
								},
								onSessionControl: (control) => { turn.control = control; },
								onEvent: (event) => {
									collectTurnMemoryEvent(turnMemoryEvents, event);
									if (initialUserEventPending && (event.type === "message_start" || event.type === "message_end") && event.message.role === "user") {
										// Pi creates its own input timestamp after tool setup. Keep the desktop event
										// tied to the prompt already committed to the journal before that setup.
										emitSessionEvent(request.sessionId, { ...event, message: { ...submittedMessage, entryId: submittedEntryId } });
										if (event.type === "message_end") initialUserEventPending = false;
										return;
									}
									emitSessionEvent(request.sessionId, event);
								},
								uiSessionId: request.sessionId,
								onUiRequest: (event) => emitSessionEvent(request.sessionId, event),
							});
							// A swarm coordinator runs its turn here rather than through a member wake, so nothing
							// acknowledged it afterwards: it stayed "working" and every worker report addressed to it
							// was dropped as "busy". Settling parks it and, when reports already landed, runs the one
							// consolidation turn whose text becomes the answer the user sees.
							const swarmSummary = await settleCoordinatorTurn(request.sessionId, {
								onEvent: (event) => emitSessionEvent(request.sessionId, event),
							}).catch((error) => {
								console.warn(`[swarm] could not settle coordinator turn for ${request.sessionId}: ${error instanceof Error ? error.message : String(error)}`);
								return null;
							});
							const finalText = swarmSummary ?? result.text;
							for (const trackedId of turn.submissionIds) recordTrackedSubmissionStatus(request.sessionId, [trackedId], "succeeded");
							emitSessionEvent(request.sessionId, { type: "pi_turn_complete", text: finalText });
							// The desktop chat lifecycle still consumes the daemon's settled
							// event. Pi emits `agent_end`, which is not that UI contract; without
							// this bridge the spinner remains active after the model has replied.
							emitSessionEvent(request.sessionId, { type: "agent_settled", status: "succeeded" });
							// Persist memory digest & Mem0 extraction non-blocking so UI unlocks immediately.
							void recordConversationMemory({ sessionId: request.sessionId, cwd: session.cwd, userPrompt: prompt, assistantAnswer: finalText }).catch((error) => console.warn(`[memory] could not save continuity digest for ${request.sessionId}: ${error instanceof Error ? error.message : String(error)}`));
							if (!isEphemeralSwarmSession(session)) {
								scheduleAutoMemoryExtraction({ sessionId: request.sessionId, cwd: session.cwd, userPrompt: prompt, assistantAnswer: finalText, events: turnMemoryEvents });
							}
						} catch (error) {
							await parkCoordinatorIfSwarmExists(request.sessionId).catch(() => undefined);
							const reason = error instanceof Error ? error.message : String(error);
							for (const trackedId of turn.submissionIds) recordTrackedSubmissionStatus(request.sessionId, [trackedId], controller.signal.aborted ? "cancelled" : "failed", reason);
							emitSessionEvent(request.sessionId, {
								type: "pi_error",
								message: reason,
							});
							// Surface API/config/tool failures in the chat and clear the
							// optimistic streaming state instead of leaving a silent spinner.
							emitSessionEvent(request.sessionId, { type: "agent_settled", status: "failed", reason });
						} finally {
							activeTurns.delete(request.sessionId);
						}
					})();
				} catch (error) {
					activeTurns.delete(request.sessionId);
					for (const trackedId of turn.submissionIds) recordTrackedSubmissionStatus(request.sessionId, [trackedId], "failed", error instanceof Error ? error.message : String(error));
					throw error;
				}
				break;
			}
			case "app": {
				const op = request.op as Record<string, unknown> | null;
				if (!op || typeof op !== "object") throw new Error("app request requires an operation object");
				const name = typeof op?.name === "string" ? op.name : typeof op?.method === "string" ? op.method : "";
				switch (name) {
					case "jev_pending_confirmations":
						respond(socket, id, { confirmations: collectPendingApprovalEvents().map(({ sessionId, ...event }) => ({
							sessionId,
							requestId: event.requestId,
							event,
						})) });
						break;
					case "list_subagents":
						respond(socket, id, { tasks: getSubagentTree() });
						break;
					case "predict_next_message":
						respond(socket, id, await predictNextMessage(op));
						break;
					case "proactive_evaluate":
						respond(socket, id, await evaluateProactiveTrigger(op));
						break;
					case "cloud_set_auth": respond(socket, id, await cloudSetAuth(op)); break;
					case "cloud_clear_auth": respond(socket, id, await cloudClearAuth()); break;
					case "cloud_set_passphrase": respond(socket, id, await cloudSetPassphrase(op.passphrase)); break;
					case "cloud_clear_passphrase": respond(socket, id, await cloudClearPassphrase()); break;
					case "cloud_register_project": respond(socket, id, await cloudRegisterProject(op.path)); break;
					case "cloud_sync_now": respond(socket, id, await cloudSyncNow()); break;
					case "cloud_status": respond(socket, id, await cloudStatus()); break;
					case "superagent_submit":
						respond(socket, id, await submitSuperagentTicket(typeof op.conversationId === "string" ? op.conversationId : "", typeof op.text === "string" ? op.text : "", typeof op.cwd === "string" ? op.cwd : "", typeof op.profileId === "string" ? op.profileId : "auto"));
						break;
					case "list_superagent_worker_profiles":
						respond(socket, id, { profiles: await getConfiguredWorkerProfiles() });
						break;
					case "save_superagent_worker_profiles":
						respond(socket, id, { profiles: await saveWorkerProfileIdentities(op.profiles) });
						break;
					case "swarm_status": respond(socket, id, await swarmStatus(String(op.sessionId ?? ""))); break;
					case "swarm_snapshot": respond(socket, id, await swarmSnapshot(String(op.sessionId ?? ""))); break;
					case "swarm_activity": respond(socket, id, await swarmActivity(String(op.sessionId ?? ""))); break;
					case "swarm_add": respond(socket, id, await swarmAdd(String(op.sessionId ?? ""), { name: String(op.member ?? ""), brief: String(op.brief ?? ""), ...(typeof op.model === "string" ? { model: op.model } : {}), ...(Array.isArray(op.channels) ? { channels: op.channels.map(String) } : {}) })); break;
					case "swarm_kill": respond(socket, id, await swarmKill(String(op.sessionId ?? ""), String(op.member ?? ""))); break;
					case "swarm_worktrees": respond(socket, id, await swarmWorktrees(String(op.sessionId ?? ""))); break;
					case "create_workspace_worktree":
						// `op.name` is the operation name, so the worktree label travels as `label`.
						respond(socket, id, await createWorkspaceWorktree({
							cwd: String(op.cwd ?? ""),
							...(typeof op.label === "string" ? { name: op.label } : {}),
							...(typeof op.sessionId === "string" ? { sessionId: op.sessionId } : {}),
							...(typeof op.baseBranch === "string" ? { baseBranch: op.baseBranch } : {}),
						}));
						break;
					case "list_workspace_worktrees":
						respond(socket, id, { worktrees: await listWorkspaceWorktrees(typeof op.repo === "string" ? { repo: op.repo } : {}) });
						break;
					case "remove_workspace_worktree":
						respond(socket, id, await removeWorkspaceWorktree({ id: String(op.id ?? ""), force: op.force === true, deleteBranch: op.deleteBranch !== false }));
						break;
					case "merge_workspace_worktree":
						respond(socket, id, await mergeWorkspaceWorktree({ id: String(op.id ?? "") }));
						break;
					case "swarm_adoptions": respond(socket, id, await swarmAdoptions(typeof op.limit === "number" ? op.limit : undefined)); break;
					case "swarm_adopt": respond(socket, id, await swarmAdopt(String(op.sessionId ?? ""), String(op.member ?? ""))); break;
					case "swarm_discard": respond(socket, id, await swarmDiscard(String(op.sessionId ?? ""), String(op.member ?? ""))); break;
					case "swarm_post": respond(socket, id, await swarmPost(String(op.sessionId ?? ""), String(op.text ?? ""), typeof op.channel === "string" ? op.channel : undefined)); break;
					case "swarm_read": respond(socket, id, await swarmRead(String(op.sessionId ?? ""), { ...(typeof op.since === "number" ? { since: op.since } : {}), ...(typeof op.channel === "string" ? { channel: op.channel } : {}), ...(typeof op.limit === "number" ? { limit: op.limit } : {}) })); break;
					case "swarm_wait": respond(socket, id, await swarmWait(String(op.sessionId ?? ""), { ...(typeof op.since === "number" ? { since: op.since } : {}), ...(typeof op.mentionsOnly === "boolean" ? { mentionsOnly: op.mentionsOnly } : {}), ...(typeof op.timeoutMs === "number" ? { timeoutMs: op.timeoutMs } : {}) })); break;
					case "swarm_ack": respond(socket, id, await swarmAcknowledge(String(op.sessionId ?? ""), typeof op.seq === "number" ? op.seq : undefined)); break;
					case "swarm_release": respond(socket, id, await swarmRelease(String(op.sessionId ?? ""))); break;
					case "swarm_park": respond(socket, id, await swarmPark(String(op.sessionId ?? ""))); break;
					case "ack_superagent_notification":
						respond(socket, id, acknowledgeSuperagentNotification(typeof op.sequence === "number" ? op.sequence : 0, typeof op.threadId === "string" ? op.threadId : ""));
						break;
					case "superagent_manage_input": {
						const result = manageSuperagentInput(typeof op.ticketId === "string" ? op.ticketId : "", typeof op.inputId === "string" ? op.inputId : "", typeof op.text === "string" ? op.text : "");
						respond(socket, id, { accepted: result.accepted, duplicate: result.duplicate });
						break;
					}
					case "superagent_follow_up":
						respond(socket, id, await enqueueSuperagentFollowUp(typeof op.ticketId === "string" ? op.ticketId : "", typeof op.conversationId === "string" ? op.conversationId : "", typeof op.inputId === "string" ? op.inputId : "", typeof op.text === "string" ? op.text : ""));
						break;
					case "superagent_close_ticket":
						respond(socket, id, closeSuperagentTicket(typeof op.ticketId === "string" ? op.ticketId : ""));
						break;
					case "stop_superagent_ticket":
						respond(socket, id, stopSuperagentTicket(typeof op.ticketId === "string" ? op.ticketId : ""));
						break;
					case "get_provider_auth_status":
						respond(socket, id, await getProviderAuthStatus());
						break;
					case "provider_login":
						respond(socket, id, await providerLogin(typeof op.provider === "string" ? op.provider : "", typeof op.authType === "string" ? op.authType : "api_key"));
						break;
					case "provider_logout":
						respond(socket, id, await providerLogout(typeof op.provider === "string" ? op.provider : ""));
						break;
					case "ping_model_provider":
						respond(socket, id, await pingModelProvider(op));
						break;
					case "fetch_provider_remote_models":
						respond(socket, id, await fetchProviderRemoteModels(op));
						break;
					case "probe_model_capabilities":
						respond(socket, id, await probeModelCapabilities(op));
						break;
					case "batch_probe_provider_models":
						respond(socket, id, await batchProbeProviderModels(op));
						break;
					case "get_media_capabilities":
						respond(socket, id, await getMediaCapabilities());
						break;
					case "generate_image":
						respond(socket, id, await generateImage(op));
						break;
					case "create_video":
						respond(socket, id, await createVideo(op));
						break;
					case "get_video":
						respond(socket, id, await getVideo(op));
						break;
					case "intel_push_now": {
						const kind = op.kind === "breaking" ? "breaking" : "digest";
						const result = await pushIntel({ force: true, kind });
						notifyIntelPush(result);
						respond(socket, id, { pushed: Boolean(result), messageId: result?.messageId, items: result?.items?.length ?? 0 });
						break;
					}
					case "tailscale_status":
						respond(socket, id, await tailscaleStatus());
						break;
					case "tailscale_start": {
						const port = typeof op.port === "number" && op.port > 0 ? op.port : 8765;
						const status = await tailscaleStart("aetheros", port);
						void updateAppSettings({ tailscaleEnabled: true }).catch(() => undefined);
						respond(socket, id, status);
						break;
					}
					case "tailscale_stop": {
						await tailscaleStop();
						void updateAppSettings({ tailscaleEnabled: false }).catch(() => undefined);
						respond(socket, id, { running: false });
						break;
					}
					case "intel_stream": {
						const limit = typeof op.limit === "number" ? op.limit : 80;
						respond(socket, id, readIntelStream(limit));
						break;
					}
					case "intel_reply": {
						respond(socket, id, { message: appendIntelReply(typeof op.text === "string" ? op.text : "") });
						break;
					}
					case "get_tech_feed":
						respond(socket, id, await getTechFeed({
							topic: op.topic === "ai-agent" || op.topic === "ai" || op.topic === "tech" || op.topic === "all" ? op.topic : undefined,
							forceRefresh: op.forceRefresh === true,
							limit: typeof op.limit === "number" ? op.limit : undefined,
						}));
						break;
					case "execute_action_card": {
						const cardId = typeof op.id === "string" ? op.id : "";
						const card = getActionCard(cardId);
						if (!card) { respond(socket, id, { success: false, message: "Action card not found", tokensUsed: 0, durationMs: 0 }); break; }
						const startedAt = new Date().toISOString();
						if (!claimActionCardExecution(cardId, startedAt)) {
							respond(socket, id, { success: false, message: "Action card is already running or has been finalized", tokensUsed: 0, durationMs: 0 });
							break;
						}
						const started = Date.now();
						const payload = card.payload && typeof card.payload === "object" ? card.payload as Record<string, unknown> : {};
						if (card.actionType === "evolution_proposal") {
							// Stage-2 dispatch: the proposal rides the existing Auto-Pilot worktree pipeline; the card
							// finalizes immediately — progress lives in the Auto-Pilot task, merge stays human.
							try {
								const dispatched = await executeEvolutionProposal(cardId);
								const message = `已派发到 Auto-Pilot 隔离 worktree 任务 ${dispatched.taskId}（profile: ${dispatched.profileId}）。完成后在智能体面板 review，由人工决定是否合并。`;
								finishActionCardExecution(cardId, true, message, null, 0, Date.now() - started, new Date().toISOString());
								respond(socket, id, { success: true, message, tokensUsed: 0, durationMs: Date.now() - started });
							} catch (error) {
								const message = error instanceof Error ? error.message : String(error);
								finishActionCardExecution(cardId, false, null, message, 0, Date.now() - started, new Date().toISOString());
								respond(socket, id, { success: false, message, tokensUsed: 0, durationMs: Date.now() - started });
							}
							break;
						}
						const cwd = typeof payload.cwd === "string" ? payload.cwd : defaultWorkspacePath();
						try {
							if (!isAbsolute(cwd) || !existsSync(cwd)) throw new Error("Action card workspace must be an existing absolute directory");
							const actionType = typeof card.actionType === "string" ? card.actionType : "action";
						const prompt = typeof payload.prompt === "string" && payload.prompt.trim()
							? payload.prompt.trim()
							: `Carry out this read-only action card: ${String(card.title ?? "")}. Summary: ${String(card.summary ?? "")}. Context: ${JSON.stringify(payload)}. Inspect the workspace and report findings. Do not change files.`;
							const execution = await executeReadOnlyGatewayAction({
								executionId: `action-card:${cardId}`,
								cwd,
								action: `action-card:${actionType}`,
								context: `${prompt}\n\nAction type: ${actionType}. This is a read-only task; do not modify the workspace.`,
								constraint: { timeoutMs: 60_000 },
								estimatedTokens: 2_000,
							});
							if (!execution.success) throw new Error(execution.message);
							const answer = execution.message;
							const tokensUsed = execution.tokensUsed;
							const durationMs = Date.now() - started;
							finishActionCardExecution(cardId, true, answer, null, tokensUsed, durationMs, new Date().toISOString());
							respond(socket, id, { success: true, message: answer, tokensUsed, durationMs });
						} catch (error) {
							const durationMs = Date.now() - started;
							const message = error instanceof Error ? error.message : String(error);
							finishActionCardExecution(cardId, false, null, message, 0, durationMs, new Date().toISOString());
							respond(socket, id, { success: false, message, tokensUsed: 0, durationMs });
						}
						break;
					}
					case "execute_through_gateway": {
						const request = op.request && typeof op.request === "object" ? op.request as Record<string, unknown> : {};
						const started = Date.now();
						const readOnly = request.isReadOnly === true && request.permission === "read_only";
						const write = request.isReadOnly === false && request.permission === "write";
						if (!readOnly && !write) {
							respond(socket, id, { success: false, message: "Gateway permission must be read_only or write and match isReadOnly.", result: null, tokensUsed: 0, durationMs: Date.now() - started });
							break;
						}
						const context = typeof request.context === "string" ? request.context.trim() : "";
						let cwd = typeof request.cwd === "string" && request.cwd.trim() ? resolve(request.cwd) : defaultWorkspacePath();
						if (!context || Buffer.byteLength(context) > 32_000) throw new Error("Gateway requires non-empty context (at most 32000 bytes)");
						const action = typeof request.action === "string" && request.action.trim() ? request.action.trim() : "proactive:card";
						const sessionId = typeof request.sessionId === "string" && request.sessionId.trim() ? request.sessionId.trim() : undefined;
						if (write) {
							if (!sessionId) {
								respond(socket, id, { success: false, message: "Write execution requires a conversation session for interactive approval.", result: null, tokensUsed: 0, durationMs: Date.now() - started });
								break;
							}
							const session = (await readSessions()).find((candidate) => candidate.sessionId === sessionId);
							if (!session || (typeof request.cwd === "string" && request.cwd.trim() && await realpath(session.cwd) !== await realpath(cwd))) {
								respond(socket, id, { success: false, message: "Write execution requires a session bound to the requested workspace.", result: null, tokensUsed: 0, durationMs: Date.now() - started });
								break;
							}
							cwd = resolve(session.cwd);
						}
						if (!isAbsolute(cwd) || !existsSync(cwd)) throw new Error("Gateway requires an existing workspace");
						const executionId = typeof request.executionId === "string" ? request.executionId : randomUUID();
						const payloadDigest = digestActionArguments(JSON.stringify({ sessionId, cwd, action, context, readOnly, constraint: request.constraint ?? null, estimatedTokens: request.estimatedTokens ?? null }));
						if (readOnly) {
							const execution = await executeReadOnlyGatewayAction({ executionId, sessionId, cwd, action, context,
								constraint: request.constraint, estimatedTokens: typeof request.estimatedTokens === "number" ? request.estimatedTokens : undefined });
							respond(socket, id, execution);
							break;
						}
						const replayExecution = (execution: GatewayExecution) => respond(socket, id, {
							...(execution.result ?? { success: false, message: execution.status === "interrupted" ? "Execution was interrupted by daemon restart. Review its mandate and action records before submitting a new execution." : "Execution is still running.", result: null, tokensUsed: 0, durationMs: 0 }),
							executionId, status: execution.status, mandateId: execution.mandateId, duplicate: true,
						});
						const existingExecution = getGatewayExecution(executionId, payloadDigest);
						if (existingExecution) { replayExecution(existingExecution); break; }
						if (write && (activeTurns.has(sessionId!) || activeDispatches.has(sessionId!))) throw new Error("conversation is already processing a request");
						const reservation = reserveGatewayAction(readOnly);
						if (!reservation.ok) {
							respond(socket, id, { success: false, message: reservation.reason, result: null, tokensUsed: 0, durationMs: Date.now() - started });
							break;
						}
						let admitted: boolean;
						try { admitted = admitGatewayExecution(executionId, payloadDigest, sessionId); }
						catch (error) { finishGatewayAction(false); throw error; }
						if (!admitted) {
							finishGatewayAction("cancelled");
							replayExecution(getGatewayExecution(executionId, payloadDigest)!);
							break;
						}
						const constraint = request.constraint && typeof request.constraint === "object" ? request.constraint as Record<string, unknown> : {};
						const timeoutMs = typeof constraint.timeoutMs === "number" ? Math.max(1_000, Math.min(60_000, constraint.timeoutMs)) : 60_000;
						const controller = new AbortController();
						const gatewayTurn: ActiveTurn = { controller, submissionIds: new Set(), kind: "gateway" };
						if (write) activeTurns.set(sessionId!, gatewayTurn);
						const timer = setTimeout(() => controller.abort(new Error("Gateway action timed out")), timeoutMs);
						let used = 0;
						let mandateId: string | undefined;
						let authorizationId: string | undefined;
						let authorizationApproved = false;
						let mandateOutcome: "completed" | "failed" | "cancelled" = "failed";
						let unregisterRevocation: (() => void) | undefined;
						const closeGatewayMandate = () => {
							if (!mandateId) return true;
							unregisterRevocation?.();
							try { closeExecutionMandate(mandateId, mandateOutcome); mandateId = undefined; return true; }
							catch (error) { console.error(`[security] gateway mandate close failed: ${error instanceof Error ? error.message : String(error)}`); return false; }
						};
						try {
							if (write) {
								mandateId = await beginExecutionMandate({ sessionId, source: "gateway_write", cwd, objective: `${action}\n\n${context}`, codingMode: true });
								attachGatewayExecutionMandate(executionId, mandateId);
								unregisterRevocation = registerMandateRevocationHandler(mandateId, () => controller.abort(new Error("Gateway authorization revoked")));
								const authorization = authorizeAction({ mandateId, capability: "workspace.write", action: `gateway:${action}`, resource: cwd, argumentsDigest: digestActionArguments(JSON.stringify({ action, context }) ?? "{}") });
								if (!authorization.allowed) throw new Error(`Capability Gateway denied write execution: ${authorization.reason}`);
								authorizationId = authorization.authorizationId;
								const approved = await requestJevApproval(sessionId!, {
									authorizationId,
									toolName: "execute_through_gateway",
									prompt: `Allow “${action}” to modify files or run commands in ${cwd}?`,
									reasons: ["This is a write-capable autonomous execution. Review the requested context and workspace before approving."],
									riskScore: 0.6,
									arguments: { action, cwd, context: context.slice(0, 2_000) },
								}, controller);
								if (!approved) throw new Error("Write execution was denied, expired, or could not be approved.");
								claimActionAuthorizationExecutable(authorizationId);
								authorizationApproved = true;
							}
							const prompt = write
								? `Authorized personal execution action (${action}). Make only the changes requested by the user, then inspect the affected files or command results and report what was verified.\n\n${context}`
								: `Read-only personal execution action (${action}):\n\n${context}\n\nInspect relevant workspace context and report findings. Do not modify files or run commands.`;
							const result = await runPiTurn({
								cwd,
								prompt,
								executionSource: write ? "gateway_write" : "gateway_read",
								tools: await createFilesystemCapabilityTools(cwd),
								signal: controller.signal,
				budget: {
					maxDurationMs: timeoutMs,
					maxToolCalls: 15,
					maxTotalTokens: typeof request.estimatedTokens === "number" && Number.isFinite(request.estimatedTokens)
						? Math.max(1, Math.min(15_000, Math.trunc(request.estimatedTokens))) : 2_000,
					maxRepeatedToolCalls: 3,
				},
								...(write ? {
									codingMode: true,
									parentMandateId: mandateId,
									uiSessionId: sessionId,
									requestToolApproval: (approval: JevApprovalRequest) => requestJevApproval(sessionId!, approval, controller),
									onEvent: (event: Parameters<typeof emitSessionEvent>[1]) => emitSessionEvent(sessionId!, event),
									onUiRequest: (event: unknown) => emitSessionEvent(sessionId!, event),
								} : {}),
							});
							const message = result.text.slice(0, 64_000);
							used = result.messages.reduce((total, item) => total + ("usage" in item && typeof item.usage?.totalTokens === "number" ? item.usage.totalTokens : 0), 0);
							if (authorizationId) updateActionAuthorization(authorizationId, "succeeded", "Approved gateway action completed and verification report returned");
							mandateOutcome = "completed";
							if (!closeGatewayMandate()) throw new Error("Gateway action finished, but its mandate could not be closed safely.");
							const response = { success: true, message, result: message, tokensUsed: used, durationMs: Date.now() - started };
							finishGatewayExecution(executionId, "succeeded", response);
							finishGatewayAction(true);
							respond(socket, id, { ...response, executionId, status: "succeeded" });
						} catch (error) {
							if (authorizationId && authorizationApproved) {
								try { updateActionAuthorization(authorizationId, controller.signal.aborted ? "expired" : "failed", error instanceof Error ? error.message : String(error)); }
								catch (auditError) { console.error(`[security] gateway authorization finalization failed: ${auditError instanceof Error ? auditError.message : String(auditError)}`); }
							}
							if (controller.signal.aborted) mandateOutcome = "cancelled";
							closeGatewayMandate();
							finishGatewayAction(controller.signal.aborted || (write && !authorizationApproved) ? "cancelled" : false);
							const status = controller.signal.aborted ? "cancelled" : "failed";
							const response = { success: false, message: error instanceof Error ? error.message : String(error), result: null, tokensUsed: 0, durationMs: Date.now() - started };
							finishGatewayExecution(executionId, status, response);
							respond(socket, id, { ...response, executionId, status });
						} finally {
							clearTimeout(timer);
							closeGatewayMandate();
							if (write && activeTurns.get(sessionId!) === gatewayTurn) activeTurns.delete(sessionId!);
							if (write) emitSessionEvent(sessionId!, { type: "agent_settled", status: mandateOutcome === "completed" ? "succeeded" : "failed" });
						}
						break;
					}
					case "get_today_briefing":
						respond(socket, id, await getTodayBriefing());
						break;
					case "list_superagent_notifications":
						respond(socket, id, listSuperagentNotifications(typeof op.after === "number" ? op.after : 0, typeof op.threadId === "string" ? op.threadId : undefined));
						break;
					case "list_superagent_tickets":
						respond(socket, id, listSuperagentTickets(typeof op.state === "string" ? op.state : undefined));
						break;
					case "list_superagent_evaluations":
						respond(socket, id, listSuperagentEvaluations());
						break;
					case "superagent_promote_evaluation": {
						const evalId = typeof op.evalId === "string" ? op.evalId : "";
						const outcome = promoteSuperagentEvaluation(evalId);
						respond(socket, id, outcome);
						break;
					}
					case "superagent_review_evaluation":
						respond(socket, id, reviewSuperagentEvaluation(typeof op.evalId === "string" ? op.evalId : "", op.dismiss === true));
						break;
					case "conversation_dispatch": {
						const conversationId = typeof op.conversationId === "string" ? op.conversationId : "";
						const text = typeof op.text === "string" ? op.text.trim() : "";
						const session = (await readSessions()).find((item) => item.sessionId === conversationId);
						if (!session) throw new Error("conversation_dispatch requires an existing conversation");
						if (!text) throw new Error("message cannot be empty");
						if (activeTurns.has(conversationId) || activeDispatches.has(conversationId)) throw new Error("conversation is already processing a request");
						const mentions = Array.isArray(op.mentions) ? op.mentions.flatMap((item) => {
							if (!item || typeof item !== "object") return [];
							const mention = item as Record<string, unknown>;
						const model = typeof mention.model === "string" ? mention.model.trim() : "";
						return model ? [{ model, label: typeof mention.label === "string" && mention.label.trim() ? mention.label.trim() : model }] : [];
						}) : [];
						if (!mentions.length) throw new Error("no agents were selected for dispatch");
						const controller = new AbortController();
						activeDispatches.set(conversationId, controller);
						respond(socket, id, { accepted: true });
						void runConversationDispatch(conversationId, text, mentions, session.cwd, controller);
						break;
					}
					case "get_provider_balance":
						respond(socket, id, null);
						break;
					case "lan_status":
						respond(socket, id, await getLanStatus());
						break;
					case "lan_set_enabled":
						respond(socket, id, await setLanEnabled(op.enabled === true));
						break;
					case "lan_begin_pairing":
						respond(socket, id, await beginLanPairing());
						break;
					case "lan_revoke_devices":
						respond(socket, id, revokeLanDevices());
						break;
					case "classify_user_reaction": {
						const feedback = typeof op.feedback === "string" ? op.feedback.toLocaleLowerCase() : "";
						const repetitive = op.isRepetitive === true;
						const category = ["bug", "报错", "崩溃", "失败", "fix"].some((term) => feedback.includes(term)) ? "bug_or_error"
							: ["以后", "始终", "默认", "总是", "习惯"].some((term) => feedback.includes(term)) || repetitive ? "preference_change"
							: "requirement_change";
						respond(socket, id, { category });
						break;
					}
					case "desktop_update_foreground_context": {
						setForegroundContext(op.context);
						respond(socket, id, { ok: true });
						break;
					}
					case "world_record_observation": {
						if (!op.observation || typeof op.observation !== "object" || Array.isArray(op.observation)) throw new Error("observation must be an object");
						const command = createRuntimeCommand({ id, name: "world.record_observation", principalId: "local-user", idempotencyKey: typeof op.idempotencyKey === "string" ? op.idempotencyKey : undefined, payload: op.observation as Parameters<typeof recordWorldObservation>[0] });
						respond(socket, id, executeIdempotentRuntimeCommand(command, recordWorldObservation));
						break;
					}
					case "world_get_entity":
						respond(socket, id, getWorldEntity(typeof op.entityId === "string" ? op.entityId : ""));
						break;
					case "world_get_workspace_state": {
						const workspace = typeof op.workspace === "string" && op.workspace.trim() ? resolve(op.workspace) : "";
						respond(socket, id, workspace ? getWorldEntity(worldEntityIdFor("workspace_path", workspace)) : null);
						break;
					}
					case "world_list_workspace_summaries":
						respond(socket, id, listWorkspaceWorldSummaries(typeof op.limit === "number" ? op.limit : 50));
						break;
					case "world_get_live_snapshot": {
						if (op.refresh === true) {
							await refreshWorldSensorsNow();
						}
						respond(socket, id, getWorldLiveSnapshot(typeof op.limit === "number" ? op.limit : 8));
						break;
					}
					case "world_list_observations":
						respond(socket, id, listWorldObservations({ ...(typeof op.entityId === "string" ? { entityId: op.entityId } : {}), ...(typeof op.limit === "number" ? { limit: op.limit } : {}) }));
						break;
					case "world_retention_list_policies":
						respond(socket, id, listWorldRetentionPolicies());
						break;
					case "world_retention_upsert_policy": {
						const policy = op.policy && typeof op.policy === "object" ? op.policy as Record<string, unknown> : {};
						if (typeof policy.entityType !== "string" || typeof policy.authorizationScope !== "string" || typeof policy.retentionMs !== "number") throw new Error("Retention policy requires entityType, authorizationScope, and retentionMs");
						respond(socket, id, upsertWorldRetentionPolicy({ entityType: policy.entityType, authorizationScope: policy.authorizationScope, retentionMs: policy.retentionMs }));
						break;
					}
					case "world_retention_delete_policy":
						respond(socket, id, { deleted: deleteWorldRetentionPolicy(String(op.entityType ?? ""), String(op.authorizationScope ?? "")) });
						break;
					case "world_link_identity": {
						const linkId = createWorldIdentityLink({ sourceNamespace: String(op.sourceNamespace ?? ""), sourceKey: String(op.sourceKey ?? ""), entityId: String(op.entityId ?? ""), ...(typeof op.confidence === "number" ? { confidence: op.confidence } : {}), ...(typeof op.evidenceObservationId === "string" ? { evidenceObservationId: op.evidenceObservationId } : {}) });
						respond(socket, id, { linkId });
						break;
					}
					case "world_revoke_identity_link":
						respond(socket, id, { revoked: revokeWorldIdentityLink(String(op.linkId ?? ""), typeof op.reason === "string" ? op.reason : undefined) });
						break;
					case "list_runtime_events":
						respond(socket, id, listRuntimeEvents(typeof op.limit === "number" ? op.limit : 100));
						break;
					case "runtime_trigger_list_rules":
						respond(socket, id, listRuntimeTriggerRules());
						break;
					case "runtime_trigger_upsert_rule": {
						if (!op.rule || typeof op.rule !== "object" || Array.isArray(op.rule)) throw new Error("rule must be an object");
						respond(socket, id, upsertRuntimeTriggerRule(op.rule as Parameters<typeof upsertRuntimeTriggerRule>[0]));
						break;
					}
					case "runtime_trigger_delete_rule":
						respond(socket, id, { deleted: deleteRuntimeTriggerRule(String(op.ruleId ?? "")) });
						break;
					case "security_records":
						respond(socket, id, listCapabilitySecurityRecords(typeof op.limit === "number" ? op.limit : 100));
						break;
					case "list_gateway_executions":
						respond(socket, id, { executions: listGatewayExecutions(typeof op.limit === "number" ? op.limit : 20) });
						break;
					case "revoke_capability_grant": {
						const grantId = typeof op.grantId === "string" ? op.grantId : "";
						if (!grantId) throw new Error("grantId is required");
						respond(socket, id, { revoked: revokeCapabilityGrant(grantId, typeof op.reason === "string" ? op.reason : undefined) });
						break;
					}
					case "jev_route":
						respond(socket, id, routePrompt(typeof op.prompt === "string" ? op.prompt : "", op.has_workspace !== false));
						break;
					case "jev_status":
						{
							const settings = await getAppSettings();
						const configured = settings.jev && typeof settings.jev === "object" ? settings.jev as Record<string, unknown> : {};
						const policy = { defenseMode: typeof configured.defenseMode === "string" ? configured.defenseMode : "bypass", safetyGate: configured.safetyGate !== false, leakHunter: configured.leakHunter !== false, tokenCompressor: configured.tokenCompressor !== false, loopBreaker: configured.loopBreaker !== false, stopDecider: configured.stopDecider !== false, source: "app_settings.json", reload: "live" };
						respond(socket, id, { status: "Ready", engine: "Node SafetyGate + Pi tool observer", modelLoaded: false, policy, coverage: { contractVersion: 1, native: false, pi: true, piDurable: true }, ready: true, telemetry: await getJevRuntimeTelemetry() });
						}
						break;
					case "jev_record_event":
						await recordJevAuditEvent(typeof op.event_type === "string" ? op.event_type : "unknown", typeof op.command === "string" ? op.command : "", typeof op.reason === "string" ? op.reason : "", { backend: typeof op.backend === "string" ? op.backend : "daemon", sessionId: typeof op.sessionId === "string" ? op.sessionId : undefined, toolCallId: typeof op.toolCallId === "string" ? op.toolCallId : undefined, toolName: typeof op.toolName === "string" ? op.toolName : undefined, workingDirectory: typeof op.workingDirectory === "string" ? op.workingDirectory : undefined });
						respond(socket, id, { recorded: true });
						break;
					case "jev_process_output": {
						const result = await processJevOutput(typeof op.output === "string" ? op.output : "");
						respond(socket, id, result);
						break;
					}
					case "jev_evaluate_task":
						respond(socket, id, await evaluateJevTask(typeof op.goal === "string" ? op.goal : "", typeof op.command === "string" ? op.command : "", typeof op.output === "string" ? op.output : "", typeof op.successes === "number" ? Math.max(0, Math.trunc(op.successes)) : 1));
						break;
					case "jev_clear_blocks":
						respond(socket, id, await clearJevRuntimeBlocks());
						break;
					case "jev_dreamer_status":
						respond(socket, id, await getJevDreamerStatus());
						break;
					case "jev_respond_confirmation":
						respond(socket, id, { accepted: respondToJevApproval(typeof op.sessionId === "string" ? op.sessionId : "", typeof op.requestId === "string" ? op.requestId : "", op.approved === true, op.remember === true) });
						break;
					case "clear_remembered_tool_approvals":
						respond(socket, id, { cleared: clearRememberedToolApprovals() });
						break;
					case "jev_trigger_dreaming":
						respond(socket, id, await triggerJevDreaming());
						break;
					case "get_safety_status":
						respond(socket, id, getSafetyStatus());
						break;
					case "set_global_kill_switch":
						if (typeof op.enabled !== "boolean") throw new Error("set_global_kill_switch requires a boolean enabled value");
						respond(socket, id, setPersistedGlobalKillSwitch(op.enabled));
						if (op.enabled) void disposeMcpPool().catch(() => undefined);
						break;
					case "jev_check_command":
						respond(socket, id, await checkJevCommand(typeof op.command === "string" ? op.command : "", typeof op.cwd === "string" ? op.cwd : undefined));
						break;
					case "jev_check_file_path":
						respond(socket, id, await checkJevFilePath(typeof op.path === "string" ? op.path : ""));
						break;
					case "evaluate_decision": {
						const input = op.metrics && typeof op.metrics === "object" ? op.metrics as Record<string, unknown> : {};
						const result = evaluateDecision(input);
						respond(socket, id, { ...result, discreteAction: result.action });
						break;
					}
					case "rollback_preference": {
						const prefId = typeof op.id === "string" ? op.id : "";
						const revisionId = typeof op.revisionId === "string" ? op.revisionId : "";
						if (!prefId || !revisionId) throw new Error("Preference rollback requires a memory id and revision id");
						const entry=memoryGovernanceRecords(defaultWorkspacePath()).find((item)=>String(item.id)===prefId&&String(item.type)==="personal"&&String(item.key)==="preference");
						if(!entry) throw new Error("Preference memory not found");
						const result=restoreMemoryRevision(prefId,revisionId,defaultWorkspacePath(),String(op.version??entry.version),{type:"rollback",scope:"global",evidence:[`preference_rollback:${revisionId}`]});
						respond(socket, id, { success: true, rolledBackId: prefId, ...result });
						break;
					}
					case "spawn_subagent": {
						const goal = typeof op.goal === "string" ? op.goal.trim() : "";
						const role = typeof op.role === "string" && op.role.trim() ? op.role.trim() : "Codebase Explorer";
						const cwd = resolve(typeof op.cwd === "string" && op.cwd.trim() ? op.cwd : defaultWorkspacePath());
						const parentSessionId = typeof op.sessionId === "string" && op.sessionId.trim() ? op.sessionId.trim() : undefined;
						const btwId = typeof op.requestId === "string" && op.requestId.trim() ? op.requestId.trim() : randomUUID();
						const parentTaskId = typeof op.parentRequestId === "string" && op.parentRequestId.trim() ? op.parentRequestId.trim() : null;
						if (!goal || Buffer.byteLength(goal) > 32_000) throw new Error("goal must be non-empty and at most 32000 bytes");
						const timeout = typeof op.timeout_secs === "number" && Number.isFinite(op.timeout_secs) ? Math.max(0, Math.min(3600, Math.trunc(op.timeout_secs))) : 0;
						const tools = await createFilesystemCapabilityTools(cwd);
						const prompt = `You are an ephemeral read-only subagent. Role: ${role}. Explore the workspace to answer the goal. Do not modify files or claim changes. Return a concise, evidence-based summary with relevant file paths.\n\nGoal:\n${goal}`;
						const emitBtw = (payload: Record<string, unknown>) => {
							if (parentSessionId) emitSessionEvent(parentSessionId, { type: "btw_event", btwId, role, goal: goal.slice(0, 200), ...payload });
						};
						const truncateDetail = (value: unknown, max = 1600): string => {
							const text = summarizeTurnPayload(value).replace(/\s+/g, " ").trim();
							return text.length > max ? `${text.slice(0, max)}…` : text;
						};
						const controller = new AbortController();
						activeSubagents.set(btwId, controller);
						createSubagent({ id: btwId, parentId: parentTaskId, kind: "readonly", title: goal, ...(parentSessionId ? { sessionId: parentSessionId } : {}) });
						const timeoutSignal = timeout > 0 ? AbortSignal.timeout(timeout * 1000) : undefined;
						const runSignal = timeoutSignal ? AbortSignal.any([controller.signal, timeoutSignal]) : controller.signal;
						emitBtw({ phase: "started", at: Date.now(), cwd });
						try {
							const result = await runPiTurn({
								cwd, prompt, tools, signal: runSignal,
								// Side questions are interactive work: charging them to the
								// managed-execution 30k guardrail killed them mid-answer.
								executionSource: "swarm_worker",
								budget: { maxToolCalls: 240, maxDurationMs: 30 * 60_000 },
								onEvent: (event: { type?: string; toolName?: unknown; args?: unknown; result?: unknown; isError?: unknown; message?: { role?: string; content?: unknown }; assistantMessageEvent?: { type?: string; delta?: unknown } }) => {
									if (event.type === "tool_execution_start" && typeof event.toolName === "string") { const detail = truncateDetail(event.args); emitBtw({ phase: "step", step: "tool_start", toolName: event.toolName, detail, at: Date.now() }); addSubagentNode(btwId, { kind: "tool", title: `调用 ${event.toolName}`, detail, status: "running" }); }
									else if (event.type === "tool_execution_end" && typeof event.toolName === "string") { const detail = truncateDetail(event.result); emitBtw({ phase: "step", step: "tool_end", toolName: event.toolName, isError: event.isError === true, detail, at: Date.now() }); addSubagentNode(btwId, { kind: "tool", title: `${event.toolName} ${event.isError === true ? "失败" : "完成"}`, detail, status: event.isError === true ? "failed" : "done", isError: event.isError === true }); }
									else if (event.type === "message_update" && event.assistantMessageEvent?.type === "text_delta" && typeof event.assistantMessageEvent.delta === "string") {
										const delta = event.assistantMessageEvent.delta;
										if (delta) emitBtw({ phase: "delta", delta: delta.slice(0, 4000), at: Date.now() });
									}
									else if (event.type === "message_update" && event.assistantMessageEvent?.type === "thinking_delta" && typeof event.assistantMessageEvent.delta === "string") {
										const delta = event.assistantMessageEvent.delta;
										if (delta) emitBtw({ phase: "thinking", delta: delta.slice(0, 2000), at: Date.now() });
									}
									else if (event.type === "message_end" && event.message?.role === "assistant") { const text = truncateDetail(event.message.content, 2400); emitBtw({ phase: "step", step: "message_end", text, at: Date.now() }); addSubagentNode(btwId, { kind: "message", title: "子代理输出", detail: text, status: "done" }); }
								},
							});
							const summary = result.text.trim();
							emitBtw({ phase: "done", at: Date.now(), text: summary });
							updateSubagent(btwId, { status: "done", summary, finishedAt: Date.now() });
							respond(socket, id, { success: true, role, goal, summary });
						} catch (error) {
							const reason = controller.signal.aborted ? "用户已取消 BTW 子代理" : error instanceof Error ? error.message : String(error);
							emitBtw({ phase: "failed", at: Date.now(), error: reason });
							updateSubagent(btwId, { status: "failed", summary: reason, finishedAt: Date.now() });
							throw error;
						} finally {
							activeSubagents.delete(btwId);
						}
						break;
					}
					case "cancel_subagent": {
						const btwId = typeof op.requestId === "string" ? op.requestId.trim() : "";
						const controller = btwId ? activeSubagents.get(btwId) : undefined;
						if (controller) controller.abort(new Error("User cancelled BTW subagent"));
						respond(socket, id, { cancelled: Boolean(controller) });
						break;
					}
					case "write_memory":
					case "write_memory_entry": {
						const result = writeMemoryEntry({ cwd: typeof op.cwd === "string" ? op.cwd : ".", type: typeof op.type === "string" ? op.type : typeof op.memoryType === "string" ? op.memoryType : "context", key: typeof op.key === "string" ? op.key : "", value: typeof op.value === "string" ? op.value : "", body: typeof op.body === "string" ? op.body : undefined, scope: typeof op.scope === "string" ? op.scope : "project" });
						respond(socket, id, result);
						break;
					}
					case "delete_memory":
					case "delete_memory_entry": {
						const result = deleteMemoryEntry({ cwd: typeof op.cwd === "string" ? op.cwd : ".", type: typeof op.type === "string" ? op.type : typeof op.memoryType === "string" ? op.memoryType : "context", key: typeof op.key === "string" ? op.key : "", scope: typeof op.scope === "string" ? op.scope : "project" });
						respond(socket, id, result);
						break;
					}
					case "list_archived_memory":
						respond(socket, id, listArchivedMemory(typeof op.cwd === "string" ? op.cwd : ".", typeof op.scope === "string" ? op.scope : undefined));
						break;
					case "restore_archived_memory": {
						const entry = op.entry && typeof op.entry === "object" ? op.entry as Parameters<typeof restoreArchivedMemory>[0]["entry"] : {};
						respond(socket, id, restoreArchivedMemory({ cwd: typeof op.cwd === "string" ? op.cwd : ".", scope: typeof op.scope === "string" ? op.scope : undefined, entry }));
						break;
					}
					case "restore_memory_revision": {
						const cwd=String(op.cwd ?? defaultWorkspacePath());
						respond(socket,id,restoreMemoryRevision(String(op.memoryId ?? ""),String(op.revisionId ?? ""),cwd,String(op.version ?? ""),{type:"rollback",scope:"project",scopeId:cwd,evidence:[`user_restore_revision:${String(op.revisionId??"")}`]}));
						break;
					}
					case "memory_governance":
						respond(socket,id,memoryGovernanceRecords(String(op.cwd ?? defaultWorkspacePath())));
						break;
					case "set_memory_access":
						respond(socket,id,configureMemoryAccess(String(op.memoryId ?? ""),String(op.ownerAgent ?? ""),String(op.visibility ?? ""),Array.isArray(op.agents) ? op.agents.map(String) : []));
						break;
					case "memory_revision_history":
						respond(socket,id,memoryRevisionHistory(String(op.memoryId ?? ""),String(op.cwd ?? defaultWorkspacePath())));
						break;
					case "maintain_memory":
						respond(socket, id, maintainMemory(typeof op.cwd === "string" ? op.cwd : defaultWorkspacePath()));
						break;
					case "save_memory_handbook":
						respond(socket, id, await saveMemoryHandbook(typeof op.content === "string" ? op.content : ""));
						break;
					case "trigger_memory_consolidation":
						respond(socket, id, await triggerMemoryConsolidation(true, { synthesizeSkills: op.synthesizeSkills === true || op.force === true }));
						break;
					case "prune_synthesized_skills":
						respond(socket, id, await pruneLowQualitySynthesizedSkills());
						break;
					case "delete_memory_skill":
						respond(socket, id, await deleteMemorySkill(typeof op.name === "string" ? op.name : ""));
						break;
					case "get_memory_graph":
						respond(socket, id, getMemoryGraphSnapshot({
							limitEntities: typeof op.limitEntities === "number" ? op.limitEntities : undefined,
							limitEdges: typeof op.limitEdges === "number" ? op.limitEdges : undefined,
							limitLog: typeof op.limitLog === "number" ? op.limitLog : undefined,
						}));
						break;
					case "delete_memory_edge":
						respond(socket, id, retractMemoryEdge(typeof op.edgeId === "string" ? op.edgeId : ""));
						break;
					case "run_memory_sleep_consolidation": {
						const sleep = await runMemorySleepConsolidationAsync();
						const prunedSkills = await pruneLowQualitySynthesizedSkills().catch(() => ({ ok: true as const, removed: 0, kept: 0, removedNames: [] }));
						const prunedRollouts = await pruneStaleRolloutSummaries().catch(() => ({ removed: 0, kept: 0 }));
						resetPendingTurnsSinceSleep();
						const handbook = await triggerMemoryConsolidation(false).catch(() => ({ ok: true as const, consolidated: true as const, summaries: 0 }));
						respond(socket, id, { ...sleep, skillsPruned: prunedSkills.removed, rolloutsPruned: prunedRollouts.removed, summaries: handbook.summaries });
						break;
					}
					case "record_proactive_habit_memory":
						respond(socket, id, recordProactiveHabitMemory({
							content: typeof op.content === "string" ? op.content : "",
							category: typeof op.category === "string" ? (op.category as Parameters<typeof recordProactiveHabitMemory>[0]["category"]) : undefined,
							appName: typeof op.appName === "string" ? op.appName : undefined,
							host: typeof op.host === "string" ? op.host : undefined,
							tags: Array.isArray(op.tags) ? op.tags.map(String) : undefined,
						}));
						break;
					case "get_memory_hub":
						respond(socket, id, await getMemoryHub(typeof op.cwd === "string" ? op.cwd : defaultWorkspacePath()));
						break;
					case "list_tasks": {
						const { tasks, runs } = listStoredTasks();
						respond(socket, id, { tasks: tasks.map((task) => ({ task, runs: runs.filter((run) => run.taskId === task.id) })) });
						break;
					}
					case "prune_stopped_instances": {
						const sessions = await readSessions();
						let deleted = 0;
						for (const session of sessions) {
							if (session.running || activeTurns.has(session.sessionId)) continue;
							if (await removeSessionMetadata(session.sessionId)) { await deleteAgentHistory(session.sessionId); deleted += 1; }
						}
						respond(socket, id, { deleted, total: deleted });
						break;
					}
					case "create_task": {
						const input = op.input && typeof op.input === "object" ? op.input as Parameters<typeof createStoredTask>[0] : {};
						respond(socket, id, createStoredTask(input));
						break;
					}
					case "set_task_paused":
						respond(socket, id, setStoredTaskPaused(typeof op.taskId === "string" ? op.taskId : "", op.paused === true));
						break;
					case "delete_task":
						respond(socket, id, { deleted: deleteStoredTask(typeof op.taskId === "string" ? op.taskId : "") });
						break;
					case "run_task": {
						const taskId = typeof op.taskId === "string" ? op.taskId : "";
						const task = getStoredTask(taskId);
						if (!task) throw new Error(`Task not found: ${taskId}`);
						if ((task.schedule as { kind?: string })?.kind === "ticket") {
							const run = queueTicketTaskRun(task);
							const dispatch = dispatchTicketTaskRun(run);
							ensureTicketMonitor(dispatch.ticketId, dispatch.assignmentId);
							respond(socket, id, run);
							break;
						}
					const { run, claimedFromQueue } = claimTaskRun(taskId, "manual");
					if (claimedFromQueue) void runTaskWorker(task, String(run.id), new AbortController());
						respond(socket, id, run);
						break;
					}
					case "resume_task_run": {
						const runId = typeof op.runId === "string" ? op.runId : "";
						const continuation = claimTaskResume(runId, prepareTicketTaskRecovery);
						if (continuation.run.trigger === "superagent") {
							const dispatch = dispatchTicketTaskRun(continuation.run);
							ensureTicketMonitor(dispatch.ticketId, dispatch.assignmentId);
						} else if (continuation.isNew) void runTaskWorker(continuation.task, String(continuation.run.id), new AbortController(), runId);
						respond(socket, id, continuation.run);
						break;
					}
					case "cancel_run": {
						const runId = typeof op.runId === "string" ? op.runId : "";
						activeTaskRuns.get(runId)?.abort(new Error("Task run cancelled by user"));
						const run = cancelTaskRun(runId);
						if (run?.status === "cancelled" && run.trigger === "superagent") stopAutoPilotTask(String(run.taskId).slice("ticket-".length), runId);
						respond(socket, id, run);
						break;
					}
					case "step_runs":
						respond(socket, id, listStepRuns(typeof op.runId === "string" ? op.runId : ""));
						break;
					case "task_run_events":
						respond(socket, id, listTaskRunTraceEvents(typeof op.runId === "string" ? op.runId : ""));
						break;
					case "resolve_task_step_review": {
						const resolution = op.resolution === "completed" || op.resolution === "retry" ? op.resolution : "";
						respond(socket, id, resolveTaskStepReview(typeof op.stepRunId === "string" ? op.stepRunId : "", resolution as "completed" | "retry", typeof op.note === "string" ? op.note : ""));
						break;
					}
					case "read_run_log":
						respond(socket, id, { text: await readRunLog(typeof op.runId === "string" ? op.runId : "", typeof op.stream === "string" ? op.stream : "stdout"), truncated: false });
						break;
					case "upsert_personal_memory": {
						const memory = op.memory && typeof op.memory === "object" ? op.memory as Record<string, unknown> : {};
						respond(socket, id, upsertPersonalMemory(memory));
						break;
					}
					case "delete_personal_memory":
						respond(socket, id, { success: deletePersonalMemory(typeof op.id === "string" ? op.id : "") });
						break;
					case "upsert_personal_goal": {
						const goal = op.goal && typeof op.goal === "object" ? op.goal as Record<string, unknown> : {};
						respond(socket, id, upsertPersonalGoal(goal));
						break;
					}
					case "update_personal_goal_progress":
						respond(socket, id, { success: updatePersonalGoalProgress(typeof op.id === "string" ? op.id : "", typeof op.progress === "number" ? op.progress : 0, typeof op.status === "string" ? op.status : undefined) });
						break;
					case "delete_personal_goal":
						respond(socket, id, { success: deletePersonalGoal(typeof op.id === "string" ? op.id : "") });
						break;
					case "dismiss_action_card":
						respond(socket, id, { success: dismissActionCard(typeof op.id === "string" ? op.id : "") });
						break;
					case "get_session_events":
						respond(socket, id, await getSessionEvents(typeof op.instanceId === "string" ? op.instanceId : "", typeof op.limit === "number" ? op.limit : 20));
						break;
					case "compact_conversation": {
						const sessionId = typeof op.instanceId === "string" ? op.instanceId : "";
						if (!sessionId) throw new Error("compact_conversation requires instanceId");
						if (activeTurns.has(sessionId) || activeDispatches.has(sessionId) || compactingSessions.has(sessionId)) throw new Error("Cannot compact a conversation while it is running or compacting");
						await runTrackedCompaction(sessionId, async () => {
							const session = (await readSessions()).find((item) => item.sessionId === sessionId);
							if (!session) throw new Error(`unknown session: ${sessionId}`);
							const config = await loadAetherPiModelConfig();
							const model = session.model ? parseModelReference(session.model, config.providers) : undefined;
							const result = await compactPiHistory({
								cwd: session.cwd,
								history: await readAgentHistory(sessionId),
								...(model ? { model } : {}),
								...(session.thinkingLevel ? { thinkingLevel: session.thinkingLevel } : {}),
								...(typeof op.customInstructions === "string" && op.customInstructions.trim() ? { customInstructions: op.customInstructions.trim() } : {}),
							});
							if (result.status === "compacted") {
								evictWarmInteractiveWorker(sessionId);
								await appendCompaction(sessionId, result.summary, result.droppedUserTurns);
								emitSessionEvent(sessionId, { type: "compaction_finished", summaryChars: result.summaryChars, droppedUserTurns: result.droppedUserTurns });
							}
							respond(socket, id, result);
						});
						break;
					}
					case "respond_conversation_ui": {
						const sessionId = typeof op.instanceId === "string" ? op.instanceId : "";
						const response = op.response && typeof op.response === "object" ? op.response as Record<string, unknown> : {};
						respond(socket, id, respondToPiUi(sessionId, response));
						break;
					}
					case "get_conversation_capabilities":
					case "reload_conversation_capabilities": {
						const scope = typeof op.instanceId === "string" && op.instanceId.trim() ? op.instanceId.trim() : undefined;
						const sessionCwd = scope ? (await readSessions()).find((s) => s.sessionId === scope)?.cwd : undefined;
						respond(socket, id, await getConversationCapabilities(scope, sessionCwd));
						break;
					}
					case "get_mcp_config":
						respond(socket, id, await readMcpConfigurationText());
						break;
					case "list_mcp_servers":
						respond(socket, id, await listMcpServerConfigs());
						break;
					case "authorize_mcp_server": {
						const serverName = typeof op.serverName === "string" ? op.serverName : "";
						const { servers } = await listMcpServerConfigs();
						const target = servers.find((server) => server.name === serverName);
						if (!target?.url) throw new Error(`MCP 服务 ${serverName} 不是远程服务，无法 OAuth 授权`);
						try {
							respond(socket, id, await beginMcpAuthorization(serverName, target.url));
						} catch (error) {
							const message = error instanceof Error ? error.message : String(error);
							// Say what to do instead of echoing the SDK's English rejection.
							if (/dynamic client registration/i.test(message)) {
								throw new Error(`${serverName} 的授权服务器不支持动态注册：GitHub 请用 PAT，Slack 请填已注册 App 的 Client ID/Secret（见上方「应用授权」卡片）`);
							}
							throw error;
						}
						break;
					}
					case "mcp_authorization_status": {
						const serverName = typeof op.serverName === "string" ? op.serverName : "";
						respond(socket, id, { authorizeUrl: (await pendingMcpAuthorizeUrl(serverName)) ?? null });
						break;
					}
					case "clear_mcp_authorization": {
						const serverName = typeof op.serverName === "string" ? op.serverName : "";
						await clearMcpOAuth(serverName);
						await disposeMcpPool();
						evictWarmInteractiveWorker();
						respond(socket, id, true);
						break;
					}
					case "connect_remote_app": {
						const appId = typeof op.appId === "string" ? op.appId : "";
						const mount = appRemoteMount(appId);
						if (!mount) throw new Error(`${appId} 没有可用的远程 MCP 入口`);
						await upsertMcpServer(mount, mount.name);
						await disposeMcpPool();
						evictWarmInteractiveWorker();
						respond(socket, id, await authorizeRemoteApp(appId));
						break;
					}
					case "list_pending_ui_requests": {
						// Same reasoning as approvals: `ask_user` and extension dialogs block a turn
						// until answered, so the UI must be able to recover them by polling.
						const scope = typeof op.instanceId === "string" && op.instanceId.trim() ? op.instanceId.trim() : undefined;
						respond(socket, id, { requests: listPendingPiUiRequests(scope) });
						break;
					}
					case "list_pending_approvals": {
						// Event delivery can be missed (renderer reload, daemon restart, dropped
						// socket). The UI polls this so a pending confirmation never blocks a turn
						// invisibly.
						const scope = typeof op.instanceId === "string" && op.instanceId.trim() ? op.instanceId.trim() : undefined;
						const approvals = collectPendingApprovalEvents(scope);
						respond(socket, id, {
							approvals,
							diagnostics: {
								sockets: subscriptions.size,
								globalSubscribers: [...subscriptions.values()].filter((ids) => ids.has("*")).length,
								watchingHomeDigest: homeDigestWatchCount,
							},
						});
						break;
					}
					case "home_digest": respond(socket, id, await getHomeDigest({ forceRefresh: op.forceRefresh === true })); break;
					case "home_digest_watch": watchHomeDigestGlobally(); respond(socket, id, true); break;
					case "home_digest_unwatch": unwatchHomeDigestGlobally(); respond(socket, id, true); break;
					case "list_app_catalog":
						respond(socket, id, { apps: await listAppCatalog(), redirectUri: appOAuthRedirectUri() });
						break;
					case "save_app_credentials": {
						const appId = typeof op.appId === "string" ? op.appId : "";
						respond(socket, id, { apps: await saveAppCredentials(appId, { clientId: op.clientId, clientSecret: op.clientSecret }) });
						break;
					}
					case "save_app_token": {
						const appId = typeof op.appId === "string" ? op.appId : "";
						respond(socket, id, { apps: await saveAppToken(appId, { token: op.token }) });
						break;
					}
					case "save_app_mailbox": {
						const appId = typeof op.appId === "string" ? op.appId : "";
						respond(socket, id, { apps: await saveMailboxAccount(appId, { account: op.account, authCode: op.authCode }) });
						break;
					}
					case "begin_app_authorization": {
						const appId = typeof op.appId === "string" ? op.appId : "";
						respond(socket, id, await beginAppAuthorization(appId));
						break;
					}
					case "app_authorization_status": {
						const appId = typeof op.appId === "string" ? op.appId : "";
						respond(socket, id, await appAuthorizationStatus(appId));
						break;
					}
					case "disconnect_app": {
						const appId = typeof op.appId === "string" ? op.appId : "";
						respond(socket, id, { apps: await disconnectApp(appId) });
						break;
					}
					case "save_mcp_config": {
						if (typeof op.content !== "string") throw new Error("MCP configuration content is required");
						const scope = typeof op.instanceId === "string" && op.instanceId.trim() ? op.instanceId.trim() : undefined;
						const sessionCwd = scope ? (await readSessions()).find((s) => s.sessionId === scope)?.cwd : undefined;
						await saveMcpConfigurationText(op.content);
						await disposeMcpPool();
						evictWarmInteractiveWorker();
						respond(socket, id, await getConversationCapabilities(scope, sessionCwd));
						break;
					}
					case "upsert_mcp_server": {
						const server = op.server && typeof op.server === "object" ? op.server as Record<string, unknown> : {};
						const previousName = typeof op.previousName === "string" ? op.previousName : undefined;
						const scope = typeof op.instanceId === "string" && op.instanceId.trim() ? op.instanceId.trim() : undefined;
						const sessionCwd = scope ? (await readSessions()).find((s) => s.sessionId === scope)?.cwd : undefined;
						await upsertMcpServer(server, previousName);
						await disposeMcpPool();
						evictWarmInteractiveWorker();
						respond(socket, id, await getConversationCapabilities(scope, sessionCwd));
						break;
					}
					case "delete_mcp_server": {
						const name = typeof op.serverName === "string" ? op.serverName : typeof op.targetName === "string" ? op.targetName : "";
						const scope = typeof op.instanceId === "string" && op.instanceId.trim() ? op.instanceId.trim() : undefined;
						const sessionCwd = scope ? (await readSessions()).find((s) => s.sessionId === scope)?.cwd : undefined;
						await deleteMcpServer(name);
						await disposeMcpPool();
						evictWarmInteractiveWorker();
						respond(socket, id, await getConversationCapabilities(scope, sessionCwd));
						break;
					}
					case "toggle_mcp_server": {
						const name = typeof op.serverName === "string" ? op.serverName : "";
						const enabled = op.enabled === true;
						const scope = typeof op.instanceId === "string" && op.instanceId.trim() ? op.instanceId.trim() : undefined;
						const sessionCwd = scope ? (await readSessions()).find((s) => s.sessionId === scope)?.cwd : undefined;
						await setMcpServerEnabled(name, enabled);
						await disposeMcpPool();
						evictWarmInteractiveWorker();
						respond(socket, id, await getConversationCapabilities(scope, sessionCwd));
						break;
					}
					case "test_mcp_server": {
						const name = typeof op.serverName === "string" ? op.serverName : "";
						const scope = typeof op.instanceId === "string" && op.instanceId.trim() ? op.instanceId.trim() : undefined;
						const sessionCwd = scope ? (await readSessions()).find((s) => s.sessionId === scope)?.cwd : undefined;
						const probeCwd = sessionCwd ?? await defaultChatWorkspacePath();
						respond(socket, id, await testMcpServerConnection({ name, cwd: probeCwd, scope }));
						break;
					}
					case "audit_mcp_connectors": {
						const scope = typeof op.instanceId === "string" && op.instanceId.trim() ? op.instanceId.trim() : undefined;
						const sessionCwd = scope ? (await readSessions()).find((s) => s.sessionId === scope)?.cwd : undefined;
						const auditCwd = sessionCwd ?? await defaultChatWorkspacePath();
						respond(socket, id, await auditMcpConnectors({
							cwd: auditCwd,
							scope,
							perServerTimeoutMs: typeof op.perServerTimeoutMs === "number" ? op.perServerTimeoutMs : undefined,
							probe: op.probe !== false,
						}));
						break;
					}
					case "mcp_pool_health": {
						respond(socket, id, getMcpPoolHealth());
						break;
					}
					case "install_conversation_package": {
						const scope = typeof op.instanceId === "string" && op.instanceId.trim() ? op.instanceId.trim() : undefined;
						const sessionCwd = scope ? (await readSessions()).find((s) => s.sessionId === scope)?.cwd : undefined;
						const caps = await installConversationPackage(typeof op.source === "string" ? op.source : "", scope, sessionCwd);
						evictWarmInteractiveWorker();
						respond(socket, id, caps);
						break;
					}
					case "remove_conversation_package": {
						const scope = typeof op.instanceId === "string" && op.instanceId.trim() ? op.instanceId.trim() : undefined;
						const sessionCwd = scope ? (await readSessions()).find((s) => s.sessionId === scope)?.cwd : undefined;
						const caps = await removeConversationPackage(typeof op.source === "string" ? op.source : "", scope, sessionCwd);
						evictWarmInteractiveWorker();
						respond(socket, id, caps);
						break;
					}
					case "set_package_enabled": {
						const scope = typeof op.instanceId === "string" && op.instanceId.trim() ? op.instanceId.trim() : undefined;
						const sessionCwd = scope ? (await readSessions()).find((s) => s.sessionId === scope)?.cwd : undefined;
						const caps = await setPackageEnabled(typeof op.source === "string" ? op.source : "", op.enabled === true, scope, sessionCwd);
						evictWarmInteractiveWorker();
						respond(socket, id, caps);
						break;
					}
					case "set_extension_enabled": {
						const scope = typeof op.instanceId === "string" && op.instanceId.trim() ? op.instanceId.trim() : undefined;
						const sessionCwd = scope ? (await readSessions()).find((s) => s.sessionId === scope)?.cwd : undefined;
						const target = typeof op.target === "string" ? op.target : typeof op.path === "string" ? op.path : "";
						const caps = await setExtensionEnabled(target, op.enabled === true, scope, sessionCwd);
						evictWarmInteractiveWorker();
						respond(socket, id, caps);
						break;
					}
					case "install_skill": {
						const skill = op.skill && typeof op.skill === "object" ? op.skill as Record<string, unknown> : op;
						const scope = typeof op.instanceId === "string" && op.instanceId.trim() ? op.instanceId.trim() : undefined;
						const sessionCwd = scope ? (await readSessions()).find((s) => s.sessionId === scope)?.cwd : undefined;
						const caps = await installSkill({
							id: typeof skill.id === "string" ? skill.id : "",
							name: typeof skill.name === "string" ? skill.name : undefined,
							description: typeof skill.description === "string" ? skill.description : undefined,
							content: typeof skill.content === "string" ? skill.content : undefined,
							scope,
							cwd: sessionCwd,
						});
						evictWarmInteractiveWorker();
						respond(socket, id, caps);
						break;
					}
					case "remove_skill": {
						const scope = typeof op.instanceId === "string" && op.instanceId.trim() ? op.instanceId.trim() : undefined;
						const sessionCwd = scope ? (await readSessions()).find((s) => s.sessionId === scope)?.cwd : undefined;
						const caps = await removeSkill(typeof op.id === "string" ? op.id : "", scope, sessionCwd);
						evictWarmInteractiveWorker();
						respond(socket, id, caps);
						break;
					}
					case "read_skill_content": {
						const scope = typeof op.instanceId === "string" && op.instanceId.trim() ? op.instanceId.trim() : undefined;
						const sessionCwd = scope ? (await readSessions()).find((s) => s.sessionId === scope)?.cwd : undefined;
						respond(socket, id, await readSkillContent({
							id: typeof op.id === "string" ? op.id : undefined,
							filePath: typeof op.filePath === "string" ? op.filePath : undefined,
							cwd: sessionCwd,
						}));
						break;
					}
					case "set_skill_enabled": {
						const scope = typeof op.instanceId === "string" && op.instanceId.trim() ? op.instanceId.trim() : undefined;
						const sessionCwd = scope ? (await readSessions()).find((s) => s.sessionId === scope)?.cwd : undefined;
						const skillName = typeof op.skillName === "string" ? op.skillName : typeof op.id === "string" ? op.id : "";
						const caps = await setSkillEnabled(skillName, op.enabled === true, scope, sessionCwd);
						evictWarmInteractiveWorker();
						respond(socket, id, caps);
						break;
					}
					case "import_skill_from_url": {
						const scope = typeof op.instanceId === "string" && op.instanceId.trim() ? op.instanceId.trim() : undefined;
						const sessionCwd = scope ? (await readSessions()).find((s) => s.sessionId === scope)?.cwd : undefined;
						const result = await importSkillFromSource({
							source: typeof op.source === "string" ? op.source : "",
							id: typeof op.id === "string" ? op.id : undefined,
							scope,
							cwd: sessionCwd,
						});
						evictWarmInteractiveWorker();
						respond(socket, id, result);
						break;
					}
					case "fetch_marketplace_repo":
						respond(socket, id, await fetchMarketplaceRepoCatalog(typeof op.url === "string" ? op.url : ""));
						break;
					case "marketplace_fetch":
						// Broker for network-denied Pi extensions: see fetchMarketplacePackageUrl.
						respond(socket, id, await fetchMarketplacePackageUrl(
							typeof op.url === "string" ? op.url : "",
							typeof op.accept === "string" ? op.accept : undefined,
						));
						break;
					case "get_marketplace_repos":
						respond(socket, id, await getCustomMarketplaceRepos());
						break;
					case "save_marketplace_repos":
						respond(socket, id, await saveCustomMarketplaceRepos(Array.isArray(op.repos) ? op.repos as CustomMarketplaceRepoRecord[] : []));
						break;
					case "get_model_providers": {
						respond(socket, id, await getProviderModelConfig());
						break;
					}
					case "save_model_provider": {
						const config = op.config && typeof op.config === "object" ? op.config as Record<string, unknown> : {};
						const saved = await saveModelProvider(typeof op.providerId === "string" ? op.providerId : "", config);
						invalidateAetherModelRuntimeCache();
						evictWarmInteractiveWorker();
						respond(socket, id, saved);
						break;
					}
					case "delete_model_provider": {
						const deleted = await deleteModelProvider(typeof op.providerId === "string" ? op.providerId : "");
						invalidateAetherModelRuntimeCache();
						evictWarmInteractiveWorker();
						respond(socket, id, deleted);
						break;
					}
					case "set_conversation_model": {
						const sessionId = typeof op.instanceId === "string" ? op.instanceId : "";
						const provider = typeof op.provider === "string" ? op.provider : "";
						const modelId = typeof op.modelId === "string" ? op.modelId : "";
						const active = activeTurns.get(sessionId)?.control;
						// Persist the journal and session snapshot before switching the live Pi worker.
						// If the worker rejects the change, restore the session snapshot so a later
						// turn cannot silently use a model different from the one shown in history.
						const previousSession = (await readSessions()).find((session) => session.sessionId === sessionId);
						if (!previousSession) throw new Error(`unknown session: ${sessionId}`);
						const previousConversation = await getConversation(sessionId);
						const previousModel = previousConversation.state && typeof previousConversation.state === "object"
							? (previousConversation.state as Record<string, unknown>).model as { provider?: unknown; id?: unknown } | null
							: null;
						const previousJournalModel = previousModel && typeof previousModel.provider === "string" && typeof previousModel.id === "string"
							? `${previousModel.provider}/${previousModel.id}` : previousSession.model;
						const result = await setConversationModel(sessionId, provider, modelId);
						await updateStoredModel(sessionId, `${provider}/${modelId}`);
						try {
							if (active) await active.setModel(provider, modelId);
						} catch (error) {
							if (previousJournalModel) await updateStoredModel(sessionId, previousJournalModel).catch(() => undefined);
							throw error;
						}
						respond(socket, id, result);
						break;
					}
					case "set_conversation_thinking_level": {
						const sessionId = typeof op.instanceId === "string" ? op.instanceId : "";
						const level = typeof op.level === "string" ? op.level : "medium";
						const active = activeTurns.get(sessionId)?.control;
						const result = await setConversationThinkingLevel(sessionId, level, active ? (nextLevel) => active.setThinkingLevel(nextLevel) : undefined);
						await updateStoredThinkingLevel(sessionId, level);
						respond(socket, id, result);
						break;
					}
					case "default_workspace":
						respond(socket, id, defaultWorkspacePath());
						break;
					case "default_chat_workspace":
						respond(socket, id, defaultChatWorkspacePath());
						break;
					case "list_intelligence_runs": {
						const cwd = resolve(typeof op.cwd === "string" && op.cwd.trim() ? op.cwd : defaultWorkspacePath());
						const runs: string[] = [];
						for (const [prefix, directory] of [["checkpoint", join(cwd, ".pi", "checkpoints")], ["task", join(cwd, ".pi", "tasks")], ["plan", join(cwd, ".aether", "plans")]] as const) {
							try {
								for (const entry of await readdir(directory, { withFileTypes: true })) {
									if (!entry.isFile()) continue;
								const extension = prefix === "plan" ? /\.(json|md)$/i : /\.json$/i;
								if (extension.test(entry.name)) runs.push(`${prefix}:${entry.name.replace(extension, "")}`);
								}
							} catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
						}
						respond(socket, id, runs.sort());
						break;
					}
					case "harness_experiments": {
						const directory = join(dataDir, "harness-lab", "experiments");
						let experiments: Record<string, unknown>[] = [];
						try {
							const names = await readdir(directory);
							experiments = await Promise.all(names.filter((name) => name.endsWith(".json")).map(async (name) => JSON.parse(await readFile(join(directory, name), "utf8")) as Record<string, unknown>));
						} catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
						const scope = typeof op.scope === "string" ? op.scope : undefined;
						if (scope) experiments = experiments.filter((experiment) => experiment.scope === scope);
						experiments.sort((a, b) => String(b.created_at ?? b.createdAt ?? "").localeCompare(String(a.created_at ?? a.createdAt ?? "")));
						respond(socket, id, { experiments });
						break;
					}
					case "harness_experiment": {
						const experimentId = typeof op.experimentId === "string" ? op.experimentId : "";
						if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(experimentId)) throw new Error("experiment id must be a UUID");
						const experiment = JSON.parse(await readFile(join(dataDir, "harness-lab", "experiments", `${experimentId}.json`), "utf8")) as Record<string, unknown>;
						if (experiment.id !== experimentId) throw new Error("experiment identity does not match its file name");
						respond(socket, id, experiment);
						break;
					}
					case "harness_evolve_readonly":
						respond(socket, id, await evolveHarness(op));
						break;
					case "harness_accept":
						respond(socket, id, await acceptHarnessSkill(op.experimentId));
						break;
					case "harness_benchmark_run":
						respond(socket, id, await runHarnessBenchmark(op));
						break;
					case "harness_official_tasks":
						respond(socket, id, await listOfficialHarnessTasks(op.config));
						break;
					case "harness_official_run":
						respond(socket, id, await runOfficialHarnessBenchmark(op));
						break;
					case "start_autopilot_task": {
						const task = await startAutoPilot(op);
						const subagentId = typeof op.subagentId === "string" && op.subagentId.trim() ? op.subagentId.trim() : task.taskId;
						createSubagent({ id: subagentId, parentId: typeof op.parentRequestId === "string" ? op.parentRequestId : null, kind: "write", title: task.prompt });
						updateSubagent(subagentId, { status: task.status === "failed" ? "failed" : "running" });
						respond(socket, id, task);
						break;
					}
					case "get_autopilot_status":
						respond(socket, id, await getAutoPilotStatus(op.taskId));
						break;
					case "merge_autopilot_task":
						respond(socket, id, await mergeAutoPilot(op.taskId));
						break;
					case "discard_autopilot_task":
						respond(socket, id, await discardAutoPilot(op.taskId));
						break;
					case "continue_autopilot_task":
						respond(socket, id, await continueAutoPilot(op.taskId, op.additionalIterations));
						break;
					case "read_intelligence_run": {
						const cwd = resolve(typeof op.cwd === "string" && op.cwd.trim() ? op.cwd : defaultWorkspacePath());
						const runId = typeof op.runId === "string" ? op.runId : "";
						const match = /^(checkpoint|task|plan):([A-Za-z0-9_-]+)$/.exec(runId);
						if (!match) { respond(socket, id, ""); break; }
						const [, type, name] = match;
						const directory = type === "plan" ? join(cwd, ".aether", "plans") : join(cwd, ".pi", type === "task" ? "tasks" : "checkpoints");
						const candidates = type === "plan" ? [join(directory, `${name}.json`), join(directory, `${name}.md`)] : [join(directory, `${name}.json`)];
						let content = "";
						for (const file of candidates) {
							try { const bytes = await readFile(file); if (bytes.byteLength > 2 * 1024 * 1024) throw new Error("Intelligence run file exceeds 2 MB"); content = bytes.toString("utf8"); break; }
							catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
						}
						respond(socket, id, content);
						break;
					}
					case "get_conversation_commands":
						{
							const sessionId = typeof op.instanceId === "string" ? op.instanceId : "";
							const session = sessionId ? (await readSessions()).find((item) => item.sessionId === sessionId) : undefined;
							respond(socket, id, await listPiCommands(session?.cwd ?? defaultWorkspacePath()));
						}
						break;
					case "get_workspace_summary":
						respond(socket, id, await getWorkspaceSummary(typeof op.cwd === "string" ? op.cwd : process.cwd()));
						break;
					case "code_index":
						respond(socket, id, await indexWorkspaceCode(typeof op.cwd === "string" ? op.cwd : defaultWorkspacePath(), typeof op.max_files === "number" ? op.max_files : 1500));
						break;
					case "code_search":
						respond(socket, id, await searchWorkspaceCode(typeof op.cwd === "string" ? op.cwd : defaultWorkspacePath(), typeof op.query === "string" ? op.query : "", typeof op.limit === "number" ? op.limit : 5));
						break;
					case "get_repo_map":
						respond(socket, id, await getRepositoryMap(typeof op.cwd === "string" ? op.cwd : defaultWorkspacePath(), typeof op.max_depth === "number" ? op.max_depth : 4, typeof op.max_chars === "number" ? op.max_chars : 5000));
						break;
					case "read_workspace_file":
						if (typeof op.path !== "string") throw new Error("read_workspace_file requires path");
						respond(socket, id, await readWorkspaceFile(typeof op.cwd === "string" ? op.cwd : process.cwd(), op.path));
						break;
					case "preview_detect":
						respond(socket, id, await detectProjectPreview(typeof op.cwd === "string" ? op.cwd : defaultWorkspacePath()));
						break;
					case "preview_status":
						respond(socket, id, getProjectPreviewStatus(typeof op.cwd === "string" ? op.cwd : defaultWorkspacePath()));
						break;
					case "preview_start":
						respond(socket, id, await startProjectPreview({
							cwd: typeof op.cwd === "string" ? op.cwd : defaultWorkspacePath(),
							mode: op.mode === "static" || op.mode === "command" ? op.mode : undefined,
							command: typeof op.command === "string" ? op.command : undefined,
							staticRoot: typeof op.staticRoot === "string" ? op.staticRoot : undefined,
							entryFile: typeof op.entryFile === "string" ? op.entryFile : undefined,
							port: typeof op.port === "number" ? op.port : undefined,
						}));
						break;
					case "preview_stop":
						respond(socket, id, await stopProjectPreview(typeof op.cwd === "string" ? op.cwd : defaultWorkspacePath()));
						break;
					case "preview_tunnel_start":
						respond(socket, id, await startPreviewTunnel({
							cwd: typeof op.cwd === "string" ? op.cwd : defaultWorkspacePath(),
							targetUrl: typeof op.targetUrl === "string" ? op.targetUrl : undefined,
						}));
						break;
					case "preview_tunnel_stop":
						respond(socket, id, await stopPreviewTunnel(typeof op.cwd === "string" ? op.cwd : defaultWorkspacePath()));
						break;
					case "git_status":
						respond(socket, id, getGitStatus(typeof op.cwd === "string" ? op.cwd : process.cwd()));
						break;
					case "git_diff":
					case "git_stage":
					case "git_unstage":
					case "git_discard":
					case "git_commit":
					case "git_branches":
					case "git_checkout":
					case "git_sync":
					case "git_init":
					case "git_resolve_conflict":
						respond(socket, id, gitOperation(name, op));
						break;
					case "apply_diff_hunks":
						respond(socket, id, await applyWorkspaceDiffHunks(typeof op.cwd === "string" ? op.cwd : defaultWorkspacePath(), typeof op.filename === "string" ? op.filename : "", op.hunks));
						break;
					case "search_code_symbols":
						respond(socket, id, await searchCodeSymbols(typeof op.cwd === "string" ? op.cwd : defaultWorkspacePath(), typeof op.query === "string" ? op.query : "", typeof op.kind === "string" ? op.kind : undefined, typeof op.limit === "number" ? op.limit : 50));
						break;
					case "get_symbol_references":
						respond(socket, id, await getSymbolReferences(typeof op.cwd === "string" ? op.cwd : defaultWorkspacePath(), typeof op.symbol === "string" ? op.symbol : ""));
						break;
					case "get_conversation_models":
					case "get_available_models":
					case "get_model_catalog": {
						const config = await loadAetherPiModelConfig();
						const models = config.providers.flatMap((provider) => provider.models.map((model) => ({
							provider: provider.providerId,
							id: model.id,
							name: model.name,
							api: model.api,
							input: model.input,
							cost: model.cost,
							reasoning: model.reasoning,
							supportsImages: model.input.includes("image"),
							thinkingLevels: model.reasoning ? ["off", "low", "medium", "high"] : ["off"],
							contextWindow: model.contextWindow,
							maxTokens: model.maxTokens,
							isDefault: config.defaultModel?.providerId === provider.providerId && config.defaultModel.modelId === model.id,
						})));
						respond(socket, id, models);
						break;
					}
					case "get_app_settings": {
						respond(socket, id, await getAppSettings());
						break;
					}
					case "update_app_settings": {
						const patch = Object.fromEntries(Object.entries(op).filter(([key]) => key !== "name"));
						const updated = await updateAppSettings(patch);
						evictWarmInteractiveWorker();
						respond(socket, id, updated);
						break;
					}
					case "get_user_profile": {
						respond(socket, id, await getUserProfile());
						break;
					}
					case "save_user_profile": {
						const patch = Object.fromEntries(Object.entries(op).filter(([key]) => key !== "name"));
						respond(socket, id, await saveUserProfile(patch));
						break;
					}
					case "list_action_cards":
						respond(socket, id, listActionCards(typeof op.status === "string" ? op.status : undefined, typeof op.limit === "number" ? op.limit : 50));
						break;
					case "get_vision_fallback":
						respond(socket, id, await getVisionFallback());
						break;
					case "configure_vision_fallback":
						respond(socket, id, await configureVisionFallback({
							enabled: typeof op.enabled === "boolean" ? op.enabled : undefined,
							model: typeof op.model === "string" ? op.model : undefined,
							apiKey: typeof op.apiKey === "string" ? op.apiKey : undefined,
						}));
						break;
					case "get_vision_fallback_models":
						respond(socket, id, [
							{ id: "glm-5.3-flash", name: "GLM-5.3 Flash", description: "内置自建多模态视觉模型" },
							{ id: "glm-4v-plus", name: "GLM-4V Plus", description: "智谱旗舰视觉模型" },
							{ id: "glm-4v", name: "GLM-4V", description: "智谱多模态视觉模型" },
						]);
						break;
					case "setup_status": {
						const agentDir = join(dataDir, "agent");
						const workspace = defaultWorkspacePath();
						respond(socket, id, { enabled: true, agentDir, workspace, repoRoot: workspace });
						break;
					}
					case "get_session_todo": {
						const sessionId = typeof op.instanceId === "string" ? op.instanceId : "";
						const session = (await readSessions()).find((item) => item.sessionId === sessionId);
						if (!session || !/^[A-Za-z0-9._-]{1,128}$/.test(sessionId)) { respond(socket, id, null); break; }
						try {
							respond(socket, id, JSON.parse(await readFile(join(session.cwd, ".pi", "tasks", `${sessionId}.json`), "utf8")));
						} catch (error) {
							if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
							respond(socket, id, null);
						}
						break;
					}
					case "get_conversation_stats": {
						const sessionId = typeof op.instanceId === "string" ? op.instanceId : "";
						const conversation = sessionId ? await getConversation(sessionId) : { messages: [] };
						const messages = Array.isArray(conversation.messages) ? conversation.messages as Array<Record<string, unknown>> : [];
						let userMessages = 0, assistantMessages = 0, toolCalls = 0, toolResults = 0;
						let input = 0, output = 0, cacheRead = 0, cacheWrite = 0, total = 0, cost = 0, contextTokens = 0;
						const cacheSamples: Array<{ hit: number; input: number }> = [];
						for (const message of messages) {
							if (message.role === "user") userMessages++;
							if (message.role === "toolResult" || message.role === "tool") toolResults++;
							if (message.role !== "assistant") continue;
							assistantMessages++;
							if (Array.isArray(message.content)) toolCalls += message.content.filter((part) => part && typeof part === "object" && (part as Record<string, unknown>).type === "toolCall").length;
							const usage = message.usage && typeof message.usage === "object" ? message.usage as Record<string, unknown> : {};
							const n = (key: string) => typeof usage[key] === "number" ? usage[key] as number : 0;
							input += n("input"); output += n("output"); cacheRead += n("cacheRead"); cacheWrite += n("cacheWrite"); total += n("totalTokens") || n("input") + n("output") + n("cacheRead") + n("cacheWrite");
							contextTokens = n("input") + n("cacheRead") || contextTokens;
							// Providers that never report cache fields stay out of the sample: unknown is not zero.
							if (typeof usage.cacheRead === "number" || typeof usage.cacheWrite === "number") cacheSamples.push({ hit: n("cacheRead"), input: n("input") + n("cacheRead") + n("cacheWrite") });
							const usageCost = usage.cost && typeof usage.cost === "object" ? (usage.cost as Record<string, unknown>).total : undefined;
							if (typeof usageCost === "number") cost += usageCost;
						}
						const session = (await readSessions()).find((item) => item.sessionId === sessionId);
						const modelConfig = await loadAetherPiModelConfig();
						const modelRef = session?.model ? parseModelReference(session.model, modelConfig.providers) : undefined;
						const modelInfo = modelRef && modelConfig.providers.find((provider) => provider.providerId === modelRef.providerId)?.models.find((item) => item.id === modelRef.modelId);
						const contextWindow = modelInfo?.contextWindow ?? 128_000;
						const cacheWindow = (count: number) => {
							const samples = cacheSamples.slice(-count);
							const hitTokens = samples.reduce((sum, sample) => sum + sample.hit, 0);
							const inputTokens = samples.reduce((sum, sample) => sum + sample.input, 0);
							return { hitTokens, inputTokens, ...(inputTokens > 0 ? { rate: hitTokens / inputTokens } : {}) };
						};
						const cacheHit = cacheWindow(cacheSamples.length);
						respond(socket, id, { sessionId, userMessages, assistantMessages, toolCalls, toolResults, totalMessages: messages.length, tokens: { input, output, cacheRead, cacheWrite, total }, cost, contextUsage: { tokens: contextTokens, contextWindow, percent: contextTokens / contextWindow * 100 }, cacheHitRate: { ...cacheHit, last10: cacheWindow(10), last50: cacheWindow(50), assistantMessagesWithoutCacheUsage: assistantMessages - cacheSamples.length } });
						break;
					}
					case "list_memory": {
						const cwd = typeof op.cwd === "string" ? op.cwd : ".";
						const scope = typeof op.scope === "string" ? op.scope : undefined;
						const entries = listMemoryEntries(cwd, scope ?? "project");
						respond(socket, id, { entries });
						break;
					}
					case "memory_meta": {
						const cwd = typeof op.cwd === "string" ? op.cwd : ".";
						const projectCount = listMemoryEntries(cwd, "project").length;
						const globalCount = listMemoryEntries(cwd, "global").length;
						const archiveCount = listArchivedMemory(cwd).length;
						const digestFiles = (await readdir(join(dataDir, "memories", "rollout_summaries"), { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
							if (error.code === "ENOENT") return [];
							throw error;
						})).filter((entry) => entry.isFile() && entry.name.endsWith(".md")).map((entry) => entry.name).sort().reverse();
						const semanticStatus = getSemanticMemoryStatus();
						respond(socket, id, {
							meta: { embeddingModel: semanticStatus.modelName, vectorCount: semanticStatus.vectorCount },
							projectCount,
							globalCount,
							archiveCount,
							digestCount: digestFiles.length,
							latestDigest: digestFiles[0] ?? null,
							hasVectors: semanticStatus.modelCached && semanticStatus.vectorCount > 0,
							hasLexicon: projectCount + globalCount > 0,
							features: {
								proactiveInject: true,
								softExtractEveryTurn: true,
								autoSessionDigest: true,
								promoteUserToGlobal: true,
								searchArchive: true,
							},
						});
						break;
					}
					case "get_snapshot": {
						const [allSessions, taskRows] = await Promise.all([readSessions(), Promise.resolve(listTasks())]);
						const sessions = allSessions.filter((session) => !isEphemeralSwarmSession(session));
						const tasks = taskRows.map((row) => row.task);
						const runs = taskRows.flatMap((row) => row.runs);
						respond(socket, id, {
							daemonRunning: true,
							health: {
								version: kernelRuntimeMeta.version,
								uptimeMs: Date.now() - startedAt,
								socketPath,
								sessionsIndexed: true,
								tasksActive: tasks.filter((task) => task.status === "active").length,
								tasksPaused: tasks.filter((task) => task.status === "paused").length,
								runsRunning: runs.filter((run) => run.status === "running").length,
								runsQueued: runs.filter((run) => run.status === "queued").length,
							},
							instances: sessions.map((session) => ({
								id: session.sessionId,
								status: session.running ? "online" : "stopped",
								mode: session.mode === "code" ? "code" : "work",
								cwd: session.cwd,
								label: session.name ?? null,
								sessionId: session.sessionId,
								sessionFile: join(dataDir, "sessions", `${session.sessionId}.jsonl`),
								createdAt: session.createdAt,
								lastSeenAt: session.updatedAt,
							})),
							tasks,
							runs,
						});
						break;
					}
					case "list_tasks":
						respond(socket, id, { tasks: listTasks() });
						break;
					case "list_personal_goals":
						respond(socket, id, { goals: listPersonalGoals(
							typeof op.status === "string" ? op.status : undefined,
							typeof op.limit === "number" ? op.limit : undefined,
						) });
						break;
					case "list_personal_memories": {
						const result = listPersonalMemories({
							category: typeof op.category === "string" ? op.category : undefined,
							minImportance: typeof op.minImportance === "number" ? op.minImportance : undefined,
							limit: typeof op.limit === "number" ? op.limit : undefined,
							offset: typeof op.offset === "number" ? op.offset : undefined,
						});
						respond(socket, id, result);
						break;
					}
					case "watch_conversation": {
						if (typeof op.instanceId !== "string") throw new Error("Missing instanceId");
						const before = activeTurns.get(op.instanceId);
						const pending = await before?.control?.getPendingFollowUps?.().catch(() => undefined);
						const turn = activeTurns.get(op.instanceId);
						respond(socket, id, { snapshot: {
							running: Boolean(turn) || activeDispatches.has(op.instanceId),
							tools: turn?.tools ? [...turn.tools.values()] : [],
							...(!turn ? { pendingFollowUps: 0 } : before === turn && pending !== undefined ? { pendingFollowUps: pending } : {}),
						} });
						break;
					}
					case "get_conversation": {
						if (typeof op.instanceId !== "string") throw new Error("Missing instanceId");
						const conversation = await getConversation(
							op.instanceId,
							typeof op.sinceEntryId === "string" ? op.sinceEntryId : undefined,
						);
						const dispatching = activeDispatches.has(op.instanceId);
						const running = activeTurns.has(op.instanceId) || dispatching;
						respond(socket, id, {
							...conversation,
							instance: { ...(conversation.instance as Record<string, unknown>), status: running ? "online" : "stopped" },
							state: {
								...(conversation.state as Record<string, unknown>),
								isStreaming: running,
								isDispatching: dispatching,
								isCompacting: compactingSessions.has(op.instanceId),
							},
						});
						break;
					}
					default:
					fail(socket, id, `unsupported app operation: ${name || "<missing>"}`);
				}
				break;
			}
			case "shutdown":
			socket.end(`${JSON.stringify({ type: "response", id, ok: true, data: { stopped: true } })}\n`);
			beginShutdown();
			break;
		}
	} catch (error) {
		fail(socket, id, error instanceof Error ? error.message : String(error));
	}
}

async function main(): Promise<void> {
	installProviderStreamTrace();
	await initializeNodeDatabase();
	// The synthesized-skill root is registered as an additional skill path for every
	// session, but it is only created lazily on first save — without it Pi's resource
	// loader emits "skill path does not exist" on every session load.
	await mkdir(join(dataDir, "memories", "skills"), { recursive: true, mode: 0o700 }).catch(() => {});
	try {
		const mcpImport = await importPiMcpConfiguration();
		if (mcpImport.imported.length > 0) console.log(`[mcp] adopted ${mcpImport.imported.length} server(s) from agent/mcp.json: ${mcpImport.imported.join(", ")}`);
		if (mcpImport.diagnostics.length > 0) console.warn(`[mcp] agent/mcp.json: ${mcpImport.diagnostics.join("; ")}`);
		// Warm the shared pool for deferred MCP servers so the next agent turn
		// reuses warm connections instead of paying cold stdio startup on the user's first token.
		prewarmMcpPool();
	} catch (error) {
		console.warn(`[mcp] could not adopt agent/mcp.json: ${error instanceof Error ? error.message : String(error)}`);
	}
	initializePersistedTokenBudget();
	const killSwitchRestored = initializePersistedGlobalKillSwitch();
	if (killSwitchRestored) console.warn("[safety] persisted global kill switch is enabled; execution remains stopped");
	const interruptedSubmissions = recoverInterruptedConversationSubmissions();
	if (interruptedSubmissions) console.log(`[conversation] recovered ${interruptedSubmissions} interrupted submission(s)`);
	const recoveredCommands = recoverPendingRuntimeCommands({ "world.record_observation": recordWorldObservation });
	if (recoveredCommands.recovered || recoveredCommands.failed) console.log(`[runtime-command] recovered ${recoveredCommands.recovered} pending command(s), ${recoveredCommands.failed} failed`);
	const recoveredMandates = recoverInterruptedMandates();
	const recoveredGatewayExecutions = recoverInterruptedGatewayExecutions();
	if (recoveredGatewayExecutions) console.log(`[gateway] recovered ${recoveredGatewayExecutions} interrupted execution(s)`);
	if (recoveredMandates) console.log(`[security] expired ${recoveredMandates} interrupted mandate(s)`);
	const prunedObservations = pruneExpiredWorldObservations();
	if (prunedObservations) console.log(`[world-model] pruned ${prunedObservations} expired observation(s)`);
	try {
		const prunedEphemeral = await pruneStaleEphemeralSessions();
		if (prunedEphemeral) console.log(`[sessions] pruned ${prunedEphemeral} stale ephemeral swarm session(s)`);
		const hydratedTitles = await backfillUnnamedSessionTitles(readSessionTitleSeed);
		if (hydratedTitles) console.log(`[sessions] backfilled titles/timestamps for ${hydratedTitles} session(s)`);
	} catch (error) {
		console.warn(`[sessions] startup hygiene skipped: ${error instanceof Error ? error.message : String(error)}`);
	}
	try {
		const prunedDb = pruneMaintenanceTables();
		if (prunedDb.totalDeleted > 0 || prunedDb.vacuumed) {
			console.log(`[db-retention] pruned ${prunedDb.totalDeleted} stale row(s) (audit=${prunedDb.securityAudit}, outbox=${prunedDb.deliveredOutbox}, traces=${prunedDb.conversationTraces}, auth=${prunedDb.actionAuthorizations}, vacuumed=${prunedDb.vacuumed})`);
		}
	} catch (error) {
		console.warn(`[db-retention] startup prune skipped: ${error instanceof Error ? error.message : String(error)}`);
	}
	void pruneStaleRunArtifacts()
		.then((res) => {
			if (res.removedEntries > 0) console.log(`[runs-retention] pruned ${res.removedEntries} stale run artifact(s), kept ${res.keptEntries}`);
		})
		.catch((error) => console.warn(`[runs-retention] startup prune skipped: ${error instanceof Error ? error.message : String(error)}`));
	void pruneStaleRolloutSummaries()
		.then((res) => {
			if (res.removed > 0) console.log(`[memory-retention] pruned ${res.removed} stale rollout summary file(s), kept ${res.kept}`);
		})
		.catch((error) => console.warn(`[memory-retention] startup rollout prune skipped: ${error instanceof Error ? error.message : String(error)}`));
	void pruneOrphanSwarmArtifacts()
		.then((res) => {
			if (res.removedSwarms > 0 || res.removedMemberMarkers > 0) {
				console.log(`[swarm-retention] pruned ${res.removedSwarms} orphan swarm dir(s) and ${res.removedMemberMarkers} stale member marker(s)`);
			}
		})
		.catch((error) => console.warn(`[swarm-retention] startup prune skipped: ${error instanceof Error ? error.message : String(error)}`));
	// Pre-warm lightweight interactive session metadata caches in the background so Turn 1 does not stall on disk I/O.
	void Promise.allSettled([getAppSettings(), loadAetherPiModelConfig(), getUserProfile()]);
	// Self-heal MEMORY.md if legacy <ambient_desktop_context> tags were previously persisted
	try {
		const currentHandbook = readMemoryHandbook();
		if (currentHandbook.includes("<ambient_desktop_context>") || currentHandbook.includes("Darling，")) {
			void triggerMemoryConsolidation(false)
				.then((res) => console.log(`[memory] self-healed MEMORY.md (${res.summaries} clean summaries)`))
				.catch(() => undefined);
		}
	} catch { /* ignore */ }
	// Run lightweight graph/memory maintenance on startup if last sleep consolidation was > 2h ago
	try {
		const graphSnap = getMemoryGraphSnapshot({ limitEntities: 1, limitEdges: 1, limitLog: 1 });
		const lastSleepMs = graphSnap.stats.lastSleepConsolidationAt ? Date.parse(graphSnap.stats.lastSleepConsolidationAt) : 0;
		if (!Number.isFinite(lastSleepMs) || Date.now() - lastSleepMs > 2 * 3600_000) {
			void runMemorySleepConsolidationAsync()
				.then((report) => {
					if (report.merged || report.decayed || report.pruned || report.graphCleaned) {
						console.log(`[mem-engine] startup maintenance: merged=${report.merged}, decayed=${report.decayed}, pruned=${report.pruned}, graphCleaned=${report.graphCleaned}`);
					}
				})
				.catch(() => undefined);
		}
	} catch { /* ignore */ }
	// Daemon self-protection: a long-lived kernel must not grow without bound.
	// Soft cap aborts in-flight turns/workers; a further 50% over cap exits through
	// the normal shutdown path so the supervisor starts a clean process.
	const rssCapMb = Number(process.env.AETHER_DAEMON_MAX_RSS_MB ?? 2_048);
	if (Number.isFinite(rssCapMb) && rssCapMb > 0) {
		const rssCapBytes = rssCapMb * 1024 * 1024;
		const cpuCapPercent = Number(process.env.AETHER_DAEMON_MAX_CPU_PERCENT ?? 95);
		let lastCpu = process.cpuUsage();
		let lastCpuAt = Date.now();
		let hotCpuIntervals = 0;
		const rssGuardTimer = setInterval(() => {
			const now = Date.now();
			const cpu = process.cpuUsage(lastCpu);
			const elapsedMs = Math.max(1, now - lastCpuAt);
			lastCpu = process.cpuUsage();
			lastCpuAt = now;
			const cpuPercent = ((cpu.user + cpu.system) / 1000 / elapsedMs) * 100;
			if (Number.isFinite(cpuCapPercent) && cpuCapPercent > 0 && cpuPercent >= cpuCapPercent) {
				hotCpuIntervals += 1;
			} else hotCpuIntervals = 0;
			if (hotCpuIntervals >= 3) {
				hotCpuIntervals = 0;
				const detail = `daemon CPU ${cpuPercent.toFixed(0)}% exceeds ${cpuCapPercent}% for 3 intervals`;
				logDaemonEvent("error", detail);
				emitGlobalEvent({ type: "desktop_notification", title: "内核 CPU 超限", body: `${detail}，正在中止活跃回合` });
				for (const turn of activeTurns.values()) { try { turn.controller.abort(new Error("Daemon CPU guard: CPU limit exceeded")); } catch { /* settled */ } }
				for (const dispatch of activeDispatches.values()) { try { dispatch.abort(new Error("Daemon CPU guard: CPU limit exceeded")); } catch { /* settled */ } }
			}
			const rss = process.memoryUsage().rss;
			if (rss <= rssCapBytes) return;
			const detail = `daemon RSS ${Math.round(rss / 1048576)}MB exceeds ${rssCapMb}MB`;
			logDaemonEvent("error", detail);
			emitGlobalEvent({ type: "desktop_notification", title: "内核内存超限", body: `${detail}，正在中止活跃回合` });
			for (const [sessionId, turn] of activeTurns) {
				try { turn.controller.abort(new Error("Daemon memory guard: RSS limit exceeded")); }
				catch { /* already settled */ }
				console.error(`[resource-guard] aborted turn ${sessionId}`);
			}
			for (const [dispatchId, dispatch] of activeDispatches) {
				try { dispatch.abort(new Error("Daemon memory guard: RSS limit exceeded")); }
				catch { /* already settled */ }
				console.error(`[resource-guard] aborted dispatch ${dispatchId}`);
			}
			if (rss > rssCapBytes * 1.5) {
				logDaemonEvent("error", `${detail}; exiting for a clean restart`);
				beginShutdown();
			}
		}, 30_000);
		rssGuardTimer.unref();
	}
	const worldRetentionTimer = setInterval(() => {
		try { const pruned = pruneExpiredWorldObservations(); if (pruned) console.log(`[world-model] pruned ${pruned} expired observation(s)`); }
		catch (error) { console.error(`[world-model] retention failed: ${error instanceof Error ? error.message : String(error)}`); }
		try {
			const prunedDb = pruneMaintenanceTables();
			if (prunedDb.totalDeleted > 0 || prunedDb.vacuumed) console.log(`[db-retention] pruned ${prunedDb.totalDeleted} stale row(s) (vacuumed=${prunedDb.vacuumed})`);
		} catch (error) {
			console.error(`[db-retention] retention failed: ${error instanceof Error ? error.message : String(error)}`);
		}
		void pruneStaleRunArtifacts().catch(() => undefined);
	}, 15 * 60 * 1000);
	worldRetentionTimer.unref();
	// Self-evolution scan (docs/self-evolution-adr.md): telemetry anomalies -> evolution_proposal cards.
	void runEvolutionScan()
		.then((raised) => { if (raised > 0) console.log(`[evolution] raised ${raised} improvement proposal(s) at startup`); })
		.catch((error) => console.error(`[evolution] startup scan failed: ${error instanceof Error ? error.message : String(error)}`));
	const evolutionScanTimer = setInterval(() => {
		void runEvolutionScan()
			.then((raised) => { if (raised > 0) console.log(`[evolution] raised ${raised} improvement proposal(s)`); })
			.catch((error) => console.error(`[evolution] scan failed: ${error instanceof Error ? error.message : String(error)}`));
		void runEvolutionRegressionScan()
			.then((raised) => { if (raised > 0) console.log(`[evolution] raised ${raised} regression alert(s)`); })
			.catch((error) => console.error(`[evolution] regression scan failed: ${error instanceof Error ? error.message : String(error)}`));
	}, 15 * 60 * 1000);
	evolutionScanTimer.unref();
	// Background local bge-small-zh-v1.5 vector index backfill on startup (non-blocking, local cache only)
	void backfillMemoryVectors({ allowDownload: false })
		.then((res) => {
			if (res.indexed > 0) console.log(`[semantic-memory] indexed ${res.indexed}/${res.total} memory vector(s) with bge-small-zh-v1.5`);
		})
		.catch((error) => console.warn(`[semantic-memory] startup backfill skipped: ${error instanceof Error ? error.message : String(error)}`));
	const memSleepTimer = setInterval(() => {
		if (activeTurns.size > 0 || activeDispatches.size > 0 || getPendingTurnsSinceSleep() < 2) return;
		void runMemorySleepConsolidationAsync()
			.then((report) => {
				resetPendingTurnsSinceSleep();
				if (report.merged || report.decayed || report.pruned || report.graphCleaned || report.vectorsIndexed) {
					console.log(`[mem-engine] idle sleep consolidation: merged=${report.merged}, decayed=${report.decayed}, pruned=${report.pruned}, graphCleaned=${report.graphCleaned}, vectorsIndexed=${report.vectorsIndexed ?? 0}`);
				}
			})
			.catch((error) => {
				console.error(`[mem-engine] idle sleep consolidation failed: ${error instanceof Error ? error.message : String(error)}`);
			});
	}, 30 * 60 * 1000);
	memSleepTimer.unref();
	if (resolve(socketPath) === resolve(productionSocketPath)) {
		throw new Error("the Node daemon's preview socket must be separate from the reserved production socket");
	}
	await mkdir(dirname(socketPath), { recursive: true });
	try { const recovered = recoverInterruptedTaskRuns(); if (recovered) console.log(`[task-scheduler] recovered ${recovered} interrupted run(s)`); }
	catch (error) { console.error(`[task-scheduler] run recovery failed: ${error instanceof Error ? error.message : String(error)}`); }
	// A run queued before the daemon died was claimed, not new, so the scheduler never started a
	// worker for it. Claim and dispatch those explicitly at startup.
	try {
		const queued = listQueuedTaskRuns();
		for (const { taskId, runId, trigger } of queued) {
			try {
				const task = getStoredTask(taskId);
				if (!task || task.status !== "active") continue;
				const { run, claimedFromQueue } = claimTaskRun(taskId, trigger);
				if (claimedFromQueue) void runTaskWorker(task, String(run.id ?? runId), new AbortController());
			} catch (error) { console.error(`[task-scheduler] could not resume queued run ${runId}: ${error instanceof Error ? error.message : String(error)}`); }
		}
		if (queued.length) console.log(`[task-scheduler] resumed ${queued.length} queued run(s)`);
	} catch (error) { console.error(`[task-scheduler] queue recovery failed: ${error instanceof Error ? error.message : String(error)}`); }
	try { const recovered = await recoverAutoPilotTasks(); if (recovered) console.log(`[autopilot] recovered ${recovered} interrupted task(s)`); }
	catch (error) { console.error(`[autopilot] recovery failed: ${error instanceof Error ? error.message : String(error)}`); }
	try { const recovered = await recoverQueuedAutoPilotTasks(); if (recovered) console.log(`[autopilot] requeued ${recovered} pre-execution task(s)`); }
	catch (error) { console.error(`[autopilot] queue recovery failed: ${error instanceof Error ? error.message : String(error)}`); }
	try { const recovered = recoverInterruptedSuperagentTickets(); if (recovered) console.log(`[superagent] recovered ${recovered} interrupted ticket(s)`); }
	catch (error) { console.error(`[superagent] recovery failed: ${error instanceof Error ? error.message : String(error)}`); }
	try { const recovered = await recoverQueuedSuperagentTickets(); if (recovered) console.log(`[superagent] requeued ${recovered} queued ticket(s)`); }
	catch (error) { console.error(`[superagent] queue recovery failed: ${error instanceof Error ? error.message : String(error)}`); }
	// Do not let event producers create fresh work until all persisted runtime state is reconciled.
	subscribeRuntimeEvent("*", (event) => { evaluateRuntimeTriggerEvent(event); });
	subscribeRuntimeEvent("runtime.trigger.fired", executeRuntimeTriggerAction);
	setAutoPilotTaskPublisher((task) => {
		const status = task.status === "ready_for_review" || task.status === "merged" ? "done" : task.status === "failed" || task.status === "discarded" ? "failed" : "running";
		updateSubagent(task.taskId, { status, ...(status !== "running" ? { finishedAt: Date.now() } : {}) });
		emitSessionEvent("*", { type: "autopilot_task_updated", task }, true);
	});
	setSubagentPublisher((task) => emitGlobalEvent({ type: "subagent_event", task }));
	startRuntimeEventDispatcher((event) => emitSessionEvent("*", event));
	subscribeRuntimeSignal("world.observation.changed", (signal) => {
		if (!["system-memory-sensor", "system-battery-sensor", "system-disk-sensor"].includes(signal.source)) return;
		emitSessionEvent("*", { topic: signal.name, payload: signal.payload }, true);
	});
	startWorldSensors((sessionId) => activeTurns.has(sessionId) || activeDispatches.has(sessionId));
	startJevDreamScheduler({
		isIdle: () => activeTurns.size === 0 && activeDispatches.size === 0,
		isBlocked: () => getSafetyStatus().globalKillSwitch === true,
	});
	startRuntimeTriggerEvaluator();
	startCloudSyncLoop();
	if (existsSync(socketPath)) {
		// A daemon that died without unlinking its socket leaves the app stuck on "Node daemon did
		// not become healthy" until someone deletes the file by hand. Probe it first: if nothing is
		// listening, the endpoint is stale and safe to replace; a live one is still refused.
		const live = await new Promise<boolean>((resolve) => {
			const probe = createConnection(socketPath);
			const settle = (value: boolean) => { probe.removeAllListeners(); probe.destroy(); resolve(value); };
			probe.setTimeout(500, () => settle(false));
			probe.once("connect", () => settle(true));
			probe.once("error", () => settle(false));
		});
		if (live) throw new Error(`socket path already exists and is answering; another daemon owns it: ${socketPath}`);
		try { await rm(socketPath, { force: true }); console.log(`[socket] removed stale endpoint ${socketPath}`); }
		catch (error) { throw new Error(`socket path already exists and could not be removed: ${socketPath}: ${error instanceof Error ? error.message : String(error)}`); }
	}
	server.listen(socketPath, () => {
		void chmod(socketPath, 0o600).then(() => {
			console.log(`Node daemon listening at ${socketPath}`);
			registerIdleSessionEventHandler((sessionId, event) => emitSessionEvent(sessionId, event));
			if (!killSwitchRestored) enablePiWorkerPool();
			void startLanServer({
				listSessions: readSessions,
				watch: async (sessionId, since) => {
					const [conversation, events, sessions] = await Promise.all([getConversation(sessionId), getSessionEvents(sessionId, 200), readSessions()]);
					const sessionEvents = typeof since === "number" ? events.filter((event) => typeof event.seq !== "number" || event.seq > since) : events;
					return { ...(conversation as Record<string, unknown>), running: sessions.find((session) => session.sessionId === sessionId)?.running === true, events: sessionEvents, cursor: events.reduce((max, event) => typeof event.seq === "number" ? Math.max(max, event.seq) : max, 0) };
				},
				prompt: startLanPrompt,
				abort: (sessionId) => { const turn = activeTurns.get(sessionId); if (!turn) return false; turn.controller.abort(new Error("Aborted by paired LAN device")); return true; },
				pendingApprovals: () => collectPendingApprovalEvents(),
				respondApproval: (sessionId, requestId, approved, remember) => respondToJevApproval(sessionId, requestId, approved, remember),
			}).catch((error) => console.error(`[lan] startup failed: ${error instanceof Error ? error.message : String(error)}`));
			void dispatchDueTasks();
			// Warm the Today intel cache in the background so the first page open does not
			// wait on ten lab feeds and GitHub.
			void getTechFeed().catch(() => undefined);
			// Seed the intel stream with a digest if it is still empty (fresh install).
			void (async () => {
				try {
					const stream = await readIntelStream(1);
					if (!stream.messages.length) await pushIntel({ kind: "digest" });
				} catch { /* best-effort */ }
			})();
			// If the user enabled the Tailscale remote node, bring it back up on boot.
			void (async () => {
				try {
					const bootSettings = await getAppSettings();
					if (bootSettings.tailscaleEnabled === true) {
						await tailscaleStart("aetheros", typeof bootSettings.lanPort === "number" ? bootSettings.lanPort : 8765);
					}
				} catch { /* tailscale start is best-effort; settings page shows errors */ }
			})();
			// Act like an assistant: put the curated brief into the sidebar conversation
			// instead of waiting for someone to open a feed page.
			setTimeout(() => { void runIntelPushCycle().then(notifyIntelPush).catch(() => undefined); }, 4_000).unref();
			intelPushTimer = setInterval(() => {
				void runIntelPushCycle().then(notifyIntelPush).catch(() => undefined);
			}, 10 * 60_000);
			taskSchedulerTimer = setInterval(() => void dispatchDueTasks(), 10_000);
		}).catch((error: unknown) => {
			console.error(`Could not secure daemon socket: ${String(error)}`);
			server.close(() => void removeSocketAndExit(1));
		});
	});
	server.on("error", (error) => {
		console.error(`Node daemon failed: ${error.message}`);
		process.exitCode = 1;
	});
}

async function removeSocketAndExit(code: number): Promise<void> {
	await drainPiWorkerPool();
	await disposeAllPreviews().catch(() => undefined);
	await disposeMcpPool().catch(() => undefined);
	await disposeSemanticEncoder().catch(() => undefined);
	await rm(socketPath, { force: true });
	// Work around upstream onnxruntime-node C++ static destructor mutex crash
	// (`__cxa_finalize_ranges -> std::terminate -> SIGABRT`) on macOS. Leaving through the default
	// SIGTERM disposition skips that destructor entirely.
	//
	// This used to require `code === 0`, which meant every *abnormal* exit — the case that most
	// needs a diagnosable cause — still produced a crash report and buried the real reason under a
	// SIGABRT stack. The destructor runs regardless of the exit code, so the workaround has to as
	// well. The supervisor restarts on the exit event and never inspects the code, so trading the
	// numeric code for a signal is safe; the original code is kept in the daemon log.
	if (process.platform === "darwin" && wasSemanticEncoderLoaded()) {
		logDaemonEvent("info", `exiting via SIGTERM to skip the onnxruntime static destructor (requested code ${code})`);
		process.removeAllListeners("SIGTERM");
		process.kill(process.pid, "SIGTERM");
		return;
	}
	process.exit(code);
}

let shuttingDown = false;
function beginShutdown(): void {
	if (shuttingDown) return;
	shuttingDown = true;
	logDaemonEvent("info", `shutdown requested pid=${process.pid} turns=${activeTurns.size} dispatches=${activeDispatches.size}`);
	if (taskSchedulerTimer) clearInterval(taskSchedulerTimer);
	if (intelPushTimer) clearInterval(intelPushTimer);
	for (const turn of activeTurns.values()) turn.controller.abort(new Error("Daemon shutting down"));
	for (const dispatch of activeDispatches.values()) dispatch.abort(new Error("Daemon shutting down"));
	server.close(() => void stopLanServer().finally(() => { closeConversationTraceDatabase(); removeSocketAndExit(0); }));
	for (const socket of subscriptions.keys()) socket.end();
}
/**
 * A daemon is a long-lived service: one bad callback must not take the kernel down with it.
 *
 * Until now only SIGINT/SIGTERM were handled, so a synchronous throw inside a stream callback
 * aborted the process (2026-12-05 21:52, SIGABRT, every in-flight turn lost and no message
 * anywhere because the desktop spawns us with inherited stdio). Absorb the first fault, fail the
 * affected turns with a real reason, and only give up when a second fault lands inside the same
 * minute — that is the point where the process state stops being trustworthy and the supervisor's
 * clean restart is the safer option.
 */
const FATAL_WINDOW_MS = 60_000;
let lastFatalAt = 0;
function handleFatal(kind: string, error: unknown): void {
	const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
	const reason = error instanceof Error ? error.message : String(error);
	logDaemonEvent("error", `${kind}: ${detail}`);
	console.error(`[fatal] ${kind}: ${detail}`);
	for (const [sessionId, turn] of activeTurns) {
		try { turn.controller.abort(new Error(`AetherOS 内核捕获到 ${kind}，这一轮无法继续：${reason}`)); }
		catch { /* the turn is already gone */ }
		console.error(`[fatal] aborted in-flight turn ${sessionId}`);
	}
	for (const [dispatchId, dispatch] of activeDispatches) {
		try { dispatch.abort(new Error(`AetherOS 内核捕获到 ${kind}，这一轮无法继续：${reason}`)); }
		catch { /* already settled */ }
		console.error(`[fatal] aborted in-flight dispatch ${dispatchId}`);
	}
	const repeated = Date.now() - lastFatalAt < FATAL_WINDOW_MS;
	lastFatalAt = Date.now();
	if (repeated) {
		logDaemonEvent("error", `${kind} repeated within ${FATAL_WINDOW_MS}ms; exiting for a clean restart`);
		setTimeout(() => {
			// Leave through the normal shutdown path: it removes the socket, drains the worker pool and
			// skips the onnxruntime static destructor. A bare `process.exit` would abort instead, so the
			// fault handler would produce the very crash report it exists to prevent.
			void removeSocketAndExit(1).catch(() => process.exit(1));
		}, 50).unref?.();
	}
}
process.on("uncaughtException", (error) => handleFatal("uncaughtException", error));
process.on("unhandledRejection", (reason) => {
	// A rejected promise is isolated from the rest of the loop: record it and keep serving.
	const detail = reason instanceof Error ? (reason.stack ?? reason.message) : String(reason);
	logDaemonEvent("warn", `unhandledRejection: ${detail}`);
	console.error(`[unhandledRejection] ${reason instanceof Error ? reason.message : String(reason)}`);
});
logDaemonEvent("info", `daemon starting pid=${process.pid} version=${kernelRuntimeMeta.version} source=${kernelRuntimeMeta.runtimeSource} socket=${socketPath} log=${daemonLogPath()}`);
// Test hook: an isolated daemon proves the handlers above keep it serving after a real fault.
const injectedFault = process.env.AETHER_DAEMON_FAULT_INJECT;
if (injectedFault === "uncaught" || injectedFault === "rejection") {
	setTimeout(() => {
		if (injectedFault === "uncaught") throw new Error("injected uncaught fault");
		void Promise.reject(new Error("injected rejection fault"));
	}, 800);
}
process.on("SIGINT", beginShutdown);
process.on("SIGTERM", beginShutdown);
// The desktop shell may close while a turn is running. A terminal-style SIGHUP
// must not take the resident daemon (and its workers) down with it.
process.on("SIGHUP", () => {
	logDaemonEvent("warn", "SIGHUP ignored; daemon keeps running");
	console.error("[daemon] SIGHUP ignored; daemon keeps running");
});

main().catch((error) => {
	// Startup failures (for example another daemon already owning the socket) are
	// reported cleanly; leave the live socket untouched and exit non-zero.
	const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
	const message = error instanceof Error ? error.message : String(error);
	logDaemonEvent("error", `daemon startup failed: ${detail}`);
	console.error(`[daemon] startup failed: ${message}`);
	process.exit(1);
});
