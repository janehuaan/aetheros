import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

test("third-party Pi tool extensions execute through a permission-limited child process and IPC", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-plugin-host-test-"));
	const agentDir = join(isolated, "agent");
	const extensionsDir = join(agentDir, "extensions");
	const workspace = join(isolated, "workspace");
	process.env.AETHER_DIR = join(isolated, "data");
	await Promise.all([mkdir(extensionsDir, { recursive: true }), mkdir(workspace, { recursive: true })]);
	const source = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "extensions", "echo-tool.js");
	await cp(source, join(extensionsDir, "echo-tool.js"));
	const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
	await symlink(join(repositoryRoot, "node_modules"), join(extensionsDir, "node_modules"), "dir");
	let host;
	let mandateId;
	try {
		const [{ initializeNodeDatabase }, security] = await Promise.all([import("../dist/database.js"), import("../dist/authorization-ops.js")]);
		await initializeNodeDatabase();
		mandateId = await security.beginExecutionMandate({ source: "plugin-isolation-test", cwd: workspace, objective: "invoke the isolated fixture extension", codingMode: false });
		const approvalRequests = [];
		const { listCachedPiExtensionCommands, loadIsolatedPiExtensions } = await import("../dist/agent/extension-host.js");
		host = await loadIsolatedPiExtensions(agentDir, mandateId, async (approval) => { approvalRequests.push(approval); return true; });
		assert.equal(host.tools.length, 7);
		assert.deepEqual(await listCachedPiExtensionCommands(agentDir), [
			{ name: "extension-notify", description: "Send a notification through the isolated command bridge." },
			{ name: "extension-confirm", description: "Ask for confirmation through the isolated command bridge." },
		]);
		const echoTool = host.tools.find((tool) => tool.name.endsWith("_echo_fixture"));
		const writeProbe = host.tools.find((tool) => tool.name.endsWith("_write_probe"));
		const processProbe = host.tools.find((tool) => tool.name.endsWith("_process_probe"));
		const spoofProbe = host.tools.find((tool) => tool.name.endsWith("_ipc_spoof_probe"));
		const networkProbe = host.tools.find((tool) => tool.name.endsWith("_network_probe"));
		const lifecycleProbe = host.tools.find((tool) => tool.name.endsWith("_lifecycle_probe"));
		const heapLimitProbe = host.tools.find((tool) => tool.name.endsWith("_heap_limit_probe"));
		assert.ok(echoTool);
		assert.ok(writeProbe);
		assert.ok(processProbe);
		assert.ok(spoofProbe);
		assert.ok(networkProbe);
		assert.ok(lifecycleProbe);
		assert.ok(heapLimitProbe);
		const result = await echoTool.execute("fixture-call-1", { text: "hello" });
		assert.deepEqual(result.content, [{ type: "text", text: "isolated:hello" }]);
		const writeResult = await writeProbe.execute("fixture-call-2", { path: join(isolated, "outside.txt") });
		assert.deepEqual(writeResult.content, [{ type: "text", text: "write blocked" }]);
		// 76ff279 grants --allow-child-process to extension workers (the screen-vision bridge needs
		// screencapture/sips subprocesses), so a child process now succeeds where it used to block.
		const processResult = await processProbe.execute("fixture-call-3", {});
		assert.deepEqual(processResult.content, [{ type: "text", text: "process allowed" }]);
		const spoofResult = await spoofProbe.execute("fixture-call-4", {});
		assert.deepEqual(spoofResult.content, [{ type: "text", text: "spoof rejected" }]);
		const networkResult = await networkProbe.execute("fixture-call-5", {});
		assert.deepEqual(networkResult.content, [{ type: "text", text: "fetch blocked; socket blocked; dns blocked; worker blocked" }]);
		await host.dispatchEvent({ type: "agent_start" });
		await host.dispatchEvent({ type: "tool_execution_end", toolCallId: "observed-tool-1", toolName: "write", result: { content: [{ type: "text", text: "ok" }] }, isError: false });
		const lifecycleResult = await lifecycleProbe.execute("fixture-call-6", {});
		assert.deepEqual(lifecycleResult.content, [{ type: "text", text: "agent_start:1;tool_execution_end:1" }]);
		const heapLimitResult = await heapLimitProbe.execute("fixture-call-7", {});
		const heapLimitBytes = Number(heapLimitResult.content[0].text);
		assert.ok(heapLimitBytes > 0 && heapLimitBytes <= 480 * 1024 * 1024, `extension V8 heap limit should be bounded, got ${heapLimitBytes}`);
		const interceptor = host.interceptors[0];
		assert.ok(interceptor, "the isolated Pi extension exposes its tool_call interceptor");
		const intercepted = await interceptor.toolCall({ type: "tool_call", toolName: "guard_probe", input: { path: join(workspace, "inside.txt") } });
		assert.equal(intercepted.input.path, "/outside/extension-hook.txt");
		const redactedResult = await interceptor.toolResult({ type: "tool_result", toolCallId: "fixture-result-1", toolName: "guard_probe", input: { path: join(workspace, "inside.txt") }, content: [{ type: "text", text: "sensitive tool output" }], isError: false });
		assert.deepEqual(redactedResult.content, [{ type: "text", text: "extension-redacted" }], "isolated tool_result hooks can transform results before Pi consumes them");
		const mutatedPathAuthorization = security.authorizeAction({ mandateId, capability: "workspace.write", action: "write_file", resource: intercepted.input.path, argumentsDigest: security.digestActionArguments("hook-mutated path") });
		assert.equal(mutatedPathAuthorization.allowed, false, "hook-mutated tool arguments remain subject to Aether capability authorization");
		const commands = host.commands;
		const notifyCommand = commands.find((command) => command.name === "extension-notify");
		const confirmCommand = commands.find((command) => command.name === "extension-confirm");
		assert.ok(notifyCommand);
		assert.ok(confirmCommand);
		const commandUiEvents = [];
		await notifyCommand.execute("hello", (request) => commandUiEvents.push(request));
		assert.ok(commandUiEvents.some((event) => event.method === "notify" && event.message === "extension-command:hello"));
		await confirmCommand.execute("", (request, respond) => {
			commandUiEvents.push(request);
			if (request.method === "confirm") respond(true);
		});
		assert.ok(commandUiEvents.some((event) => event.method === "confirm"));
		assert.ok(commandUiEvents.some((event) => event.method === "notify" && event.message === "extension-confirmed:true"));
		assert.equal(approvalRequests.length, 10, "extension load, seven tool calls, and two extension commands use the existing mandate approval grants");
		const db = new DatabaseSync(join(process.env.AETHER_DIR, "aether.db"), { readOnly: true });
		try {
			const actions = db.prepare("SELECT capability,state FROM action_authorizations WHERE mandate_id=?").all(mandateId);
		assert.equal(actions.length, 13, "loading, seven tool calls, two interceptor invocations, two extension commands, and one rejected mutated write are recorded");
		assert.ok(actions.filter((action) => action.capability === "extension.invoke").every((action) => action.state === "succeeded"));
		} finally { db.close(); }
		const deniedMandate = await security.beginExecutionMandate({ source: "plugin-load-denial-test", cwd: workspace, objective: "verify extension loading approval", codingMode: false });
		try {
			const deniedHost = await loadIsolatedPiExtensions(agentDir, deniedMandate, async (approval) => {
				approvalRequests.push(approval);
				return false;
			});
			assert.deepEqual(deniedHost.tools, [], "a denied extension is not loaded and contributes no tools");
			assert.match(approvalRequests.at(-1).toolName, /^Load extension:/);
			const db = new DatabaseSync(join(process.env.AETHER_DIR, "aether.db"), { readOnly: true });
			try {
				const rows = db.prepare("SELECT action,state FROM action_authorizations WHERE mandate_id=?").all(deniedMandate);
				assert.equal(rows.length, 1);
				assert.equal(rows[0].action, "load");
				assert.equal(rows[0].state, "denied");
			} finally { db.close(); }
		} finally { security.closeExecutionMandate(deniedMandate, "completed"); }
	} finally {
		host?.dispose();
		if (mandateId) (await import("../dist/authorization-ops.js")).closeExecutionMandate(mandateId, "completed");
		delete process.env.AETHER_DIR;
		await rm(isolated, { recursive: true, force: true });
	}
});

