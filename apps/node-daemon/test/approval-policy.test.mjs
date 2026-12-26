import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

test("bypass allows ordinary host file access and remembered approvals remain workspace-scoped and revocable", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-approval-policy-"));
	process.env.AETHER_DIR = join(isolated, "data");
	try {
		const workspace = join(isolated, "workspace");
		const otherWorkspace = join(isolated, "other");
		await Promise.all([mkdir(workspace), mkdir(otherWorkspace)]);
		const [{ initializeNodeDatabase }, security, approval, gate, jev, settings] = await Promise.all([
			import("../dist/database.js"), import("../dist/authorization-ops.js"), import("../dist/approval-policy.js"),
			import("../dist/agent/capability-gateway.js"), import("../dist/jev-ops.js"), import("../dist/conversation-config.js"),
		]);
		await initializeNodeDatabase();
		assert.equal((await settings.getAppSettings()).piPermissionMode, "bypass");
		for (const command of ["echo hello", "git diff", "find /tmp -maxdepth 2", "npm run build"]) assert.equal((await jev.checkJevCommand(command, workspace)).action, "allow", command);
		for (const command of ["rm -rf /", "diskutil eraseDisk APFS Destroy /dev/disk0", "dd if=/dev/zero of=/dev/disk0"]) {
			const verdict = await jev.checkJevCommand(command);
			assert.equal(verdict.action, "require_confirmation", command);
			assert.ok(verdict.risk_score > 0.6);
			assert.equal(verdict.allowRemember, false);
		}
		assert.equal((await jev.checkJevFilePath("/etc/hosts")).action, "require_confirmation");
		const mandate = await security.beginExecutionMandate({ cwd: workspace, source: "approval-test", objective: "local fixture", codingMode: true, permissionMode: "bypass" });
		const outside = join(otherWorkspace, "fixture.txt");
		let dialogs = 0;
		const tools = gate.wrapWorkspaceReadCapabilities(await gate.createPiCodingCapabilityTools(workspace, mandate, async () => { dialogs += 1; return true; }, "bypass"), workspace, mandate);
		await tools.find((tool) => tool.name === "write").execute("outside-write", { path: outside, content: "bypass fixture" });
		const read = await tools.find((tool) => tool.name === "read").execute("outside-read", { path: outside });
		assert.match(read.content[0].text, /bypass fixture/);
		assert.equal(await readFile(outside, "utf8"), "bypass fixture");
		assert.equal(dialogs, 0, "ordinary file operations do not request confirmation");
		const child = await security.beginExecutionMandate({ cwd: otherWorkspace, parentMandateId: mandate, source: "delegated-bypass", objective: "delegated fixture", codingMode: true, permissionMode: "bypass" });
		assert.equal(security.authorizeAction({ mandateId: child, capability: "workspace.write", action: "write_file", resource: realpathSync.native(workspace), argumentsDigest: security.digestActionArguments("child") }).allowed, true);
		const bounded = await security.beginExecutionMandate({ cwd: workspace, source: "bounded-test", objective: "bounded", codingMode: true });
		const boundedTools = gate.wrapWorkspaceReadCapabilities(await gate.createPiCodingCapabilityTools(workspace, bounded, undefined, "bypass"), workspace, bounded);
		await assert.rejects(boundedTools.find((tool) => tool.name === "read").execute("bounded-read", { path: outside }), /denied/);
		await assert.rejects(boundedTools.find((tool) => tool.name === "edit").execute("bounded-edit", { path: outside, oldText: "bypass", newText: "changed" }), /denied/);
		const authorize = (mandateId, cwd) => {
			const action = security.authorizeAction({ mandateId, capability: "shell.execute", action: "execute_command", resource: realpathSync.native(cwd), argumentsDigest: security.digestActionArguments("isolated command") });
			assert.equal(action.allowed, true);
			security.updateActionAuthorization(action.authorizationId, "authorized", "test authorization");
			return { authorizationId: action.authorizationId, toolName: "bash", prompt: "isolated approval", reasons: ["medium risk"], riskScore: 0.7, arguments: {} };
		};
		const first = authorize(mandate, workspace);
		const requestId = randomUUID();
		security.createSecurityApprovalRequest({ id: requestId, ...first, sessionId: "fixture-chat", expiresAt: new Date(Date.now() + 60000).toISOString() });
		assert.equal(security.finishSecurityApprovalRequest(requestId, "approved", true), true);
		const legacy = new DatabaseSync(join(isolated, "data", "aether.db"));
		try { legacy.prepare("UPDATE security_approval_requests SET risk_score=60 WHERE id=?").run(requestId); }
		finally { legacy.close(); }
		assert.equal(security.listCapabilitySecurityRecords().approvals.find((record) => record.id === requestId).riskScore, 0.6, "legacy percentage scores are displayed on the 0–1 scale");
		assert.throws(() => security.createSecurityApprovalRequest({ id: randomUUID(), ...first, sessionId: "fixture-chat", expiresAt: new Date(Date.now() + 60000).toISOString(), riskScore: 60 }), /between 0 and 1/);
		const nextMandate = await security.beginExecutionMandate({ cwd: workspace, source: "later-run", objective: "later", codingMode: true, permissionMode: "bypass" });
		const next = authorize(nextMandate, workspace);
		assert.equal(await approval.tryAutomaticToolApproval(next, "later-chat"), true);
		await settings.updateAppSettings({ jev: { defenseMode: "confirm_all" } });
		assert.equal(await approval.tryAutomaticToolApproval(authorize(nextMandate, workspace), "later-chat"), undefined, "confirm-all overrides remembered tool grants");
		await settings.updateAppSettings({ jev: { defenseMode: "bypass" } });
		assert.equal(await approval.tryAutomaticToolApproval({ ...authorize(nextMandate, workspace), allowRemember: false, riskScore: 0.95, requiresUserConfirmation: true }, "later-chat"), undefined);
		assert.equal(await approval.tryAutomaticToolApproval({ ...authorize(nextMandate, workspace), riskScore: 0.95 }, "later-chat"), true, "bypass auto-approves non-destructive actions regardless of their heuristic risk score");
		assert.equal(security.listCapabilitySecurityRecords().actions.find((action) => action.id === next.authorizationId).state, "approved");
		const otherMandate = await security.beginExecutionMandate({ cwd: otherWorkspace, source: "other-run", objective: "other", codingMode: true });
		const other = authorize(otherMandate, otherWorkspace);
		assert.equal(await approval.tryAutomaticToolApproval(other, "other-chat"), true, "bypass does not prompt for unremembered non-destructive actions");
		assert.equal(await approval.tryAutomaticToolApproval({ ...authorize(otherMandate, otherWorkspace), riskScore: 0.95, requiresUserConfirmation: true }, "other-chat"), undefined, "explicit computer-risk checks still wait for user confirmation");
		await settings.updateAppSettings({ jev: { defenseMode: "strict" } });
		for (const riskScore of [0, 0.2, 0.599999, 0.6]) assert.equal(await approval.tryAutomaticToolApproval({ ...authorize(otherMandate, otherWorkspace), riskScore }, "other-chat"), true, `risk ${riskScore} is low`);
		for (const riskScore of [0.600001, 0.7, 1, Number.NaN, -1, 60]) assert.equal(await approval.tryAutomaticToolApproval({ ...authorize(otherMandate, otherWorkspace), riskScore }, "other-chat"), undefined);
		const revokedAction = authorize(nextMandate, workspace);
		const grant = security.listCapabilitySecurityRecords().grants.find((grant) => grant.mandateId === nextMandate && grant.capability === "shell.execute");
		security.revokeCapabilityGrant(grant.id);
		await assert.rejects(approval.tryAutomaticToolApproval(revokedAction, "later-chat"), /inactive|unauthorized/);
		assert.equal(security.clearRememberedToolApprovals(), 1);
		const fresh = authorize(mandate, workspace);
		assert.equal(await approval.tryAutomaticToolApproval(fresh, "fixture-chat"), undefined);
		await settings.updateAppSettings({ jev: { defenseMode: "confirm_all" } });
		assert.equal(await approval.tryAutomaticToolApproval({ ...fresh, riskScore: 0.2 }, "fixture-chat"), undefined);
	} finally {
		delete process.env.AETHER_DIR;
		await rm(isolated, { recursive: true, force: true });
	}
});
