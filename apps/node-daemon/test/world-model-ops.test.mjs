import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";

test("observations project atomically, preserve history, support reversible identity links, and publish idempotent outbox events", async () => {
	const isolatedData = await mkdtemp(join(tmpdir(), "aether-world-test-"));
	process.env.AETHER_DIR = join(isolatedData, "data");
	try {
		const [{ initializeNodeDatabase }, world] = await Promise.all([
			import("../dist/database.js"),
			import("../dist/world-model-ops.js"),
		]);
		await initializeNodeDatabase();
		const defaultRetentionMs = 90 * 24 * 60 * 60 * 1000;
		assert.ok(world.listWorldRetentionPolicies().some((policy) => policy.entityType === "*" && policy.authorizationScope === "*" && policy.retentionMs === defaultRetentionMs));
		const retentionStart = new Date().toISOString();
		const retentionObservation = world.recordWorldObservation({ source: "retention-test", sourceRef: "policy-capped", sourceNamespace: "retention-test", sourceKey: "repository", entityType: "repository", authorizationScope: "workspace:/retention-test", observedAt: retentionStart, expiresAt: new Date(Date.now() + 2 * 365 * 24 * 60 * 60 * 1000).toISOString() });
		world.upsertWorldRetentionPolicy({ entityType: "repository", authorizationScope: "workspace:*", retentionMs: 24 * 60 * 60 * 1000 });
		const cappedObservation = world.listWorldObservations({ entityId: retentionObservation.entityId }).find((item) => item.id === retentionObservation.observationId);
		assert.equal(Date.parse(cappedObservation.expiresAt) - Date.parse(retentionStart), 24 * 60 * 60 * 1000, "shorter data/scope policy caps existing observations");
		const scopedObservation = world.recordWorldObservation({ source: "retention-test", sourceRef: "exact-scope", sourceNamespace: "retention-test", sourceKey: "exact", entityType: "repository", authorizationScope: "workspace:/retention-test/private", observedAt: retentionStart });
		assert.equal(Date.parse(world.listWorldObservations({ entityId: scopedObservation.entityId })[0].expiresAt) - Date.parse(retentionStart), 24 * 60 * 60 * 1000, "scope-family policy applies to matching authorization scopes");
		world.upsertWorldRetentionPolicy({ entityType: "repository", authorizationScope: "workspace:/retention-test/private", retentionMs: 60 * 60 * 1000 });
		const exactScopeObservation = world.recordWorldObservation({ source: "retention-test", sourceRef: "exact-scope-wins", sourceNamespace: "retention-test", sourceKey: "exact-2", entityType: "repository", authorizationScope: "workspace:/retention-test/private", observedAt: retentionStart });
		assert.equal(Date.parse(world.listWorldObservations({ entityId: exactScopeObservation.entityId })[0].expiresAt) - Date.parse(retentionStart), 60 * 60 * 1000, "exact data/scope policy outranks a scope-family policy");
		assert.throws(() => world.deleteWorldRetentionPolicy("*", "*"), /cannot be deleted/);
		const observedAt = new Date().toISOString();
		const first = world.recordWorldObservation({
			source: "workspace-scanner", sourceRef: "scan-1", sourceNamespace: "repo", sourceKey: "aetheros",
			entityType: "repository", displayName: "AetherOS Next", attributes: { branch: "main", clean: false },
			relations: [{ predicate: "belongs_to", objectNamespace: "org", objectKey: "aetheros", objectType: "organization" }],
			authorizationScope: "workspace:/tmp/aetheros", observedAt,
		});
		const duplicate = world.recordWorldObservation({
			source: "workspace-scanner", sourceRef: "scan-1", sourceNamespace: "repo", sourceKey: "aetheros",
			entityType: "repository", displayName: "AetherOS Next", attributes: { branch: "main", clean: false },
			relations: [{ predicate: "belongs_to", objectNamespace: "org", objectKey: "aetheros", objectType: "organization" }],
			authorizationScope: "workspace:/tmp/aetheros", observedAt,
		});
		assert.equal(duplicate.duplicate, true);
		assert.equal(duplicate.observationId, first.observationId);
		assert.throws(() => world.recordWorldObservation({
			source: "workspace-scanner", sourceRef: "scan-1", sourceNamespace: "repo", sourceKey: "aetheros",
			entityType: "repository", displayName: "AetherOS Next", attributes: { branch: "wrong" },
			authorizationScope: "workspace:/tmp/aetheros", observedAt,
		}), /reused with different content/, "a source identity cannot silently discard changed observation data");

		const older = world.recordWorldObservation({
			source: "workspace-scanner", sourceRef: "scan-older", sourceNamespace: "repo", sourceKey: "aetheros",
			entityType: "repository", attributes: { branch: "old" }, authorizationScope: "workspace:/tmp/aetheros",
			observedAt: new Date(Date.parse(observedAt) - 60_000).toISOString(),
		});
		assert.equal(older.entityId, first.entityId);
		const projected = world.getWorldEntity(first.entityId);
		assert.equal(projected.attributes.find((attribute) => attribute.attribute === "branch").value, "main");
		const retraction = world.recordWorldObservation({ source: "workspace-scanner", sourceRef: "scan-retraction", sourceNamespace: "repo", sourceKey: "aetheros", entityType: "repository", relations: [{ predicate: "belongs_to", objectNamespace: "org", objectKey: "aetheros", assertion: "retracted" }], authorizationScope: "workspace:/tmp/aetheros", observedAt: new Date(Date.parse(observedAt) + 1000).toISOString() });
		assert.equal(retraction.entityId, first.entityId);
		assert.equal(world.getWorldEntity(first.entityId).relations.find((relation) => relation.predicate === "belongs_to").assertion, "retracted");

		const person = world.recordWorldObservation({ source: "contacts", sourceRef: "contact-1", sourceNamespace: "contacts", sourceKey: "person-7", entityType: "person", displayName: "A Person", authorizationScope: "contacts" });
		const linkId = world.createWorldIdentityLink({ sourceNamespace: "contacts", sourceKey: "person-7", entityId: first.entityId, confidence: 0.92, evidenceObservationId: person.observationId });
		const linked = world.recordWorldObservation({ source: "contacts", sourceRef: "contact-2", sourceNamespace: "contacts", sourceKey: "person-7", entityType: "person", displayName: "A Person", attributes: { team: "agents" }, authorizationScope: "contacts" });
		assert.equal(linked.entityId, first.entityId);
		assert.equal(world.revokeWorldIdentityLink(linkId), true);
		const unlinked = world.recordWorldObservation({ source: "contacts", sourceRef: "contact-3", sourceNamespace: "contacts", sourceKey: "person-7", entityType: "person", displayName: "A Person", authorizationScope: "contacts" });
		assert.equal(unlinked.entityId, person.entityId);
		assert.notEqual(unlinked.entityId, first.entityId);

		const ttlBaseAt = new Date().toISOString();
		world.recordWorldObservation({ source: "monitor", sourceRef: "temp-base", sourceNamespace: "repo", sourceKey: "aetheros", entityType: "repository", displayName: "Stable Name", attributes: { temporary: "stable" }, relations: [{ predicate: "watched_by", objectNamespace: "service", objectKey: "monitor", objectType: "service" }], authorizationScope: "persistent", observedAt: ttlBaseAt });
		const expiringObservedAt = new Date(Date.now() + 1000).toISOString();
		const expiresAt = new Date(Date.now() + 60_000).toISOString();
		world.recordWorldObservation({ source: "monitor", sourceRef: "temp-1", sourceNamespace: "repo", sourceKey: "aetheros", entityType: "repository", displayName: "Temporary Name", attributes: { temporary: "ephemeral" }, relations: [{ predicate: "watched_by", objectNamespace: "service", objectKey: "monitor", objectType: "service", assertion: "retracted" }], authorizationScope: "ephemeral", observedAt: expiringObservedAt, expiresAt });
		assert.equal(world.getWorldEntity(first.entityId, new Date(Date.now() + 30_000)).attributes.find((attribute) => attribute.attribute === "temporary").value, "ephemeral");
		const afterExpiry = world.getWorldEntity(first.entityId, new Date(Date.now() + 120_000));
		assert.equal(afterExpiry.displayName, "Stable Name", "an expired name yields to the newest surviving observation");
		assert.equal(afterExpiry.attributes.find((attribute) => attribute.attribute === "temporary").value, "stable", "an expired attribute falls back to surviving evidence");
		assert.equal(afterExpiry.relations.find((relation) => relation.predicate === "watched_by").assertion, "asserted", "an expired relation falls back to the prior assertion");
		assert.ok(world.listRuntimeEvents().some((event) => event.topic === "world.observation.expired"));
		assert.equal(world.listWorldObservations({ entityId: first.entityId }).some((observation) => observation.sourceRef === "temp-1"), false);

		const summaryBase = Date.now();
		for (const [workspace, oldCount, newCount] of [["/tmp/project-a", 1, 4], ["/tmp/project-b", 0, 0]]) {
			const sourceKey = workspace;
			const namespace = "workspace_path";
			const scope = `local_workspace:${workspace}`;
			world.recordWorldObservation({ source: "workspace-sensor", sourceRef: `summary-old-${workspace}`, sourceNamespace: namespace, sourceKey, entityType: "workspace", displayName: workspace.split("/").at(-1), authorizationScope: scope, observedAt: new Date(summaryBase - 60_000).toISOString(), attributes: { available: true, isRepository: true, branch: "main", changedFileCount: oldCount, stagedFileCount: 0, activeSessionCount: 1, stateFingerprint: "old", privateToken: "must-not-leak" } });
			world.recordWorldObservation({ source: "workspace-sensor", sourceRef: `summary-new-${workspace}`, sourceNamespace: namespace, sourceKey, entityType: "workspace", displayName: workspace.split("/").at(-1), authorizationScope: scope, observedAt: new Date(summaryBase - 30_000).toISOString(), attributes: { available: true, isRepository: true, branch: "main", changedFileCount: newCount, stagedFileCount: 0, activeSessionCount: 1, stateFingerprint: "new", privateToken: "must-not-leak" }, relations: workspace === "/tmp/project-a" ? [{ predicate: "has_active_session", objectNamespace: "agent_session", objectKey: "private-session-id", objectType: "agent_session" }] : [] });
		}
		const workspaceSummaries = world.listWorkspaceWorldSummaries();
		const changedWorkspace = workspaceSummaries.find((summary) => summary.workspace === "/tmp/project-a");
		assert.equal(changedWorkspace.displayName, "project-a");
		assert.equal(changedWorkspace.changes.find((change) => change.attribute === "changedFileCount").from, 1);
		assert.equal(changedWorkspace.changes.find((change) => change.attribute === "changedFileCount").to, 4);
		assert.deepEqual(changedWorkspace.relations, [{ predicate: "has_active_session", objectType: "agent_session", count: 1 }]);
		assert.equal(Object.hasOwn(changedWorkspace.attributes, "privateToken"), false, "workspace summaries expose only the sensor's public status allowlist");
		assert.equal(workspaceSummaries.find((summary) => summary.workspace === "/tmp/project-b").changes.length, 0);
		assert.deepEqual(workspaceSummaries.find((summary) => summary.workspace === "/tmp/project-b").relations, []);

		const events = world.claimRuntimeOutbox("test-consumer", 500);
		assert.ok(events.some((event) => event.topic === "world.observation.recorded"));
		assert.ok(events.some((event) => event.topic === "world.identity_link.created"));
		const event = events[0];
		assert.equal(world.acknowledgeRuntimeOutbox(event.id, "wrong-consumer"), false);
		assert.equal(world.acknowledgeRuntimeOutbox(event.id, "test-consumer"), true);
		assert.ok(world.listWorldObservations({ entityId: first.entityId }).length >= 2);
	} finally {
		delete process.env.AETHER_DIR;
		await rm(isolatedData, { recursive: true, force: true });
	}
});
