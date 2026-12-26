import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, copyFile, mkdir, realpath, stat } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { assertNodeWritesEnabled, dataDir, databasePath } from "./paths.js";
import { ActionAuthorizationRequestSchema, ActionAuthorizationStateSchema, assertActionAuthorizationTransition, CapabilitySecurityRecordsSchema, CapabilitySchema, MandateIssueRequestSchema, McpGrantConstraintsSchema, type CapabilitySecurityRecordsContract } from "./contracts.js";
import { evaluateCapabilityPolicy } from "./policy-engine.js";

const LOCAL_OWNER = "local-user";
const PI_WORKER = "pi-worker";
const MANDATE_TTL_MS = 60 * 60 * 1000;
const REMEMBERED_APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;
const READ_CAPABILITIES = ["workspace.read", "memory.read", "system.memory.read", "system.screen.capture", "system.ui.control", "web.read", "task.manage", "calendar.manage"];
const mandateRevocationHandlers = new Map<string, Set<() => void>>();

export type MandateOutcome = "completed" | "failed" | "cancelled";
export type AuthorizationState = "authorized" | "approved" | "denied" | "succeeded" | "failed" | "expired";

function openDatabase(): DatabaseSync {
	assertNodeWritesEnabled();
	const db = new DatabaseSync(databasePath);
	db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
	return db;
}

function digest(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

function containsPath(root: string, target: string): boolean {
	const path = relative(resolve(root), resolve(target));
	return !isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`);
}

function intersectDirectoryScopes(first: string, second: string): string | null {
	if (containsPath(first, second)) return resolve(second);
	if (containsPath(second, first)) return resolve(first);
	return null;
}

/** Pick the narrowest grant whose scope contains the resource; a mandate may hold one per extension root. */
function selectGrantForResource<T extends { scope_path: string }>(grants: T[], resource: string): T | undefined {
	let selected: T | undefined;
	for (const grant of grants) {
		if (!containsPath(grant.scope_path, resource)) continue;
		if (!selected || grant.scope_path.length > selected.scope_path.length) selected = grant;
	}
	return selected;
}

function audit(db: DatabaseSync, actorId: string, eventType: string, resourceId: string | null, details: Record<string, unknown>, now: string): void {
	db.prepare("INSERT INTO security_audit(id, actor_id, event_type, resource_id, details_json, created_at) VALUES (?, ?, ?, ?, ?, ?)")
		.run(randomUUID(), actorId, eventType, resourceId, JSON.stringify(details), now);
}

/** Bump a mandate's policy epoch and expire action decisions made against its prior grants. */
function advanceMandatePolicyRevision(db: DatabaseSync, mandateId: string, actorId: string, reason: string, now: string): number {
	const revision = db.prepare("UPDATE execution_mandates SET policy_revision=policy_revision+1 WHERE id=? RETURNING policy_revision AS revision")
		.get(mandateId) as { revision: number } | undefined;
	if (!revision) throw new Error(`Execution mandate not found: ${mandateId}`);
	db.prepare(`UPDATE action_authorizations SET state='expired',decision_reason=?,decided_at=?
		WHERE mandate_id=? AND state IN ('pending','authorized','approved')`).run(reason, now, mandateId);
	db.prepare(`UPDATE security_approval_requests SET state='expired',decided_at=? WHERE state='pending'
		AND action_authorization_id IN (SELECT id FROM action_authorizations WHERE mandate_id=? AND state='expired')`).run(now, mandateId);
	audit(db, actorId, "mandate.policy_changed", mandateId, { revision: revision.revision, reason }, now);
	return revision.revision;
}

/** Issue a run-scoped workspace grant when the user selected the coding execution profile. */
export async function beginExecutionMandate(input: {
	sessionId?: string;
	parentMandateId?: string;
	source: string;
	cwd: string;
	objective: string;
	codingMode: boolean;
	permissionMode?: "bypass" | "workspace";
	workerProfileId?: "coding" | "review";
	workerProfileName?: string;
}): Promise<string> {
	const request = MandateIssueRequestSchema.parse(input);
	const workspaceRoot = await realpath(resolve(request.cwd));
	if (!(await stat(workspaceRoot)).isDirectory()) throw new Error("Mandate workspace is not a directory");
	const principalId = request.workerProfileId ? `worker-profile:${request.workerProfileId}` : PI_WORKER;
	const principalName = request.workerProfileId ? request.workerProfileName ?? `${request.workerProfileId} Worker` : "Pi Worker";
	const id = randomUUID();
	const now = new Date();
	const issuedAt = now.toISOString();
	let expiresAt = new Date(now.getTime() + MANDATE_TTL_MS).toISOString();
	const db = openDatabase();
	try {
		db.exec("BEGIN IMMEDIATE");
		db.prepare("INSERT OR IGNORE INTO security_principals(id, kind, owner_id, created_at) VALUES (?, 'user', NULL, ?)").run(LOCAL_OWNER, issuedAt);
		db.prepare("INSERT INTO security_principals(id, kind, display_name, owner_id, created_at) VALUES (?, 'agent', ?, ?, ?) ON CONFLICT(id) DO UPDATE SET display_name=excluded.display_name")
			.run(principalId, principalName, LOCAL_OWNER, issuedAt);
		let parentGrants: Array<{ id: string; capability: string; scope_path: string; constraints_json: string; expires_at: string }> = [];
		if (request.parentMandateId) {
			const parent = db.prepare(`SELECT m.workspace_root AS workspaceRoot,m.expires_at AS expiresAt,m.state,p.disabled_at AS principalDisabled,owner.disabled_at AS ownerDisabled
				FROM execution_mandates m JOIN security_principals p ON p.id=m.principal_id
				JOIN security_principals owner ON owner.id=m.owner_id WHERE m.id=?`).get(request.parentMandateId) as {
				workspaceRoot: string; expiresAt: string; state: string; principalDisabled: string | null; ownerDisabled: string | null;
			} | undefined;
			if (!parent || parent.state !== "active" || parent.expiresAt <= issuedAt || parent.principalDisabled !== null || parent.ownerDisabled !== null) throw new Error("Cannot inherit capabilities from an inactive mandate");
			expiresAt = new Date(Math.min(Date.parse(expiresAt), Date.parse(parent.expiresAt))).toISOString();
			parentGrants = db.prepare(`SELECT id,capability,scope_path,constraints_json,expires_at FROM capability_grants
				WHERE mandate_id=? AND revoked_at IS NULL AND expires_at>?`).all(request.parentMandateId, issuedAt) as typeof parentGrants;
			const parentAllowsWorkspace = request.permissionMode === "bypass" && parentGrants.some((grant) =>
				grant.capability === "workspace.read" && JSON.parse(grant.constraints_json).permissionMode === "bypass" && containsPath(grant.scope_path, workspaceRoot));
			if (!containsPath(parent.workspaceRoot, workspaceRoot) && !parentAllowsWorkspace) throw new Error("Delegated workspace must remain inside the parent mandate workspace");
		}
		db.prepare(`INSERT INTO execution_mandates
			(id, principal_id, owner_id, session_id, parent_mandate_id, source, objective_digest, workspace_root, policy_revision, state, issued_at, expires_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 'active', ?, ?)`)
			.run(id, principalId, LOCAL_OWNER, request.sessionId ?? null, request.parentMandateId ?? null, request.source, digest(request.objective), workspaceRoot, issuedAt, expiresAt);
		const issuedCapabilities: string[] = [];
		if (request.parentMandateId) {
			for (const grant of parentGrants) {
				if (!request.codingMode && !READ_CAPABILITIES.includes(grant.capability)) continue;
				const bypass = request.permissionMode === "bypass" && JSON.parse(grant.constraints_json).permissionMode === "bypass";
				const inheritedScope = grant.capability === "extension.invoke" || bypass ? grant.scope_path : intersectDirectoryScopes(workspaceRoot, grant.scope_path);
				if (!inheritedScope) continue;
				if (grant.capability === "extension.invoke") {
					const constraints = JSON.parse(grant.constraints_json) as Record<string, unknown>;
					if (constraints.isolatedProcess !== true || constraints.approvalRequired !== true) continue;
				}
				if (grant.capability === "mcp.invoke" && !McpGrantConstraintsSchema.safeParse(JSON.parse(grant.constraints_json)).success) continue;
				const inheritedExpiry = new Date(Math.min(Date.parse(expiresAt), Date.parse(grant.expires_at))).toISOString();
				const inheritedGrantId = randomUUID();
				db.prepare(`INSERT INTO capability_grants(id,mandate_id,principal_id,capability,scope_path,constraints_json,issuer_id,issued_at,expires_at,inherited_from_grant_id)
					VALUES(?,?,?,?,?,?,?,?,?,?)`).run(inheritedGrantId, id, principalId, grant.capability, inheritedScope, grant.constraints_json, LOCAL_OWNER, issuedAt, inheritedExpiry, grant.id);
				audit(db, LOCAL_OWNER, "grant.inherited", inheritedGrantId, { mandateId: id, parentMandateId: request.parentMandateId, sourceGrantId: grant.id, capability: grant.capability, scopePath: inheritedScope, expiresAt: inheritedExpiry }, issuedAt);
				issuedCapabilities.push(grant.capability);
			}
		} else {
			const insertGrant = db.prepare(`INSERT INTO capability_grants
				(id, mandate_id, principal_id, capability, scope_path, constraints_json, issuer_id, issued_at, expires_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
			for (const capability of request.codingMode ? [...READ_CAPABILITIES, "workspace.write", "shell.execute"] : READ_CAPABILITIES) {
				const bypass = request.permissionMode === "bypass" && ["workspace.read", "workspace.write", "shell.execute"].includes(capability);
				insertGrant.run(randomUUID(), id, principalId, capability, bypass ? parse(workspaceRoot).root : workspaceRoot, JSON.stringify({ source: input.source, ...(bypass ? { permissionMode: "bypass" } : {}) }), LOCAL_OWNER, issuedAt, expiresAt);
				issuedCapabilities.push(capability);
			}
		}
		audit(db, LOCAL_OWNER, "mandate.issued", id, { principalId, parentMandateId: request.parentMandateId ?? null, source: request.source, workspaceRoot, capabilities: issuedCapabilities }, issuedAt);
		db.exec("COMMIT");
		return id;
	} catch (error) {
		try { db.exec("ROLLBACK"); } catch { /* transaction may already be closed */ }
		throw error;
	} finally { db.close(); }
}

