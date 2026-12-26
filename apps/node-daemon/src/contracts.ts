import { z } from "zod";

export const UuidSchema = z.uuid();
export const TimestampSchema = z.iso.datetime({ offset: true });
export const RevisionSchema = z.number().int().positive();
export const EpochSchema = z.number().int().positive();

const WorldTextSchema = (max: number) => z.string().refine((value) => value.trim().length > 0 && value.trim().length <= max, `Value must contain 1-${max} characters after trimming`);
const ConfidenceSchema = z.number().min(0).max(1);

export const WorldRelationInputSchema = z.object({
	predicate: WorldTextSchema(120),
	objectNamespace: WorldTextSchema(100),
	objectKey: WorldTextSchema(500),
	objectType: WorldTextSchema(100).optional(),
	confidence: ConfidenceSchema.optional(),
	assertion: z.enum(["asserted", "retracted"]).optional(),
}).strict();
export type WorldRelationInputContract = z.infer<typeof WorldRelationInputSchema>;

export const WorldObservationInputSchema = z.object({
	source: WorldTextSchema(100), sourceRef: WorldTextSchema(300), sourceNamespace: WorldTextSchema(100),
	sourceKey: WorldTextSchema(500), entityType: WorldTextSchema(100), displayName: WorldTextSchema(500).optional(),
	attributes: z.record(WorldTextSchema(100), z.json()).optional(),
	relations: z.array(WorldRelationInputSchema).max(100).optional(),
	confidence: ConfidenceSchema.optional(), authorizationScope: WorldTextSchema(1000),
	observedAt: TimestampSchema.optional(), expiresAt: TimestampSchema.optional(),
}).strict().refine((value) => !value.observedAt || !value.expiresAt || Date.parse(value.expiresAt) > Date.parse(value.observedAt), {
	message: "expiresAt must be later than observedAt", path: ["expiresAt"],
});
export type WorldObservationInputContract = z.infer<typeof WorldObservationInputSchema>;

export const WorldRetentionPolicyInputSchema = z.object({
	entityType: WorldTextSchema(100).transform((value) => value.trim()).refine((value) => value === "*" || !value.includes("*"), "Entity type selector must be exact or '*'"),
	authorizationScope: WorldTextSchema(1000).transform((value) => value.trim()).refine((value) => !value.includes("*") || value === "*" || /^[^*]+:\*$/.test(value), "Scope selector must be exact, '*' or end in ':*'"),
	retentionMs: z.number().int().min(0).max(10 * 365 * 24 * 60 * 60 * 1000),
}).strict();

export const WorldIdentityLinkInputSchema = z.object({
	sourceNamespace: WorldTextSchema(100), sourceKey: WorldTextSchema(500), entityId: WorldTextSchema(200),
	confidence: ConfidenceSchema.optional(), evidenceObservationId: WorldTextSchema(200).optional(),
}).strict();

export const TaskSchema = z.object({
	id: z.string().min(1), title: z.string().min(1), prompt: z.string(), cwd: z.string().nullable(),
	schedule: z.record(z.string(), z.unknown()), status: z.enum(["active", "paused", "completed"]),
	nextRunAt: TimestampSchema.nullable(), createdAt: TimestampSchema, updatedAt: TimestampSchema,
	model: z.string().nullable(), steps: z.unknown().nullable(), goalId: z.string().nullable().optional(), goalTitle: z.string().nullable().optional(), revision: RevisionSchema, epoch: EpochSchema,
}).strict();
export type TaskContract = z.infer<typeof TaskSchema>;

export const TaskInputSchema = z.object({
	title: z.string().optional(), prompt: z.string().optional(), cwd: z.string().optional(), model: z.string().optional(), goalId: z.string().nullable().optional(),
	schedule: z.unknown().optional(), steps: z.unknown().optional(),
});

export const RunStatusSchema = z.enum([
	"queued", "running", "waiting_for_approval", "succeeded", "failed", "cancelled", "interrupted",
]);
export type RunStatus = z.infer<typeof RunStatusSchema>;

export const RunSchema = z.object({
	id: z.string().min(1), taskId: z.string().min(1), status: RunStatusSchema,
	revision: RevisionSchema, epoch: EpochSchema,
	createdAt: TimestampSchema, startedAt: TimestampSchema.nullable().optional(),
	finishedAt: TimestampSchema.nullable().optional(), result: z.string().nullable().optional(),
	error: z.string().nullable().optional(), trigger: z.enum(["manual", "scheduled", "superagent"]).optional(),
	exitCode: z.number().int().nullable().optional(), pid: z.number().int().positive().optional(), attempt: z.number().int().positive().optional(),
	resumeFromRunId: z.string().nullable().optional(),
	totalTokensUsed: z.number().int().nonnegative().optional(), totalToolCallsUsed: z.number().int().nonnegative().optional(),
	maxTotalTokens: z.number().int().positive().optional(), maxToolCalls: z.number().int().positive().optional(),
	maxDurationMs: z.number().int().positive().optional(), limitReason: z.string().nullable().optional(), usageRecorded: z.boolean().optional(),
	maxMemoryMb: z.number().int().positive().optional(), peakRssBytes: z.number().int().nonnegative().optional(),
	maxCpuSeconds: z.number().int().positive().optional(), totalCpuMillisUsed: z.number().int().nonnegative().optional(),
}).strict();
export type RunContract = z.infer<typeof RunSchema>;

