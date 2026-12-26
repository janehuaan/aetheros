import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "vitest";

test("workspace write revalidates its path after user approval", async () => {
	const isolatedData = await mkdtemp(join(tmpdir(), "aether-write-gateway-test-"));
	const workspace = join(isolatedData, "workspace");
	const guardedDirectory = join(workspace, "config");
	const outside = join(isolatedData, "outside");
	process.env.AETHER_DIR = join(isolatedData, "data");
	try {
		await Promise.all([mkdir(guardedDirectory, { recursive: true }), mkdir(outside)]);
		const [{ initializeNodeDatabase }, security, gateway] = await Promise.all([
			import("../dist/database.js"),
			import("../dist/authorization-ops.js"),
			import("../dist/agent/capability-gateway.js"),
		]);
		await initializeNodeDatabase();
		const settings = await import("../dist/conversation-config.js");
		await settings.updateAppSettings({ jev: { defenseMode: "confirm_all" } });
		const mandateId = await security.beginExecutionMandate({ source: "test-write", cwd: workspace, objective: "write a workspace file", codingMode: true });
		const approvalCalls = [];
		const tools = await gateway.createPiCodingCapabilityTools(await realpath(workspace), mandateId, async (request) => {
			approvalCalls.push(request);
			await rename(guardedDirectory, join(workspace, "config-original"));
			await symlink(outside, guardedDirectory, "dir");
			return true;
		});
		const write = tools.find((tool) => tool.name === "write");
		assert.ok(write);
		await assert.rejects(
			() => write.execute("call-1", { path: "config/.zshrc", content: "redirected write" }),
			/outside the workspace/,
			"the post-approval path check rejects a symlink redirection",
		);
		assert.equal(approvalCalls.length, 1);
		const { access } = await import("node:fs/promises");
		await assert.rejects(() => access(join(outside, ".zshrc")), { code: "ENOENT" });
		assert.ok(security.listCapabilitySecurityRecords().actions.some((action) => action.capability === "workspace.write" && action.state === "failed"));
	} finally {
		delete process.env.AETHER_DIR;
		await rm(isolatedData, { recursive: true, force: true });
	}
}, 60_000);

test("write executes when the target is unchanged, records hash and snapshot", async () => {
	const isolatedData = await mkdtemp(join(tmpdir(), "aether-write-unchanged-test-"));
	const workspace = join(isolatedData, "workspace");
	const configDir = join(workspace, "config");
	process.env.AETHER_DIR = join(isolatedData, "data");
	try {
		await mkdir(configDir, { recursive: true });
		const target = join(configDir, ".zshrc");
		await writeFile(target, "before", "utf8");
		const [{ initializeNodeDatabase }, security, gateway, settings, paths] = await Promise.all([
			import("../dist/database.js"),
			import("../dist/authorization-ops.js"),
			import("../dist/agent/capability-gateway.js"),
			import("../dist/conversation-config.js"),
			import("../dist/paths.js"),
		]);
		await initializeNodeDatabase();
		await settings.updateAppSettings({ jev: { defenseMode: "confirm_all" } });
		const mandateId = await security.beginExecutionMandate({ source: "test-write", cwd: workspace, objective: "write a workspace file", codingMode: true });
		const approvalRequests = [];
		const tools = await gateway.createPiCodingCapabilityTools(await realpath(workspace), mandateId, async (request) => {
			approvalRequests.push(request);
			return true;
		});
		const write = tools.find((tool) => tool.name === "write");
		assert.ok(write);
		await write.execute("call-ok", { path: "config/.zshrc", content: "after\nline two" });
		assert.equal(approvalRequests.length, 1);
		assert.ok(String(approvalRequests[0].arguments.path).endsWith("config/.zshrc"));
		assert.equal(approvalRequests[0].arguments.existed, true);
		assert.equal(approvalRequests[0].arguments.deletions, 1);
		assert.equal(approvalRequests[0].arguments.additions, 2);
		assert.match(approvalRequests[0].arguments.diffPreview, /-before/);
		assert.match(approvalRequests[0].arguments.diffPreview, /\+after/);
		assert.equal(await readFile(target, "utf8"), "after\nline two");
		const db = new DatabaseSync(paths.databasePath);
		const row = db.prepare("SELECT state, target_content_hash AS hash, snapshot_path AS snapshot FROM action_authorizations WHERE action='write_file' ORDER BY requested_at DESC LIMIT 1").get();
		db.close();
		assert.equal(row.state, "succeeded");
		assert.equal(row.hash, createHash("sha256").update("before").digest("hex"));
		assert.ok(row.snapshot);
		assert.equal(await readFile(row.snapshot, "utf8"), "before");
	} finally {
		delete process.env.AETHER_DIR;
		await rm(isolatedData, { recursive: true, force: true });
	}
}, 60_000);