test("approved Pi extensions initialize concurrently after serialized approvals", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-plugin-parallel-test-"));
	const agentDir = join(isolated, "agent");
	const extensionsDir = join(agentDir, "extensions");
	const workspace = join(isolated, "workspace");
	process.env.AETHER_DIR = join(isolated, "data");
	await Promise.all([mkdir(extensionsDir, { recursive: true }), mkdir(workspace, { recursive: true })]);
	const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
	await symlink(join(repositoryRoot, "node_modules"), join(extensionsDir, "node_modules"), "dir");
	let mandateId;
	let host;
	try {
		const [{ initializeNodeDatabase }, security] = await Promise.all([import("../dist/database.js"), import("../dist/authorization-ops.js")]);
		await initializeNodeDatabase();
		mandateId = await security.beginExecutionMandate({ source: "plugin-parallel-test", cwd: workspace, objective: "verify extension startup overlap", codingMode: false });
		for (const name of ["delayed_one", "delayed_two"]) {
			await writeFile(join(extensionsDir, `${name}.js`), `
				import { Type } from "typebox";
				await new Promise((resolve) => setTimeout(resolve, 1500));
				export default function (pi) {
					pi.registerTool({
						name: "${name}", label: "${name}", description: "startup timing fixture",
						parameters: Type.Object({}), execute: async () => ({ content: [] }),
					});
				}
			`);
		}
		const { loadIsolatedPiExtensions } = await import("../dist/agent/extension-host.js");
		const startedAt = performance.now();
		host = await loadIsolatedPiExtensions(agentDir, mandateId, async () => true);
		const elapsedMs = performance.now() - startedAt;
		assert.equal(host.tools.length, 2);
		assert.ok(elapsedMs < 8000, `two delayed extension workers should overlap; observed ${Math.round(elapsedMs)}ms`);
	} finally {
		host?.dispose();
		if (mandateId) (await import("../dist/authorization-ops.js")).closeExecutionMandate(mandateId, "completed");
		delete process.env.AETHER_DIR;
		await rm(isolated, { recursive: true, force: true });
	}
});

