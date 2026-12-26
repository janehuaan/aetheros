import { appendFile, mkdir, open, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { assertNodeWritesEnabled, dataDir, instancesPath } from "./paths.js";
import type { SessionInfo } from "./protocol.js";
import { trimLaneHistory } from "./agent/history-trim.js";

const MAX_TAIL_BYTES = 8 * 1024 * 1024;

async function findJournal(sessionId: string): Promise<string | undefined> {
	if (!/^[A-Za-z0-9._-]+$/.test(sessionId)) throw new Error("invalid session id");
	const direct = join(dataDir, "sessions", `${sessionId}.jsonl`);
	try {
		const file = await open(direct, "r");
		await file.close();
		return direct;
	} catch {
		// Legacy Pi sessions live under agent/sessions/<provider>/*.jsonl.
	}
	const root = join(dataDir, "agent", "sessions");
	let providers: string[];
	try { providers = await readdir(root); } catch { return undefined; }
	for (const provider of providers) {
		const directory = join(root, provider);
		let files: string[];
		try { files = await readdir(directory); } catch { continue; }
		const match = files.find((name) => name.endsWith(".jsonl") && name.includes(sessionId));
		if (match) return join(directory, match);
	}
	return undefined;
}

function journalPath(sessionId: string): string {
	if (!/^[A-Za-z0-9._-]+$/.test(sessionId)) throw new Error("invalid session id");
	return join(dataDir, "sessions", `${sessionId}.jsonl`);
}

/** Fast head-only read (first 32KB + mtime) to backfill unnamed session titles and activity timestamps. */
export async function readSessionTitleSeed(
	sessionId: string,
): Promise<{ firstUserPrompt?: string; updatedAt?: string } | undefined> {
	const filePath = await findJournal(sessionId);
	if (!filePath) return undefined;
	const handle = await open(filePath, "r");
	try {
		const info = await handle.stat();
		const updatedAt = Number.isFinite(info.mtimeMs) ? new Date(info.mtimeMs).toISOString() : undefined;
		const headBytes = Math.min(info.size, 32 * 1024);
		let firstUserPrompt: string | undefined;
		if (headBytes > 0) {
			const buffer = Buffer.allocUnsafe(headBytes);
			const { bytesRead } = await handle.read(buffer, 0, headBytes, 0);
			const text = buffer.subarray(0, bytesRead).toString("utf8");
			for (const line of text.split("\n")) {
				const trimmed = line.trim();
				if (!trimmed) continue;
				let parsed: Record<string, unknown>;
				try { parsed = JSON.parse(trimmed) as Record<string, unknown>; } catch { continue; }
				const message = parsed.type === "message" && parsed.message && typeof parsed.message === "object"
					? (parsed.message as Record<string, unknown>)
					: parsed;
				if (message.role !== "user") continue;
				const content = message.content;
				let extracted = "";
				if (typeof content === "string") {
					extracted = content;
				} else if (Array.isArray(content)) {
					extracted = content
						.map((part) => (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
							? (part as { text: string }).text
							: ""))
						.join(" ");
				}
				if (extracted.trim()) {
					firstUserPrompt = extracted.trim();
					break;
				}
			}
		}
		return { firstUserPrompt, updatedAt };
	} finally {
		await handle.close();
	}
}

/**
 * Drop tool calls that have no usable identity, and the results answering them.
 *
 * A model stream can end with a degenerate tool call — empty id, empty name.
 * The runtime still runs it, gets `Tool  not found`, and journals both the
 * empty call and its result. Every later request then carries a
 * `{role:"tool", tool_call_id:""}` entry, which OpenAI-compatible providers
 * reject with `400 ... missing field tool_call_id`, so the conversation can
 * never continue — it fails on every turn from then on.
 *
 * Both halves must go together. A result without its call breaks the pairing
 * rule, and a call without its result breaks it just as badly, so dropping
 * only the invalid result would trade one 400 for another.
 */
function dropUnidentifiableToolExchanges(messages: AgentMessage[]): AgentMessage[] {
	const usableIds = new Set<string>();
	for (const message of messages) {
		const record = message as unknown as Record<string, unknown>;
		if (record.role !== "assistant" || !Array.isArray(record.content)) continue;
		for (const block of record.content) {
			const call = block as unknown as Record<string, unknown>;
			if (call.type !== "toolCall" && call.type !== "tool_use") continue;
			if (typeof call.id === "string" && call.id && typeof call.name === "string" && call.name) {
				usableIds.add(call.id);
			}
		}
	}

	const output: AgentMessage[] = [];
	for (const message of messages) {
		const record = message as unknown as Record<string, unknown>;
		if (record.role === "toolResult" || record.role === "tool") {
			const id = record.toolCallId ?? record.tool_call_id;
			// A result whose call was dropped (or never had an id) cannot be sent.
			if (typeof id !== "string" || !usableIds.has(id)) continue;
			output.push(message);
			continue;
		}
		if (record.role === "assistant" && Array.isArray(record.content)) {
			const kept = (record.content as unknown[]).filter((block) => {
				const call = block as unknown as Record<string, unknown>;
				if (call.type !== "toolCall" && call.type !== "tool_use") return true;
				return typeof call.id === "string" && call.id !== "" && typeof call.name === "string" && call.name !== "";
			});
			if (kept.length === record.content.length) {
				output.push(message);
				continue;
			}
			// Nothing worth sending is left once the empty call is gone.
			if (kept.length === 0) continue;
			output.push({ ...record, content: kept } as unknown as AgentMessage);
			continue;
		}
		output.push(message);
	}
	return output;
}

type ActiveBranchResolution = {
	allEntries: Record<string, unknown>[];
	activeEntries: Record<string, unknown>[];
	activeLeafId: string | null;
	hasBranching: boolean;
	allMessageIds: Set<string>;
};

/**
 * Resolve the active root-to-leaf branch of an append-only JSONL journal.
 *
 * When a journal has no `branch_head` entries and no forked `parentId`s, every
 * entry lies on a single linear chain so we return all entries in file order
 * (preserving full compatibility with legacy entries that omit `id`/`parentId`).
 * Once a retry appends a `branch_head` entry pointing back to an earlier entry,
 * we walk `parentId` from the active leaf back to root so superseded attempts
 * remain on disk for audit while staying invisible to active context & UI.
 */
/**
 * Incremental journal reads.
 *
 * Journals are append-only, and the desktop polls `get_conversation` every few seconds (250ms while
 * it waits for the event stream to attach). Re-reading and re-parsing the whole file each time made
 * an idle-looking UI burn CPU proportional to history: a 1 MB session costs ~30ms of JSON parsing
 * per poll, and the largest allowed tail is 8 MB.
 *
 * The cache is keyed by path and validated with (size, mtime): unchanged files are served from
 * memory, growth reads only the appended bytes, and anything else (truncation, replacement, a read
 * window that drifted past `MAX_TAIL_BYTES`) falls back to a full read with the original semantics.
 */
type JournalCacheEntry = {
	size: number;
	mtimeMs: number;
	/** Byte offset of the first cached line, so the `MAX_TAIL_BYTES` window stays honest. */
	windowStart: number;
	entries: Record<string, unknown>[];
	/** Trailing bytes of an unterminated final line; completed on the next append. */
	partial: string;
	/** Leaf the next entry must attach to, folded from the parsed entries as they are appended. */
	activeLeafId: string | null;
	/** Active branch resolution for the cached entries, so polling does not rebuild the maps. */
	activeBranch: ActiveBranchResolution | null;
};

const journalCache = new Map<string, JournalCacheEntry>();
const JOURNAL_CACHE_MAX_FILES = 16;

function rememberJournal(path: string, entry: JournalCacheEntry): Record<string, unknown>[] {
	journalCache.delete(path);
	journalCache.set(path, entry);
	while (journalCache.size > JOURNAL_CACHE_MAX_FILES) {
		const oldest = journalCache.keys().next().value;
		if (oldest === undefined) break;
		journalCache.delete(oldest);
	}
	return entry.entries;
}

/**
 * Fold newly appended entries into the active leaf.
 *
 * The full resolver walks every entry and rebuilds maps; an append-only journal only needs the
 * last id-bearing entry, with `branch_head` moving the leaf back to its parent. Keeping this next
 * to the incremental reader makes appending a message O(appended bytes) instead of O(history):
 * the previous implementation re-read and re-parsed up to 8 MB for every checkpointed message.
 */
function leafAfter(previous: string | null, entries: readonly Record<string, unknown>[]): string | null {
	let leaf = previous;
	for (const entry of entries) {
		if (entry.type === "branch_head") {
			leaf = typeof entry.parentId === "string" && entry.parentId ? entry.parentId : null;
		} else if (typeof entry.id === "string" && entry.id) {
			leaf = entry.id;
		}
	}
	return leaf;
}

function parseCompleteLines(text: string): { entries: Record<string, unknown>[]; partial: string } {
	const newline = text.lastIndexOf("\n");
	if (newline < 0) return { entries: [], partial: text };
	const entries: Record<string, unknown>[] = [];
	for (const line of text.slice(0, newline).split(/\r?\n/)) {
		if (!line.trim()) continue;
		const entry = parseLine(line);
		if (entry) entries.push(entry);
	}
	return { entries, partial: text.slice(newline + 1) };
}

async function readJournalEntries(path: string): Promise<Record<string, unknown>[]> {
	return (await readJournalWithBranch(path)).entries;
}

/**
 * Read the entries together with their active-branch resolution.
 *
 * The desktop polls `get_conversation` every few seconds, and each poll used to re-walk every
 * entry to rebuild the id/parent maps. The resolution is a pure function of the parsed entries,
 * so it is stored next to the entry cache: an unchanged file serves the same resolution without
 * touching the maps, and only appends (which already pay for parsing) recompute it.
 */
async function readJournalWithBranch(path: string): Promise<{ entries: Record<string, unknown>[]; branch: ActiveBranchResolution }> {
	let stats: { size: number; mtimeMs: number };
	try { stats = await stat(path); } catch { journalCache.delete(path); return { entries: [], branch: resolveActiveBranchFromEntries([]) }; }
	const cached = journalCache.get(path);
	if (cached && cached.size === stats.size && cached.mtimeMs === stats.mtimeMs) {
		if (cached.activeBranch) return rememberJournalBranch(path, cached, { entries: cached.entries, branch: cached.activeBranch });
	}
	if (cached && stats.size > cached.size && stats.size - cached.windowStart <= MAX_TAIL_BYTES) {
		const file = await open(path, "r");
		try {
			const length = stats.size - cached.size;
			const buffer = Buffer.alloc(length);
			let offset = 0;
			while (offset < length) {
				const { bytesRead } = await file.read(buffer, offset, length - offset, cached.size + offset);
				if (bytesRead <= 0) break;
				offset += bytesRead;
			}
			if (offset === length) {
				const appended = cached.partial + buffer.toString("utf8");
				const parsed = parseCompleteLines(appended);
				const entries = [...cached.entries, ...parsed.entries];
				return rememberJournalBranch(path, {
					size: stats.size,
					mtimeMs: stats.mtimeMs,
					windowStart: cached.windowStart,
					entries,
					partial: parsed.partial,
					activeLeafId: leafAfter(cached.activeLeafId, parsed.entries),
					activeBranch: null,
				}, { entries, branch: resolveActiveBranchFromEntries(entries) });
			}
			// A short read means the file changed under us; drop the cache and re-read fully.
			journalCache.delete(path);
		} finally { await file.close(); }
	}
	const text = await readTail(path);
	const parsed = parseCompleteLines(text);
	const entries = parsed.entries;
	const after = await stat(path).catch(() => undefined);
	if (!after || after.size !== stats.size || after.mtimeMs !== stats.mtimeMs) {
		// Appended while reading: caching the old size against newer content would replay those bytes.
		return { entries, branch: resolveActiveBranchFromEntries(entries) };
	}
	return rememberJournalBranch(path, {
		size: stats.size,
		mtimeMs: stats.mtimeMs,
		windowStart: Math.max(0, stats.size - MAX_TAIL_BYTES),
		entries,
		partial: parsed.partial,
		activeLeafId: leafAfter(null, parsed.entries),
		activeBranch: null,
	}, { entries, branch: resolveActiveBranchFromEntries(entries) });
}

function rememberJournalBranch(path: string, entry: JournalCacheEntry, value: { entries: Record<string, unknown>[]; branch: ActiveBranchResolution }): { entries: Record<string, unknown>[]; branch: ActiveBranchResolution } {
	journalCache.delete(path);
	entry.activeBranch = value.branch;
	journalCache.set(path, entry);
	return value;
}

/** Drop a session's cached parse (test hooks and explicit invalidation). */
export function forgetJournalCache(path?: string): void {
	if (path) journalCache.delete(path);
	else journalCache.clear();
}

function resolveActiveBranch(lines: string[]): ActiveBranchResolution {
	const entries: Record<string, unknown>[] = [];
	for (const line of lines) {
		if (!line.trim()) continue;
		const entry = parseLine(line);
		if (entry) entries.push(entry);
	}
	return resolveActiveBranchFromEntries(entries);
}

function resolveActiveBranchFromEntries(entries: Record<string, unknown>[]): ActiveBranchResolution {
	const allEntries: Record<string, unknown>[] = [];
	const byId = new Map<string, { entry: Record<string, unknown>; index: number }>();
	const seenParents = new Set<string>();
	const allMessageIds = new Set<string>();
	let activeLeafId: string | null = null;
	let hasBranching = false;

	for (const entry of entries) {
		const index = allEntries.length;
		allEntries.push(entry);
		const id = typeof entry.id === "string" && entry.id ? entry.id : undefined;
		const parentId = typeof entry.parentId === "string" && entry.parentId ? entry.parentId : null;
		if (entry.type === "message" && id) allMessageIds.add(id);
		if (entry.type === "branch_head") {
			hasBranching = true;
			activeLeafId = parentId;
			continue;
		}
		if (id) {
			byId.set(id, { entry, index });
			activeLeafId = id;
		}
		if (parentId) {
			if (seenParents.has(parentId)) hasBranching = true;
			seenParents.add(parentId);
		}
	}

	if (!hasBranching) {
		return { allEntries, activeEntries: allEntries, activeLeafId, hasBranching: false, allMessageIds };
	}

	const chain: Record<string, unknown>[] = [];
	const visited = new Set<string>();
	let currentId: string | null = activeLeafId;
	let rootIndex = -1;
	while (currentId && !visited.has(currentId)) {
		visited.add(currentId);
		const found = byId.get(currentId);
		if (!found) break;
		chain.push(found.entry);
		rootIndex = found.index;
		currentId = typeof found.entry.parentId === "string" && found.entry.parentId ? found.entry.parentId : null;
	}
	chain.reverse();

	// Preserve any legacy id-less prefix entries that preceded the first id-bearing root.
	if (rootIndex > 0) {
		const root = chain[0];
		if (root && (root.parentId === null || root.parentId === undefined)) {
			const legacyPrefix = allEntries.slice(0, rootIndex).filter((entry) => !(typeof entry.id === "string" && entry.id) && entry.type !== "branch_head");
			if (legacyPrefix.length > 0) return { allEntries, activeEntries: [...legacyPrefix, ...chain], activeLeafId, hasBranching: true, allMessageIds };
		}
	}

	return { allEntries, activeEntries: chain, activeLeafId, hasBranching: true, allMessageIds };
}

function getActiveLeafIdFromText(text: string): string | null {
	return resolveActiveBranch(text.trimEnd().split(/\r?\n/)).activeLeafId;
}

export type RetryInspection = {
	userEntryId: string;
	userMessage: AgentMessage;
	removedEntryIds: string[];
	hasTrailingEntries: boolean;
	hasTrailingCompaction: boolean;
	trailingMessageIds: Set<string>;
};

export type RetryRollbackResult = {
	userEntryId: string;
	userMessage: AgentMessage;
	removedEntryIds: string[];
	history: AgentMessage[];
};

export async function inspectLastUserTurnForRetry(sessionId: string): Promise<RetryInspection> {
	const path = await findJournal(sessionId);
	if (!path) throw new Error("No conversation history available to retry");
	const { activeEntries } = resolveActiveBranch((await readTail(path)).split(/\r?\n/));
	let userIndex = -1;
	for (let index = activeEntries.length - 1; index >= 0; index -= 1) {
		const entry = activeEntries[index];
		const message = entry?.type === "message" && entry.message && typeof entry.message === "object" && !Array.isArray(entry.message)
			? entry.message as Record<string, unknown>
			: undefined;
		if (message?.role === "user") {
			userIndex = index;
			break;
		}
	}
	if (userIndex < 0) throw new Error("No user message available to retry");
	const userEntry = activeEntries[userIndex]!;
	const userEntryId = typeof userEntry.id === "string" ? userEntry.id : "";
	if (!userEntryId) throw new Error("Last user message has no entry id; cannot branch for retry");
	const trailingEntries = activeEntries.slice(userIndex + 1);
	const hasTrailingCompaction = trailingEntries.some((entry) => entry.type === "compaction");
	const removedEntryIds: string[] = [];
	const trailingMessageIds = new Set<string>();
	for (const entry of trailingEntries) {
		if (entry.type !== "message" || !entry.message || typeof entry.message !== "object" || Array.isArray(entry.message)) continue;
		const id = typeof entry.id === "string" ? entry.id : "";
		if (id) {
			removedEntryIds.push(id);
			trailingMessageIds.add(id);
		}
	}
	return {
		userEntryId,
		userMessage: userEntry.message as AgentMessage,
		removedEntryIds,
		hasTrailingEntries: trailingEntries.length > 0,
		hasTrailingCompaction,
		trailingMessageIds,
	};
}

/**
 * Roll back the active branch head to the latest user message without deleting
 * prior assistant attempts from the append-only journal.
 */
export async function rollbackToLastUserMessage(
	sessionId: string,
	options?: { targetEntryId?: string; reason?: string },
): Promise<RetryRollbackResult> {
	assertNodeWritesEnabled();
	const path = await findJournal(sessionId);
	if (!path) throw new Error("No conversation history available to retry");
	const inspection = await inspectLastUserTurnForRetry(sessionId);
	if (inspection.hasTrailingCompaction) {
		throw new Error("Cannot retry across a compaction boundary");
	}
	const targetEntryId = typeof options?.targetEntryId === "string" && options.targetEntryId.trim()
		? options.targetEntryId.trim()
		: undefined;
	if (targetEntryId && !inspection.trailingMessageIds.has(targetEntryId)) {
		throw new Error("Can only retry the latest assistant turn");
	}
	if (inspection.hasTrailingEntries) {
		const entry = {
			type: "branch_head",
			id: randomBytes(4).toString("hex"),
			parentId: inspection.userEntryId,
			timestamp: new Date().toISOString(),
			reason: options?.reason ?? "retry",
		};
		await appendFile(path, `${JSON.stringify(entry)}\n`, { encoding: "utf8", mode: 0o600 });
	}
	const history = await readAgentHistory(sessionId);
	return {
		userEntryId: inspection.userEntryId,
		userMessage: inspection.userMessage,
		removedEntryIds: inspection.removedEntryIds,
		history,
	};
}

/**
 * Copy the active branch of `sourceSessionId` up to `upToEntryId` into a brand-new
 * session journal (`targetSessionId`). When `excludeTarget` is true, entries strictly
 * preceding `upToEntryId` are copied (used for "edit user prompt and branch").
 */
export async function forkJournalAtEntry(
	sourceSessionId: string,
	targetSessionId: string,
	options?: { upToEntryId?: string; excludeTarget?: boolean },
): Promise<{ copiedEntries: number }> {
	assertNodeWritesEnabled();
	const targetPath = journalPath(targetSessionId);
	const sourcePath = await findJournal(sourceSessionId);
	if (!sourcePath) return { copiedEntries: 0 };
	const { activeEntries } = resolveActiveBranch((await readTail(sourcePath)).split(/\r?\n/));
	let entries = activeEntries.filter((entry) => entry.type !== "branch_head");
	const upToEntryId = typeof options?.upToEntryId === "string" && options.upToEntryId.trim()
		? options.upToEntryId.trim()
		: undefined;
	if (upToEntryId) {
		const idx = entries.findIndex((entry) => entry.id === upToEntryId);
		if (idx < 0) throw new Error(`Branch point ${upToEntryId} not found in conversation history`);
		entries = options?.excludeTarget ? entries.slice(0, idx) : entries.slice(0, idx + 1);
	}
	if (entries.length === 0) return { copiedEntries: 0 };
	await mkdir(join(dataDir, "sessions"), { recursive: true, mode: 0o700 });
	let prevId: string | null = null;
	const lines = entries.map((entry) => {
		const id = typeof entry.id === "string" && entry.id ? entry.id : randomBytes(4).toString("hex");
		const copy = { ...entry, id, parentId: prevId };
		prevId = id;
		return JSON.stringify(copy);
	});
	await writeFile(targetPath, `${lines.join("\n")}\n`, { encoding: "utf8", mode: 0o600 });
	return { copiedEntries: lines.length };
}

export async function readAgentHistory(sessionId: string): Promise<AgentMessage[]> {
	const path = await findJournal(sessionId);
	if (!path) return [];
	const { allEntries, activeEntries } = (await readJournalWithBranch(path)).branch;
	const timeline = repairTimelineCutByMetadata(allEntries, activeEntries);
	const messages: AgentMessage[] = [];
	let compaction: { summary: string; droppedUserTurns: number } | undefined;
	let trimBudget: number | undefined;
	for (const entry of timeline) {
		if (entry.type === "compaction" && typeof entry.summary === "string" && typeof entry.droppedUserTurns === "number") {
			compaction = { summary: entry.summary, droppedUserTurns: Math.max(0, Math.trunc(entry.droppedUserTurns)) };
			trimBudget = undefined;
			continue;
		}
		// A trim always belongs to the compaction before it; a newer compaction invalidates it.
		if (entry.type === "compaction_trim" && typeof entry.budgetChars === "number" && entry.budgetChars > 0) {
			trimBudget = entry.budgetChars;
			continue;
		}
		if (entry.type !== "message" || !entry.message || typeof entry.message !== "object") continue;
		const message = entry.message as Record<string, unknown>;
		if (["user", "assistant", "toolResult"].includes(String(message.role))) messages.push(message as AgentMessage);
	}
	const compacted = applyCompactionSummary(messages, compaction);
	return trimBudget ? trimLaneHistory(compacted, { maxChars: trimBudget }).history : compacted;
}

/** Entry types that describe the session rather than advance the conversation. */
const METADATA_ENTRY_TYPES = new Set(["model_change", "thinking_level_change", "session_info", "compaction_trim"]);

/**
 * Re-attach a branch that a metadata entry cut in two.
 *
 * Model and thinking changes used to be appended with no parent, which made them a new root: the next
 * message attached to them and every earlier message fell off the active branch, so the agent kept
 * answering with an empty history after each model switch. Journals written before that fix still
 * start a branch with such a root. When the message right before it belongs to another root of the
 * same journal, the two are one conversation — joining them restores what the switch was meant to
 * observe, and de-duplicates the journal's own log of those earlier messages.
 *
 * The join only happens when the preceding message was never part of the active chain, so a genuine
 * fork is left alone.
 */
function repairTimelineCutByMetadata(
	allEntries: Record<string, unknown>[],
	activeEntries: Record<string, unknown>[],
): Record<string, unknown>[] {
	const root = activeEntries[0];
	if (!root) return activeEntries;
	// Older entries omit `parentId` entirely instead of writing null, so both count as a root.
	const isRoot = root.parentId === null || root.parentId === undefined;
	if (!isRoot || !METADATA_ENTRY_TYPES.has(String(root.type))) return activeEntries;
	const rootIndex = allEntries.indexOf(root);
	if (rootIndex <= 0) return activeEntries;
	const onActiveChain = new Set(activeEntries);
	const orphanMessage = allEntries.slice(0, rootIndex).reverse()
		.find((entry) => entry.type === "message" && !onActiveChain.has(entry));
	if (!orphanMessage) return activeEntries;
	const seen = new Set<string>();
	return allEntries.slice(0, rootIndex + 1).filter((entry) => {
		if (entry === root) return true;
		if (entry.type !== "message") return false;
		const id = typeof entry.id === "string" ? entry.id : undefined;
		if (id) {
			if (seen.has(id)) return false;
			seen.add(id);
		}
		return true;
	});
}

function applyCompactionSummary(
	messages: AgentMessage[],
	compaction: { summary: string; droppedUserTurns: number } | undefined,
): AgentMessage[] {
	if (!compaction || compaction.droppedUserTurns === 0) return dropUnidentifiableToolExchanges(messages);
	let userTurns = 0;
	const split = messages.findIndex((message) => {
		if (message.role !== "user") return false;
		userTurns += 1;
		return userTurns > compaction.droppedUserTurns;
	});
	const kept = split < 0 ? [] : messages.slice(split);
	const summary: AgentMessage = {
		role: "user",
		content: `[AetherOS 手动压缩摘要 · 系统摘要，不是新的用户请求]\n更早的 ${compaction.droppedUserTurns} 轮对话已压缩为以下要点：\n${compaction.summary}\n[摘要结束]`,
		timestamp: Date.now(),
	};
	return [summary, ...dropUnidentifiableToolExchanges(kept)];
}

/** Record a Pi-generated summary while retaining the full visible transcript. */
export async function appendCompaction(sessionId: string, summary: string, droppedUserTurns: number): Promise<void> {
	assertNodeWritesEnabled();
	if (!summary.trim()) throw new Error("compaction summary cannot be empty");
	if (!Number.isInteger(droppedUserTurns) || droppedUserTurns < 0) throw new Error("invalid dropped user turn count");
	const path = (await findJournal(sessionId)) ?? journalPath(sessionId);
	if (!(await findJournal(sessionId))) await mkdir(join(dataDir, "sessions"), { recursive: true, mode: 0o700 });
	let parentId: string | null = null;
	try {
		parentId = getActiveLeafIdFromText(await readTail(path));
	} catch (error) { if (!isMissingFile(error)) throw error; }
	await appendFile(path, `${JSON.stringify({ type: "compaction", id: randomBytes(4).toString("hex"), parentId, timestamp: new Date().toISOString(), summary, droppedUserTurns })}\n`, { encoding: "utf8", mode: 0o600 });
}

/**
 * Persist the mechanical trim that closes the gap a summary could not.
 *
 * The summary drops whole user turns, which leaves a tool-heavy session far above budget: one
 * compaction wrote 617k chars over a 167k threshold and the next turn compacted again, forever.
 * The diet that fixes it only lived in the turn's memory, so the journal handed the same megabytes
 * back on the next read. Recording the budget makes `readAgentHistory` reproduce the same view.
 */
export async function appendCompactionTrim(sessionId: string, budgetChars: number): Promise<void> {
	assertNodeWritesEnabled();
	if (!Number.isFinite(budgetChars) || budgetChars <= 0) return;
	const path = (await findJournal(sessionId)) ?? journalPath(sessionId);
	if (!(await findJournal(sessionId))) await mkdir(join(dataDir, "sessions"), { recursive: true, mode: 0o700 });
	let parentId: string | null = null;
	try {
		parentId = getActiveLeafIdFromText(await readTail(path));
	} catch (error) { if (!isMissingFile(error)) throw error; }
	await appendFile(path, `${JSON.stringify({ type: "compaction_trim", id: randomBytes(4).toString("hex"), parentId, timestamp: new Date().toISOString(), budgetChars: Math.round(budgetChars) })}\n`, { encoding: "utf8", mode: 0o600 });
}

export async function getSessionEvents(sessionId: string, limit = 20): Promise<Record<string, unknown>[]> {
	if (!sessionId.trim()) return [];
	const path = await findJournal(sessionId);
	if (!path) return [];
	const boundedLimit = Math.max(1, Math.min(200, Math.trunc(limit)));
	const events: Record<string, unknown>[] = [];
	for (const [seq, line] of (await readTail(path)).split(/\r?\n/).entries()) {
		const entry = parseLine(line);
		if (!entry) continue;
		// Trim bookkeeping carries no conversational content; it would render as an empty row.
		if (entry.type === "compaction_trim") continue;
		const message = entry.message && typeof entry.message === "object" ? entry.message as Record<string, unknown> : undefined;
		const parts: string[] = [];
		if (Array.isArray(message?.content)) for (const part of message.content) {
			if (!part || typeof part !== "object") continue;
			const item = part as Record<string, unknown>;
			if (item.type === "text" && typeof item.text === "string") parts.push(item.text);
			else if (item.type === "toolCall" && typeof item.name === "string") parts.push(`→ ${item.name}`);
		}
		if (!message && typeof entry.modelId === "string") parts.push(`模型切换为 ${entry.modelId}`);
		const flat = parts.join(" ").replace(/\s+/g, " ").trim();
		const chars = [...flat];
		events.push({ seq, timestamp: typeof entry.timestamp === "string" ? entry.timestamp : "", type: typeof entry.type === "string" ? entry.type : "unknown", role: typeof message?.role === "string" ? message.role : null, summary: chars.length > 160 ? `${chars.slice(0, 160).join("")}…` : flat, truncated: chars.length > 160 });
	}
	return events.slice(-boundedLimit);
}

export async function deleteAgentHistory(sessionId: string): Promise<void> {
	if (!/^[A-Za-z0-9._-]{1,128}$/.test(sessionId)) throw new Error("invalid session id");
	assertNodeWritesEnabled();
	const direct = join(dataDir, "sessions", `${sessionId}.jsonl`);
	await rm(direct, { force: true });
	const root = join(dataDir, "agent", "sessions");
	for (const provider of await readdir(root).catch(() => [])) {
		const directory = join(root, provider);
		for (const name of await readdir(directory).catch(() => [])) {
			if (name.endsWith(".jsonl") && name.slice(0, -".jsonl".length) === sessionId) await rm(join(directory, name), { force: true });
		}
	}
}

const messageWrites = new Map<string, Promise<string>>();

export async function appendAgentMessage(sessionId: string, message: AgentMessage): Promise<string> {
	const previous = messageWrites.get(sessionId);
	const write = (previous ? previous.catch(() => undefined) : Promise.resolve())
		.then(() => appendAgentMessageEntry(sessionId, message));
	messageWrites.set(sessionId, write);
	try {
		return await write;
	} finally {
		if (messageWrites.get(sessionId) === write) messageWrites.delete(sessionId);
	}
}

async function appendAgentMessageEntry(sessionId: string, message: AgentMessage): Promise<string> {
	assertNodeWritesEnabled();
	const existingPath = await findJournal(sessionId);
	const path = existingPath ?? journalPath(sessionId);
	if (!existingPath) await mkdir(join(dataDir, "sessions"), { recursive: true, mode: 0o700 });
	const id = randomBytes(8).toString("hex");
	const now = Date.now();
	const entry = {
		type: "message",
		id,
		parentId: await readActiveLeafId(path),
		timestamp: new Date(now).toISOString(),
		message: { ...message, timestamp: typeof message.timestamp === "number" ? message.timestamp : now },
	};
	await appendFile(path, `${JSON.stringify(entry)}\n`, { encoding: "utf8", mode: 0o600 });
	return id;
}

/**
 * Current leaf of the session's message chain, or null for an empty or missing journal.
 *
 * Metadata entries (model or thinking changes) do not carry a parent of their own, so without
 * this they would open a new root and every later message would attach to that orphan instead of
 * the real conversation — which silently dropped the whole transcript from the branch the model reads.
 */
export async function readActiveLeafId(path: string): Promise<string | null> {
	// Serve from the incremental parse instead of re-reading and re-parsing the journal tail.
	// This runs once per checkpointed message, so the old O(history) read dominated long turns.
	await readJournalEntries(path);
	return journalCache.get(path)?.activeLeafId ?? null;
}

/**
 * Append an entry that does not itself advance the conversation (model or thinking changes).
 * It is recorded with the current leaf as its parent so that it stays an observation on the active
 * branch rather than becoming a competing root.
 */
export async function appendJournalMetadata(sessionId: string, entry: Record<string, unknown>): Promise<void> {
	if (!/^[A-Za-z0-9._-]{1,128}$/.test(sessionId)) throw new Error("invalid session id");
	assertNodeWritesEnabled();
	const existingPath = await findJournal(sessionId);
	const path = existingPath ?? journalPath(sessionId);
	await mkdir(join(dataDir, "sessions"), { recursive: true, mode: 0o700 });
	const record = {
		...entry,
		id: randomBytes(8).toString("hex"),
		parentId: await readActiveLeafId(path),
		timestamp: new Date().toISOString(),
	};
	await appendFile(path, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
}

function isMissingFile(error: unknown): boolean {
	return Boolean(error && typeof error === "object" && "code" in error && error.code === "ENOENT");
}

async function readTail(path: string): Promise<string> {
	const file = await open(path, "r");
	try {
		const { size } = await file.stat();
		const start = Math.max(0, size - MAX_TAIL_BYTES);
		const buffer = Buffer.alloc(size - start);
		let offset = 0;
		while (offset < buffer.length) {
			const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, start + offset);
			if (bytesRead <= 0) break;
			offset += bytesRead;
		}
		let text = buffer.subarray(0, offset).toString("utf8");
		if (start > 0) {
			const firstNewline = text.indexOf("\n");
			text = firstNewline < 0 ? "" : text.slice(firstNewline + 1);
		}
		return text;
	} finally {
		await file.close();
	}
}

async function readInstances(): Promise<SessionInfo[]> {
	try {
		const content = await readFile(instancesPath, "utf8");
		const value: unknown = JSON.parse(content);
		return Array.isArray(value) ? value as SessionInfo[] : [];
	} catch {
		return [];
	}
}

function parseLine(line: string): Record<string, unknown> | undefined {
	try {
		const value: unknown = JSON.parse(line);
		return value && typeof value === "object" && !Array.isArray(value)
			? value as Record<string, unknown>
			: undefined;
	} catch {
		return undefined;
	}
}

export async function getConversation(sessionId: string, sinceEntryId?: string): Promise<Record<string, unknown>> {
	if (!sessionId.trim()) throw new Error("Missing instanceId");
	const journalPath = await findJournal(sessionId);
	const { allEntries, activeEntries, hasBranching, allMessageIds } = journalPath
		? (await readJournalWithBranch(journalPath)).branch
		: resolveActiveBranchFromEntries([]);
	const messageEntries: Array<{ id: string; message: Record<string, unknown> }> = [];
	let model: Record<string, unknown> | null = null;
	let thinkingLevel = "medium";
	let sessionName: string | undefined;

	for (const entry of allEntries) {
		switch (entry.type) {
			case "model_change":
				model = {
					id: typeof entry.modelId === "string" ? entry.modelId : null,
					name: typeof entry.name === "string" ? entry.name : typeof entry.modelId === "string" ? entry.modelId : null,
					provider: typeof entry.provider === "string" ? entry.provider : null,
				};
				break;
			case "thinking_level_change":
				if (typeof entry.thinkingLevel === "string") thinkingLevel = entry.thinkingLevel;
				break;
			case "session_info":
				if (typeof entry.name === "string") sessionName = entry.name;
				break;
		}
	}

	for (const entry of activeEntries) {
		if (entry.type !== "message") continue;
		const message = entry.message;
		if (message && typeof message === "object" && !Array.isArray(message)) {
			messageEntries.push({
				id: typeof entry.id === "string" ? entry.id : "",
				message: message as Record<string, unknown>,
			});
		}
	}

	const instances = await readInstances();
	const session = instances.find((entry) => entry.sessionId === sessionId);
	const label = sessionName ?? session?.name;
	const currentIndex = sinceEntryId
		? messageEntries.findIndex((entry) => entry.id === sinceEntryId)
		: -1;
	const incremental = currentIndex >= 0;
	const replaced = Boolean(sinceEntryId && currentIndex < 0 && (allMessageIds.has(sinceEntryId) || hasBranching));
	const visibleEntries = incremental ? messageEntries.slice(currentIndex + 1) : messageEntries;
	const messages = visibleEntries.map(({ id, message }) => ({ ...message, entryId: id }));
	const lastEntryId = messageEntries.at(-1)?.id ?? null;
	const instance = {
		id: sessionId,
		status: session?.running ? "online" : "stopped",
		mode: session?.mode === "code" ? "code" : "work",
		cwd: session?.cwd ?? null,
		label: label ?? null,
		sessionId,
		createdAt: session?.createdAt ?? "",
	};
	return {
		instance,
		messages,
		state: {
			model,
			thinkingLevel,
			sessionId,
			sessionName: label ?? null,
			messageCount: messageEntries.length,
			isStreaming: session?.running ?? false,
			isDispatching: session?.dispatching ?? null,
		},
		lastEntryId,
		incremental,
		replaced,
	};
}
