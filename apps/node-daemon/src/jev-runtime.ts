import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import { dataDir } from "./paths.js";
import { processJevOutput } from "./jev-ops.js";
import { resolveDreamPolicy } from "./jev-dreamer.js";

const auditPath = join(dataDir, "jev_audit.jsonl");
const telemetryPath = join(dataDir, "jev_telemetry.json");
const loopHistories = new Map<string, Array<{ command: string; output: string }>>();
let queue: Promise<void> = Promise.resolve();

type Telemetry = Record<string, unknown> & { recentBlocks?: Array<Record<string, unknown>>; auditEvents?: Array<Record<string, unknown>>; recentDreams?: Array<Record<string, unknown>> };

async function readTelemetry(): Promise<Telemetry> {
	try {
		const parsed: unknown = JSON.parse(await readFile(telemetryPath, "utf8"));
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Telemetry : {};
	} catch { return {}; }
}

async function writeTelemetry(value: Telemetry): Promise<void> {
	const temporary = telemetryPath + "." + process.pid + ".tmp";
	await mkdir(dataDir, { recursive: true, mode: 0o700 });
	await writeFile(temporary, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
	await rename(temporary, telemetryPath);
}

export async function recordJevAuditEvent(eventType: string, command = "", reason = "", context: Record<string, unknown> = {}): Promise<void> {
	const event = { timestamp: new Date().toISOString(), eventType, command: command.slice(0, 1000), reason: reason.slice(0, 1000), backend: "pi", ...context };
	queue = queue.then(async () => {
		await mkdir(dataDir, { recursive: true, mode: 0o700 });
		await appendFile(auditPath, JSON.stringify(event) + "\n", { mode: 0o600 });
		const telemetry = await readTelemetry();
		const blocks = Array.isArray(telemetry.recentBlocks) ? telemetry.recentBlocks : [];
		const audits = Array.isArray(telemetry.auditEvents) ? telemetry.auditEvents : [];
		const blocked = eventType === "blocked" || eventType === "confirmation_required";
		await writeTelemetry({
			...telemetry,
			blockedCommands: Number(telemetry.blockedCommands ?? 0) + (blocked ? 1 : 0),
			confirmationRequests: Number(telemetry.confirmationRequests ?? 0) + (eventType === "confirmation_required" ? 1 : 0),
			secretsRedacted: Number(telemetry.secretsRedacted ?? 0) + Number(context.secretCount ?? 0),
			estimatedTokensSaved: Number(telemetry.estimatedTokensSaved ?? 0) + Number(context.tokensSaved ?? 0),
			loopBreaks: Number(telemetry.loopBreaks ?? 0) + (eventType === "loop_break" ? 1 : 0),
			recentBlocks: blocked ? [event, ...blocks].slice(0, 100) : blocks,
			auditEvents: [event, ...audits].slice(0, 100),
		});
	});
	await queue;
}

async function recordJevAuditEventSafely(eventType: string, command = "", reason = "", context: Record<string, unknown> = {}): Promise<void> {
	try { await recordJevAuditEvent(eventType, command, reason, context); } catch { /* telemetry must not fail a completed tool call */ }
}

export async function getJevRuntimeTelemetry(): Promise<Record<string, unknown>> {
	const telemetry = await readTelemetry();
	return {
		blockedCommands: Number(telemetry.blockedCommands ?? 0),
		userConfirmedCommands: Number(telemetry.userConfirmedCommands ?? 0),
		confirmationRequests: Number(telemetry.confirmationRequests ?? 0),
		autoPatchedCommands: Number(telemetry.autoPatchedCommands ?? 0),
		secretsRedacted: Number(telemetry.secretsRedacted ?? 0),
		estimatedTokensSaved: Number(telemetry.estimatedTokensSaved ?? 0),
		loopBreaks: Number(telemetry.loopBreaks ?? 0),
		recentBlocks: Array.isArray(telemetry.recentBlocks) ? telemetry.recentBlocks : [],
		auditEvents: Array.isArray(telemetry.auditEvents) ? telemetry.auditEvents : [],
	};
}

export async function clearJevRuntimeBlocks(): Promise<{ cleared: boolean }> {
	const telemetry = await readTelemetry();
	await writeTelemetry({ ...telemetry, blockedCommands: 0, confirmationRequests: 0, recentBlocks: [] });
	return { cleared: true };
}

/**
 * Hard ceiling for one tool result before it enters history.
 *
 * Command capture allows 4 MiB, and Jev compression keeps ~50 lines but does not cap the width of
 * a line, so a single wide log or JSON dump could still become a six-figure-token message that is
 * re-sent on every later call. Head and tail are kept because they carry the command echo and the
 * final error; the middle can always be re-read with a narrower command.
 */
export const MAX_TOOL_RESULT_CHARS = 24_000;

export function boundToolResultText(text: string, limit = MAX_TOOL_RESULT_CHARS): string {
	if (text.length <= limit) return text;
	const head = Math.floor(limit * 0.6);
	const tail = Math.max(0, limit - head);
	const omitted = text.length - head - tail;
	return `${text.slice(0, head)}\n\n[... ${omitted} characters omitted from this tool result; rerun a narrower command or read a sliced range to see them ...]\n\n${text.slice(-tail)}`;
}

function textContent(result: AgentToolResult): string {
	return result.content.filter((item) => item.type === "text").map((item) => item.text).join("\n");
}

function noteFailure(sessionId: string, command: string, output: string, failed: boolean, threshold: number): string | undefined {
	const history = loopHistories.get(sessionId) ?? [];
	if (!failed) { history.length = 0; loopHistories.set(sessionId, history); return undefined; }
	const summary = output.split(/\r?\n/).slice(0, 3).join(" | ").slice(0, 120);
	history.push({ command: command.trim(), output: summary });
	if (history.length > 8) history.shift();
	loopHistories.set(sessionId, history);
	let repeats = 1;
	for (let i = history.length - 2; i >= 0; i -= 1) {
		const prior = history[i]!;
		if (prior.command === command.trim() || prior.output === summary) repeats += 1;
		else break;
	}
	const tail = history.slice(-4);
	const pingPong = tail.length === 4 && tail[0]!.command === tail[2]!.command && tail[1]!.command === tail[3]!.command && tail[0]!.command !== tail[1]!.command;
	if (pingPong) return "Jev LoopBreaker detected alternating failed commands. Stop repeating them and change the approach.";
	if (repeats >= threshold) return "Jev LoopBreaker detected repeated failures for this command. Stop retrying blindly and address the underlying error.";
	return undefined;
}

export async function wrapJevTools<T extends { name: string; execute: (...args: any[]) => Promise<any> }>(
	tools: T[],
	sessionId: string,
	onEvent?: (event: Record<string, unknown>) => void,
	promptContext?: string,
): Promise<T[]> {
	let threshold = 3;
	try {
		const policy = await resolveDreamPolicy(promptContext);
		threshold = policy.loopBreakerThreshold;
	} catch { /* use balanced default */ }
	if (loopHistories.size > 200) loopHistories.delete(loopHistories.keys().next().value as string);
	return tools.map((tool) => {
		const wrapped = {
		...tool,
		execute: async (...args: any[]): Promise<AgentToolResult> => {
			const params = args[1] as Record<string, unknown>;
			const command = String(params.command ?? params.path ?? params.filePath ?? tool.name);
			try {
				const execute = tool.execute as (...callArgs: any[]) => Promise<AgentToolResult>;
				const result = await execute(...args);
				const output = textContent(result);
				const processed = await processJevOutput(output);
				// A timed-out command is where agents burn the most wall clock: the same full build
				// or suite is retried unchanged and times out again. Make the next step explicit.
				const timeoutHint = /Command timed out after \d+ seconds/i.test(output)
					? "\n\n[timeout guidance] Do not rerun this command unchanged. Narrow the scope (one test file, a filter, a smaller target) or pass a larger explicit `timeout` only when the work is genuinely long."
					: "";
				const boundedText = boundToolResultText(processed.compressed.content) + timeoutHint;
				const content: AgentToolResult["content"] = result.content.filter((item) => item.type === "image");
				if (result.content.some((item) => item.type === "text")) content.unshift({ type: "text", text: boundedText });
				if (processed.leak.has_leaks || processed.compressed.was_compressed) {
					await recordJevAuditEventSafely(processed.leak.has_leaks ? "output_sanitized" : "output_compressed", command, processed.leak.redacted_types.join(", "), { sessionId, toolName: tool.name, secretCount: processed.leak.leak_count, tokensSaved: processed.compressed.estimated_tokens_saved });
				}
				const hint = noteFailure(sessionId, command, output, result.isError === true, threshold);
				if (hint) {
					await recordJevAuditEventSafely("loop_break", command, hint, { sessionId, toolName: tool.name });
					onEvent?.({ type: "jev_loop_break", sessionId, toolName: tool.name, message: hint });
					content.push({ type: "text", text: hint });
				}
				return { ...result, content, ...(hint ? { terminate: true } : {}) };
			} catch (error) {
				const reason = error instanceof Error ? error.message : String(error);
				const hint = noteFailure(sessionId, command, reason, true, threshold);
				await recordJevAuditEventSafely(hint ? "loop_break" : "tool_error", command, hint ?? reason, { sessionId, toolName: tool.name });
				if (hint) {
					onEvent?.({ type: "jev_loop_break", sessionId, toolName: tool.name, message: hint });
					throw new Error(reason + "\n\n" + hint);
				}
				throw error;
			}
		},
		};
		return { ...wrapped, execute: wrapped.execute as T["execute"] } as T;
	});
}
