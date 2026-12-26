import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, vi } from "vitest";

test("isProtectedMacosApp protects critical system and host apps", async () => {
	const { isProtectedMacosApp } = await import("../dist/agent/macos-tools.js");
	for (const app of ["Finder", "finder.app", "Dock", "WindowServer", "AetherOS", "Electron", "kernel_task", "launchd", ""]) {
		assert.equal(isProtectedMacosApp(app), true, `Expected ${app} to be protected`);
	}
	for (const app of ["Google Chrome", "Safari", "Slack", "Spotify"]) {
		assert.equal(isProtectedMacosApp(app), false, `Expected ${app} to be allowed`);
	}
});

test("macos tools enforce mandate authorization, approval gates, and proactive memory card dedupe", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-macos-tools-test-"));
	const dataDir = join(isolated, "data");
	const workspace = join(isolated, "workspace");
	const previousHome = process.env.HOME;
	process.env.AETHER_DIR = dataDir;
	process.env.HOME = isolated;
	try {
		vi.resetModules();
		await Promise.all([mkdir(dataDir, { recursive: true }), mkdir(workspace, { recursive: true })]);
		const [{ initializeNodeDatabase }, auth, macosTools, storage] = await Promise.all([
			import("../dist/database.js"),
			import("../dist/authorization-ops.js"),
			import("../dist/agent/macos-tools.js"),
			import("../dist/storage.js"),
		]);
		await initializeNodeDatabase();
		const mandateId = await auth.beginExecutionMandate({ source: "macos-tools-test", cwd: workspace, objective: "Test macOS tools", codingMode: true });

		const approvalCalls = [];
		const tools = macosTools.createMacosTools(workspace, mandateId, async (req) => {
			approvalCalls.push(req);
			return false;
		});
		const byName = new Map(tools.map((t) => [t.name, t]));

		// 1. Read-only system snapshot succeeds and writes World Model observation
		const snapResult = await byName.get("macos_system_snapshot").execute("call-1", { topLimit: 3 });
		assert.notEqual(snapResult.isError, true);
		const snapJson = JSON.parse(snapResult.content[0].text);
		assert.ok(snapJson.memory && snapJson.memory.totalBytes > 0);
		assert.ok(snapJson.observationId);

		// 2. Quit protected app is refused immediately before approval
		const protectedRes = await byName.get("macos_quit_app").execute("call-2", { appName: "Finder" });
		assert.equal(protectedRes.isError, true);
		assert.equal(approvalCalls.length, 0);

		// 3. Quit normal app asks approval and stops when declined
		const quitDeclined = await byName.get("macos_quit_app").execute("call-3", { appName: "Calculator", reason: "test" });
		assert.equal(quitDeclined.isError, true);
		assert.equal(approvalCalls.length, 1);
		assert.equal(approvalCalls[0].toolName, "macos_quit_app");
		assert.equal(approvalCalls[0].allowRemember, false);

		// 4. Shortcut run asks approval and stops when declined
		const shortcutDeclined = await byName.get("macos_shortcut_run").execute("call-4", { name: "DemoShortcut" });
		assert.equal(shortcutDeclined.isError, true);
		assert.equal(approvalCalls.length, 2);
		assert.equal(approvalCalls[1].toolName, "macos_shortcut_run");

		// 5. Proactive Action Card dedupe + cooldown
		const created = storage.upsertProactiveActionCard({
			id: "macos-memory-pressure-diag",
			title: "Memory low",
			summary: "Top: Chrome",
			actionType: "memory_pressure_diag",
			payload: { cwd: workspace },
		});
		assert.equal(created, true);
		const dup = storage.upsertProactiveActionCard({
			id: "macos-memory-pressure-diag",
			title: "Memory low updated",
			summary: "Top: Chrome, Slack",
			actionType: "memory_pressure_diag",
			payload: { cwd: workspace },
		});
		assert.equal(dup, false);
		assert.equal(storage.getActionCard("macos-memory-pressure-diag").title, "Memory low updated");
		assert.equal(storage.dismissActionCard("macos-memory-pressure-diag"), true);
		const blockedByCooldown = storage.upsertProactiveActionCard({
			id: "macos-memory-pressure-diag",
			title: "Memory low again",
			summary: "Should wait",
			actionType: "memory_pressure_diag",
			payload: { cwd: workspace },
			cooldownMs: 60_000,
		});
		assert.equal(blockedByCooldown, false);
	} finally {
		delete process.env.AETHER_DIR;
		if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
		await rm(isolated, { recursive: true, force: true });
	}
});
