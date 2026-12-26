import { access as fsAccess, mkdir as fsMkdir, readdir, readFile, realpath, stat, writeFile as fsWriteFile } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Type } from "typebox";
import { parse as parseShellCommand } from "shell-quote";
import { createBashTool, createEditTool, createFindTool, createGrepTool, createLocalBashOperations, createLsTool, createReadTool, createWriteTool, detectSupportedImageMimeTypeFromFile, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { checkJevCommand, checkJevFilePath } from "../jev-ops.js";
import { recordJevAuditEvent } from "../jev-runtime.js";
import { getBackgroundCommand, listBackgroundCommands, startBackgroundCommand } from "./background-bash.js";
import { assertActionAuthorizationExecutable, assertTargetContentFresh, assertTargetHashFresh, authorizeAction, claimActionAuthorizationExecutable, digestActionArguments, readTargetContentHash, updateActionAuthorization, writeFileSnapshot } from "../authorization-ops.js";

const MAX_FILE_BYTES = 1024 * 1024;
const MAX_LIST_ENTRIES = 200;
const MAX_SEARCH_FILES = 2000;
const MAX_SEARCH_RESULTS = 100;
/** One command may stream a lot, but the model never sees more than the result budget. */
const MAX_COMMAND_CAPTURE_BYTES = 1024 * 1024;
const COMMAND_OUTPUT_TRUNCATION_MARKER = Buffer.from("\n[command output truncated at 1 MiB]\n");
const localBashOperations = createLocalBashOperations();

function splitDiffLines(value: string): string[] {
	if (value === "") return [];
	return value.endsWith("\n") ? value.slice(0, -1).split("\n") : value.split("\n");
}

/** Build a compact decision brief for a file mutation approval card. */
async function summarizeFileMutation(path: string, newContent: string, oldHash: string | null): Promise<Record<string, unknown>> {
	const existed = oldHash !== null;
	const newLines = splitDiffLines(newContent);
	const summary: Record<string, unknown> = { existed, newContentHash: digestActionArguments(newContent), newLineCount: newLines.length };
	let oldContent: string | null = null;
	if (existed) {
		try {
			const info = await stat(path);
			if (info.isFile() && info.size <= MAX_FILE_BYTES) oldContent = await readFile(path, "utf8");
		} catch { /* file vanished between hash and summary; freshness check will decide */ }
	}
	if (!existed || oldContent === null) {
		const preview = newLines.slice(0, 12).map((line) => `+${line}`).join("\n").slice(0, 1200);
		return { ...summary, additions: newLines.length, deletions: 0, diffPreview: preview };
	}
	const oldLines = splitDiffLines(oldContent);
	let start = 0;
	while (start < oldLines.length && start < newLines.length && oldLines[start] === newLines[start]) start += 1;
	let oldEnd = oldLines.length;
	let newEnd = newLines.length;
	while (oldEnd > start && newEnd > start && oldLines[oldEnd - 1] === newLines[newEnd - 1]) { oldEnd -= 1; newEnd -= 1; }
	const oldMid = oldLines.slice(start, oldEnd);
	const newMid = newLines.slice(start, newEnd);
	let additions = newMid.length;
	let deletions = oldMid.length;
	let previewLines: string[] = [];
	if (oldMid.length > 0 && newMid.length > 0 && oldMid.length <= 400 && newMid.length <= 400) {
		const n = oldMid.length;
		const m = newMid.length;
		const table = new Uint16Array((n + 1) * (m + 1));
		for (let i = n - 1; i >= 0; i -= 1) {
			for (let j = m - 1; j >= 0; j -= 1) {
				table[i * (m + 1) + j] = oldMid[i] === newMid[j]
					? table[(i + 1) * (m + 1) + (j + 1)] + 1
					: Math.max(table[(i + 1) * (m + 1) + j], table[i * (m + 1) + (j + 1)]);
			}
		}
		let i = 0;
		let j = 0;
		additions = 0;
		deletions = 0;
		while (i < n && j < m) {
			if (oldMid[i] === newMid[j]) { i += 1; j += 1; }
			else if (table[(i + 1) * (m + 1) + j] >= table[i * (m + 1) + (j + 1)]) { deletions += 1; previewLines.push(`-${oldMid[i]}`); i += 1; }
			else { additions += 1; previewLines.push(`+${newMid[j]}`); j += 1; }
		}
		while (i < n) { deletions += 1; previewLines.push(`-${oldMid[i]}`); i += 1; }
		while (j < m) { additions += 1; previewLines.push(`+${newMid[j]}`); j += 1; }
	} else {
		previewLines = [...oldMid.slice(0, 6).map((line) => `-${line}`), ...newMid.slice(0, 6).map((line) => `+${line}`)];
	}
	const diffPreview = previewLines.length > 16
		? `${previewLines.slice(0, 16).join("\n")}\n… (${previewLines.length - 16} more changed lines)`
		: previewLines.join("\n");
	return { ...summary, additions, deletions, diffPreview: diffPreview.slice(0, 1200) };
}

/** Bound both streamed command updates and the final text returned to Pi. */
export function createBoundedCommandOutputCapture(maxBytes = MAX_COMMAND_CAPTURE_BYTES) {
	if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new Error("Command output limit must be a positive safe integer");
	const marker = COMMAND_OUTPUT_TRUNCATION_MARKER.subarray(0, Math.min(COMMAND_OUTPUT_TRUNCATION_MARKER.length, maxBytes));
	const parts: Buffer[] = [];
	let capturedBytes = 0;
	let truncated = false;
	return {
		write(chunk: Buffer, onOutput?: (data: Buffer) => void): void {
			if (truncated || chunk.length === 0) return;
			const contentLimit = maxBytes - marker.length;
			const keep = chunk.subarray(0, Math.max(0, contentLimit - capturedBytes));
			if (keep.length) {
				parts.push(keep);
				capturedBytes += keep.length;
				onOutput?.(keep);
			}
			if (keep.length < chunk.length) {
				truncated = true;
				parts.push(marker);
				capturedBytes += marker.length;
				onOutput?.(marker);
			}
		},
		result(): string { return Buffer.concat(parts).toString("utf8"); },
		get byteLength(): number { return capturedBytes; },
		get wasTruncated(): boolean { return truncated; },
	};
}

/**
 * Read-only filesystem capabilities confined to the real cwd tree.
 * Symlinks are resolved before every file read; directory search never follows them.
 */
export async function createFilesystemCapabilityTools(cwd: string): Promise<ToolDefinition[]> {
	const root = await realpath(resolve(cwd));
	const rootStat = await stat(root);
	if (!rootStat.isDirectory()) throw new Error(`workspace is not a directory: ${cwd}`);

	const readFileSchema = Type.Object({ path: Type.String({ description: "Workspace-relative file path" }) });
	const readFileTool: ToolDefinition<typeof readFileSchema> = {
		name: "workspace_read_file",
		label: "Read workspace file",
		description: "Read a UTF-8 text file inside the current workspace. Paths outside the workspace and files over 1 MiB are rejected.",
		promptSnippet: "Read a workspace file",
		parameters: readFileSchema,
		execute: async (_callId, params) => {
			try {
				const target = await resolveInside(root, params.path);
				const info = await stat(target);
				if (!info.isFile()) return toolResult("Path is not a regular file", true);
				if (info.size > MAX_FILE_BYTES) return toolResult(`File is larger than ${MAX_FILE_BYTES} bytes`, true);
				const content = await readFile(target, "utf8");
				return toolResult(content);
			} catch (error) {
				return toolResult(errorMessage(error), true);
			}
		},
	};

	const listDirectorySchema = Type.Object({ path: Type.Optional(Type.String({ description: "Workspace-relative directory path; defaults to the workspace root" })) });
	const listDirectoryTool: ToolDefinition<typeof listDirectorySchema> = {
		name: "workspace_list_directory",
		label: "List workspace directory",
		description: "List entries in a directory inside the current workspace. Symlinks are not followed and paths outside the workspace are rejected.",
		promptSnippet: "List files in the workspace",
		parameters: listDirectorySchema,
		execute: async (_callId, params) => {
			try {
				const target = await resolveInside(root, params.path ?? ".");
				const info = await stat(target);
				if (!info.isDirectory()) return toolResult("Path is not a directory", true);
				const entries = await readdir(target, { withFileTypes: true });
				const lines = entries.slice(0, MAX_LIST_ENTRIES).map((entry) => `${entry.isDirectory() ? "dir" : entry.isFile() ? "file" : "other"}\t${entry.name}`);
				if (entries.length > MAX_LIST_ENTRIES) lines.push(`… ${entries.length - MAX_LIST_ENTRIES} more entries omitted`);
				return toolResult(lines.join("\n"));
			} catch (error) {
				return toolResult(errorMessage(error), true);
			}
		},
	};

	const searchTextSchema = Type.Object({
		query: Type.String({ minLength: 1, description: "Literal text to find" }),
		path: Type.Optional(Type.String({ description: "Workspace-relative directory to search; defaults to the workspace root" })),
	});
	const searchTextTool: ToolDefinition<typeof searchTextSchema> = {
		name: "workspace_search_text",
		label: "Search workspace text",
		description: "Find a literal, case-insensitive text query in regular UTF-8 files under the current workspace. Symlinks, hidden directories, and files over 1 MiB are skipped.",
		promptSnippet: "Search workspace text",
		parameters: searchTextSchema,
		execute: async (_callId, params) => {
			try {
				const start = await resolveInside(root, params.path ?? ".");
				if (!(await stat(start)).isDirectory()) return toolResult("Search path is not a directory", true);
				const query = params.query.toLocaleLowerCase();
				const results: string[] = [];
				let visited = 0;
				const walk = async (directory: string): Promise<void> => {
					if (results.length >= MAX_SEARCH_RESULTS || visited >= MAX_SEARCH_FILES) return;
					let entries;
					try { entries = await readdir(directory, { withFileTypes: true }); } catch { return; }
					for (const entry of entries) {
						if (results.length >= MAX_SEARCH_RESULTS || visited >= MAX_SEARCH_FILES) return;
						if (entry.name.startsWith(".")) continue;
						const fullPath = resolve(directory, entry.name);
						if (entry.isSymbolicLink()) continue;
						if (entry.isDirectory()) { await walk(fullPath); continue; }
						if (!entry.isFile()) continue;
						visited += 1;
						try {
							const info = await stat(fullPath);
							if (info.size > MAX_FILE_BYTES) continue;
							const content = await readFile(fullPath, "utf8");
							const lines = content.split(/\r?\n/);
							for (let index = 0; index < lines.length; index += 1) {
								if (lines[index]!.toLocaleLowerCase().includes(query)) {
									results.push(`${relative(root, fullPath)}:${index + 1}: ${lines[index]!.slice(0, 500)}`);
									if (results.length >= MAX_SEARCH_RESULTS) break;
								}
							}
						} catch { /* Ignore unreadable and non-UTF-8 files. */ }
					}
				};
				await walk(start);
				if (visited >= MAX_SEARCH_FILES) results.push(`Search stopped after ${MAX_SEARCH_FILES} files.`);
				return toolResult(results.length ? results.join("\n") : "No matches found");
			} catch (error) {
				return toolResult(errorMessage(error), true);
			}
		},
	};

	return [readFileTool, listDirectoryTool, searchTextTool];
}

/** Official Pi coding tools with workspace confinement and the Node SafetyGate on every mutation/command. */
export type JevApprovalRequest = { authorizationId: string; toolName: string; prompt: string; reasons: string[]; riskScore: number; arguments: unknown; allowRemember?: boolean; requiresUserConfirmation?: boolean };
export type JevApprovalHandler = (request: JevApprovalRequest) => Promise<boolean>;

export async function requestCapabilityApproval(handler: JevApprovalHandler, request: JevApprovalRequest, signal?: AbortSignal): Promise<boolean> {
	signal?.throwIfAborted();
	if (!signal) return handler(request);
	return new Promise((resolve, reject) => {
		const abort = () => { signal.removeEventListener("abort", abort); reject(signal.reason); };
		signal.addEventListener("abort", abort, { once: true });
		Promise.resolve().then(() => handler(request)).then(
			(value) => { signal.removeEventListener("abort", abort); resolve(value); },
			(error) => { signal.removeEventListener("abort", abort); reject(error); },
		);
	});
}

const workspaceReadTools = new Set(["read", "edit", "grep", "find", "ls", "workspace_read_file", "workspace_list_directory", "workspace_search_text"]);

/** Record every workspace read tool call against the active run mandate. */
export function wrapWorkspaceReadCapabilities<T extends { name: string; execute: (...args: any[]) => Promise<any> }>(tools: T[], cwd: string, mandateId: string | (() => string)): T[] {
	const resolveMandateId = typeof mandateId === "function" ? mandateId : () => mandateId;
	return tools.map((tool) => {
		if (!workspaceReadTools.has(tool.name)) return tool;
		const execute = tool.execute;
		const wrapped = async (...args: any[]) => {
			const params = args[1] && typeof args[1] === "object" ? args[1] as Record<string, unknown> : {};
			const requestedPath = typeof params.path === "string" ? params.path : typeof params.file_path === "string" ? params.file_path : ".";
			const requestedResource = resolve(cwd, requestedPath);
			const resource = await realpath(requestedResource).catch((error: NodeJS.ErrnoException) => {
				if (error.code === "ENOENT") return requestedResource;
				throw error;
			});
			const authorization = authorizeAction({ mandateId: resolveMandateId(), capability: "workspace.read", action: `tool:${tool.name}`, resource, argumentsDigest: digestActionArguments(JSON.stringify(params) ?? "{}") });
			if (!authorization.allowed) throw new Error(`Capability Gateway denied workspace read: ${authorization.reason}`);
			try {
				updateActionAuthorization(authorization.authorizationId, "authorized", "Mandate and workspace.read grant accepted");
				claimActionAuthorizationExecutable(authorization.authorizationId);
				const result = await execute(...args);
				const toolError = result && typeof result === "object" && "isError" in result && result.isError === true;
				updateActionAuthorization(authorization.authorizationId, toolError ? "failed" : "succeeded", toolError ? "Workspace read tool returned an error" : "Workspace read completed");
				return result;
			} catch (error) {
				updateActionAuthorization(authorization.authorizationId, "failed", error instanceof Error ? error.message : String(error));
				throw error;
			}
		};
		return { ...tool, execute: wrapped } as T;
	});
}

function globToRegExp(pattern: string): RegExp {
	const normalized = pattern.replace(/\\/g, "/").replace(/^\.\//, "");
	let source = "";
	for (let index = 0; index < normalized.length; index += 1) {
		const char = normalized[index];
		if (char === "*") {
			if (normalized[index + 1] === "*") {
				index += 1;
				if (normalized[index + 1] === "/") { index += 1; source += "(?:.*/)?"; }
				else source += ".*";
			} else source += "[^/]*";
		} else if (char === "?") source += "[^/]";
		else source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
	}
	return new RegExp(`^${source}$`, "i");
}

/** Node-side fallback for the Pi `find` tool when the `fd` binary is unavailable. */
async function globWorkspaceFiles(root: string, pattern: string, limit: number): Promise<string[]> {
	const normalized = pattern.replace(/\\/g, "/").replace(/^\.\//, "");
	const hasSlash = normalized.includes("/");
	const matcher = globToRegExp(normalized);
	const results: string[] = [];
	const walk = async (directory: string, relativeDir: string): Promise<void> => {
		if (results.length >= limit) return;
		let entries;
		try { entries = await readdir(directory, { withFileTypes: true }); }
		catch { return; }
		for (const entry of entries) {
			if (results.length >= limit) return;
			if (entry.name === "node_modules" || entry.name === ".git") continue;
			const relativePath = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
			if (entry.isDirectory()) { await walk(join(directory, entry.name), relativePath); continue; }
			if (!entry.isFile() && !entry.isSymbolicLink()) continue;
			if (matcher.test(hasSlash ? relativePath : entry.name)) results.push(join(directory, entry.name));
		}
	};
	await walk(root, "");
	return results;
}

export async function createPiCodingCapabilityTools(cwd: string, mandateId: string | (() => string), requestApproval?: JevApprovalHandler, permissionMode: "bypass" | "workspace" = "workspace"): Promise<ToolDefinition[]> {
	const resolveMandateId = typeof mandateId === "function" ? mandateId : () => mandateId;
	const root = await realpath(resolve(cwd));
	if (!(await stat(root)).isDirectory()) throw new Error(`workspace is not a directory: ${cwd}`);
	const safePath = async (path: string, allowMissing = false): Promise<string> => {
		const absolute = resolve(path);
		try {
			const resolved = await realpath(absolute);
			if (permissionMode === "workspace") assertInside(root, resolved);
			return resolved;
		} catch (error) {
			if (!allowMissing || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			let parent = dirname(absolute);
			for (;;) {
				try {
					const resolvedParent = await realpath(parent);
					if (permissionMode === "workspace") assertInside(root, resolvedParent);
					return resolve(resolvedParent, relative(parent, absolute));
				} catch (parentError) {
					if ((parentError as NodeJS.ErrnoException).code !== "ENOENT") throw parentError;
					const next = dirname(parent);
					if (next === parent) throw new Error("Path has no existing workspace ancestor");
					parent = next;
				}
			}
		}
	};
	const guardedMutation = async <T>(path: string, action: string, args: string, operation: (safe: string) => Promise<T>): Promise<T> => {
		const safe = await safePath(path, true);
		const captureContent = action === "write_file" || action === "edit_file";
		const targetContentHash = captureContent ? await readTargetContentHash(safe) : undefined;
		const authorization = authorizeAction({ mandateId: resolveMandateId(), capability: "workspace.write", action, resource: safe, argumentsDigest: digestActionArguments(args), ...(captureContent ? { targetContentHash } : {}) });
		if (!authorization.allowed) throw new Error(`Capability Gateway denied file mutation: ${authorization.reason}`);
		let decision: "authorized" | "approved" | "denied" = "authorized";
		try {
			const verdict = await checkJevFilePath(safe, root);
			if (verdict.action === "deny") {
				decision = "denied";
				await recordJevAuditEvent("blocked", safe, verdict.reason, { toolName: action });
				throw new Error(`Jev SafetyGate denied file mutation: ${verdict.reason}`);
			}
			if (verdict.action === "require_confirmation") {
				await recordJevAuditEvent("confirmation_required", safe, verdict.reasons.join("; "), { toolName: action, risk: verdict.risk_score });
				const approvalArguments = captureContent
					? { path, operation: action, ...(await summarizeFileMutation(safe, args, targetContentHash ?? null)) }
					: { path };
				const approved = requestApproval ? await requestApproval({ authorizationId: authorization.authorizationId, toolName: action, prompt: verdict.prompt, reasons: verdict.reasons, riskScore: verdict.risk_score, arguments: approvalArguments, allowRemember: verdict.allowRemember, requiresUserConfirmation: verdict.requiresUserConfirmation }) : false;
				if (approved) await recordJevAuditEvent("confirmation_approved", safe, "User approved the file mutation", { toolName: action });
				if (!approved) { decision = "denied"; throw new Error(`Jev SafetyGate confirmation was denied or unavailable: ${verdict.reasons.join("; ")}`); }
				decision = "approved";
			}
			updateActionAuthorization(authorization.authorizationId, decision, decision === "approved" ? "Mandate, grant, and user approval accepted" : "Mandate and grant accepted");
			claimActionAuthorizationExecutable(authorization.authorizationId);
			// Approval may take arbitrarily long. Re-resolve the path immediately before
			// the side effect so a workspace directory replaced with an external symlink
			// during that wait cannot redirect the authorized write outside the grant.
			const executionPath = await safePath(safe, true);
			if (executionPath !== safe) throw new Error("Workspace path changed after authorization");
			if (captureContent) {
				await assertTargetContentFresh(authorization.authorizationId, executionPath);
				if (targetContentHash !== null) await writeFileSnapshot(authorization.authorizationId, executionPath);
			}
			const result = await operation(executionPath);
			updateActionAuthorization(authorization.authorizationId, "succeeded", "Mutation completed");
			return result;
		} catch (error) {
			updateActionAuthorization(authorization.authorizationId, decision === "denied" ? "denied" : "failed", error instanceof Error ? error.message : String(error));
			throw error;
		}
	};
	const guardedBash = {
		exec: async (raw: string, requestedCwd: string, options: Parameters<typeof localBashOperations.exec>[2]) => {
			const workingDirectory = await safePath(requestedCwd);
			const result = await executeGatedCommand(workingDirectory, raw, { signal: options.signal, timeoutSeconds: options.timeout, onData: options.onData, requestApproval, mandateId: resolveMandateId()});
			return { exitCode: result.exitCode };
		},
	};
	const readTool = createReadTool(root, { operations: {
		readFile: async (path) => await readFile(await safePath(path)),
		access: async (path) => await fsAccess(await safePath(path)),
		// Without this the SDK cannot tell an image from a text file: every image came
		// back as raw bytes in a text block (observed in sessions), so vision never
		// reached the model even though every model declares image input.
		detectImageMimeType: detectSupportedImageMimeTypeFromFile,
	} });
	const writeTool = createWriteTool(root, { operations: {
		mkdir: async (path) => {
			const safe = await safePath(path, true);
			const existing = await stat(safe).catch((error: NodeJS.ErrnoException) => {
				if (error.code === "ENOENT") return undefined;
				throw error;
			});
			if (existing?.isDirectory()) return;
			await guardedMutation(path, "mkdir", path, async (target) => { await fsMkdir(target, { recursive: true, mode: 0o700 }); });
		},
		writeFile: async (path, content) => await guardedMutation(path, "write_file", content, async (safe) => await fsWriteFile(safe, content, { encoding: "utf8", mode: 0o600 })),
	} });
	const editTool = createEditTool(root, { operations: {
		readFile: async (path) => await readFile(await safePath(path)),
		access: async (path) => { await fsAccess(await safePath(path), fsConstants.R_OK | fsConstants.W_OK); },
		writeFile: async (path, content) => await guardedMutation(path, "edit_file", content, async (safe) => await fsWriteFile(safe, content, { encoding: "utf8", mode: 0o600 })),
	} });
	const bashTool = {
		...createBashTool(root, { operations: guardedBash }),
		// The SDK's own text says "no default timeout"; the daemon always enforces one, so
		// state the real numbers instead of letting the model guess.
		description: `Execute a bash command in the current working directory. Default timeout: ${DEFAULT_BASH_TIMEOUT_SECONDS} seconds; maximum: ${MAX_BASH_TIMEOUT_SECONDS} seconds. For long or expensive commands (full test suites, builds), use bash_background instead so this turn keeps working while the command runs detached.`,
	};
	// Pi's Bash schema only accepts command/timeout, so backgrounding is its own tool rather than an
	// option bolted onto the SDK's definition.
	const bashBackgroundTool = {
		name: "bash_background",
		label: "Run bash command in background",
		description: `Run a bash command detached from this turn, so a long build or full test suite does not block the reply. Returns a jobId immediately; poll bash_status(jobId) for state, exit code and the output tail. The command keeps running if the turn is stopped or the conversation switches.`,
		parameters: Type.Object({
			command: Type.String({ description: "Shell command to execute" }),
			timeout: Type.Optional(Type.Number({ description: `Ignored for background jobs; the command runs until it finishes (daemon reaps idle jobs after 30 minutes)` })),
		}),
		execute: async (_id: string, params: { command?: string; timeout?: number }) => {
			const command = typeof params?.command === "string" ? params.command.trim() : "";
			if (!command) return toolResult("bash_background requires a non-empty command", true);
			const workingDirectory = await safePath(root);
			// The same mandate/grant gate as the blocking bash tool: a background command is still a
			// shell command, only detached from the turn.
			const backgroundFilesHash = await hashReferencedCommandFiles(command, workingDirectory);
			const authorization = authorizeAction({ mandateId: resolveMandateId(), capability: "shell.execute", action: "execute_command", resource: workingDirectory, argumentsDigest: digestActionArguments(command), targetContentHash: backgroundFilesHash });
			if (!authorization.allowed) return toolResult(`Capability Gateway denied: ${authorization.reason}`, true);
			let decision: "authorized" | "approved" | "denied" = "authorized";
			try {
				const verdict = await checkJevCommand(command, workingDirectory);
				if (verdict.action === "deny") {
					decision = "denied";
					await recordJevAuditEvent("blocked", command, verdict.reason, { toolName: "bash_background" });
					throw new Error(`Jev SafetyGate denied: ${verdict.reason}`);
				}
				if (verdict.action === "require_confirmation") {
					await recordJevAuditEvent("confirmation_required", command, verdict.reasons.join("; "), { toolName: "bash_background", risk: verdict.risk_score });
					const approved = requestApproval ? await requestApproval({
						authorizationId: authorization.authorizationId, toolName: "bash_background", prompt: verdict.prompt, reasons: verdict.reasons, riskScore: verdict.risk_score, arguments: { command, cwd: workingDirectory }, allowRemember: verdict.allowRemember, requiresUserConfirmation: verdict.requiresUserConfirmation,
					}) : false;
					if (!approved) { decision = "denied"; throw new Error("Confirmation was declined"); }
					decision = "approved";
					await recordJevAuditEvent("confirmation_approved", command, "User approved the background command", { toolName: "bash_background" });
				}
				updateActionAuthorization(authorization.authorizationId, decision, decision === "approved" ? "Mandate, grant, and user approval accepted" : "Mandate and grant accepted");
				claimActionAuthorizationExecutable(authorization.authorizationId);
				assertTargetHashFresh(authorization.authorizationId, await hashReferencedCommandFiles(command, workingDirectory), "Command-referenced files changed during the approval wait; re-approval required");
				const job = await startBackgroundCommand({ command, cwd: workingDirectory });
				updateActionAuthorization(authorization.authorizationId, "succeeded", `Background command ${job.id} started`);
				return toolResult(`Background command started as job ${job.id}. It is detached from this turn and still runs if you stop or switch conversations. Poll it with bash_status(jobId="${job.id}").`);
			} catch (error) {
				updateActionAuthorization(authorization.authorizationId, decision === "denied" ? "denied" : "failed", error instanceof Error ? error.message : String(error));
				throw error;
			}
		},
	};
	const grepTool = createGrepTool(root, { operations: {
		isDirectory: async (path) => (await stat(await safePath(path))).isDirectory(),
	} });
	const rawFindTool = createFindTool(root, { operations: {
		exists: async (path) => {
			try { await stat(await safePath(path)); return true; }
			catch { return false; }
		},
		glob: async (pattern, cwd, options) => await globWorkspaceFiles(cwd, pattern, options.limit),
	} });
	const findTool = {
		...rawFindTool,
		execute: async (callId: string, params: { pattern: string; path?: string; limit?: number }, signal?: AbortSignal, onUpdate?: any) => {
			const searchTarget = typeof params?.path === "string" && params.path.trim() ? resolve(root, params.path) : root;
			await safePath(searchTarget);
			return await rawFindTool.execute(callId, params, signal, onUpdate);
		},
	};
	const lsTool = createLsTool(root, { operations: {
		exists: async (path) => {
			try { await fsAccess(await safePath(path)); return true; }
			catch (error) {
				if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return false;
				throw error;
			}
		},
		stat: async (path) => await stat(await safePath(path)),
		readdir: async (path) => await readdir(await safePath(path)),
	} });
	const bashStatusTool = {
		name: "bash_status",
		label: "Background command status",
		description: "Poll a background command started with bash_background. Returns its state, exit code and the tail of its output. Use it while waiting for a long build or test run instead of blocking the turn.",
		parameters: Type.Object({
			jobId: Type.String({ description: "Job id returned by bash_background" }),
		}),
		execute: async (_id: string, params: { jobId?: string }) => {
			const job = params?.jobId ? await getBackgroundCommand(params.jobId) : undefined;
			if (!job) return toolResult(`Unknown background job. Recent jobs: ${JSON.stringify(listBackgroundCommands(5))}`);
			return toolResult(JSON.stringify(job));
		},
	};
	return [readTool, writeTool, editTool, bashTool, bashBackgroundTool, bashStatusTool, grepTool, findTool, lsTool] as unknown as ToolDefinition[];
}

/** A command may not outlive a turn, but a build may outlive a minute. */
export const MAX_BASH_TIMEOUT_SECONDS = 600;
export const DEFAULT_BASH_TIMEOUT_SECONDS = 120;

/** Honour the model's timeout up to the ceiling instead of silently clamping it to a minute. */
export function clampBashTimeout(requested: number | undefined): number {
	const seconds = typeof requested === "number" && Number.isFinite(requested) && requested > 0 ? requested : DEFAULT_BASH_TIMEOUT_SECONDS;
	return Math.max(1, Math.min(seconds, MAX_BASH_TIMEOUT_SECONDS));
}

/** Execute a shell command only after the same policy check used by Pi's Bash tool. */
/** Digest of files explicitly referenced by a shell command, so an approval cannot go stale silently. */
async function hashReferencedCommandFiles(command: string, cwd: string): Promise<string> {
	const entries: Array<[string, string]> = [];
	let tokens: unknown[] = [];
	try { tokens = parseShellCommand(command.replace(/\r?\n/g, " ; "), (key) => `$${key}`); }
	catch { tokens = command.split(/\s+/); }
	const seen = new Set<string>();
	for (const token of tokens) {
		if (typeof token !== "string") continue;
		const raw = token.trim();
		if (!raw || raw.startsWith("-") || raw.includes("$") || raw.includes("*") || raw.includes("?")) continue;
		const absolute = resolve(cwd, raw);
		if (seen.has(absolute)) continue;
		seen.add(absolute);
		try {
			const info = await stat(absolute);
			if (!info.isFile()) continue;
			const hash = await readTargetContentHash(absolute);
			if (hash) entries.push([absolute, hash]);
		} catch { /* missing or unreadable targets are ignored; the command handles them itself */ }
	}
	entries.sort((a, b) => a[0].localeCompare(b[0]));
	return digestActionArguments(JSON.stringify(entries));
}

export async function executeGatedCommand(
	cwd: string,
	rawCommand: string,
	options: { signal?: AbortSignal; timeoutSeconds?: number; onData?: (data: Buffer) => void; requestApproval?: JevApprovalHandler; mandateId: string },
): Promise<{ exitCode: number | null; output: string }> {
	let command = rawCommand;
	const workingDirectory = await realpath(resolve(cwd));
	const commandFilesHash = await hashReferencedCommandFiles(rawCommand, workingDirectory);
	const authorization = authorizeAction({ mandateId: options.mandateId, capability: "shell.execute", action: "execute_command", resource: workingDirectory, argumentsDigest: digestActionArguments(rawCommand), targetContentHash: commandFilesHash });
	if (!authorization.allowed) throw new Error(`Capability Gateway denied shell command: ${authorization.reason}`);
	let decision: "authorized" | "approved" | "denied" = "authorized";
	try {
	let verdict = await checkJevCommand(command, workingDirectory);
	if (verdict.action === "deny") {
		decision = "denied";
		await recordJevAuditEvent("blocked", command, verdict.reason, { toolName: "bash" });
		throw new Error(`Jev SafetyGate denied command: ${verdict.reason}`);
	}
	if (verdict.action === "require_confirmation") {
		await recordJevAuditEvent("confirmation_required", command, verdict.reasons.join("; "), { toolName: "bash", risk: verdict.risk_score });
		const approved = options.requestApproval ? await options.requestApproval({ authorizationId: authorization.authorizationId, toolName: "bash", prompt: verdict.prompt, reasons: verdict.reasons, riskScore: verdict.risk_score, arguments: { command, cwd: workingDirectory, timeoutSeconds: clampBashTimeout(options.timeoutSeconds) }, allowRemember: verdict.allowRemember, requiresUserConfirmation: verdict.requiresUserConfirmation }) : false;
		if (approved) await recordJevAuditEvent("confirmation_approved", command, "User approved the command", { toolName: "bash" });
		if (!approved) { decision = "denied"; throw new Error(`Jev SafetyGate confirmation was denied or unavailable: ${verdict.reasons.join("; ")}`); }
		decision = "approved";
	}
	if (verdict.action === "warn") options.onData?.(Buffer.from(`Jev SafetyGate warning: ${verdict.reasons.join("; ")}\n`));
	if (verdict.action === "modify_command") {
		options.onData?.(Buffer.from(`Jev SafetyGate adjusted command: ${verdict.reason}\n`));
		command = verdict.safe_command;
		verdict = await checkJevCommand(command, workingDirectory);
		if (verdict.action === "deny" || verdict.action === "require_confirmation" || verdict.action === "modify_command") { decision = "denied"; throw new Error(`Jev SafetyGate blocked the adjusted command: ${verdict.action === "deny" ? verdict.reason : verdict.action === "require_confirmation" ? verdict.reasons.join("; ") : "repeated command modification"}`); }
	}
	updateActionAuthorization(authorization.authorizationId, decision, decision === "approved" ? "Mandate, grant, and user approval accepted" : "Mandate and grant accepted");
	claimActionAuthorizationExecutable(authorization.authorizationId);
	if (await realpath(workingDirectory) !== workingDirectory) throw new Error("Working directory changed after authorization");
	assertTargetHashFresh(authorization.authorizationId, await hashReferencedCommandFiles(command, workingDirectory), "Command-referenced files changed during the approval wait; re-approval required");
	const capture = createBoundedCommandOutputCapture();
	const onData = (chunk: Buffer) => capture.write(chunk, options.onData);
	const result = await localBashOperations.exec(command, workingDirectory, {
		onData,
		...(options.signal ? { signal: options.signal } : {}),
		timeout: clampBashTimeout(options.timeoutSeconds),
	});
	updateActionAuthorization(authorization.authorizationId, result.exitCode === 0 ? "succeeded" : "failed", `Command exited with code ${result.exitCode ?? "unknown"}`);
	return { exitCode: result.exitCode, output: capture.result() };
	} catch (error) {
		updateActionAuthorization(authorization.authorizationId, decision === "denied" ? "denied" : "failed", error instanceof Error ? error.message : String(error));
		throw error;
	}
}

async function resolveInside(root: string, input: string): Promise<string> {
	const candidate = resolve(root, input);
	assertInside(root, candidate);
	const target = await realpath(candidate);
	assertInside(root, target);
	return target;
}

function assertInside(root: string, target: string): void {
	const rel = relative(root, target);
	if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) {
		throw new Error("Path is outside the workspace");
	}
}

function toolResult(text: string, isError = false) {
	return { content: [{ type: "text" as const, text }], details: undefined, ...(isError ? { isError: true } : {}) };
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