export const MandateIssueRequestSchema = z.object({
	sessionId: z.string().min(1).optional(), parentMandateId: UuidSchema.optional(), source: z.string().min(1), cwd: z.string().min(1),
	objective: z.string().min(1), codingMode: z.boolean(), permissionMode: z.enum(["bypass", "workspace"]).optional(),
	workerProfileId: z.enum(["coding", "review"]).optional(), workerProfileName: z.string().trim().min(1).max(80).optional(),
}).strict().refine((request) => request.workerProfileId !== undefined || request.workerProfileName === undefined, "Worker profile name requires a Worker Profile ID");
export const CapabilitySchema = z.enum(["workspace.read", "memory.read", "system.memory.read", "system.screen.capture", "system.ui.control", "web.read", "task.manage", "calendar.manage", "workspace.write", "shell.execute", "extension.invoke", "mcp.invoke"]);
export const McpGrantConstraintsSchema = z.object({
	approvalRequired: z.literal(true), serverDigests: z.array(z.string().regex(/^[a-f0-9]{64}$/)).min(1),
}).strict();
export const McpServerConfigSchema = z.object({
	name: z.string().trim().min(1).max(100),
	transport: z.enum(["stdio", "http", "streamable-http", "sse"]).optional(),
	command: z.string().trim().min(1).optional(), args: z.array(z.string()).default([]),
	env: z.record(z.string(), z.string()).default({}),
	url: z.string().url().refine((value) => /^https?:\/\//.test(value), "MCP URL must use HTTP or HTTPS").optional(),
	headers: z.record(z.string(), z.string()).default({}),
	enabled: z.boolean().default(true), disabled: z.boolean().default(false),
	exposure: z.enum(["direct", "deferred"]).optional(),
	timeoutMs: z.number().int().positive().default(30_000),
}).refine((value) => (value.transport ?? (value.command ? "stdio" : "http")) === "stdio" ? Boolean(value.command) : Boolean(value.url), "MCP transport requires its command or URL");
export type McpServerConfig = z.infer<typeof McpServerConfigSchema>;
export const SystemMemorySnapshotSchema = z.object({
	platform: z.string().min(1), observedAt: TimestampSchema,
	totalBytes: z.number().finite().positive(), freePercent: z.number().min(0).max(100),
	source: z.enum(["macos_memory_pressure", "os_memory"]),
}).strict();
export type SystemMemorySnapshot = z.infer<typeof SystemMemorySnapshotSchema>;
export const SecurityPrincipalSchema = z.object({
	id: z.string().min(1), kind: z.enum(["user", "agent", "system"]), ownerId: z.string().min(1).nullable(),
	createdAt: TimestampSchema, disabledAt: TimestampSchema.nullable(), displayName: z.string().min(1).nullable().optional(),
}).strict();
export type SecurityPrincipalContract = z.infer<typeof SecurityPrincipalSchema>;
export const ActionAuthorizationRequestSchema = z.object({
	mandateId: UuidSchema, capability: CapabilitySchema, action: z.string().min(1),
	resource: z.string().min(1), argumentsDigest: z.string().regex(/^[a-f0-9]{64}$/i),
	targetContentHash: z.string().regex(/^[a-f0-9]{64}$/i).nullable().optional(),
}).strict();

export const MandateSchema = z.object({
	id: UuidSchema, principalId: z.string().min(1), ownerId: z.string().min(1), sessionId: z.string().nullable().optional(), parentMandateId: UuidSchema.nullable().optional(), source: z.string().min(1),
	objectiveDigest: z.string().regex(/^[a-f0-9]{64}$/i), workspaceRoot: z.string().min(1),
	policyRevision: RevisionSchema, state: z.enum(["active", "completed", "failed", "cancelled", "expired"]),
	issuedAt: TimestampSchema, expiresAt: TimestampSchema, closedAt: TimestampSchema.nullable().optional(),
}).strict();
export type MandateContract = z.infer<typeof MandateSchema>;

export const CapabilityGrantSchema = z.object({
	id: UuidSchema, mandateId: UuidSchema, principalId: z.string().min(1), capability: CapabilitySchema, inheritedFromGrantId: UuidSchema.nullable().optional(),
	mandateSource: z.string().min(1), workspaceRoot: z.string().min(1),
	scopePath: z.string().min(1), constraints: z.record(z.string(), z.unknown()), issuerId: z.string().min(1),
	issuedAt: TimestampSchema, expiresAt: TimestampSchema, revokedAt: TimestampSchema.nullable().optional(), revokeReason: z.string().nullable().optional(),
}).strict();
export type CapabilityGrantContract = z.infer<typeof CapabilityGrantSchema>;

export const ActionAuthorizationStateSchema = z.enum(["pending", "authorized", "approved", "denied", "succeeded", "failed", "expired"]);
export const ActionAuthorizationSchema = z.object({
	id: UuidSchema, mandateId: UuidSchema, grantId: UuidSchema.nullable(), capability: CapabilitySchema,
	action: z.string().min(1), resource: z.string().min(1), argumentsDigest: z.string().regex(/^[a-f0-9]{64}$/i),
	// Approval evidence: the target's pre-write hash, the rollback mirror, and the
	// one-time consumption marker. Nullable because most actions carry none of them.
	targetContentHash: z.string().regex(/^[a-f0-9]{64}$/i).nullable().optional(),
	snapshotPath: z.string().nullable().optional(),
	consumedAt: TimestampSchema.nullable().optional(),
	state: ActionAuthorizationStateSchema,
	decisionReason: z.string(), policyRevision: RevisionSchema, requestedAt: TimestampSchema,
}).strict();
export type ActionAuthorizationContract = z.infer<typeof ActionAuthorizationSchema>;
export type ActionAuthorizationState = z.infer<typeof ActionAuthorizationSchema>["state"];

export const SecurityApprovalRequestSchema = z.object({
	id: z.string().min(1), authorizationId: UuidSchema, sessionId: z.string().min(1), toolName: z.string().min(1),
	riskScore: z.number().min(0).max(1), state: z.enum(["pending", "approved", "denied", "expired"]),
	requestedAt: TimestampSchema, expiresAt: TimestampSchema, decidedAt: TimestampSchema.nullable(),
}).strict();
export type SecurityApprovalRequestContract = z.infer<typeof SecurityApprovalRequestSchema>;

export const SecurityAuditRecordSchema = z.object({
	id: UuidSchema, actorId: z.string().min(1), eventType: z.string().min(1), resourceId: z.string().nullable(),
	details: z.record(z.string(), z.unknown()), createdAt: TimestampSchema,
}).strict();
export type SecurityAuditRecordContract = z.infer<typeof SecurityAuditRecordSchema>;

export const ActionAuthorizationRecordSchema = ActionAuthorizationSchema.extend({
	decidedAt: TimestampSchema.nullable(), completedAt: TimestampSchema.nullable(),
});
export const CapabilitySecurityRecordsSchema = z.object({
	principals: z.array(SecurityPrincipalSchema),
	mandates: z.array(MandateSchema),
	grants: z.array(CapabilityGrantSchema),
	actions: z.array(ActionAuthorizationRecordSchema),
	approvals: z.array(SecurityApprovalRequestSchema),
	audit: z.array(SecurityAuditRecordSchema),
}).strict();
export type CapabilitySecurityRecordsContract = z.infer<typeof CapabilitySecurityRecordsSchema>;
const ACTION_AUTHORIZATION_TRANSITIONS: Record<ActionAuthorizationState, readonly ActionAuthorizationState[]> = {
	pending: ["authorized", "approved", "denied", "failed", "expired"],
	authorized: ["approved", "denied", "succeeded", "failed", "expired"],
	approved: ["denied", "succeeded", "failed", "expired"],
	denied: [], succeeded: [], failed: [], expired: [],
};
export function assertActionAuthorizationTransition(from: ActionAuthorizationState, to: ActionAuthorizationState): void {
	if (!ACTION_AUTHORIZATION_TRANSITIONS[from].includes(to)) throw new Error(`Invalid action authorization state transition: ${from} -> ${to}`);
}

export const RuntimeEventSchema = z.object({
	id: UuidSchema, topic: z.string().min(1), aggregateId: z.string().min(1), dedupeKey: z.string().min(1),
	payload: z.unknown(), createdAt: TimestampSchema,
}).strict();
export type RuntimeEventContract = z.infer<typeof RuntimeEventSchema>;

const RUN_TRANSITIONS: Record<RunStatus, readonly RunStatus[]> = {
	queued: ["running", "cancelled", "interrupted"],
	running: ["waiting_for_approval", "succeeded", "failed", "cancelled", "interrupted"],
	waiting_for_approval: ["running", "failed", "cancelled", "interrupted"],
	interrupted: ["queued", "cancelled"],
	succeeded: [], failed: [], cancelled: [],
};

/** Keep terminal states immutable; restarting an interrupted run is an explicit transition. */
export function assertRunTransition(from: RunStatus, to: RunStatus): void {
	if (!RUN_TRANSITIONS[from].includes(to)) throw new Error(`Invalid run state transition: ${from} -> ${to}`);
}