/** Add one narrowly scoped capability to an already active run mandate. */
export async function grantMandateCapability(input: { mandateId: string; capability: string; scopePath: string; constraints?: Record<string, unknown> }): Promise<void> {
	const capability = CapabilitySchema.parse(input.capability);
	if (capability === "mcp.invoke") McpGrantConstraintsSchema.parse(input.constraints);
	const scopePath = await realpath(resolve(input.scopePath));
	const db = openDatabase();
	const now = new Date().toISOString();
	try {
		db.exec("BEGIN IMMEDIATE");
		const mandate = db.prepare(`SELECT principal_id, owner_id, workspace_root, state, expires_at,parent_mandate_id FROM execution_mandates WHERE id=?`).get(input.mandateId) as
			{ principal_id: string; owner_id: string; workspace_root: string; state: string; expires_at: string; parent_mandate_id: string | null } | undefined;
		if (!mandate || mandate.state !== "active" || mandate.expires_at <= now) throw new Error("Cannot grant a capability to an inactive mandate");
		if (capability === "extension.invoke") {
			if (input.constraints?.isolatedProcess !== true || input.constraints?.approvalRequired !== true) throw new Error("Extension capability requires process isolation and explicit approval");
		} else {
			const scopeRelative = relative(mandate.workspace_root, scopePath);
			if (isAbsolute(scopeRelative) || scopeRelative === ".." || scopeRelative.startsWith(`..${sep}`)) throw new Error("Capability grant scope must remain inside the mandate workspace");
		}
		// extension.invoke is granted once per installed extension root so a mandate can run
		// several extensions side by side; every other capability stays single-scope.
		const existing = capability === "extension.invoke"
			? db.prepare("SELECT scope_path FROM capability_grants WHERE mandate_id=? AND capability=? AND scope_path=? AND revoked_at IS NULL").get(input.mandateId, capability, scopePath) as { scope_path: string } | undefined
			: db.prepare("SELECT scope_path FROM capability_grants WHERE mandate_id=? AND capability=? AND revoked_at IS NULL").get(input.mandateId, capability) as { scope_path: string } | undefined;
		if (existing) {
			if (capability !== "extension.invoke" && existing.scope_path !== scopePath) throw new Error(`Mandate already has a different scope for ${input.capability}`);
			db.exec("COMMIT");
			return;
		}
		if (capability === "mcp.invoke" && mandate.parent_mandate_id) throw new Error("Delegated MCP capabilities must be inherited from the parent mandate");
		const id = randomUUID();
		db.prepare(`INSERT INTO capability_grants(id,mandate_id,principal_id,capability,scope_path,constraints_json,issuer_id,issued_at,expires_at)
			VALUES(?,?,?,?,?,?,?,?,?)`).run(id, input.mandateId, mandate.principal_id, capability, scopePath, JSON.stringify(input.constraints ?? {}), mandate.owner_id, now, mandate.expires_at);
		audit(db, mandate.owner_id, "grant.issued", id, { mandateId: input.mandateId, capability, scopePath }, now);
		advanceMandatePolicyRevision(db, input.mandateId, mandate.owner_id, `Capability grant added: ${capability}`, now);
		db.exec("COMMIT");
	} catch (error) {
		try { db.exec("ROLLBACK"); } catch { /* transaction may already be closed */ }
		throw error;
	} finally { db.close(); }
}

