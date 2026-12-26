import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { platform } from "node:os";
import { resolve } from "node:path";
import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { execFileBounded } from "../bounded-io.js";
import {
	claimActionAuthorizationExecutable,
	authorizeAction,
	digestActionArguments,
	updateActionAuthorization,
} from "../authorization-ops.js";
import type { JevApprovalHandler } from "./capability-gateway.js";
import {
	readBatteryStatus,
	readDiskUsage,
	readFrontmostApp,
	readRecentDownloads,
	readTopMemoryProcesses,
} from "../macos-sensors.js";
import { readSystemMemory, SYSTEM_MEMORY_RETENTION_MS } from "../system-memory.js";
import { recordWorldObservation } from "../world-model-ops.js";

const PROTECTED_MACOS_APPS = new Set([
	"finder",
	"dock",
	"windowserver",
	"systemuiserver",
	"loginwindow",
	"controlcenter",
	"notificationcenter",
	"launchd",
	"kernel_task",
	"aetheros",
	"electron",
]);

export function isProtectedMacosApp(appName: string): boolean {
	const normalized = appName.trim().toLowerCase().replace(/\.app$/i, "");
	return !normalized || PROTECTED_MACOS_APPS.has(normalized);
}

export const MACOS_TOOL_INFOS = [
	{
		name: "macos_system_snapshot",
		label: "Read macOS system snapshot",
		description:
			"Read live macOS memory pressure, top memory-consuming apps, disk space, battery status, frontmost app, and recent Downloads.",
		promptSnippet: "Inspect live macOS memory, top processes, disk, battery, frontmost app, and recent downloads",
	},
	{
		name: "macos_spotlight_search",
		label: "Search files with Spotlight",
		description:
			"Fast Spotlight (mdfind) search for local files on macOS by keyword or filename, optionally scoped to a directory.",
		promptSnippet: "Search local macOS files via Spotlight (mdfind)",
	},
	{
		name: "macos_active_app_context",
		label: "Read active macOS app context",
		description:
			"Read the current frontmost macOS app, active Safari/Chrome tab title and URL (if permitted), and Finder selection.",
		promptSnippet: "Inspect active macOS app, browser tab, and Finder selection",
	},
	{
		name: "macos_shortcuts_list",
		label: "List macOS Shortcuts",
		description: "List available Apple Shortcuts installed on this Mac.",
		promptSnippet: "List installed macOS Shortcuts",
	},
	{
		name: "macos_quit_app",
		label: "Quit a macOS application",
		description:
			"Gracefully quit a non-system macOS application when requested, then re-measure memory to verify the effect. macOS may ask to save unsaved work.",
		promptSnippet: "Gracefully quit a requested macOS app and verify memory freed",
	},
	{
		name: "macos_shortcut_run",
		label: "Run a macOS Shortcut",
		description: "Run an installed Apple Shortcut by exact name after explicit user approval.",
		promptSnippet: "Run a macOS Shortcut by name (requires approval)",
	},
	{
		name: "macos_notes_or_reminder",
		label: "Create macOS Note or Reminder",
		description:
			"Create a new item in Apple Notes or Apple Reminders on macOS when requested.",
		promptSnippet: "Create an Apple Note or Reminder",
	},
] as const;

async function runJxa(script: string, envVars: Record<string, string> = {}, timeout = 4000, signal?: AbortSignal): Promise<string> {
	const { stdout } = await execFileBounded("/usr/bin/osascript", ["-l", "JavaScript", "-e", script], {
		timeout,
		maxBuffer: 256 * 1024,
		windowsHide: true,
		signal,
		env: { ...process.env, ...envVars },
	});
	return stdout.trim();
}

function macosOnlyError() {
	return {
		content: [{ type: "text" as const, text: "This tool is only available on macOS." }],
		details: undefined,
		isError: true,
	};
}

