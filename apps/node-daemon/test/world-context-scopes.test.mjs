import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

test("Context Builder selects authorized live evidence and audits World Model reads", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-context-scopes-"));
	process.env.AETHER_DIR = join(isolated, "data");
	try {
		await Promise.all([mkdir(join(isolated, "workspace")), mkdir(join(isolated, "other"))]);
		const cwd = await realpath(join(isolated, "workspace"));
		const other = await realpath(join(isolated, "other"));
		const [{ initializeNodeDatabase }, world, context, security, memory] = await Promise.all([
			import("../dist/database.js"), import("../dist/world-model-ops.js"), import("../dist/context-builder.js"),
			import("../dist/authorization-ops.js"), import("../dist/memory-ops.js"),
		]);
		await initializeNodeDatabase();
		const observedAt = new Date(Date.now() - 5000).toISOString();
		const workspaceScope = `local_workspace:${cwd}`;
		const fixture = { values: [true, false, null, 1.5, "value"], nested: { ok: true } };
		const observation = { source: "allowed-source", sourceRef: "workspace-base", sourceNamespace: "workspace_path", sourceKey: cwd, entityType: "workspace", authorizationScope: workspaceScope, observedAt };
		world.recordWorldObservation({ ...observation, attributes: { branch: "allowed-branch", fixture } });
		world.recordWorldObservation({ ...observation, source: "foreign-source", sourceRef: "foreign", authorizationScope: `local_workspace:${other}`, observedAt: new Date(Date.now() - 4000).toISOString(), attributes: { branch: "FOREIGN_WORKSPACE_SECRET" } });
		const entityId = world.worldEntityIdFor("workspace_path", cwd);
		assert.equal(world.getWorldEntity(entityId).attributes.find((item) => item.attribute === "branch").value, "FOREIGN_WORKSPACE_SECRET", "the global view retains evidence from every scope");
		const scoped = world.getScopedWorldAttributes(entityId, [workspaceScope]);
		assert.equal(scoped.find((item) => item.attribute === "branch").value, "allowed-branch");
		assert.deepEqual(scoped.find((item) => item.attribute === "fixture").value, fixture);
		assert.deepEqual(world.getScopedWorldAttributes(entityId, []), []);
		world.recordWorldObservation({ source: "memory-source", sourceRef: "memory", sourceNamespace: "system_resource", sourceKey: "system_memory", entityType: "system_memory", authorizationScope: "local_system:memory", observedAt, attributes: { freePercent: 25 } });
		world.recordWorldObservation({ source: "private-memory-source", sourceRef: "private-memory", sourceNamespace: "system_resource", sourceKey: "system_memory", entityType: "system_memory", authorizationScope: "private:memory", attributes: { freePercent: 99 } });
		memory.writeMemoryEntry({ cwd, type: "note", key: "review", value: "Authorized review memory." });
		const mandateId = await security.beginExecutionMandate({ source: "context-scope-test", cwd, objective: "review workspace", codingMode: false });
		const rendered = await context.buildRuntimeContextAsync(cwd, "review", mandateId);
		assert.match(rendered, /allowed-branch/);
		assert.match(rendered, /"freePercent": 25/);
		assert.match(rendered, /Authorized review memory/);
		assert.match(rendered, /Observation evidence/);
		assert.match(rendered, /allowed-source/);
		assert.doesNotMatch(rendered, /FOREIGN_WORKSPACE_SECRET|foreign-source|private-memory-source|"freePercent": 99/);
		assert.ok(security.listCapabilitySecurityRecords().actions.some((action) => action.mandateId === mandateId && action.action === "context_world_lookup" && action.state === "succeeded"));
		assert.ok(security.listCapabilitySecurityRecords().actions.some((action) => action.mandateId === mandateId && action.capability === "system.memory.read" && action.action === "context_system_memory_lookup" && action.state === "succeeded"));
		const restrictedMandate = await security.beginExecutionMandate({ source: "system-context-revocation", cwd, objective: "review", codingMode: false });
		const systemGrant = security.listCapabilitySecurityRecords().grants.find((grant) => grant.mandateId === restrictedMandate && grant.capability === "system.memory.read");
		security.revokeCapabilityGrant(systemGrant.id);
		const withoutSystemMemory = await context.buildRuntimeContextAsync(cwd, "review", restrictedMandate);
		assert.doesNotMatch(withoutSystemMemory, /host memory state/);
		assert.match(withoutSystemMemory, /allowed-branch/);
		assert.match(withoutSystemMemory, /Authorized review memory/);
		const foreignMandate = await security.beginExecutionMandate({ source: "foreign-context-test", cwd: other, objective: "review other workspace", codingMode: false });
		assert.equal(await context.buildRuntimeContextAsync(cwd, "review", foreignMandate), "");
		const grant = security.listCapabilitySecurityRecords().grants.find((grant) => grant.mandateId === mandateId && grant.capability === "workspace.read");
		security.revokeCapabilityGrant(grant.id);
		const revoked = await context.buildRuntimeContextAsync(cwd, "review", mandateId);
		assert.doesNotMatch(revoked, /allowed-branch/);
		assert.match(revoked, /host memory state/, "the system memory capability is independent of workspace file access");
		assert.match(revoked, /Authorized review memory/, "independent Memory grants retain their scope");
		const now = Date.now();
		world.recordWorldObservation({ ...observation, sourceRef: "temporary", observedAt: new Date(now).toISOString(), expiresAt: new Date(now + 1000).toISOString(), attributes: { branch: "temporary-branch" } });
		assert.equal(world.getScopedWorldAttributes(entityId, [workspaceScope], new Date(now + 500)).find((item) => item.attribute === "branch").value, "temporary-branch");
		assert.equal(world.getScopedWorldAttributes(entityId, [workspaceScope], new Date(now + 1500)).find((item) => item.attribute === "branch").value, "allowed-branch", "expiry falls back to earlier evidence from an authorized scope");
	} finally {
		delete process.env.AETHER_DIR;
		await rm(isolated, { recursive: true, force: true });
	}
});