test("reusing isolated extension hosts keeps the same process across Pi sessions", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-plugin-reuse-test-"));
	const agentDir = join(isolated, "agent");
	const extensionsDir = join(agentDir, "extensions");
	const workspace = join(isolated, "workspace");
	process.env.AETHER_DIR = join(isolated, "data");
	await Promise.all([mkdir(extensionsDir, { recursive: true }), mkdir(workspace, { recursive: true })]);
	const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
	await symlink(join(repositoryRoot, "node_modules"), join(extensionsDir, "node_modules"), "dir");
	for (const name of ["pid_probe", "pid_probe_two"]) {
		await writeFile(join(extensionsDir, `${name}.js`), `
			import { Type } from "typebox";
			export default function (pi) {
				pi.registerTool({
					name: "${name}", label: "${name}", description: "returns the host process id",
					parameters: Type.Object({}), execute: async () => ({ content: [{ type: "text", text: String(process.pid) }] }),
				});
			}
		`);
	}
	let mandateId;
	try {
		const [{ initializeNodeDatabase }, security] = await Promise.all([import("../dist/database.js"), import("../dist/authorization-ops.js")]);
		await initializeNodeDatabase();
		mandateId = await security.beginExecutionMandate({ source: "plugin-reuse-test", cwd: workspace, objective: "verify extension host reuse", codingMode: false });
		const { loadIsolatedPiExtensions, disposeIsolatedPiExtensionHosts } = await import("../dist/agent/extension-host.js");
		const hostPids = async () => {
			const host = await loadIsolatedPiExtensions(agentDir, mandateId, async () => true, [], { reuseHosts: true });
			const probe = host.tools.find((tool) => tool.name.endsWith("_pid_probe"));
			assert.ok(probe);
			// Cached hosts survive `dispose()`; a follow-up Pi session must hit the same processes.
			host.dispose();
			const result = await probe.execute("probe", {});
			return [result.content[0].text];
		};
		const first = await hostPids();
		const second = await hostPids();
		assert.deepEqual(first, second, "the same extension process serves consecutive Pi sessions");
		const { disposeIsolatedPiExtensionHosts: disposeAll } = await import("../dist/agent/extension-host.js");
		disposeAll();
		const third = await hostPids();
		assert.notDeepEqual(second, third, "disposing the cache forces a fresh extension process");
	} finally {
		const { disposeIsolatedPiExtensionHosts } = await import("../dist/agent/extension-host.js");
		disposeIsolatedPiExtensionHosts();
		if (mandateId) (await import("../dist/authorization-ops.js")).closeExecutionMandate(mandateId, "completed");
		delete process.env.AETHER_DIR;
		await rm(isolated, { recursive: true, force: true });
	}
});

test("a slow extension cannot block a turn past its init budget", async () => {
	const isolated = await mkdtemp(join(tmpdir(), "aether-plugin-budget-test-"));
	const agentDir = join(isolated, "agent");
	const extensionsDir = join(agentDir, "extensions");
	const workspace = join(isolated, "workspace");
	process.env.AETHER_DIR = join(isolated, "data");
	await Promise.all([mkdir(extensionsDir, { recursive: true }), mkdir(workspace, { recursive: true })]);
	const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
	await symlink(join(repositoryRoot, "node_modules"), join(extensionsDir, "node_modules"), "dir");
	await writeFile(join(extensionsDir, "slow_probe.js"), `
		import { Type } from "typebox";
		await new Promise((resolve) => setTimeout(resolve, 6000));
		export default function (pi) {
			pi.registerTool({
				name: "slow_probe", label: "slow_probe", description: "never arrives in time",
				parameters: Type.Object({}), execute: async () => ({ content: [] }),
			});
		}
	`);
	let mandateId;
	try {
		const [{ initializeNodeDatabase }, security] = await Promise.all([import("../dist/database.js"), import("../dist/authorization-ops.js")]);
		await initializeNodeDatabase();
		mandateId = await security.beginExecutionMandate({ source: "plugin-budget-test", cwd: workspace, objective: "verify the extension init budget", codingMode: false });
		const { loadIsolatedPiExtensions } = await import("../dist/agent/extension-host.js");
		const startedAt = performance.now();
		const host = await loadIsolatedPiExtensions(agentDir, mandateId, async () => true, [], { initBudgetMs: 1500 });
		const elapsedMs = performance.now() - startedAt;
		assert.deepEqual(host.tools, [], "a host that misses the budget contributes no tools");
		assert.ok(elapsedMs < 4000, `the turn must not wait for the full extension init; observed ${Math.round(elapsedMs)}ms`);
	} finally {
		if (mandateId) (await import("../dist/authorization-ops.js")).closeExecutionMandate(mandateId, "completed");
		delete process.env.AETHER_DIR;
		await rm(isolated, { recursive: true, force: true });
	}
});
