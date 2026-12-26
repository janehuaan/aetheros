import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

test("a pending approval survives restart, extends its mandate, and is reused exactly once", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-durable-approval-test-"));
	const workspace = join(isolated, "workspace");
	process.env.AETHER_DIR = join(isolated, "data");
	try {
		await mkdir(workspace, { recursive: true });
		const [{ initializeNodeDatabase }, security] = await Promise.all([
			import("../dist/database.js"),
			import("../dist/authorization-ops.js"),
		]);
		await initializeNodeDatabase();
		const root = await realpath(workspace);
		const mandateId = await security.beginExecutionMandate({ source: "durable-test", cwd: workspace, objective: "durable", codingMode: true });
		const action = security.authorizeAction({ mandateId, capability: "shell.execute", action: "execute_command", resource: root, argumentsDigest: security.digestActionArguments("make release") });
		assert.equal(action.allowed, true);
		const requestId = "req-durable";
		const expiresAt = new Date(Date.now() + security.APPROVAL_TTL_MS).toISOString();
		security.extendMandateForAuthorization(action.authorizationId, expiresAt);
		security.createSecurityApprovalRequest({
			id: requestId, authorizationId: action.authorizationId, sessionId: "s", toolName: "bash",
			prompt: "run make release", riskScore: 0.8, expiresAt,
			argumentsJson: JSON.stringify({ command: "make release" }), reasonsJson: JSON.stringify(["build"]),
		});
		const pending = security.listPendingApprovalRequests("s");
		assert.equal(pending.length, 1);
		assert.equal(pending[0].prompt, "run make release");

		// A daemon restart keeps a mandate that is waiting on a human decision.
		assert.equal(security.recoverInterruptedMandates(), 0);
		assert.equal(security.listPendingApprovalRequests("s").length, 1);

		// The decision lands with no live waiter (turn is gone after restart).
		assert.equal(security.finishSecurityApprovalRequest(requestId, "approved"), true);
		security.markApprovalReusable(requestId);

		// The resumed turn re-issues the same call under a fresh mandate.
		const resumedMandate = await security.beginExecutionMandate({ source: "resume-test", cwd: workspace, objective: "resume", codingMode: true });
		const retried = security.authorizeAction({ mandateId: resumedMandate, capability: "shell.execute", action: "execute_command", resource: root, argumentsDigest: security.digestActionArguments("make release") });
		assert.equal(security.reuseDurableApproval(retried.authorizationId, "s", "bash"), true);
		security.claimActionAuthorizationExecutable(retried.authorizationId);

		const different = security.authorizeAction({ mandateId: resumedMandate, capability: "shell.execute", action: "execute_command", resource: root, argumentsDigest: security.digestActionArguments("make install") });
		assert.equal(security.reuseDurableApproval(different.authorizationId, "s", "bash"), false, "a different command digest is never approved by reuse");

		const replay = security.authorizeAction({ mandateId: resumedMandate, capability: "shell.execute", action: "execute_command", resource: root, argumentsDigest: security.digestActionArguments("make release") });
		assert.equal(security.reuseDurableApproval(replay.authorizationId, "s", "bash"), false, "the durable approval is single-use");
	} finally {
		delete process.env.AETHER_DIR;
		await rm(isolated, { recursive: true, force: true });
	}
}, 60_000);