test("write refuses to overwrite a file created during approval", async () => {
	const isolatedData = await mkdtemp(join(tmpdir(), "aether-write-created-test-"));
	const workspace = join(isolatedData, "workspace");
	const configDir = join(workspace, "config");
	process.env.AETHER_DIR = join(isolatedData, "data");
	try {
		await mkdir(configDir, { recursive: true });
		const target = join(configDir, ".zshrc");
		const [{ initializeNodeDatabase }, security, gateway, settings] = await Promise.all([
			import("../dist/database.js"),
			import("../dist/authorization-ops.js"),
			import("../dist/agent/capability-gateway.js"),
			import("../dist/conversation-config.js"),
		]);
		await initializeNodeDatabase();
		await settings.updateAppSettings({ jev: { defenseMode: "confirm_all" } });
		const mandateId = await security.beginExecutionMandate({ source: "test-write", cwd: workspace, objective: "write a workspace file", codingMode: true });
		const tools = await gateway.createPiCodingCapabilityTools(await realpath(workspace), mandateId, async () => {
			await writeFile(target, "created externally", "utf8");
			return true;
		});
		const write = tools.find((tool) => tool.name === "write");
		assert.ok(write);
		await assert.rejects(() => write.execute("call-new", { path: "config/.zshrc", content: "agent write" }), /created after the approval request/);
		assert.equal(await readFile(target, "utf8"), "created externally");
		const actions = security.listCapabilitySecurityRecords();
		assert.ok(actions.actions.some((action) => action.action === "write_file" && action.state === "expired"));
		assert.ok(actions.audit.some((event) => event.eventType === "approval.content_stale"));
	} finally {
		delete process.env.AETHER_DIR;
		await rm(isolatedData, { recursive: true, force: true });
	}
}, 60_000);

test("write rejects when the target changed during approval", async () => {
	const isolatedData = await mkdtemp(join(tmpdir(), "aether-write-stale-test-"));
	const workspace = join(isolatedData, "workspace");
	const configDir = join(workspace, "config");
	process.env.AETHER_DIR = join(isolatedData, "data");
	try {
		await mkdir(configDir, { recursive: true });
		const target = join(configDir, ".zshrc");
		await writeFile(target, "original", "utf8");
		const [{ initializeNodeDatabase }, security, gateway, settings, paths] = await Promise.all([
			import("../dist/database.js"),
			import("../dist/authorization-ops.js"),
			import("../dist/agent/capability-gateway.js"),
			import("../dist/conversation-config.js"),
			import("../dist/paths.js"),
		]);
		await initializeNodeDatabase();
		await settings.updateAppSettings({ jev: { defenseMode: "confirm_all" } });
		const mandateId = await security.beginExecutionMandate({ source: "test-write", cwd: workspace, objective: "write a workspace file", codingMode: true });
		const tools = await gateway.createPiCodingCapabilityTools(await realpath(workspace), mandateId, async () => {
			await writeFile(target, "user edit", "utf8");
			return true;
		});
		const write = tools.find((tool) => tool.name === "write");
		assert.ok(write);
		await assert.rejects(() => write.execute("call-stale", { path: "config/.zshrc", content: "agent write" }), /changed during the approval wait/);
		assert.equal(await readFile(target, "utf8"), "user edit");
		const db = new DatabaseSync(paths.databasePath);
		const row = db.prepare("SELECT id, state, snapshot_path AS snapshot FROM action_authorizations WHERE action='write_file' ORDER BY requested_at DESC LIMIT 1").get();
		db.close();
		assert.equal(row.state, "expired");
		assert.equal(row.snapshot, null);
		const records = security.listCapabilitySecurityRecords();
		assert.ok(records.audit.some((event) => event.eventType === "approval.content_stale"));
		await assert.rejects(() => access(join(paths.dataDir, "file-snapshots", row.id)), { code: "ENOENT" });
	} finally {
		delete process.env.AETHER_DIR;
		await rm(isolatedData, { recursive: true, force: true });
	}
}, 60_000);

test("denied approval does not create a snapshot", async () => {
	const isolatedData = await mkdtemp(join(tmpdir(), "aether-write-denied-test-"));
	const workspace = join(isolatedData, "workspace");
	const configDir = join(workspace, "config");
	process.env.AETHER_DIR = join(isolatedData, "data");
	try {
		await mkdir(configDir, { recursive: true });
		const target = join(configDir, ".zshrc");
		await writeFile(target, "original", "utf8");
		const [{ initializeNodeDatabase }, security, gateway, settings, paths] = await Promise.all([
			import("../dist/database.js"),
			import("../dist/authorization-ops.js"),
			import("../dist/agent/capability-gateway.js"),
			import("../dist/conversation-config.js"),
			import("../dist/paths.js"),
		]);
		await initializeNodeDatabase();
		await settings.updateAppSettings({ jev: { defenseMode: "confirm_all" } });
		const mandateId = await security.beginExecutionMandate({ source: "test-write", cwd: workspace, objective: "write a workspace file", codingMode: true });
		const tools = await gateway.createPiCodingCapabilityTools(await realpath(workspace), mandateId, async () => false);
		const write = tools.find((tool) => tool.name === "write");
		assert.ok(write);
		await assert.rejects(() => write.execute("call-denied", { path: "config/.zshrc", content: "agent write" }), /denied or unavailable/);
		assert.equal(await readFile(target, "utf8"), "original");
		const db = new DatabaseSync(paths.databasePath);
		const row = db.prepare("SELECT id, state, snapshot_path AS snapshot FROM action_authorizations WHERE action='write_file' ORDER BY requested_at DESC LIMIT 1").get();
		db.close();
		assert.notEqual(row.state, "succeeded");
		assert.equal(row.snapshot, null);
		await assert.rejects(() => access(join(paths.dataDir, "file-snapshots", row.id)), { code: "ENOENT" });
	} finally {
		delete process.env.AETHER_DIR;
		await rm(isolatedData, { recursive: true, force: true });
	}
}, 60_000);
