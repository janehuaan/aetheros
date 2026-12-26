import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "vitest";

test("atomic consumption and narrowed remembered approvals", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-hitl-hardening-test-"));
	const workspace = join(isolated, "workspace");
	process.env.AETHER_DIR = join(isolated, "data");
	try {
		await mkdir(join(workspace, "src"), { recursive: true });
		await mkdir(join(workspace, "docs"), { recursive: true });
		const [{ initializeNodeDatabase }, security] = await Promise.all([
			import("../dist/database.js"),
			import("../dist/authorization-ops.js"),
		]);
		await initializeNodeDatabase();
		const mandateId = await security.beginExecutionMandate({ source: "consume-test", cwd: workspace, objective: "consume", codingMode: true });
		const action = security.authorizeAction({
			mandateId,
			capability: "shell.execute",
			action: "execute_command",
			resource: await realpath(workspace),
			argumentsDigest: security.digestActionArguments("echo once"),
		});
		assert.equal(action.allowed, true);
		security.updateActionAuthorization(action.authorizationId, "authorized", "test authorized");
		security.claimActionAuthorizationExecutable(action.authorizationId);
		assert.throws(() => security.claimActionAuthorizationExecutable(action.authorizationId), /already consumed/);
		security.assertActionAuthorizationExecutable(action.authorizationId);
		assert.throws(() => security.claimActionAuthorizationExecutable(action.authorizationId), /already consumed/);

		await initializeNodeDatabase();
		const root = await realpath(workspace);
		const rememberMandateId = await security.beginExecutionMandate({ source: "remember-test", cwd: workspace, objective: "remember", codingMode: true });
		const rememberShell = (command) => {
			const action = security.authorizeAction({ mandateId: rememberMandateId, capability: "shell.execute", action: "execute_command", resource: root, argumentsDigest: security.digestActionArguments(command) });
			const requestId = `req-${Math.random().toString(36).slice(2)}`;
			security.createSecurityApprovalRequest({ id: requestId, authorizationId: action.authorizationId, sessionId: "s", toolName: "bash", prompt: "p", riskScore: 0.8, expiresAt: new Date(Date.now() + 60_000).toISOString() });
			assert.equal(security.finishSecurityApprovalRequest(requestId, "approved", true), true);
		};
		rememberShell("rm -rf build");
		const sameCommand = security.authorizeAction({ mandateId: rememberMandateId, capability: "shell.execute", action: "execute_command", resource: root, argumentsDigest: security.digestActionArguments("rm -rf build") });
		const otherCommand = security.authorizeAction({ mandateId: rememberMandateId, capability: "shell.execute", action: "execute_command", resource: root, argumentsDigest: security.digestActionArguments("rm -rf src") });
		assert.equal(security.hasRememberedToolApproval(sameCommand.authorizationId), true);
		assert.equal(security.hasRememberedToolApproval(otherCommand.authorizationId), false, "a different command does not inherit the remembered shell approval");

		const fileAction = security.authorizeAction({ mandateId: rememberMandateId, capability: "workspace.write", action: "write_file", resource: join(root, "src", "a.ts"), argumentsDigest: security.digestActionArguments("a") });
		const fileRequest = `req-${Math.random().toString(36).slice(2)}`;
		security.createSecurityApprovalRequest({ id: fileRequest, authorizationId: fileAction.authorizationId, sessionId: "s", toolName: "write_file", prompt: "p", riskScore: 0.8, expiresAt: new Date(Date.now() + 60_000).toISOString() });
		assert.equal(security.finishSecurityApprovalRequest(fileRequest, "approved", true), true);
		const sameDir = security.authorizeAction({ mandateId: rememberMandateId, capability: "workspace.write", action: "write_file", resource: join(root, "src", "b.ts"), argumentsDigest: security.digestActionArguments("b") });
		const otherDir = security.authorizeAction({ mandateId: rememberMandateId, capability: "workspace.write", action: "write_file", resource: join(root, "docs", "b.ts"), argumentsDigest: security.digestActionArguments("b") });
		assert.equal(security.hasRememberedToolApproval(sameDir.authorizationId), true);
		assert.equal(security.hasRememberedToolApproval(otherDir.authorizationId), false, "a different directory does not inherit the remembered write approval");

		const db = new DatabaseSync(join(isolated, "data", "aether.db"));
		try {
			const row = db.prepare("SELECT expires_at AS expiresAt FROM remembered_tool_approvals WHERE capability='shell.execute'").get();
			assert.ok(row.expiresAt);
			const remaining = Date.parse(row.expiresAt) - Date.now();
			assert.ok(remaining > 23 * 3600_000 && remaining <= 24 * 3600_000, "remembered approval expires in 24 hours");
			db.prepare("UPDATE remembered_tool_approvals SET expires_at='2000-01-01T00:00:00.000Z' WHERE capability='shell.execute'").run();
		} finally { db.close(); }
		assert.equal(security.hasRememberedToolApproval(sameCommand.authorizationId), false, "expired remembered approvals no longer match");
	} finally {
		delete process.env.AETHER_DIR;
		await rm(isolated, { recursive: true, force: true });
	}
}, 60_000);