export function authorizeAction(input: {
	mandateId: string;
	capability: string;
	action: string;
	resource: string;
	argumentsDigest: string;
	targetContentHash?: string | null;
}): { authorizationId: string; allowed: boolean; reason: string } {
	input = ActionAuthorizationRequestSchema.parse(input);
	const db = openDatabase();
	const authorizationId = randomUUID();
	const now = new Date().toISOString();
	try {
		db.exec("BEGIN IMMEDIATE");
		const mandate = db.prepare(`SELECT m.principal_id, m.owner_id, m.workspace_root, m.policy_revision, m.state, m.expires_at,
			p.disabled_at AS principal_disabled_at, owner.id AS owner_principal_id, owner.disabled_at AS owner_disabled_at
			FROM execution_mandates m JOIN security_principals p ON p.id=m.principal_id
			LEFT JOIN security_principals owner ON owner.id=m.owner_id WHERE m.id = ?`).get(input.mandateId) as undefined | {
			principal_id: string; owner_id: string; workspace_root: string; policy_revision: number; state: string; expires_at: string;
			principal_disabled_at: string | null; owner_principal_id: string | null; owner_disabled_at: string | null;
		};
		if (!mandate) throw new Error("Execution mandate does not exist");
		const resource = resolve(input.resource);
		const scopeRelative = relative(mandate.workspace_root, resource);
		const insideMandate = input.capability === "extension.invoke" || (!isAbsolute(scopeRelative) && scopeRelative !== ".." && !scopeRelative.startsWith(`..${sep}`));
		const grant = selectGrantForResource(
			db.prepare(`SELECT id, scope_path,constraints_json FROM capability_grants
				WHERE mandate_id = ? AND principal_id = ? AND capability = ? AND revoked_at IS NULL AND expires_at > ?`)
				.all(input.mandateId, mandate.principal_id, input.capability, now) as Array<{ id: string; scope_path: string; constraints_json: string }>,
			resource,
		);
		const decision = evaluateCapabilityPolicy({
			mandate: { state: mandate.state, expiresAt: mandate.expires_at, workspaceRoot: mandate.workspace_root },
			grant: grant ? { scopePath: grant.scope_path, constraints: JSON.parse(grant.constraints_json) as Record<string, unknown> } : undefined,
			capability: input.capability,
			action: input.action,
			resource,
			principalActive: mandate.principal_disabled_at === null,
			ownerActive: mandate.owner_principal_id !== null && mandate.owner_disabled_at === null,
			now,
		});
		db.prepare(`INSERT INTO action_authorizations
			(id, mandate_id, grant_id, capability, action, resource, arguments_digest, target_content_hash, state, decision_reason, policy_revision, requested_at, decided_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
			.run(authorizationId, input.mandateId, grant?.id ?? null, input.capability, input.action, resource, input.argumentsDigest, input.targetContentHash ?? null, decision.allowed ? "pending" : "denied", decision.reason, mandate.policy_revision, now, decision.allowed ? null : now);
		if (!decision.allowed) audit(db, mandate.owner_id, "action.denied", authorizationId, { capability: input.capability, action: input.action, resource, reason: decision.reason }, now);
		db.exec("COMMIT");
		return { authorizationId, ...decision };
	} catch (error) {
		try { db.exec("ROLLBACK"); } catch { /* transaction may already be closed */ }
		throw error;
	} finally { db.close(); }
}

export function updateActionAuthorization(id: string, state: AuthorizationState, reason: string): void {
	const db = openDatabase();
	const now = new Date().toISOString();
	try {
		db.exec("BEGIN IMMEDIATE");
		const current = db.prepare("SELECT state FROM action_authorizations WHERE id=?").get(id) as { state: string } | undefined;
		if (!current) throw new Error(`Action authorization not found: ${id}`);
		if (current.state === "expired" && (state === "failed" || state === "denied")) { db.exec("COMMIT"); return; }
		if (current.state === state) {
			if (state === "authorized" || state === "approved") {
				const stillExecutable = db.prepare(`SELECT 1 FROM action_authorizations a
					JOIN execution_mandates m ON m.id=a.mandate_id
					JOIN capability_grants g ON g.id=a.grant_id AND g.mandate_id=m.id AND g.principal_id=m.principal_id
					JOIN security_principals p ON p.id=m.principal_id
					JOIN security_principals owner ON owner.id=m.owner_id
					WHERE a.id=? AND a.policy_revision=m.policy_revision AND m.state='active' AND m.expires_at>? AND g.revoked_at IS NULL AND g.expires_at>?
					AND p.disabled_at IS NULL AND owner.disabled_at IS NULL`).get(id, now, now);
				if (!stillExecutable) throw new Error("Action authorization expired or revoked before execution");
			}
			db.exec("COMMIT");
			return;
		}
		if (state === "authorized" || state === "approved") {
			const executable = db.prepare(`SELECT 1 FROM action_authorizations a
				JOIN execution_mandates m ON m.id=a.mandate_id
				JOIN capability_grants g ON g.id=a.grant_id AND g.mandate_id=m.id AND g.principal_id=m.principal_id
				JOIN security_principals p ON p.id=m.principal_id
				JOIN security_principals owner ON owner.id=m.owner_id
				WHERE a.id=? AND a.policy_revision=m.policy_revision AND m.state='active' AND m.expires_at>? AND g.revoked_at IS NULL AND g.expires_at>?
				AND p.disabled_at IS NULL AND owner.disabled_at IS NULL`).get(id, now, now);
			if (!executable) throw new Error("Action authorization expired or revoked before execution");
		}
		const from = ActionAuthorizationStateSchema.parse(current.state);
		assertActionAuthorizationTransition(from, state);
		const completed = state === "succeeded" || state === "failed" ? now : null;
		const result = db.prepare(`UPDATE action_authorizations SET state = ?, decision_reason = ?, decided_at = ?, completed_at = ?
			WHERE id = ? AND state = ?`).run(state, reason, now, completed, id, from);
		if (Number(result.changes) !== 1) throw new Error(`Action authorization compare-and-swap failed: ${id}`);
		db.prepare(`INSERT INTO security_audit(id, actor_id, event_type, resource_id, details_json, created_at)
			SELECT ?, owner_id, ?, ?, ?, ? FROM execution_mandates WHERE id = (SELECT mandate_id FROM action_authorizations WHERE id = ?)`)
			.run(randomUUID(), `action.${state}`, id, JSON.stringify({ reason }), now, id);
		db.exec("COMMIT");
	} catch (error) {
		try { db.exec("ROLLBACK"); } catch { /* transaction may already be closed */ }
		throw error;
	} finally { db.close(); }
}

/** Atomically claim an executable authorization so a replay cannot run the same side effect twice. */
export function claimActionAuthorizationExecutable(id: string): void {
	const db = openDatabase();
	const now = new Date().toISOString();
	try {
		db.exec("BEGIN IMMEDIATE");
		const executable = db.prepare(`SELECT 1 FROM action_authorizations a
			JOIN execution_mandates m ON m.id=a.mandate_id
			JOIN capability_grants g ON g.id=a.grant_id AND g.mandate_id=m.id AND g.principal_id=m.principal_id
			JOIN security_principals p ON p.id=m.principal_id
			JOIN security_principals owner ON owner.id=m.owner_id
			WHERE a.id=? AND a.policy_revision=m.policy_revision AND a.state IN ('authorized','approved') AND m.state='active' AND m.expires_at>?
			AND (a.capability!='mcp.invoke' OR a.state='approved')
			AND g.revoked_at IS NULL AND g.expires_at>? AND p.disabled_at IS NULL AND owner.disabled_at IS NULL`).get(id, now, now);
		if (!executable) throw new Error("Action authorization expired or revoked before execution");
		const claimed = db.prepare("UPDATE action_authorizations SET consumed_at=? WHERE id=? AND consumed_at IS NULL").run(now, id);
		if (Number(claimed.changes) !== 1) throw new Error("Action authorization was already consumed");
		db.exec("COMMIT");
	} catch (error) {
		try { db.exec("ROLLBACK"); } catch { /* transaction may already be closed */ }
		throw error;
	} finally { db.close(); }
}

/** Recheck the durable authorization immediately before a capability causes a side effect. */
export function assertActionAuthorizationExecutable(id: string): void {
	const db = openDatabase();
	const now = new Date().toISOString();
	try {
		const executable = db.prepare(`SELECT 1 FROM action_authorizations a
			JOIN execution_mandates m ON m.id=a.mandate_id
			JOIN capability_grants g ON g.id=a.grant_id AND g.mandate_id=m.id AND g.principal_id=m.principal_id
			JOIN security_principals p ON p.id=m.principal_id
			JOIN security_principals owner ON owner.id=m.owner_id
			WHERE a.id=? AND a.policy_revision=m.policy_revision AND a.state IN ('authorized','approved') AND m.state='active' AND m.expires_at>?
			AND (a.capability!='mcp.invoke' OR a.state='approved')
			AND g.revoked_at IS NULL AND g.expires_at>? AND p.disabled_at IS NULL AND owner.disabled_at IS NULL`).get(id, now, now);
		if (!executable) throw new Error("Action authorization expired or revoked before execution");
	} finally { db.close(); }
}

/** Why the mandate died, read by workers so the termination message is honest
 * instead of always reading like a security revocation. */
const mandateRevocationReasons = new Map<string, string>();

export function setMandateRevocationReason(mandateId: string, reason: string): void {
	mandateRevocationReasons.set(mandateId, reason);
}

export function takeMandateRevocationReason(mandateId: string): string | undefined {
	const reason = mandateRevocationReasons.get(mandateId);
	mandateRevocationReasons.delete(mandateId);
	return reason;
}

export function registerMandateRevocationHandler(mandateId: string, handler: () => void): () => void {
	const handlers = mandateRevocationHandlers.get(mandateId) ?? new Set<() => void>();
	handlers.add(handler);
	mandateRevocationHandlers.set(mandateId, handlers);
	return () => {
		handlers.delete(handler);
		if (handlers.size === 0) mandateRevocationHandlers.delete(mandateId);
	};
}

export function closeExecutionMandate(id: string, outcome: MandateOutcome): void {
	const db = openDatabase();
	const now = new Date().toISOString();
	let mandateIds: string[] = [];
	try {
		db.exec("BEGIN IMMEDIATE");
		mandateIds = (db.prepare(`WITH RECURSIVE descendants(id) AS (
			SELECT id FROM execution_mandates WHERE id=?
			UNION ALL SELECT child.id FROM execution_mandates child JOIN descendants parent ON child.parent_mandate_id=parent.id
		) SELECT id FROM descendants`).all(id) as Array<{ id: string }>).map((row) => row.id);
		const placeholders = mandateIds.map(() => "?").join(",");
		const result = mandateIds.length ? db.prepare(`UPDATE execution_mandates SET state=?,closed_at=? WHERE id IN (${placeholders}) AND state='active'`).run(outcome, now, ...mandateIds) : { changes: 0 };
		if (Number(result.changes) > 0) {
			db.prepare(`UPDATE capability_grants SET revoked_at=?,revoke_reason=? WHERE mandate_id IN (${placeholders}) AND revoked_at IS NULL`).run(now, `Mandate ${outcome}`, ...mandateIds);
			db.prepare(`UPDATE action_authorizations SET state='expired',decision_reason='Mandate closed before action completed',decided_at=?
				WHERE mandate_id IN (${placeholders}) AND state IN ('pending','authorized','approved')`).run(now, ...mandateIds);
			db.prepare(`UPDATE security_approval_requests SET state='expired',decided_at=? WHERE state='pending'
				AND action_authorization_id IN (SELECT id FROM action_authorizations WHERE mandate_id IN (${placeholders}))`).run(now, ...mandateIds);
			const owner = db.prepare("SELECT owner_id FROM execution_mandates WHERE id = ?").get(id) as { owner_id: string };
			audit(db, owner.owner_id, "mandate.closed", id, { outcome, descendantCount: Math.max(0, mandateIds.length - 1) }, now);
		} else mandateIds = [];
		db.exec("COMMIT");
	} catch (error) {
		try { db.exec("ROLLBACK"); } catch { /* transaction may already be closed */ }
		throw error;
	} finally { db.close(); }
	// Any settled outcome means the turn is over; closing the mandate afterwards is
	// cleanup, not a new failure. The real outcome was already reported.
	setMandateRevocationReason(id, "turn settled");
	for (const mandateId of mandateIds) for (const handler of mandateRevocationHandlers.get(mandateId) ?? []) {
		try { handler(); } catch { /* durable closure remains authoritative */ }
	}
}

export function recoverInterruptedMandates(): number {
	const db = openDatabase();
	const now = new Date().toISOString();
	try {
		db.exec("BEGIN IMMEDIATE");
		// A pending human decision is a legal task state: its mandate stays active so the
		// approval can still be granted (and the turn resumed) after a daemon restart.
		const result = db.prepare(`UPDATE execution_mandates SET state = 'expired', closed_at = ? WHERE state = 'active' AND id NOT IN (
			SELECT a.mandate_id FROM action_authorizations a
			JOIN security_approval_requests r ON r.action_authorization_id = a.id
			WHERE r.state = 'pending' AND r.expires_at > ?)`).run(now, now);
		db.prepare(`UPDATE capability_grants SET revoked_at = ?, revoke_reason = 'Daemon restarted'
			WHERE revoked_at IS NULL AND mandate_id IN (SELECT id FROM execution_mandates WHERE state = 'expired')`).run(now);
		db.prepare(`UPDATE action_authorizations SET state = 'expired', decision_reason = 'Daemon restarted before action completed', decided_at = ?
			WHERE state IN ('pending','authorized','approved') AND mandate_id IN (SELECT id FROM execution_mandates WHERE state = 'expired')`).run(now);
		db.prepare(`UPDATE security_approval_requests SET state = 'expired', decided_at = ? WHERE state = 'pending'
			AND action_authorization_id IN (SELECT id FROM action_authorizations WHERE state = 'expired')`).run(now);
		const count = Number(result.changes);
		if (count > 0) audit(db, LOCAL_OWNER, "mandate.recovered", null, { count }, now);
		db.exec("COMMIT");
		return count;
	} catch (error) {
		try { db.exec("ROLLBACK"); } catch { /* transaction may already be closed */ }
		throw error;
	} finally { db.close(); }
}

export function createSecurityApprovalRequest(input: { id: string; authorizationId: string; sessionId: string; toolName: string; prompt: string; riskScore: number; expiresAt: string; argumentsJson?: string; reasonsJson?: string; resumePayloadJson?: string }): void {
	if (!Number.isFinite(input.riskScore) || input.riskScore < 0 || input.riskScore > 1) throw new Error("Approval risk score must be between 0 and 1");
	const db = openDatabase();
	const now = new Date().toISOString();
	try {
		db.exec("BEGIN IMMEDIATE");
		const executable = db.prepare(`SELECT 1 FROM action_authorizations a
			JOIN execution_mandates m ON m.id=a.mandate_id
			JOIN capability_grants g ON g.id=a.grant_id AND g.mandate_id=m.id AND g.principal_id=m.principal_id
			JOIN security_principals p ON p.id=m.principal_id
			JOIN security_principals owner ON owner.id=m.owner_id
			WHERE a.id=? AND a.policy_revision=m.policy_revision AND a.state IN ('pending','authorized') AND m.state='active' AND m.expires_at>?
			AND g.revoked_at IS NULL AND g.expires_at>? AND p.disabled_at IS NULL AND owner.disabled_at IS NULL`).get(input.authorizationId, now, now);
		if (!executable) throw new Error("Cannot request approval for an inactive or unauthorized action");
		db.prepare(`INSERT INTO security_approval_requests(id, action_authorization_id, session_id, tool_name, prompt_digest, risk_score, state, requested_at, expires_at, prompt, arguments_json, reasons_json, resume_payload_json)
			VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)`)
			.run(input.id, input.authorizationId, input.sessionId, input.toolName, digest(input.prompt), input.riskScore, now, input.expiresAt,
				input.prompt, input.argumentsJson ?? null, input.reasonsJson ?? null, input.resumePayloadJson ?? null);
		db.prepare("INSERT INTO security_audit(id, actor_id, event_type, resource_id, details_json, created_at) VALUES (?, ?, 'approval.requested', ?, ?, ?)")
			.run(randomUUID(), LOCAL_OWNER, input.id, JSON.stringify({ authorizationId: input.authorizationId, toolName: input.toolName, riskScore: input.riskScore }), now);
		db.exec("COMMIT");
	} catch (error) {
		try { db.exec("ROLLBACK"); } catch { /* transaction may already be closed */ }
		throw error;
	} finally { db.close(); }
}

export function finishSecurityApprovalRequest(id: string, state: "approved" | "denied" | "expired", remember = false): boolean {
	const db = openDatabase();
	const now = new Date().toISOString();
	try {
		db.exec("BEGIN IMMEDIATE");
		const request = db.prepare(`SELECT r.action_authorization_id AS authorizationId, r.state AS approvalState, r.expires_at AS approvalExpiresAt, r.tool_name AS toolName,
			a.state AS actionState, a.mandate_id AS mandateId, a.grant_id AS grantId
			FROM security_approval_requests r JOIN action_authorizations a ON a.id=r.action_authorization_id WHERE r.id=?`).get(id) as {
			authorizationId: string; approvalState: string; approvalExpiresAt: string; toolName: string; actionState: string; mandateId: string; grantId: string | null;
		} | undefined;
		if (!request || request.approvalState !== "pending") { db.exec("COMMIT"); return false; }
		let decision = state;
		let eligible = false;
		if (state === "approved" && request.approvalExpiresAt > now && ["pending", "authorized"].includes(request.actionState)) {
			eligible = Boolean(db.prepare(`SELECT 1 FROM execution_mandates m
				JOIN action_authorizations a ON a.id=? AND a.mandate_id=m.id
				JOIN capability_grants g ON g.mandate_id=m.id AND g.id=? AND g.principal_id=m.principal_id
				JOIN security_principals p ON p.id=m.principal_id
				JOIN security_principals owner ON owner.id=m.owner_id
				WHERE m.id=? AND a.policy_revision=m.policy_revision AND m.state='active' AND m.expires_at>? AND g.revoked_at IS NULL AND g.expires_at>?
				AND p.disabled_at IS NULL AND owner.disabled_at IS NULL`).get(request.authorizationId, request.grantId, request.mandateId, now, now));
		}
		if (state === "approved" && !eligible) decision = "expired";
		if (state !== "expired" && request.approvalExpiresAt <= now) decision = "expired";
		const result = db.prepare("UPDATE security_approval_requests SET state=?,decided_at=? WHERE id=? AND state='pending'").run(decision, now, id);
		if (Number(result.changes) === 1) {
			if (decision === "approved" || decision === "denied") {
				const actionState = decision === "approved" ? "approved" : "denied";
				const actionResult = decision === "approved"
					? db.prepare(`UPDATE action_authorizations SET state='approved',decision_reason='User approved the authorized action',decided_at=?
						WHERE id=? AND state IN ('pending','authorized') AND EXISTS(
							SELECT 1 FROM execution_mandates m JOIN capability_grants g ON g.id=action_authorizations.grant_id
							AND g.mandate_id=m.id AND g.principal_id=m.principal_id
							JOIN security_principals p ON p.id=m.principal_id JOIN security_principals owner ON owner.id=m.owner_id
						WHERE m.id=action_authorizations.mandate_id AND action_authorizations.policy_revision=m.policy_revision AND m.state='active' AND m.expires_at>?
							AND g.revoked_at IS NULL AND g.expires_at>? AND p.disabled_at IS NULL AND owner.disabled_at IS NULL)`)
						.run(now, request.authorizationId, now, now)
					: db.prepare("UPDATE action_authorizations SET state='denied',decision_reason='User denied the action',decided_at=? WHERE id=? AND state IN ('pending','authorized')").run(now, request.authorizationId);
				if (Number(actionResult.changes) === 1) {
					if (decision === "approved" && remember) {
						const remembered = db.prepare(`SELECT a.capability AS capability, a.action AS action, a.resource AS resource, a.arguments_digest AS digest,
							m.owner_id AS ownerId, m.workspace_root AS workspaceRoot
							FROM action_authorizations a JOIN execution_mandates m ON m.id=a.mandate_id
							JOIN security_approval_requests r ON r.action_authorization_id=a.id WHERE r.id=?`).get(id) as {
							capability: string; action: string; resource: string; digest: string; ownerId: string; workspaceRoot: string;
						} | undefined;
						if (remembered) {
							const resourceScope = remembered.capability === "shell.execute"
								? remembered.digest
								: remembered.capability === "workspace.write" || remembered.capability === "workspace.read"
									? dirname(remembered.resource)
									: remembered.resource;
							const rememberExpiresAt = new Date(Date.parse(now) + REMEMBERED_APPROVAL_TTL_MS).toISOString();
							db.prepare(`INSERT INTO remembered_tool_approvals(id,owner_id,workspace_root,capability,action,resource_scope,tool_name,created_at,expires_at)
								VALUES (?,?,?,?,?,?,?,?,?)
								ON CONFLICT(owner_id,workspace_root,capability,action,resource_scope) DO UPDATE SET tool_name=excluded.tool_name,created_at=excluded.created_at,expires_at=excluded.expires_at`)
								.run(randomUUID(), remembered.ownerId, remembered.workspaceRoot, remembered.capability, remembered.action, resourceScope, request.toolName ?? "tool", now, rememberExpiresAt);
							audit(db, LOCAL_OWNER, "approval.remembered", request.authorizationId, { requestId: id, resourceScope }, now);
						}
					}
					db.prepare("INSERT INTO security_audit(id, actor_id, event_type, resource_id, details_json, created_at) VALUES (?, ?, ?, ?, ?, ?)")
						.run(randomUUID(), LOCAL_OWNER, `action.${actionState}`, request.authorizationId, JSON.stringify({ reason: decision === "approved" ? "User approved the authorized action" : "User denied the action" }), now);
				} else if (decision === "approved") {
					decision = "expired";
					db.prepare("UPDATE security_approval_requests SET state='expired' WHERE id=? AND state='approved'").run(id);
				}
		} else if (["pending", "authorized"].includes(request.actionState)) {
			db.prepare("UPDATE action_authorizations SET state='expired',decision_reason='Approval expired or authorization was revoked',decided_at=? WHERE id=? AND state IN ('pending','authorized')").run(now, request.authorizationId);
			}
			db.prepare("INSERT INTO security_audit(id, actor_id, event_type, resource_id, details_json, created_at) VALUES (?, ?, ?, ?, '{}', ?)")
				.run(randomUUID(), LOCAL_OWNER, `approval.${decision}`, id, now);
		}
		db.exec("COMMIT");
		return Number(result.changes) > 0 && decision === state;
	} catch (error) {
		try { db.exec("ROLLBACK"); } catch { /* transaction may already be closed */ }
		throw error;
	} finally { db.close(); }
}

export function hasRememberedToolApproval(authorizationId: string): boolean {
	const db = openDatabase();
	const now = new Date().toISOString();
	try {
		const action = db.prepare(`SELECT a.capability AS capability, a.action AS action, a.resource AS resource, a.arguments_digest AS digest,
			m.owner_id AS ownerId, m.workspace_root AS workspaceRoot
			FROM action_authorizations a JOIN execution_mandates m ON m.id=a.mandate_id WHERE a.id=?`).get(authorizationId) as {
			capability: string; action: string; resource: string; digest: string; ownerId: string; workspaceRoot: string;
		} | undefined;
		if (!action) return false;
		const resourceScope = action.capability === "shell.execute"
			? action.digest
			: action.capability === "workspace.write" || action.capability === "workspace.read"
				? dirname(action.resource)
				: action.resource;
		return Boolean(db.prepare(`SELECT 1 FROM remembered_tool_approvals
			WHERE owner_id=? AND workspace_root=? AND capability=? AND action=? AND resource_scope=?
			AND (expires_at IS NULL OR expires_at > ?)`)
			.get(action.ownerId, action.workspaceRoot, action.capability, action.action, resourceScope, now));
	} finally { db.close(); }
}

export function clearRememberedToolApprovals(): number {
	const db = openDatabase();
	try { return Number(db.prepare("DELETE FROM remembered_tool_approvals WHERE owner_id=?").run(LOCAL_OWNER).changes); }
	finally { db.close(); }
}

export function listCapabilitySecurityRecords(limit = 100): CapabilitySecurityRecordsContract {
	const db = openDatabase();
	const boundedLimit = Math.max(1, Math.min(500, Math.trunc(limit)));
	try {
		const principals = db.prepare(`SELECT id,kind,owner_id AS ownerId,created_at AS createdAt,disabled_at AS disabledAt,display_name AS displayName
			FROM security_principals ORDER BY kind,id`).all() as Record<string, unknown>[];
		const mandates = db.prepare(`SELECT id, principal_id AS principalId, owner_id AS ownerId, session_id AS sessionId,parent_mandate_id AS parentMandateId,
				source, objective_digest AS objectiveDigest, workspace_root AS workspaceRoot, policy_revision AS policyRevision, state,
				issued_at AS issuedAt, expires_at AS expiresAt, closed_at AS closedAt
				FROM execution_mandates ORDER BY issued_at DESC LIMIT ?`).all(boundedLimit) as Record<string, unknown>[];
		const grants = (db.prepare(`SELECT g.id, g.principal_id AS principalId, g.mandate_id AS mandateId, g.inherited_from_grant_id AS inheritedFromGrantId, g.capability,
				m.source AS mandateSource, m.workspace_root AS workspaceRoot, g.scope_path AS scopePath,
				g.constraints_json AS constraints, g.issuer_id AS issuerId, g.issued_at AS issuedAt, g.expires_at AS expiresAt,
				g.revoked_at AS revokedAt, g.revoke_reason AS revokeReason
				FROM capability_grants g JOIN execution_mandates m ON m.id=g.mandate_id ORDER BY g.issued_at DESC LIMIT ?`).all(boundedLimit) as Record<string, unknown>[]).map((grant) => ({ ...grant, constraints: JSON.parse(String(grant.constraints)) as unknown }));
		const actions = db.prepare(`SELECT id, mandate_id AS mandateId, grant_id AS grantId, capability, action, resource,
				arguments_digest AS argumentsDigest, target_content_hash AS targetContentHash, snapshot_path AS snapshotPath,
				consumed_at AS consumedAt, state, decision_reason AS decisionReason, policy_revision AS policyRevision,
				requested_at AS requestedAt, decided_at AS decidedAt, completed_at AS completedAt
				FROM action_authorizations ORDER BY requested_at DESC LIMIT ?`).all(boundedLimit) as Record<string, unknown>[];
		const approvals = db.prepare(`SELECT id, action_authorization_id AS authorizationId, session_id AS sessionId,
				tool_name AS toolName, CASE WHEN risk_score>1 AND risk_score<=100 THEN risk_score/100.0 ELSE risk_score END AS riskScore, state, requested_at AS requestedAt,
				expires_at AS expiresAt, decided_at AS decidedAt
				FROM security_approval_requests ORDER BY requested_at DESC LIMIT ?`).all(boundedLimit) as Record<string, unknown>[];
		const auditRows = db.prepare(`SELECT id, actor_id AS actorId, event_type AS eventType, resource_id AS resourceId,
				details_json AS details, created_at AS createdAt
				FROM security_audit ORDER BY created_at DESC LIMIT ?`).all(boundedLimit) as Record<string, unknown>[];
		const audit = auditRows.map((row) => ({ ...row, details: JSON.parse(String(row.details)) as unknown }));
		return CapabilitySecurityRecordsSchema.parse({ principals, mandates, grants, actions, approvals, audit });
	} finally { db.close(); }
}

export function revokeCapabilityGrant(grantId: string, reason = "Revoked by local user"): boolean {
	const db = openDatabase();
	const now = new Date().toISOString();
	let mandateIds: string[] = [];
	try {
		db.exec("BEGIN IMMEDIATE");
		const grantTree = db.prepare(`WITH RECURSIVE descendants(id,mandate_id) AS (
			SELECT id,mandate_id FROM capability_grants WHERE id=? AND revoked_at IS NULL
			UNION ALL SELECT child.id,child.mandate_id FROM capability_grants child JOIN descendants parent ON child.inherited_from_grant_id=parent.id WHERE child.revoked_at IS NULL
		) SELECT id,mandate_id AS mandateId FROM descendants`).all(grantId) as Array<{ id: string; mandateId: string }>;
		const grantIds = grantTree.map((row) => row.id);
		mandateIds = [...new Set(grantTree.map((row) => row.mandateId))];
		const placeholders = grantIds.map(() => "?").join(",");
		const result = grantIds.length ? db.prepare(`UPDATE capability_grants SET revoked_at=?,revoke_reason=? WHERE id IN (${placeholders}) AND revoked_at IS NULL`).run(now, reason.slice(0, 500), ...grantIds) : { changes: 0 };
		if (Number(result.changes) > 0) {
			for (const mandateId of mandateIds) advanceMandatePolicyRevision(db, mandateId, LOCAL_OWNER, `Capability grant revoked: ${reason.slice(0, 500)}`, now);
			db.prepare(`UPDATE action_authorizations SET state='expired',decision_reason=?,decided_at=?
				WHERE grant_id IN (${placeholders}) AND state IN ('pending','authorized','approved')`).run(reason.slice(0, 500), now, ...grantIds);
			db.prepare(`UPDATE security_approval_requests SET state='expired',decided_at=? WHERE state='pending'
				AND action_authorization_id IN (SELECT id FROM action_authorizations WHERE grant_id IN (${placeholders}) AND state='expired')`).run(now, ...grantIds);
			audit(db, LOCAL_OWNER, "grant.revoked", grantId, { reason: reason.slice(0, 500) }, now);
		}
		db.exec("COMMIT");
		const revoked = Number(result.changes) > 0;
		if (!revoked) mandateIds = [];
		for (const mandateId of mandateIds) for (const handler of mandateRevocationHandlers.get(mandateId) ?? []) {
			try { handler(); } catch { /* durable revocation remains authoritative */ }
		}
		return revoked;
	} catch (error) {
		try { db.exec("ROLLBACK"); } catch { /* transaction may already be closed */ }
		throw error;
	} finally { db.close(); }
}

export function digestActionArguments(value: string | Uint8Array): string {
	return createHash("sha256").update(value).digest("hex");
}

/** Hash a file's current contents; null means it does not exist. */
/** Expire an authorization whose recorded target digest no longer matches what is about to run. */
export function assertTargetHashFresh(authorizationId: string, currentHash: string, message: string): void {
	const db = openDatabase();
	const now = new Date().toISOString();
	try {
		const row = db.prepare("SELECT target_content_hash AS hash FROM action_authorizations WHERE id=?").get(authorizationId) as { hash: string | null } | undefined;
		if (!row) throw new Error(`Action authorization not found: ${authorizationId}`);
		if ((row.hash ?? "") === currentHash) return;
		db.exec("BEGIN IMMEDIATE");
		db.prepare(`UPDATE action_authorizations SET state=CASE WHEN state IN ('pending','authorized','approved') THEN 'expired' ELSE state END,
			decision_reason=?, decided_at=? WHERE id=?`).run(message, now, authorizationId);
		audit(db, LOCAL_OWNER, "approval.content_stale", authorizationId, { expectedHash: row.hash, actualHash: currentHash }, now);
		db.exec("COMMIT");
	} catch (error) {
		try { db.exec("ROLLBACK"); } catch { /* transaction may already be closed */ }
		throw error;
	} finally { db.close(); }
	throw new Error(message);
}

export async function readTargetContentHash(absolutePath: string): Promise<string | null> {
	// A directory is not a missing file: reject it here with a readable message
	// instead of surfacing a bare EISDIR from the hash stream.
	try {
		if ((await stat(absolutePath)).isDirectory()) throw new Error(`Target is a directory, not a file: ${absolutePath}`);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
	return await new Promise((resolvePromise, rejectPromise) => {
		const hash = createHash("sha256");
		const stream = createReadStream(absolutePath);
		stream.on("data", (chunk) => hash.update(chunk));
		stream.on("error", (error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") resolvePromise(null);
			else rejectPromise(error);
		});
		stream.on("end", () => resolvePromise(hash.digest("hex")));
	});
}

/**
 * Reject a mutation when the target file changed between approval request and
 * execution. Marks the authorization expired and audits approval.content_stale.
 */
export async function assertTargetContentFresh(authorizationId: string, absolutePath: string): Promise<void> {
	const db = openDatabase();
	let expected: string | null;
	try {
		const row = db.prepare("SELECT target_content_hash AS hash FROM action_authorizations WHERE id=?").get(authorizationId) as { hash: string | null } | undefined;
		if (!row) throw new Error(`Action authorization not found: ${authorizationId}`);
		expected = row.hash ?? null;
	} finally { db.close(); }
	const current = await readTargetContentHash(absolutePath);
	if ((expected === null && current === null) || (expected !== null && current === expected)) return;
	const message = expected === null
		? "Approval target was created after the approval request; refusing to overwrite"
		: "Approval target changed during the approval wait; re-approval required";
	const now = new Date().toISOString();
	const staleDb = openDatabase();
	try {
		staleDb.exec("BEGIN IMMEDIATE");
		staleDb.prepare(`UPDATE action_authorizations SET state=CASE WHEN state IN ('pending','authorized','approved') THEN 'expired' ELSE state END,
			decision_reason=?, decided_at=? WHERE id=?`).run(message, now, authorizationId);
		audit(staleDb, LOCAL_OWNER, "approval.content_stale", authorizationId, { path: absolutePath, expectedHash: expected, actualHash: current }, now);
		staleDb.exec("COMMIT");
	} catch (error) {
		try { staleDb.exec("ROLLBACK"); } catch { /* transaction may already be closed */ }
		throw error;
	} finally { staleDb.close(); }
	throw new Error(message);
}

/** Snapshot the pre-write file so an approved mutation can be rolled back; returns the stored path. */
export async function writeFileSnapshot(authorizationId: string, absolutePath: string): Promise<string> {
	const directory = join(dataDir, "file-snapshots", authorizationId);
	await mkdir(directory, { recursive: true, mode: 0o700 });
	const snapshotPath = join(directory, basename(absolutePath));
	await copyFile(absolutePath, snapshotPath);
	await chmod(snapshotPath, 0o600);
	const db = openDatabase();
	try {
		db.prepare("UPDATE action_authorizations SET snapshot_path=? WHERE id=?").run(snapshotPath, authorizationId);
	} finally { db.close(); }
	return snapshotPath;
}

/** How long a human decision may stay pending before it expires. */
export const APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;

export type DurableApproval = {
	requestId: string;
	sessionId: string;
	toolName: string;
	prompt: string;
	riskScore: number;
	state: string;
	requestedAt: string;
	expiresAt: string;
	argumentsJson: string | null;
	reasonsJson: string | null;
	resumePayloadJson: string | null;
	authorizationId: string;
	argumentsDigest: string;
};

const DURABLE_APPROVAL_COLUMNS = `r.id AS requestId, r.session_id AS sessionId, r.tool_name AS toolName, COALESCE(r.prompt, '') AS prompt,
	r.risk_score AS riskScore, r.state AS state, r.requested_at AS requestedAt, r.expires_at AS expiresAt,
	r.arguments_json AS argumentsJson, r.reasons_json AS reasonsJson, r.resume_payload_json AS resumePayloadJson,
	r.action_authorization_id AS authorizationId, a.arguments_digest AS argumentsDigest`;

function toDurableApproval(row: Record<string, unknown>): DurableApproval {
	return {
		requestId: String(row.requestId),
		sessionId: String(row.sessionId),
		toolName: String(row.toolName),
		prompt: typeof row.prompt === "string" ? row.prompt : "",
		riskScore: Number(row.riskScore),
		state: String(row.state),
		requestedAt: String(row.requestedAt),
		expiresAt: String(row.expiresAt),
		argumentsJson: typeof row.argumentsJson === "string" ? row.argumentsJson : null,
		reasonsJson: typeof row.reasonsJson === "string" ? row.reasonsJson : null,
		resumePayloadJson: typeof row.resumePayloadJson === "string" ? row.resumePayloadJson : null,
		authorizationId: String(row.authorizationId),
		argumentsDigest: String(row.argumentsDigest),
	};
}

/** Pending human decisions, readable after a UI reconnect or a daemon restart. */
export function listPendingApprovalRequests(sessionId?: string): DurableApproval[] {
	const db = openDatabase();
	const now = new Date().toISOString();
	try {
		// Sweep overdue pending approvals while anyone lists the inbox: a durable
		// approval that timed out must not remain "pending" forever without a timer.
		const overdue = db.prepare("SELECT id, action_authorization_id AS authorizationId FROM security_approval_requests WHERE state='pending' AND expires_at <= ?").all(now) as Array<{ id: string; authorizationId: string }>;
		if (overdue.length > 0) {
			db.exec("BEGIN IMMEDIATE");
			try {
				for (const row of overdue) {
					db.prepare("UPDATE security_approval_requests SET state='expired', decided_at=? WHERE id=? AND state='pending'").run(now, row.id);
					db.prepare("UPDATE action_authorizations SET state='expired', decision_reason='Approval expired before decision', decided_at=? WHERE id=? AND state IN ('pending','authorized')").run(now, row.authorizationId);
					audit(db, LOCAL_OWNER, "approval.expired", row.id, { authorizationId: row.authorizationId }, now);
				}
				db.exec("COMMIT");
			} catch (error) { try { db.exec("ROLLBACK"); } catch { /* closed */ } throw error; }
		}
		const rows = db.prepare(`SELECT ${DURABLE_APPROVAL_COLUMNS}
			FROM security_approval_requests r JOIN action_authorizations a ON a.id = r.action_authorization_id
			WHERE r.state = 'pending' AND r.expires_at > ?${sessionId ? " AND r.session_id = ?" : ""}
			ORDER BY r.requested_at`).all(...(sessionId ? [now, sessionId] : [now])) as Record<string, unknown>[];
		return rows.map(toDurableApproval);
	} finally { db.close(); }
}

/** A single approval in any state; the resume path reads it after the decision lands. */
/** Mark a durable approval as the one-time grant for a resumed turn. */
export function markApprovalReusable(requestId: string): void {
	const db = openDatabase();
	try {
		db.prepare("UPDATE security_approval_requests SET resume_reusable=1 WHERE id=? AND state='approved'").run(requestId);
	} finally { db.close(); }
}

export function getApprovalRequest(requestId: string): DurableApproval | undefined {
	const db = openDatabase();
	try {
		const row = db.prepare(`SELECT ${DURABLE_APPROVAL_COLUMNS}
			FROM security_approval_requests r JOIN action_authorizations a ON a.id = r.action_authorization_id
			WHERE r.id = ?`).get(requestId) as Record<string, unknown> | undefined;
		return row ? toDurableApproval(row) : undefined;
	} finally { db.close(); }
}

/**
 * Waiting for a human is a legal task state that may outlive a mandate's default TTL.
 * Extend the waiting mandate (and its grants) up to the approval deadline, bounded.
 */
export function extendMandateForAuthorization(authorizationId: string, until: string): void {
	// Approvals are bounded to a week by the daemon; never extend a mandate past that.
	const capped = new Date(Math.min(Date.parse(until), Date.now() + 7 * 24 * 60 * 60 * 1000)).toISOString();
	if (!Number.isFinite(Date.parse(capped))) return;
	const db = openDatabase();
	const now = new Date().toISOString();
	try {
		db.exec("BEGIN IMMEDIATE");
		const action = db.prepare("SELECT mandate_id AS mandateId FROM action_authorizations WHERE id=?").get(authorizationId) as { mandateId: string } | undefined;
		if (action) {
			const extended = db.prepare("UPDATE execution_mandates SET expires_at=? WHERE id=? AND state='active' AND expires_at<?").run(capped, action.mandateId, capped);
			if (Number(extended.changes) === 1) {
				db.prepare("UPDATE capability_grants SET expires_at=? WHERE mandate_id=? AND revoked_at IS NULL AND expires_at<?").run(capped, action.mandateId, capped);
				audit(db, LOCAL_OWNER, "mandate.extended_for_approval", action.mandateId, { until: capped }, now);
			}
		}
		db.exec("COMMIT");
	} catch (error) {
		try { db.exec("ROLLBACK"); } catch { /* transaction may already be closed */ }
		throw error;
	} finally { db.close(); }
}

/**
 * One-time reuse of a durable approval: the resumed turn re-issues the same tool call
 * under a fresh mandate, and the exact arguments digest + session + tool name match the
 * decision the human already made. Consuming the old authorization makes it single-use.
 */
export function reuseDurableApproval(authorizationId: string, sessionId: string, toolName: string): boolean {
	const db = openDatabase();
	const now = new Date().toISOString();
	try {
		db.exec("BEGIN IMMEDIATE");
		const current = db.prepare("SELECT arguments_digest AS digest, target_content_hash AS targetHash, state FROM action_authorizations WHERE id=?").get(authorizationId) as { digest: string; targetHash: string | null; state: string } | undefined;
		if (!current || !["pending", "authorized"].includes(current.state)) { db.exec("COMMIT"); return false; }
		// The target must still be the file the human saw: same digest AND same pre-write hash.
		const prior = db.prepare(`SELECT r.id AS requestId, a.id AS priorAuthorizationId
			FROM security_approval_requests r JOIN action_authorizations a ON a.id = r.action_authorization_id
			WHERE r.session_id=? AND r.tool_name=? AND r.state='approved' AND r.expires_at>?
			AND r.resume_reusable=1
			AND a.arguments_digest=? AND a.target_content_hash IS ? AND a.consumed_at IS NULL
			ORDER BY r.decided_at DESC LIMIT 1`).get(sessionId, toolName, now, current.digest, current.targetHash) as { requestId: string; priorAuthorizationId: string } | undefined;
		if (!prior) { db.exec("COMMIT"); return false; }
		const consumed = db.prepare("UPDATE action_authorizations SET consumed_at=? WHERE id=? AND consumed_at IS NULL").run(now, prior.priorAuthorizationId);
		if (Number(consumed.changes) !== 1) { db.exec("COMMIT"); return false; }
		db.prepare("UPDATE security_approval_requests SET resume_reusable=0 WHERE id=?").run(prior.requestId);
		const approved = db.prepare("UPDATE action_authorizations SET state='approved', decision_reason='Reused a durable user approval', decided_at=? WHERE id=? AND state IN ('pending','authorized')").run(now, authorizationId);
		if (Number(approved.changes) !== 1) { db.exec("ROLLBACK"); return false; }
		audit(db, LOCAL_OWNER, "approval.reused", authorizationId, { requestId: prior.requestId, priorAuthorizationId: prior.priorAuthorizationId }, now);
		db.exec("COMMIT");
		return true;
	} catch (error) {
		try { db.exec("ROLLBACK"); } catch { /* transaction may already be closed */ }
		throw error;
	} finally { db.close(); }
}