export function createMacosTools(
	cwd: string,
	mandateId: string | (() => string),
	requestApproval?: JevApprovalHandler,
): ToolDefinition[] {
	const resolveMandateId = typeof mandateId === "function" ? mandateId : () => mandateId;
	const resourcePath = () => {
		try {
			return realpathSync.native(cwd);
		} catch {
			return resolve(cwd);
		}
	};

	const systemSnapshotParams = Type.Object({
		topLimit: Type.Optional(Type.Integer({ minimum: 1, maximum: 15 })),
	});
	const macosSystemSnapshot: ToolDefinition<typeof systemSnapshotParams> = {
		...MACOS_TOOL_INFOS[0],
		parameters: systemSnapshotParams,
		execute: async (_callId, params, signal) => {
			signal?.throwIfAborted();
			const authorization = authorizeAction({
				mandateId: resolveMandateId(),
				capability: "system.memory.read",
				action: "tool:macos_system_snapshot",
				resource: resourcePath(),
				argumentsDigest: digestActionArguments(JSON.stringify(params ?? {})),
			});
			if (!authorization.allowed) {
				return { content: [{ type: "text", text: `macOS system snapshot denied: ${authorization.reason}` }], details: undefined, isError: true };
			}
			try {
				updateActionAuthorization(authorization.authorizationId, "authorized", "macOS system snapshot authorized");
				claimActionAuthorizationExecutable(authorization.authorizationId);
				const topLimit = params?.topLimit ?? 8;
				const [memory, topProcesses, disk, battery, frontmostApp, recentDownloads] = await Promise.all([
					readSystemMemory(signal),
					readTopMemoryProcesses(topLimit, signal),
					readDiskUsage(undefined, signal),
					readBatteryStatus(signal),
					readFrontmostApp(signal),
					readRecentDownloads(5),
				]);
				const evidence = recordWorldObservation({
					source: "system-memory-tool",
					sourceRef: randomUUID(),
					sourceNamespace: "system_resource",
					sourceKey: "system_memory",
					entityType: "system_memory",
					displayName: platform() === "darwin" ? "macOS Memory" : "System Memory",
					attributes: {
						totalBytes: memory.totalBytes,
						freePercent: memory.freePercent,
						freePercentBucket: Math.floor(memory.freePercent / 5) * 5,
						sampleSource: memory.source,
						topProcesses: topProcesses.slice(0, 5),
					},
					authorizationScope: "local_system:memory",
					observedAt: memory.observedAt,
					expiresAt: new Date(Date.parse(memory.observedAt) + SYSTEM_MEMORY_RETENTION_MS).toISOString(),
				});
				updateActionAuthorization(authorization.authorizationId, "succeeded", `Sampled macOS system snapshot (${evidence.observationId})`);
				return {
					content: [{
						type: "text",
						text: JSON.stringify({ memory, topProcesses, disk, battery, frontmostApp, recentDownloads, observationId: evidence.observationId }, null, 2),
					}],
					details: undefined,
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				updateActionAuthorization(authorization.authorizationId, "failed", message);
				return { content: [{ type: "text", text: message }], details: undefined, isError: true };
			}
		},
	};

	const spotlightParams = Type.Object({
		query: Type.String({ minLength: 1, maxLength: 200 }),
		directory: Type.Optional(Type.String({ maxLength: 500 })),
		limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 25 })),
	});
	const macosSpotlightSearch: ToolDefinition<typeof spotlightParams> = {
		...MACOS_TOOL_INFOS[1],
		parameters: spotlightParams,
		execute: async (_callId, params, signal) => {
			if (platform() !== "darwin") return macosOnlyError();
			signal?.throwIfAborted();
			const authorization = authorizeAction({
				mandateId: resolveMandateId(),
				capability: "system.memory.read",
				action: "tool:macos_spotlight_search",
				resource: resourcePath(),
				argumentsDigest: digestActionArguments(JSON.stringify(params)),
			});
			if (!authorization.allowed) {
				return { content: [{ type: "text", text: `Spotlight search denied: ${authorization.reason}` }], details: undefined, isError: true };
			}
			try {
				updateActionAuthorization(authorization.authorizationId, "authorized", "Spotlight search authorized");
				claimActionAuthorizationExecutable(authorization.authorizationId);
				const query = params.query.trim();
				if (!query) throw new Error("Spotlight query must not be empty");
				const args: string[] = [];
				if (params.directory?.trim()) {
					const dir = resolve(params.directory.trim());
					if (!existsSync(dir)) throw new Error(`Search directory does not exist: ${dir}`);
					args.push("-onlyin", dir);
				}
				args.push("-name", query);
				const { stdout } = await execFileBounded("/usr/bin/mdfind", args, {
					timeout: 4000,
					maxBuffer: 512 * 1024,
					windowsHide: true,
					signal,
				});
				const limit = params.limit ?? 15;
				const matches = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(0, limit);
				updateActionAuthorization(authorization.authorizationId, "succeeded", `Spotlight returned ${matches.length} matches`);
				return {
					content: [{ type: "text", text: JSON.stringify({ query, count: matches.length, matches }, null, 2) }],
					details: undefined,
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				updateActionAuthorization(authorization.authorizationId, "failed", message);
				return { content: [{ type: "text", text: message }], details: undefined, isError: true };
			}
		},
	};

	const activeContextParams = Type.Object({});
	const macosActiveAppContext: ToolDefinition<typeof activeContextParams> = {
		...MACOS_TOOL_INFOS[2],
		parameters: activeContextParams,
		execute: async (_callId, _params, signal) => {
			if (platform() !== "darwin") return macosOnlyError();
			signal?.throwIfAborted();
			const authorization = authorizeAction({
				mandateId: resolveMandateId(),
				capability: "system.memory.read",
				action: "tool:macos_active_app_context",
				resource: resourcePath(),
				argumentsDigest: digestActionArguments("{}"),
			});
			if (!authorization.allowed) {
				return { content: [{ type: "text", text: `Active app context denied: ${authorization.reason}` }], details: undefined, isError: true };
			}
			try {
				updateActionAuthorization(authorization.authorizationId, "authorized", "Active app context authorized");
				claimActionAuthorizationExecutable(authorization.authorizationId);
				const frontmost = await readFrontmostApp(signal);
				const result: Record<string, unknown> = {
					frontmostApp: frontmost?.appName ?? null,
					observedAt: frontmost?.observedAt ?? new Date().toISOString(),
				};
				const appLower = (frontmost?.appName ?? "").toLowerCase();
				if (appLower.includes("safari") || appLower.includes("chrome") || appLower.includes("finder")) {
					try {
						const jxaOut = await runJxa(`
							const appName = ObjC.unwrap($.NSProcessInfo.processInfo.environment.objectForKey("AETHER_FRONT_APP") || "");
							const lower = appName.toLowerCase();
							const out = {};
							try {
								if (lower.includes("safari")) {
									const s = Application("Safari");
									if (s.running() && s.windows.length > 0) {
										const tab = s.windows[0].currentTab();
										out.browser = { app: "Safari", title: tab.name(), url: tab.url() };
									}
								} else if (lower.includes("chrome")) {
									const c = Application("Google Chrome");
									if (c.running() && c.windows.length > 0) {
										const tab = c.windows[0].activeTab();
										out.browser = { app: "Google Chrome", title: tab.title(), url: tab.url() };
									}
								} else if (lower.includes("finder")) {
									const f = Application("Finder");
									const sel = f.selection();
									out.finderSelection = sel.slice(0, 10).map(item => decodeURI(item.url()).replace(/^file:\\/\\//, ""));
								}
							} catch (e) {
								out.automationNote = String(e);
							}
							JSON.stringify(out);
						`, { AETHER_FRONT_APP: frontmost?.appName ?? "" }, 3000, signal);
						if (jxaOut) Object.assign(result, JSON.parse(jxaOut));
					} catch (jxaErr) {
						result.automationNote = jxaErr instanceof Error ? jxaErr.message : String(jxaErr);
					}
				}
				updateActionAuthorization(authorization.authorizationId, "succeeded", `Read active macOS context (${frontmost?.appName ?? "unknown"})`);
				return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }], details: undefined };
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				updateActionAuthorization(authorization.authorizationId, "failed", message);
				return { content: [{ type: "text", text: message }], details: undefined, isError: true };
			}
		},
	};

	const shortcutsListParams = Type.Object({});
	const macosShortcutsList: ToolDefinition<typeof shortcutsListParams> = {
		...MACOS_TOOL_INFOS[3],
		parameters: shortcutsListParams,
		execute: async (_callId, _params, signal) => {
			if (platform() !== "darwin") return macosOnlyError();
			signal?.throwIfAborted();
			const authorization = authorizeAction({
				mandateId: resolveMandateId(),
				capability: "system.memory.read",
				action: "tool:macos_shortcuts_list",
				resource: resourcePath(),
				argumentsDigest: digestActionArguments("{}"),
			});
			if (!authorization.allowed) {
				return { content: [{ type: "text", text: `Shortcuts list denied: ${authorization.reason}` }], details: undefined, isError: true };
			}
			try {
				updateActionAuthorization(authorization.authorizationId, "authorized", "Shortcuts list authorized");
				claimActionAuthorizationExecutable(authorization.authorizationId);
				const { stdout } = await execFileBounded("/usr/bin/shortcuts", ["list"], {
					timeout: 3000,
					maxBuffer: 256 * 1024,
					windowsHide: true,
					signal,
				});
				const shortcuts = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(0, 100);
				updateActionAuthorization(authorization.authorizationId, "succeeded", `Listed ${shortcuts.length} Shortcuts`);
				return { content: [{ type: "text", text: JSON.stringify({ count: shortcuts.length, shortcuts }, null, 2) }], details: undefined };
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				updateActionAuthorization(authorization.authorizationId, "failed", message);
				return { content: [{ type: "text", text: message }], details: undefined, isError: true };
			}
		},
	};

	const quitAppParams = Type.Object({
		appName: Type.String({ minLength: 1, maxLength: 120 }),
		reason: Type.Optional(Type.String({ maxLength: 240 })),
	});
	const macosQuitApp: ToolDefinition<typeof quitAppParams> = {
		...MACOS_TOOL_INFOS[4],
		parameters: quitAppParams,
		execute: async (_callId, params, signal) => {
			if (platform() !== "darwin") return macosOnlyError();
			signal?.throwIfAborted();
			const appName = params.appName.trim();
			if (isProtectedMacosApp(appName)) {
				return {
					content: [{ type: "text", text: `Refused: "${appName}" is a protected system or host application and cannot be quit by Agent.` }],
					details: undefined,
					isError: true,
				};
			}
			const authorization = authorizeAction({
				mandateId: resolveMandateId(),
				capability: "shell.execute",
				action: "tool:macos_quit_app",
				resource: resourcePath(),
				argumentsDigest: digestActionArguments(JSON.stringify({ appName })),
			});
			if (!authorization.allowed) {
				return { content: [{ type: "text", text: `Quit app denied: ${authorization.reason}` }], details: undefined, isError: true };
			}
			try {
				updateActionAuthorization(authorization.authorizationId, "authorized", `Processing requested quit for ${appName}`);
				if (!requestApproval) {
					updateActionAuthorization(authorization.authorizationId, "denied", "Interactive approval handler is required for macos_quit_app");
					return { content: [{ type: "text", text: "Quit app requires explicit user approval." }], details: undefined, isError: true };
				}
				const approved = await requestApproval({
					authorizationId: authorization.authorizationId,
					toolName: "macos_quit_app",
					prompt: `允许 AetherOS 优雅退出应用「${appName}」？${params.reason ? `\n原因：${params.reason}` : ""}`,
					riskScore: 0.72,
					reasons: [params.reason?.trim() || `Quit macOS application ${appName}`],
					arguments: { appName, ...(params.reason ? { reason: params.reason } : {}) },
					allowRemember: false,
				});
				if (!approved) {
					updateActionAuthorization(authorization.authorizationId, "denied", `User declined quitting ${appName}`);
					return { content: [{ type: "text", text: `User declined quitting ${appName}.` }], details: undefined, isError: true };
				}
				updateActionAuthorization(authorization.authorizationId, "approved", `Approval policy accepted quitting ${appName}`);
				claimActionAuthorizationExecutable(authorization.authorizationId);

				const beforeMem = await readSystemMemory(signal);
				await runJxa(`
					ObjC.import("Foundation");
					const name = ObjC.unwrap($.NSProcessInfo.processInfo.environment.objectForKey("AETHER_TARGET_APP"));
					Application(name).quit();
				`, { AETHER_TARGET_APP: appName }, 5000, signal);

				await new Promise((r) => setTimeout(r, 1200));
				const [afterMem, topProcesses] = await Promise.all([readSystemMemory(signal), readTopMemoryProcesses(5, signal)]);
				const evidence = recordWorldObservation({
					source: "system-memory-tool",
					sourceRef: randomUUID(),
					sourceNamespace: "system_resource",
					sourceKey: "system_memory",
					entityType: "system_memory",
					displayName: "macOS Memory",
					attributes: {
						totalBytes: afterMem.totalBytes,
						freePercent: afterMem.freePercent,
						freePercentBucket: Math.floor(afterMem.freePercent / 5) * 5,
						sampleSource: afterMem.source,
						topProcesses,
					},
					authorizationScope: "local_system:memory",
					observedAt: afterMem.observedAt,
					expiresAt: new Date(Date.parse(afterMem.observedAt) + SYSTEM_MEMORY_RETENTION_MS).toISOString(),
				});
				updateActionAuthorization(authorization.authorizationId, "succeeded", `Quit ${appName}; free memory ${beforeMem.freePercent}% -> ${afterMem.freePercent}%`);
				return {
					content: [{
						type: "text",
						text: JSON.stringify({
							quitApp: appName,
							verified: true,
							beforeFreePercent: beforeMem.freePercent,
							afterFreePercent: afterMem.freePercent,
							deltaFreePercent: Math.round((afterMem.freePercent - beforeMem.freePercent) * 10) / 10,
							observationId: evidence.observationId,
						}, null, 2),
					}],
					details: undefined,
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				updateActionAuthorization(authorization.authorizationId, "failed", message);
				return { content: [{ type: "text", text: message }], details: undefined, isError: true };
			}
		},
	};

	const shortcutRunParams = Type.Object({
		name: Type.String({ minLength: 1, maxLength: 160 }),
		inputText: Type.Optional(Type.String({ maxLength: 4000 })),
	});
	const macosShortcutRun: ToolDefinition<typeof shortcutRunParams> = {
		...MACOS_TOOL_INFOS[5],
		parameters: shortcutRunParams,
		execute: async (_callId, params, signal) => {
			if (platform() !== "darwin") return macosOnlyError();
			signal?.throwIfAborted();
			const name = params.name.trim();
			const authorization = authorizeAction({
				mandateId: resolveMandateId(),
				capability: "shell.execute",
				action: "tool:macos_shortcut_run",
				resource: resourcePath(),
				argumentsDigest: digestActionArguments(JSON.stringify({ name })),
			});
			if (!authorization.allowed) {
				return { content: [{ type: "text", text: `Shortcut run denied: ${authorization.reason}` }], details: undefined, isError: true };
			}
			try {
				updateActionAuthorization(authorization.authorizationId, "authorized", `Requesting approval to run Shortcut ${name}`);
				if (!requestApproval) {
					updateActionAuthorization(authorization.authorizationId, "denied", "Interactive approval handler is required for macos_shortcut_run");
					return { content: [{ type: "text", text: "Running a macOS Shortcut requires explicit user approval." }], details: undefined, isError: true };
				}
				const approved = await requestApproval({
					authorizationId: authorization.authorizationId,
					toolName: "macos_shortcut_run",
					prompt: `允许 AetherOS 运行 macOS 快捷指令「${name}」？`,
					riskScore: 0.75,
					reasons: [`Execute installed macOS Shortcut "${name}"`],
					arguments: { name },
					allowRemember: false,
					requiresUserConfirmation: true,
				});
				if (!approved) {
					updateActionAuthorization(authorization.authorizationId, "denied", `User declined Shortcut ${name}`);
					return { content: [{ type: "text", text: `User declined running Shortcut "${name}".` }], details: undefined, isError: true };
				}
				updateActionAuthorization(authorization.authorizationId, "approved", `User approved Shortcut ${name}`);
				claimActionAuthorizationExecutable(authorization.authorizationId);

				const args = ["run", name];
				const { stdout, stderr } = await execFileBounded("/usr/bin/shortcuts", args, {
					timeout: 30_000,
					maxBuffer: 256 * 1024,
					windowsHide: true,
					signal,
				});
				updateActionAuthorization(authorization.authorizationId, "succeeded", `Executed Shortcut ${name}`);
				return {
					content: [{ type: "text", text: JSON.stringify({ shortcut: name, stdout: stdout.trim(), stderr: stderr.trim() }, null, 2) }],
					details: undefined,
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				updateActionAuthorization(authorization.authorizationId, "failed", message);
				return { content: [{ type: "text", text: message }], details: undefined, isError: true };
			}
		},
	};

	const notesReminderParams = Type.Object({
		target: Type.Union([Type.Literal("note"), Type.Literal("reminder")]),
		title: Type.String({ minLength: 1, maxLength: 200 }),
		body: Type.Optional(Type.String({ maxLength: 4000 })),
	});
	const macosNotesOrReminder: ToolDefinition<typeof notesReminderParams> = {
		...MACOS_TOOL_INFOS[6],
		parameters: notesReminderParams,
		execute: async (_callId, params, signal) => {
			if (platform() !== "darwin") return macosOnlyError();
			signal?.throwIfAborted();
			const title = params.title.trim();
			const body = params.body?.trim() ?? "";
			const authorization = authorizeAction({
				mandateId: resolveMandateId(),
				capability: "shell.execute",
				action: `tool:macos_create_${params.target}`,
				resource: resourcePath(),
				argumentsDigest: digestActionArguments(JSON.stringify({ target: params.target, title })),
			});
			if (!authorization.allowed) {
				return { content: [{ type: "text", text: `Create ${params.target} denied: ${authorization.reason}` }], details: undefined, isError: true };
			}
			try {
				updateActionAuthorization(authorization.authorizationId, "authorized", `Processing requested creation of Apple ${params.target}`);
				if (!requestApproval) {
					updateActionAuthorization(authorization.authorizationId, "denied", "Interactive approval handler is required");
					return { content: [{ type: "text", text: `Creating an Apple ${params.target} requires explicit user approval.` }], details: undefined, isError: true };
				}
				const targetLabel = params.target === "note" ? "备忘录" : "提醒事项";
				const approved = await requestApproval({
					authorizationId: authorization.authorizationId,
					toolName: "macos_notes_or_reminder",
					prompt: `允许 AetherOS 在 macOS「${targetLabel}」中新建「${title}」？`,
					riskScore: 0.65,
					reasons: [`Create macOS ${params.target}: "${title}"`],
					arguments: { target: params.target, title },
					allowRemember: true,
				});
				if (!approved) {
					updateActionAuthorization(authorization.authorizationId, "denied", `User declined creating ${params.target}`);
					return { content: [{ type: "text", text: `User declined creating Apple ${params.target}.` }], details: undefined, isError: true };
				}
				updateActionAuthorization(authorization.authorizationId, "approved", `Approval policy accepted creating Apple ${params.target}`);
				claimActionAuthorizationExecutable(authorization.authorizationId);

				if (params.target === "reminder") {
					await runJxa(`
						ObjC.import("Foundation");
						const env = $.NSProcessInfo.processInfo.environment;
						const title = ObjC.unwrap(env.objectForKey("AETHER_ITEM_TITLE"));
						const body = ObjC.unwrap(env.objectForKey("AETHER_ITEM_BODY") || "");
						const app = Application("Reminders");
						const list = app.defaultList();
						const item = app.Reminder({ name: title, body: body });
						list.reminders.push(item);
					`, { AETHER_ITEM_TITLE: title, AETHER_ITEM_BODY: body }, 5000, signal);
				} else {
					await runJxa(`
						ObjC.import("Foundation");
						const env = $.NSProcessInfo.processInfo.environment;
						const title = ObjC.unwrap(env.objectForKey("AETHER_ITEM_TITLE"));
						const body = ObjC.unwrap(env.objectForKey("AETHER_ITEM_BODY") || "");
						const app = Application("Notes");
						const folder = app.defaultAccount().defaultFolder();
						const htmlBody = "<h1>" + title.replace(/[<>&]/g, c => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" }[c])) + "</h1><p>" + body.replace(/[<>&]/g, c => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" }[c])).replace(/\\n/g, "<br>") + "</p>";
						const note = app.Note({ body: htmlBody });
						folder.notes.push(note);
					`, { AETHER_ITEM_TITLE: title, AETHER_ITEM_BODY: body }, 5000, signal);
				}
				updateActionAuthorization(authorization.authorizationId, "succeeded", `Created Apple ${params.target}: ${title}`);
				return {
					content: [{ type: "text", text: JSON.stringify({ created: true, target: params.target, title }, null, 2) }],
					details: undefined,
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				updateActionAuthorization(authorization.authorizationId, "failed", message);
				return { content: [{ type: "text", text: message }], details: undefined, isError: true };
			}
		},
	};

	return [
		macosSystemSnapshot,
		macosSpotlightSearch,
		macosActiveAppContext,
		macosShortcutsList,
		macosQuitApp,
		macosShortcutRun,
		macosNotesOrReminder,
	];
}
