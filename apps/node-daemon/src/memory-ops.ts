
/**
 * How similar two session focuses must be to count as the same recurring task.
 *
 * `textSimilarity` is character-bigram overlap (Jaccard), not an embedding distance: 0.42 here means
 * "shares about two fifths of its bigrams", which is a much looser bar than the same number would be
 * as a cosine score. Do not unify the two constants — they are different units.
 */
const RECURRENCE_BIGRAM_SIMILARITY = 0.42;
import { rankMemoryCandidates, type MemoryCandidate } from "./memory-ranking.js";
import { recordMemoryRevision, canReadMemory, setMemoryAccess, listMemoryRevisions, normalizeMemoryAttribution, type MemoryAttribution } from "./memory-governance.js";
import { queryMemoryGraph, textSimilarity, touchRecalledMemories } from "./mem-engine.js";
import { indexMemoryVector } from "./semantic-memory.js";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { readAgentHistory } from "./journal.js";
import { listSessions } from "./sessions.js";
import { databasePath, dataDir, assertNodeWritesEnabled } from "./paths.js";

export type MemoryEntry = {
	id: string;
	cwd: string;
	scope: string;
	type: string;
	key: string;
	value: string;
	body: string | null;
	createdAt: string;
	updatedAt: string;
};

export type ArchivedMemoryEntry = {
	id: string;
	cwd: string;
	type: string;
	key: string;
	value: string;
	body?: string | null;
	reason: string;
	archivedAt: string;
	scope: string;
};

export type ContextMemoryRecord = {
	id: string;
	source: "project_memory" | "personal_memory";
	scope: string;
	label: string;
	content: string;
	version: string;
	totalChars: number;
	confidence?: number;
	importance?: number;
};

export type ContextMemoryPage = ContextMemoryRecord & { offset: number; totalChars: number; nextOffset: number | null };

export function configureMemoryAccess(memoryId: string, ownerAgent: string, visibility: string, agents: string[]) {
	const db = openDatabase(false);
	try { setMemoryAccess(db,memoryId,ownerAgent,visibility,agents); return {ok:true}; } finally { db.close(); }
}

export function memoryRevisionHistory(memoryId: string, cwd: string) {
	const db = openDatabase(true);
	try { return listMemoryRevisions(db,memoryId,cwd); } finally { db.close(); }
}

export function memoryGovernanceRecords(cwd: string): Array<{id:string;key:string;type:string;scope:string;updatedAt:string;ownerAgent:string|null;visibility:string|null;revisions:number;version:string;agents:string[]}> {
	const db = openDatabase(true);
	try {
		return (db.prepare(`SELECT m.id,m.key,m.value,m.body,m.entry_type AS type,m.scope,m.updated_at AS updatedAt,p.owner_agent AS ownerAgent,p.visibility,
			(SELECT count(*) FROM memory_revisions r WHERE r.memory_id=m.id) AS revisions
			FROM memory_entries m LEFT JOIN memory_access p ON p.memory_id=m.id
			WHERE (m.cwd=? AND m.scope='project') OR m.scope='global'
			UNION ALL SELECT m.id,m.category AS key,m.content AS value,NULL AS body,'personal' AS type,'user' AS scope,m.updated_at AS updatedAt,p.owner_agent AS ownerAgent,p.visibility,
			(SELECT count(*) FROM memory_revisions r WHERE r.memory_id=m.id) AS revisions
			FROM personal_memories m LEFT JOIN memory_access p ON p.memory_id=m.id
			WHERE m.expires_at IS NULL OR m.expires_at>? ORDER BY updatedAt DESC LIMIT 100`).all(cwd,new Date().toISOString()) as Array<{id:string;key:string;value:string;body:string|null;type:string;scope:string;updatedAt:string;ownerAgent:string|null;visibility:string|null;revisions:number}>).map(row=>{
			const {value,body,...metadata}=row;
			return {...metadata,version:createHash("sha256").update(row.scope==="user" ? String(value) : `${row.key}\n${value}${body ? `\n${body}` : ""}`).digest("hex"),agents:db.prepare("SELECT agent_id AS id FROM memory_agent_grants WHERE memory_id=?").all(String(row.id)).map(agent=>String((agent as {id:string}).id))};
		});
	} finally { db.close(); }
}

export function restoreMemoryRevision(memoryId: string, revisionId: string, cwd: string, expectedVersion: string, attribution: MemoryAttribution = {type:"rollback",scope:"project",evidence:[`restored_revision:${revisionId}`]}) {
	const db=openDatabase(false);
	try {
		db.exec("BEGIN IMMEDIATE");
		const current=db.prepare("SELECT id,cwd,scope,key,value,body,updated_at AS updatedAt,revision_number AS revisionNumber,NULL AS confidence FROM memory_entries WHERE id=? AND (cwd=? OR scope='global') UNION ALL SELECT id,'' AS cwd,'user' AS scope,category AS key,content AS value,NULL AS body,updated_at AS updatedAt,revision_number AS revisionNumber,confidence FROM personal_memories WHERE id=?").get(memoryId,cwd,memoryId) as (MemoryEntry&{revisionNumber:number;confidence:number|null})|undefined;
		const revision=db.prepare("SELECT value,body,revision_number AS revisionNumber,confidence FROM memory_revisions WHERE id=? AND memory_id=? AND (cwd=? OR scope IN ('global','user'))").get(revisionId,memoryId,cwd) as {value:string;body:string|null;revisionNumber:number;confidence:number|null}|undefined;
		if(!current||!revision) throw new Error("Memory revision not found");
		const version=createHash("sha256").update(current.scope==="user" ? current.value : `${current.key}\n${current.value}${current.body ? `\n${current.body}` : ""}`).digest("hex");
		if(version!==expectedVersion) throw new Error("Memory changed. Reload its history before restoring.");
		recordMemoryRevision(db,{...current,revisionNumber:current.revisionNumber,attribution,confidence:current.confidence??undefined});
		pruneMemoryRevisions(db, memoryId);
		const now=new Date().toISOString();
		const meta=normalizeMemoryAttribution(attribution);
		if(current.scope==="user") db.prepare("UPDATE personal_memories SET content=?,updated_at=?,revision_number=?,attribution_type='rollback',attribution_scope=?,attribution_scope_id=?,evidence_json=?,confidence=COALESCE(?,confidence) WHERE id=?").run(revision.value,now,current.revisionNumber+1,meta.scope,meta.scopeId,meta.evidenceJson,revision.confidence,memoryId);
		else db.prepare("UPDATE memory_entries SET value=?,body=?,updated_at=?,revision_number=?,attribution_type='rollback',attribution_scope=?,attribution_scope_id=?,evidence_json=? WHERE id=?").run(revision.value,revision.body,now,current.revisionNumber+1,meta.scope,meta.scopeId,meta.evidenceJson,memoryId);
		db.exec("COMMIT");
		return {ok:true};
	} catch(error) { db.exec("ROLLBACK"); throw error; }
	finally { db.close(); }
}

function contextTerms(query: string): string[] {
	const normalized = query.normalize("NFKC").toLocaleLowerCase();
	const terms: string[] = normalized.match(/[a-z0-9_]{2,}/gu) ?? [];
	for (const sequence of normalized.match(/[\u3400-\u9fff]+/gu) ?? []) {
		if (sequence.length < 2) continue;
		for (let index = 0; index < sequence.length - 1; index += 1) terms.push(sequence.slice(index, index + 2));
	}
	return [...new Set(terms)].slice(0, 40);
}

/** Strip internal desktop/runtime XML tags and persona filler before persisting memory digests. */
export function cleanMemoryDigestText(raw: string): string {
	return raw
		.replace(/<ambient_desktop_context>[\s\S]*?<\/ambient_desktop_context>/gi, " ")
		.replace(/<ambient_desktop_context\b[\s\S]*$/gi, " ")
		.replace(/<aether-vision-context[\s\S]*?<\/aether-vision-context>/gi, " ")
		.replace(/<aether-attachments>[\s\S]*?<\/aether-attachments>/gi, " ")
		.replace(/<aether-session-refs>[\s\S]*?<\/aether-session-refs>/gi, " ")
		.replace(/<aether_runtime_context>[\s\S]*?<\/aether_runtime_context>/gi, " ")
		.replace(/<aether-session-ref[\s\S]*?<\/aether-session-ref>/gi, " ")
		.replace(/```[\s\S]*?```/g, " ")
		.replace(/^\s*(?:Darling[，,\s—-]+|明白[，,\s]*Darling[，,\s—-]+|收到[，,\s]*Darling[，,\s—-]+|好哒[，,\s]*|哼哼[，,\s]*|遵命[，,\s]*)/i, "")
		.replace(/\s+/g, " ")
		.trim();
}

function extractCleanDigestDecisions(answer: string, maxLines = 3): string[] {
	const cleanedBody = answer
		.replace(/<ambient_desktop_context>[\s\S]*?<\/ambient_desktop_context>/gi, "\n")
		.replace(/<ambient_desktop_context\b[\s\S]*$/gi, "\n")
		.replace(/<aether-vision-context[\s\S]*?<\/aether-vision-context>/gi, "\n")
		.replace(/<aether-attachments>[\s\S]*?<\/aether-attachments>/gi, "\n")
		.replace(/<aether-session-refs>[\s\S]*?<\/aether-session-refs>/gi, "\n")
		.replace(/```[\s\S]*?```/g, "\n")
		.replace(/\r/g, "");
	const lines = cleanedBody
		.split(/\n+/)
		.map((line) => cleanMemoryDigestText(line))
		.filter((line) => {
			if (!line || line.length < 8) return false;
			if (line.startsWith("#") || line.startsWith("---") || /^\|[\s:|-]+\|$/.test(line)) return false;
			if (/^\|.*\|$/.test(line) && line.split("|").length >= 4) return false;
			if (/^(?:哼哼|收到啦|好哒|遵命|看到啦|太好了|没问题)/.test(line)) return false;
			return true;
		})
		.map((line) => [...line].slice(0, 180).join(""));
	return [...new Set(lines)].slice(0, maxLines);
}

/** Revision retention per memory: newest N kept, older pruned on write. */
const MEMORY_REVISIONS_KEEP = 20;

function pruneMemoryRevisions(db: DatabaseSync, memoryId: string): void {
	db.prepare(`DELETE FROM memory_revisions
		WHERE memory_id = ? AND id NOT IN (
			SELECT id FROM memory_revisions WHERE memory_id = ?
			ORDER BY recorded_at DESC, revision_number DESC
			LIMIT ${MEMORY_REVISIONS_KEEP}
		)`).run(memoryId, memoryId);
}

/** FTS 粗筛候选：memory_fts 支持 fts5 内容列或 term 倒排表两种形态；表缺失/无命中/异常时返回 undefined 走原 JS 扫描。 */
function memoryFtsCandidates(db: DatabaseSync, terms: string[]): { entries: Set<string>; personal: Set<string> } | undefined {
	try {
		if (!db.prepare(`SELECT name FROM sqlite_master WHERE name = 'memory_fts'`).get()) return undefined;
		const columns = (db.prepare(`PRAGMA table_info(memory_fts)`).all() as Array<{ name: string }>).map((column) => column.name);
		const likeTerms = terms.map((term) => `%${term.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_")}%`);
		const rows = columns.includes("term")
			? db.prepare(`SELECT DISTINCT memory_id AS id, kind FROM memory_fts WHERE term IN (${terms.map(() => "?").join(",")}) LIMIT 2000`)
					.all(...terms)
				// LIKE 子串粗筛而非 token 级 MATCH：rankMemoryCandidates 按 includes 契约命中长 token 内的子串（如无分隔符拼接词）。
			: db.prepare(`SELECT memory_id AS id, kind FROM memory_fts WHERE ${likeTerms.map(() => "content LIKE ? ESCAPE '\\'").join(" OR ")} LIMIT 2000`)
					.all(...likeTerms);
		if (!Array.isArray(rows) || rows.length === 0) return undefined;
		const candidates = { entries: new Set<string>(), personal: new Set<string>() };
		for (const row of rows as Array<{ id?: unknown; kind?: unknown }>) {
			if (typeof row.id !== "string" || !row.id) continue;
			if (row.kind === "personal") candidates.personal.add(row.id);
			else candidates.entries.add(row.id);
		}
		return candidates.entries.size + candidates.personal.size > 0 ? candidates : undefined;
	} catch {
		return undefined;
	}
}

function fetchEntriesByIds(db: DatabaseSync, crossWorkspace: boolean, cwd: string, ids: string[]) {
	if (ids.length === 0) return [];
	const scopeFilter = crossWorkspace ? "" : ` AND ((cwd = ? AND scope = 'project') OR scope = 'global')`;
	return db.prepare(
		`SELECT id, cwd AS entryCwd, scope, entry_type AS type, key, value, body, updated_at AS updatedAt
			FROM memory_entries WHERE id IN (${ids.map(() => "?").join(",")})${scopeFilter}`,
	).all(...ids, ...(crossWorkspace ? [] : [cwd])) as Array<{
		id: string;
		entryCwd: string;
		scope: string;
		type: string;
		key: string;
		value: string;
		body: string | null;
		updatedAt: string;
	}>;
}

function fetchPersonalRows(db: DatabaseSync, ids: string[]) {
	if (ids.length === 0) return [];
	return db.prepare(
		`SELECT id, category, content, confidence, importance, tags, updated_at AS updatedAt
			FROM personal_memories WHERE id IN (${ids.map(() => "?").join(",")}) AND (expires_at IS NULL OR expires_at > ?)`,
	).all(...ids, new Date().toISOString()) as Array<{ id: string; category: string; content: string; confidence: number; importance: number; tags: string; updatedAt: string }>;
}

/** Retrieve bounded references from the independent memory domain for one agent turn. */
export function selectContextMemories(
	cwd: string,
	query: string,
	limit = 8,
	agentId?: string,
	options: { crossWorkspace?: boolean } = {},
): ContextMemoryRecord[] {
	const terms = contextTerms(query);
	if (!terms.length || !existsSync(databasePath)) return [];
	const crossWorkspace = options.crossWorkspace === true;
	const db = openDatabase(true);
	try {
		const fts = memoryFtsCandidates(db, terms);
		const entries = fts
			? fetchEntriesByIds(db, crossWorkspace, cwd, [...fts.entries])
			: (crossWorkspace
				? db.prepare(`SELECT id, cwd AS entryCwd, scope, entry_type AS type, key, value, body, updated_at AS updatedAt FROM memory_entries`).all()
				: db.prepare(`SELECT id, cwd AS entryCwd, scope, entry_type AS type, key, value, body, updated_at AS updatedAt FROM memory_entries WHERE (cwd = ? AND scope = 'project') OR scope = 'global'`).all(cwd)) as Array<{
					id: string;
					entryCwd: string;
					scope: string;
					type: string;
					key: string;
					value: string;
					body: string | null;
					updatedAt: string;
				}>;
		const personal = fts
			? fetchPersonalRows(db, [...fts.personal])
			: db.prepare(`SELECT id, category, content, confidence, importance, tags, updated_at AS updatedAt FROM personal_memories WHERE expires_at IS NULL OR expires_at > ?`)
				.all(new Date().toISOString()) as Array<{ id: string; category: string; content: string; confidence: number; importance: number; tags: string; updatedAt: string }>;
		const ranked: MemoryCandidate<ContextMemoryRecord>[] = [];
		for (const entry of entries) {
			if (!canReadMemory(db, entry.id, agentId)) continue;
			const fullContent = `${entry.key}\n${entry.value}${entry.body ? `\n${entry.body}` : ""}`;
			const content = fullContent.slice(0, 12_000);
			const haystack = `${entry.type}\n${fullContent}`.toLocaleLowerCase();
			const sameWs = entry.entryCwd === cwd || entry.scope === "global";
			const wsTag = !sameWs && entry.entryCwd ? ` [${entry.entryCwd.replace(/\\/g, "/").split("/").filter(Boolean).at(-1) ?? ""}]` : "";

			ranked.push({
				text: haystack,
				identity: `${entry.scope}\n${fullContent}`,
				updatedAt: entry.updatedAt,
				prior: sameWs ? (entry.scope === "project" ? 2 : 0.8) : 0,
				record: {
					id: entry.id,
					source: "project_memory",
					scope: entry.scope,
					label: `${entry.type}: ${entry.key}${wsTag}`,
					content,
					version: createHash("sha256").update(fullContent).digest("hex"),
					totalChars: fullContent.length,
				},
			});
		}
		for (const memory of personal) {
			if (!canReadMemory(db, memory.id, agentId)) continue;
			const fullContent = String(memory.content ?? "");
			const content = fullContent.slice(0, 12_000);
			const tagged = typeof memory.tags === "string" ? memory.tags : "";
			const haystack = `${memory.category}\n${fullContent}\n${tagged}`.toLocaleLowerCase();

			ranked.push({ text: haystack, identity: `user\n${fullContent}`, updatedAt: memory.updatedAt, prior: Math.min(1, Math.max(0, Number(memory.importance) || 0)) + Math.min(1, Math.max(0, Number(memory.confidence) || 0)), record: {
				id: memory.id, source: "personal_memory", scope: "user", label: memory.category, content,
				version: createHash("sha256").update(fullContent).digest("hex"), totalChars: fullContent.length,
				confidence: Number(memory.confidence), importance: Number(memory.importance),
			} });
		}
		const boundedLimit = Number.isFinite(limit) ? Math.max(1, Math.min(20, Math.trunc(limit))) : 8;
		const selected = rankMemoryCandidates(ranked, terms, boundedLimit);
		const selectedIds = new Set(selected.map((item) => item.id));

		// 1-hop Entity-Relation Graph expansion: recall graph-linked memories even without exact keyword overlap
		if (selected.length < boundedLimit) {
			const graph = queryMemoryGraph(query, 6, agentId);
			if (graph.linkedMemoryIds.length > 0) {
				const personalById = new Map(personal.map((item) => [item.id, item]));
			if (fts) for (const row of fetchPersonalRows(db, graph.linkedMemoryIds)) personalById.set(row.id, row);
				for (const memId of graph.linkedMemoryIds) {
					if (selected.length >= boundedLimit) break;
					if (selectedIds.has(memId)) continue;
					const memory = personalById.get(memId);
					if (!memory || !canReadMemory(db, memory.id, agentId)) continue;
					const fullContent = String(memory.content ?? "");
					selected.push({
						id: memory.id,
						source: "personal_memory",
						scope: "user",
						label: `${memory.category} (graph)`,
						content: fullContent.slice(0, 12_000),
						version: createHash("sha256").update(fullContent).digest("hex"),
						totalChars: fullContent.length,
						confidence: Number(memory.confidence),
						importance: Number(memory.importance),
					});
					selectedIds.add(memId);
				}
			}
		}

		touchRecalledMemories(selected.map((item) => item.id));
		return selected;
	} finally { db.close(); }
}

/** Read one bounded page from a memory reference selected for this prompt. */
export function recallContextMemory(
	cwd: string,
	query: string,
	referenceId: string,
	offset = 0,
	pageSize = 4_000,
	expectedVersion?: string,
	agentId?: string,
	knownReference?: ContextMemoryRecord,
	options: { crossWorkspace?: boolean } = {},
): ContextMemoryPage | undefined {
	if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(pageSize) || pageSize < 1) throw new Error("Invalid memory page bounds");
	if (expectedVersion !== undefined && !/^[a-f0-9]{64}$/.test(expectedVersion)) throw new Error("Invalid memory reference version");
	const workspace = resolve(cwd);
	const allowCrossWorkspace = options.crossWorkspace === true || Boolean(knownReference);
	const selected = selectContextMemories(workspace, query, 8, agentId, { crossWorkspace: options.crossWorkspace === true }).find((item) => item.id === referenceId) ?? knownReference;
	if (!selected || !existsSync(databasePath)) return undefined;
	const db = openDatabase(true);
	try {
		if (!canReadMemory(db,referenceId,agentId)) return undefined;
		touchRecalledMemories([referenceId]);
		let content: string | undefined;
		if (selected.source === "project_memory") {
			const row = (allowCrossWorkspace
				? db.prepare(`SELECT scope, entry_type AS type, key, value, body FROM memory_entries WHERE id=?`).get(referenceId)
				: db.prepare(`SELECT scope, entry_type AS type, key, value, body FROM memory_entries
					WHERE id=? AND ((cwd=? AND scope='project') OR scope='global')`).get(referenceId, workspace)) as
				{ scope: string; type: string; key: string; value: string; body: string | null } | undefined;
			if (row) content = `${row.key}\n${row.value}${row.body ? `\n${row.body}` : ""}`;
		} else {
			const row = db.prepare(`SELECT category, content, confidence, importance FROM personal_memories
				WHERE id=? AND (expires_at IS NULL OR expires_at>?)`).get(referenceId, new Date().toISOString()) as
				{ category: string; content: string; confidence: number; importance: number } | undefined;
			if (row) content = row.content;
		}
		if (content === undefined) return undefined;
		const version = createHash("sha256").update(content).digest("hex");
		if (expectedVersion !== undefined && version !== expectedVersion) throw new Error("Memory reference changed; restart recall from offset 0 using the refreshed version");
		if (offset > content.length) throw new Error("Memory page offset exceeds the reference length");
		const boundedSize = Math.min(12_000, pageSize);
		if (offset > 0 && /[\uDC00-\uDFFF]/.test(content[offset] ?? "") && /[\uD800-\uDBFF]/.test(content[offset - 1])) throw new Error("Memory page offset splits a Unicode character");
		let end = Math.min(content.length, offset + boundedSize);
		if (end < content.length && /[\uD800-\uDBFF]/.test(content[end - 1] ?? "") && /[\uDC00-\uDFFF]/.test(content[end])) end -= 1;
		if (end === offset && offset < content.length) end = offset + 2;
		const page = content.slice(offset, end);
		return { ...selected, version, content: page, offset, totalChars: content.length, nextOffset: offset + page.length < content.length ? offset + page.length : null };
	} finally { db.close(); }
}

export async function getMemoryHub(cwd: string): Promise<Record<string, unknown>> {
	const memories = join(dataDir, "memories");
	const agent = join(dataDir, "agent");
	const readText = async (path: string): Promise<string> => readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return "";
		throw error;
	});
	const kv = (key: string): string => {
		const db = openDatabase(true);
		try {
			const row = db.prepare("SELECT value FROM key_values WHERE key = ?").get(key) as { value?: unknown } | undefined;
			return typeof row?.value === "string" ? row.value : "";
		} finally { db.close(); }
	};
	let handbook = await readText(join(memories, "MEMORY.md")) || await readText(join(agent, "HANDBOOK.md"));
	if (!handbook) handbook = kv("memory_handbook");
	let summary = await readText(join(memories, "memory_summary.md")) || await readText(join(agent, "MEMORY.md"));
	if (!summary) summary = kv("memory_summary");
	const rolloutDir = join(memories, "rollout_summaries");
	const rolloutSummaries: Array<{ slug: string; fileName: string; date: string; content: string }> = [];
	const files = (await readdir(rolloutDir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return [];
		throw error;
	})).filter((entry) => entry.isFile() && entry.name.endsWith(".md")).map((entry) => entry.name).sort().reverse();
	for (const fileName of files) {
		const stem = fileName.slice(0, -3);
		rolloutSummaries.push({ slug: stem.length > 11 ? stem.slice(11) : stem, fileName, date: stem.slice(0, 10), content: await readText(join(rolloutDir, fileName)) });
	}
	const projectMemoryDir = join(cwd, ".pi", "memory");
	for (const entry of await readdir(projectMemoryDir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return [];
		throw error;
	})) {
		if (!entry.isFile() || !entry.name.endsWith(".md") || ["MEMORY.md", "memory_summary.md"].includes(entry.name) || rolloutSummaries.some((item) => item.fileName === entry.name)) continue;
		const stem = entry.name.slice(0, -3);
		rolloutSummaries.push({ slug: stem, fileName: entry.name, date: new Date().toISOString().slice(0, 10), content: await readText(join(projectMemoryDir, entry.name)) });
	}
	const skills: Array<{
		name: string;
		content: string;
		description?: string;
		origin: "curated" | "synthesized" | "custom";
		synthesized: boolean;
	}> = [];
	const seenSkills = new Set<string>();
	for (const [originBase, skillsDir] of [
		["curated", join(agent, "skills")],
		["memories", join(memories, "skills")],
	] as const) {
		for (const entry of await readdir(skillsDir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return [];
			throw error;
		})) {
			if (!entry.isDirectory() || entry.name.startsWith(".") || seenSkills.has(entry.name)) continue;
			const content = await readText(join(skillsDir, entry.name, "SKILL.md"));
			if (!content) continue;
			seenSkills.add(entry.name);
			const isSynthesized = originBase === "memories" && /^synthesized:\s*true\b/m.test(content);
			const descMatch = /^description:\s*["']?(.+?)["']?\s*$/m.exec(content);
			skills.push({
				name: entry.name,
				content,
				...(descMatch?.[1] ? { description: descMatch[1].trim() } : {}),
				origin: originBase === "curated" ? "curated" : isSynthesized ? "synthesized" : "custom",
				synthesized: isSynthesized,
			});
		}
	}
	// Show high-signal synthesized/custom skills first, then curated skills alphabetically
	skills.sort((a, b) => {
		const rank = (o: string) => (o === "synthesized" ? 0 : o === "custom" ? 1 : 2);
		return rank(a.origin) - rank(b.origin) || a.name.localeCompare(b.name);
	});
	const db = openDatabase(true);
	let memoryEntries = 0;
	try { memoryEntries = Number((db.prepare("SELECT COUNT(*) AS count FROM memory_entries").get() as { count: number }).count); }
	finally { db.close(); }
	return {
		summary,
		handbook,
		rolloutSummaries,
		skills,
		stats: { pending: 0, running: 0, completed: rolloutSummaries.length + memoryEntries, failed: 0, unconsolidatedStage1: 0 },
		recentJobs: [],
	};
}

function openDatabase(readOnly: boolean): DatabaseSync {
	if (!existsSync(databasePath)) throw new Error(`Aether database not found: ${databasePath}`);
	const db = new DatabaseSync(databasePath, { readOnly });
	db.exec("PRAGMA busy_timeout = 5000;");
	if (readOnly) db.exec("PRAGMA query_only = ON;");
	return db;
}

function parseArchive(value: unknown): ArchivedMemoryEntry[] {
	if (typeof value !== "string") return [];
	try {
		const parsed: unknown = JSON.parse(value);
		return Array.isArray(parsed) ? parsed.filter((row): row is ArchivedMemoryEntry => Boolean(row && typeof row === "object" && typeof (row as ArchivedMemoryEntry).key === "string")) : [];
	} catch { return []; }
}

function archive(db: DatabaseSync): ArchivedMemoryEntry[] {
	const row = db.prepare("SELECT value FROM key_values WHERE key = ?").get("archived_memory") as { value?: unknown } | undefined;
	return parseArchive(row?.value);
}

function writeArchive(db: DatabaseSync, entries: ArchivedMemoryEntry[]): void {
	db.prepare(`INSERT INTO key_values (key, value, updated_at) VALUES (?, ?, ?)
		ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
		.run("archived_memory", JSON.stringify(entries), new Date().toISOString());
}

async function writeAtomic(path: string, content: string): Promise<void> {
	await mkdir(dirname(path), { recursive: true, mode: 0o700 });
	const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
	try {
		await writeFile(temporary, content, { encoding: "utf8", mode: 0o600 });
		await rename(temporary, path);
	} catch (error) {
		await rm(temporary, { force: true }).catch(() => undefined);
		throw error;
	}
}

/** Persist the user's edited handbook to the canonical files and KV slot. */
export async function saveMemoryHandbook(content: string): Promise<{ ok: true }> {
	assertNodeWritesEnabled();
	if (typeof content !== "string") throw new Error("memory handbook content must be a string");
	if (Buffer.byteLength(content, "utf8") > 2 * 1024 * 1024) throw new Error("memory handbook exceeds 2 MB");
	const memories = join(dataDir, "memories");
	await writeAtomic(join(memories, "MEMORY.md"), content);
	await writeAtomic(join(join(dataDir, "agent"), "HANDBOOK.md"), content);
	const db = openDatabase(false);
	try {
		db.prepare(`INSERT INTO key_values (key, value, updated_at) VALUES (?, ?, ?)
			ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
			.run("memory_handbook", content, new Date().toISOString());
		return { ok: true };
	} finally { db.close(); }
}

/** Persist a compact deterministic continuity digest after a successful turn. */
export async function recordConversationMemory(input: {
	sessionId: string;
	cwd: string;
	userPrompt: string;
	assistantAnswer: string;
}): Promise<boolean> {
	assertNodeWritesEnabled();
	const { sessionId, cwd } = input;
	const prompt = cleanMemoryDigestText(input.userPrompt);
	const answer = input.assistantAnswer.replace(/\r/g, "").trim();
	if (!/^[A-Za-z0-9._-]{1,128}$/.test(sessionId) || !cwd.trim() || prompt.length < 12 || !answer) return false;
	if (/^(hi|hello|hey|你好|您好|早上好|晚上好|谢谢|感谢|ok|okay|收到|好的)[!！。,.，\s]*$/i.test(prompt)) return false;
	// Never copy obvious credentials into long-term memory.
	const secretPattern = /(?:sk-[A-Za-z0-9_-]{20,}|Bearer\s+[A-Za-z0-9._~+/-]{16,}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|(?:password|passwd|api[_ -]?key)\s*[:=]\s*\S{8,})/i;
	if (secretPattern.test(prompt) || secretPattern.test(answer)) return false;
	const focus = [...prompt].slice(0, 180).join("");
	const usefulLines = extractCleanDigestDecisions(answer, 3);
	const decision = usefulLines.join("\n") || "执行完成并闭环";
	const date = new Intl.DateTimeFormat("en-CA").format(new Date());
	const cwdHash = createHash("sha256").update(cwd).digest("hex").slice(0, 16);
	const shortSession = sessionId.slice(0, 8);
	const path = join(dataDir, "memories", "rollout_summaries", `${date}-${cwdHash}-${shortSession}.md`);
	const previous = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return "";
		throw error;
	});
	const rawPreviousFocus = section(previous, "Focus").split(/\r?\n/).map((line) => line.trim()).find((line) => line.startsWith("- "))?.slice(2);
	const previousFocus = rawPreviousFocus ? cleanMemoryDigestText(rawPreviousFocus) : undefined;
	const oldDecisions = section(previous, "Decisions & Key Actions")
		.split(/\r?\n/)
		.map((line) => cleanMemoryDigestText(line))
		.filter((line) => line.length >= 8);
	const decisions = [...new Set([...oldDecisions, ...usefulLines])].slice(-8);
	const markdown = [
		`# session / ${sessionId}`, "", "## Continuity digest (auto)", "",
		"### Focus", `- ${previousFocus || focus}`, "", "### Decisions & Key Actions",
		...(decisions.length ? decisions : ["执行完成并闭环"]), "", "### Extracted Raw Memories",
		`- [${date}] ${previousFocus || focus} -> 闭环执行完成`, "", `Last updated: ${date}`, "",
	].join("\n");
	await writeAtomic(path, markdown);
	writeMemoryEntry({
		cwd,
		scope: "project",
		type: "conversation_digest",
		key: `session:${sessionId}`,
		value: previousFocus || focus,
		body: (decisions.length ? decisions : [decision]).join("\n"),
	});
	await triggerMemoryConsolidation(false);
	return true;
}

function messageText(message: unknown): string {
	if (!message || typeof message !== "object") return "";
	const content = (message as Record<string, unknown>).content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.flatMap((part) => part && typeof part === "object" && (part as Record<string, unknown>).type === "text" && typeof (part as Record<string, unknown>).text === "string" ? [(part as Record<string, unknown>).text as string] : []).join("\n");
}

/** Repair old rollout summaries from their journal, without deleting user files. */
async function reconcileRolloutSummaries(): Promise<void> {
	const rollouts = join(dataDir, "memories", "rollout_summaries");
	const names = (await readdir(rollouts, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return [];
		throw error;
	})).filter((entry) => entry.isFile() && entry.name.endsWith(".md")).map((entry) => entry.name);
	if (names.length === 0) return;
	for (const session of await listSessions()) {
		const sid = session.sessionId;
		if (!/^[A-Za-z0-9._-]{1,128}$/.test(sid)) continue;
		const candidates = names.filter((name) => name.includes(sid) || name.includes(sid.slice(0, 8)));
		if (candidates.length === 0) continue;
		const history = await readAgentHistory(sid);
		if (history.length === 0) continue;
		const prompts = history.filter((message) => message.role === "user").map(messageText)
			.map((text) => text.replace(/\s+/g, " ").trim())
			.filter((text) => text.length >= 12 && !/^\[AetherOS .*系统摘要/.test(text)
				&& !/^(hi|hello|hey|你好|您好|早上好|晚上好|谢谢|感谢|ok|okay|收到|好的)[!！。,.，\s]*$/i.test(text));
		const prompt = prompts[0];
		const answers = history.filter((message) => message.role === "assistant").map(messageText)
			.map((text) => text.replace(/\r/g, "").trim()).filter(Boolean);
		const answer = answers.at(-1);
		if (!prompt || !answer || /(?:sk-[A-Za-z0-9_-]{20,}|Bearer\s+[A-Za-z0-9._~+/-]{16,}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----)/i.test(`${prompt}\n${answer}`)) continue;
		const focus = [...prompt].slice(0, 220).join("");
		const decisions = answer.split(/\n+/).map((line) => line.trim())
			.filter((line) => line && !line.startsWith("#") && !line.startsWith("---") && !/^(哼哼|收到啦|好哒|遵命|看到啦)/.test(line))
			.slice(0, 4).map((line) => [...line].slice(0, 240).join(""));
		let reconciled = false;
		for (const name of candidates) {
			const path = join(rollouts, name);
			const previous = await readFile(path, "utf8").catch(() => "");
			if (!previous.includes(sid) && !name.includes(sid.slice(0, 8))) continue;
			const date = name.slice(0, 10);
			const markdown = [
				`# session / ${sid}`, "", "## Continuity digest (auto)", "", "### Focus", `- ${focus}`, "",
				"### Decisions & Key Actions", ...(decisions.length ? decisions : ["执行完成并闭环"]), "",
				"### Extracted Raw Memories", `- [${date}] ${focus} -> 闭环执行完成`, "", `Last updated: ${date}`, "",
			].join("\n");
			await writeAtomic(path, markdown);
			reconciled = true;
		}
		if (reconciled && session.cwd?.trim()) {
			writeMemoryEntry({
				cwd: session.cwd,
				scope: "project",
				type: "conversation_digest",
				key: `session:${sid}`,
				value: focus,
				body: (decisions.length ? decisions : ["执行完成并闭环"]).join("\n"),
			});
		}
	}
}

/** Prune expired memories: personal rows always, plus memory_entries once the expires_at column exists. */
const HANDBOOK_TITLE = "# AetherOS 长期记忆手册";
const DAEMON_SECTION_MARK = /^<!--\s*daemon-section:([\w-]+):(start|end)\s*-->$/;

function daemonSection(name: string, content: string): string {
	return `<!-- daemon-section:${name}:start -->\n${content}\n<!-- daemon-section:${name}:end -->`;
}

/** Rebuild daemon-owned handbook sections in place; unmarked (user-authored) content survives verbatim. */
function preservedHandbookContent(previous: string, daemonContent: string): string {
	if (!previous.trim()) return "";
	const daemonLines = new Set(daemonContent.split("\n").map((line) => line.trim()).filter(Boolean));
	const kept: string[] = [];
	let inside = false;
	for (const line of previous.split(/\r?\n/)) {
		const mark = DAEMON_SECTION_MARK.exec(line.trim());
		if (mark) {
			inside = mark[2] === "start";
			continue;
		}
		if (inside) continue;
		const trimmed = line.trim();
		if (trimmed === HANDBOOK_TITLE || daemonLines.has(trimmed)) continue;
		kept.push(line);
	}
	return kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

async function readPreviousHandbook(memoriesDir: string): Promise<string> {
	for (const candidate of [join(memoriesDir, "MEMORY.md"), join(memoriesDir, "..", "agent", "HANDBOOK.md")]) {
		try {
			const text = await readFile(candidate, "utf8");
			if (text.trim()) return text;
		} catch {
			// missing file
		}
	}
	return "";
}

export function maintainMemory(cwd: string): {
	project: { before: number; after: number; merged: number; pruned: number };
	global: { before: number; after: number; merged: number; pruned: number };
} {
	const db = openDatabase(false);
	try {
		db.exec("BEGIN IMMEDIATE");
		const count = (scope: string) => Number((db.prepare("SELECT COUNT(*) AS count FROM memory_entries WHERE (cwd = ? AND scope = ?) OR scope = ?").get(cwd, scope, scope === "global" ? "global" : "__none__") as { count: number }).count);
		const project = count("project");
		const global = count("global");
		const now = new Date().toISOString();
		const purge = (id: string) => {
			db.prepare("DELETE FROM memory_vectors WHERE memory_id = ?").run(id);
			db.prepare("DELETE FROM memory_access WHERE memory_id = ?").run(id);
			db.prepare("DELETE FROM memory_revisions WHERE memory_id = ?").run(id);
		};
		let pruned = 0;
		let prunedGlobal = 0;
		const expiredPersonal = db.prepare("SELECT id FROM personal_memories WHERE expires_at IS NOT NULL AND expires_at <= ?").all(now) as Array<{ id: string }>;
		for (const row of expiredPersonal) {
			purge(row.id);
			db.prepare("DELETE FROM personal_memories WHERE id = ?").run(row.id);
			pruned += 1;
		}
		const entryColumns = (db.prepare("PRAGMA table_info(memory_entries)").all() as Array<{ name: string }>).map((column) => column.name);
		if (entryColumns.includes("expires_at")) {
			const expiredEntries = db.prepare("SELECT id, scope FROM memory_entries WHERE expires_at IS NOT NULL AND expires_at <= ?").all(now) as Array<{ id: string; scope: string }>;
			for (const row of expiredEntries) {
				purge(row.id);
				try {
					db.prepare("UPDATE memory_edges SET valid_to = ?, updated_at = ? WHERE memory_id = ? AND valid_to IS NULL").run(now, now, row.id);
				} catch {
					/* graph table may not exist yet */
				}
				db.prepare("DELETE FROM memory_entries WHERE id = ?").run(row.id);
				if (row.scope === "global") prunedGlobal += 1;
				else pruned += 1;
			}
		}
		const afterProject = count("project");
		const afterGlobal = count("global");
		db.exec("COMMIT");
		return {
			project: { before: project, after: afterProject, merged: 0, pruned },
			global: { before: global, after: afterGlobal, merged: 0, pruned: prunedGlobal },
		};
	} catch (error) {
		db.exec("ROLLBACK");
		throw error;
	} finally {
		db.close();
	}
}

/** Read the consolidated memory handbook (MEMORY.md / HANDBOOK.md / KV) for context injection. */
export function readMemoryHandbook(): string {
	for (const candidate of [join(dataDir, "memories", "MEMORY.md"), join(dataDir, "agent", "HANDBOOK.md")]) {
		if (!existsSync(candidate)) continue;
		try {
			const text = readFileSync(candidate, "utf8").trim();
			if (text && !text.includes("暂无可合并的会话摘要")) return text;
		} catch { /* ignore unreadable handbook file */ }
	}
	if (!existsSync(databasePath)) return "";
	const db = openDatabase(true);
	try {
		const row = db.prepare("SELECT value FROM key_values WHERE key = ?").get("memory_handbook") as { value?: unknown } | undefined;
		const text = typeof row?.value === "string" ? row.value.trim() : "";
		return text && !text.includes("暂无可合并的会话摘要") ? text : "";
	} finally { db.close(); }
}

/** Build the memory index from persisted rollout summaries and mirror the handbook files. */
export async function triggerMemoryConsolidation(
	reconcileExisting = true,
	options: { synthesizeSkills?: boolean } = {},
): Promise<{ ok: true; consolidated: true; summaries: number; skillsSynthesized?: number; skillsPruned?: number }> {
	assertNodeWritesEnabled();
	if (reconcileExisting) await reconcileRolloutSummaries();
	const memories = join(dataDir, "memories");
	const rollouts = join(memories, "rollout_summaries");
	const summaries: Array<{ name: string; date: string; focus: string; decisions: string[]; raw: string }> = [];
	const names = await readdir(rollouts).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return [];
		throw error;
	});
	for (const name of names.filter((entry) => entry.endsWith(".md")).sort().reverse()) {
		const path = join(rollouts, name);
		const content = await readFile(path, "utf8").catch(() => "");
		const focus = section(content, "Focus").split(/\r?\n/).find((line) => /^-\s+/.test(line.trim()));
		const rawFocusText = focus?.trim().replace(/^-\s+/, "") ?? "";
		const focusText = [...cleanMemoryDigestText(rawFocusText)].slice(0, 140).join("");
		if (!focusText || focusText.length < 4) continue;
		// Deduplicate near-identical session focus entries so MEMORY.md stays crisp & high-signal
		if (summaries.some((existing) => textSimilarity(existing.focus, focusText) >= 0.72)) continue;
		const decisions = extractCleanDigestDecisions(section(content, "Decisions & Key Actions"), 3);
		summaries.push({ name, date: name.slice(0, 10), focus: focusText, decisions, raw: content });
		if (summaries.length >= 25) break;
	}
	const handbookSummaries = summaries.slice(0, 12);
		const daemonSections = [
			"## 最近会话沉淀",
			...(handbookSummaries.length ? handbookSummaries.map((item) => `- [${item.date}] ${item.focus}`) : ["- 暂无可合并的会话摘要。"]),
			"",
			...handbookSummaries.slice(0, 8).flatMap((item) => item.decisions.length ? [`### ${item.date} · ${item.focus.slice(0, 36)}`, ...item.decisions.map((d) => `- ${d}`)] : []),
		].join("\n");
		const preserved = preservedHandbookContent(await readPreviousHandbook(memories), daemonSections);
		const handbook = [
			HANDBOOK_TITLE,
			"",
			daemonSection("recent-sessions", daemonSections),
			...(preserved ? ["", preserved] : []),
			"",
		].join("\n");

const summaryIndex = ["# AetherOS 记忆索引", "", `最近沉淀：${handbookSummaries.length} 条`, "", ...handbookSummaries.map((item) => `- [${item.date}] ${item.focus}`), ""].join("\n");
	await writeAtomic(join(memories, "MEMORY.md"), handbook);
	await writeAtomic(join(memories, "memory_summary.md"), summaryIndex);
	await writeAtomic(join(dataDir, "agent", "MEMORY.md"), summaryIndex);
	await writeAtomic(join(dataDir, "agent", "HANDBOOK.md"), handbook);
	const db = openDatabase(false);
	try {
		db.prepare(`INSERT INTO key_values (key, value, updated_at) VALUES (?, ?, ?)
			ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
			.run("memory_handbook", handbook, new Date().toISOString());
	} finally { db.close(); }

	// Only synthesize skills on explicit consolidation — NEVER auto-dump every single chat turn into SKILL.md!
	let skillsSynthesized = 0;
	let skillsPruned = 0;
	if (options.synthesizeSkills) {
		const pruned = await pruneLowQualitySynthesizedSkills();
		skillsPruned = pruned.removed;
		// Require recurrence (>= 2 related sessions) AND strict executable SOP quality before creating a skill
		for (let i = 0; i < summaries.length; i += 1) {
			const item = summaries[i]!;
			const recurringPeers = summaries.filter(
				(peer, j) => j !== i && textSimilarity(item.focus, peer.focus) >= RECURRENCE_BIGRAM_SIMILARITY,
			);
			if (recurringPeers.length === 0) continue;
			const combinedDecisions = [...new Set([...item.decisions, ...recurringPeers.flatMap((p) => p.decisions)])].slice(0, 8);
			const created = await synthesizeSummarySkill(item.name, item.raw, item.focus, combinedDecisions.join("\n"));
			if (created) skillsSynthesized += 1;
		}
	}

	return {
		ok: true,
		consolidated: true,
		summaries: handbookSummaries.length,
		...(options.synthesizeSkills ? { skillsSynthesized, skillsPruned } : {}),
	};
}

const MAX_SYNTHESIZED_SKILLS = 18;
const JUNK_SLUG_RE = /^(?:\d+(?:-|$)|[a-z]{1,4}$|agent(?:agent|skill|turn)?$|ai$|ls-la|(?:ok|okay|好的|好哒|请|帮我|你来|你看|现在|顺便|对了)-)/i;
const MODEL_PREFIX_SLUG_RE = /^\d+-(?:gemini|gateway|qwen|claude|gpt|deepseek)-/i;
const NON_PROCEDURAL_TITLE_RE = /(?:梳理|架构定位|方案对比|代码结构|深度剖析|核心工程开发与调试推进|是什么|怎么回事|了解一下|介绍一下|聊聊|帮我看看)/i;
const ACTIONABLE_INTENT_RE = /(?:排查|修复|排错|解决|部署|打包|签名|迁移|编译|构建|配置|自愈|恢复|fix|debug|deploy|build|compile|migrate|sign|troubleshoot|workflow|playbook|sop)/i;
const CONCRETE_TECH_SIGNAL_RE = /(?:`[^`]{3,}`|\b(?:yarn|npm|pnpm|git|curl|lsof|brew|docker|pytest|swiftc|xcodebuild|osascript|codesign|ditto|sqlite3|launchctl|adb|ssh|rsync|chmod|pkill)\b|\.[a-z]{1,4}\b|Error\s*#?\d+|TS\d{4}|EADDRINUSE|ENOENT|ECONNREFUSED|HTTP\s*[45]\d\d|--[a-z][\w-]+)/i;
const BOILERPLATE_LINE_RE = /^(?:避免盲目全量覆盖|严格检查前置依赖|必须通过原生测试|保证进程稳定存活|按摘要中记录的验证步骤确认结果|执行完成并闭环|适用场景|核心特征|针对该类技术栈)/;

export function evaluateSynthesizedSkillQuality(input: {
	slug: string;
	title: string;
	body: string;
}): { ok: boolean; score: number; reason?: string } {
	const slug = input.slug.trim();
	const title = input.title.trim();
	if (slug.length < 5 || slug.length > 68) return { ok: false, score: 0, reason: "slug_length" };
	if (JUNK_SLUG_RE.test(slug) || MODEL_PREFIX_SLUG_RE.test(slug)) return { ok: false, score: 0, reason: "junk_slug" };
	if (NON_PROCEDURAL_TITLE_RE.test(title) && !ACTIONABLE_INTENT_RE.test(title)) {
		return { ok: false, score: 0, reason: "non_procedural_title" };
	}

	// Strip YAML frontmatter and headings, keep only real content lines
	const withoutFrontmatter = input.body.trim().startsWith("---")
		? input.body.trim().split("---").slice(2).join("---")
		: input.body;

	const substantiveLines = withoutFrontmatter
		.split(/\r?\n/)
		.map((line) => line.replace(/^[-*\d.)\s]+/, "").trim())
		.filter((line) => {
			if (line.length < 16) return false;
			if (line.startsWith("#")) return false;
			if (BOILERPLATE_LINE_RE.test(line)) return false;
			if (/^\*\*适用场景\*\*|^\*\*核心特征\*\*/.test(line)) return false;
			return true;
		});

	if (substantiveLines.length < 3) {
		return { ok: false, score: substantiveLines.length, reason: "insufficient_substantive_steps" };
	}

	const joined = substantiveLines.join("\n");
	const hasIntent = ACTIONABLE_INTENT_RE.test(`${title}\n${joined}`);
	const hasConcreteSignal = CONCRETE_TECH_SIGNAL_RE.test(joined);
	if (!hasIntent || !hasConcreteSignal) {
		return { ok: false, score: 1, reason: !hasIntent ? "missing_reusable_intent" : "missing_concrete_commands_or_artifacts" };
	}

	const score = substantiveLines.length * 2 + (joined.match(new RegExp(CONCRETE_TECH_SIGNAL_RE.source, "gi"))?.length ?? 0);
	return { ok: true, score };
}

/** Safely prune low-quality/duplicate/boilerplate `synthesized: true` skills in `~/.aether/memories/skills/` without ever touching curated skills. */
export async function pruneLowQualitySynthesizedSkills(): Promise<{
	ok: true;
	removed: number;
	kept: number;
	removedNames: string[];
}> {
	assertNodeWritesEnabled();
	const skillsRoot = join(dataDir, "memories", "skills");
	const entries = await readdir(skillsRoot, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return [];
		throw error;
	});

	const candidates: Array<{
		name: string;
		dirPath: string;
		content: string;
		score: number;
		createdAt: string;
	}> = [];
	const removedNames: string[] = [];

	for (const entry of entries) {
		if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
		const dirPath = join(skillsRoot, entry.name);
		const skillPath = join(dirPath, "SKILL.md");
		const content = await readFile(skillPath, "utf8").catch(() => "");
		if (!content) continue;
		// CRITICAL: NEVER touch hand-crafted / non-synthesized skills!
		if (!/^synthesized:\s*true\b/m.test(content)) continue;

		const headingMatch = /^#\s+(.+?)(?:\s*[-—].*)?$/m.exec(content);
		const title = (headingMatch?.[1] ?? entry.name).trim();
		const createdMatch = /^created_at:\s*(\S+)/m.exec(content);
		const createdAt = createdMatch?.[1] ?? "1970-01-01";
		const verdict = evaluateSynthesizedSkillQuality({ slug: entry.name, title, body: content });

		if (!verdict.ok) {
			await rm(dirPath, { recursive: true, force: true }).catch(() => undefined);
			removedNames.push(entry.name);
		} else {
			candidates.push({ name: entry.name, dirPath, content, score: verdict.score, createdAt });
		}
	}

	// Deduplicate remaining synthesized skills and enforce MAX_SYNTHESIZED_SKILLS cap
	candidates.sort((a, b) => b.score - a.score || b.createdAt.localeCompare(a.createdAt));
	const kept: typeof candidates = [];
	for (const cand of candidates) {
		const isDup = kept.some((existing) => textSimilarity(existing.name, cand.name) >= 0.55 || textSimilarity(existing.content, cand.content) >= 0.65);
		if (isDup || kept.length >= MAX_SYNTHESIZED_SKILLS) {
			await rm(cand.dirPath, { recursive: true, force: true }).catch(() => undefined);
			removedNames.push(cand.name);
		} else {
			kept.push(cand);
		}
	}

	if (removedNames.length > 0) {
		await rm(join(skillsRoot, ".state"), { recursive: true, force: true }).catch(() => undefined);
	}

	return {
		ok: true,
		removed: removedNames.length,
		kept: kept.length,
		removedNames,
	};
}

/** Delete a single skill directory from `~/.aether/memories/skills/` (never deletes bundled/curated `agent/skills`). */
export async function deleteMemorySkill(name: string): Promise<{ ok: true; deleted: boolean }> {
	assertNodeWritesEnabled();
	const trimmed = name.trim();
	if (!trimmed || trimmed.startsWith(".") || trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("..")) {
		throw new Error("Invalid skill name");
	}
	const targetDir = join(dataDir, "memories", "skills", trimmed);
	if (!existsSync(targetDir)) return { ok: true, deleted: false };
	await rm(targetDir, { recursive: true, force: true });
	return { ok: true, deleted: true };
}

async function synthesizeSummarySkill(summaryName: string, summary: string, focus: string, decisions: string): Promise<boolean> {
	if (!decisions.trim() || /(?:sk-[A-Za-z0-9_-]{20,}|Bearer\s+[A-Za-z0-9._~+/-]{16,}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----)/i.test(summary)) return false;
	const title = focus.replace(/^[【#\s]+|[】#\s]+$/g, "").trim();
	const slug = title.toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "").slice(0, 64);
	if (!slug) return false;
	const quality = evaluateSynthesizedSkillQuality({ slug, title, body: decisions });
	if (!quality.ok) return false;

	const skillsRoot = join(dataDir, "memories", "skills");
	const skillPath = join(skillsRoot, slug, "SKILL.md");
	const curatedPath = join(dataDir, "agent", "skills", slug, "SKILL.md");
	if (existsSync(curatedPath)) return false;

	// Cap synthesized skills count unless updating an existing one
	if (!existsSync(skillPath)) {
		const existingDirs = await readdir(skillsRoot, { withFileTypes: true }).catch(() => []);
		let synthCount = 0;
		for (const d of existingDirs) {
			if (!d.isDirectory() || d.name.startsWith(".")) continue;
			const content = await readFile(join(skillsRoot, d.name, "SKILL.md"), "utf8").catch(() => "");
			if (/^synthesized:\s*true\b/m.test(content)) synthCount += 1;
		}
		if (synthCount >= MAX_SYNTHESIZED_SKILLS) return false;
	}

	const fingerprint = createHash("sha256").update(summary).digest("hex");
	const stateDir = join(skillsRoot, ".state");
	const marker = join(stateDir, `${createHash("sha256").update(summaryName).digest("hex")}.hash`);
	if (await readFile(marker, "utf8").catch(() => "") === fingerprint) return false;
	const previous = await readFile(skillPath, "utf8").catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return "";
		throw error;
	});
	if (previous && !previous.includes("synthesized: true")) return false;
	const description = `针对「${title}」重复排障经验提炼的标准可执行规约`;
	const skill = `---\nname: ${slug}\ndescription: "${description.replace(/"/g, "\\\"")}"\nsynthesized: true\ncreated_at: ${new Date().toISOString().slice(0, 10)}\n---\n\n# ${title} — 标准排障操作规约\n\n## 触发场景\n${title}\n\n## 已验证的处理步骤\n${decisions}\n\n## 验收\n按上述命令与验证步骤确认结果；涉及破坏性操作前先取得用户确认。\n`;
	await writeAtomic(skillPath, skill);
	await writeAtomic(marker, fingerprint);
	return true;
}

/**
 * Read the body of one markdown section.
 *
 * The end anchor must be the real end of the document, not end of line. With
 * the `m` flag `$` matches at every line break, so the lazy body stopped at
 * the heading's own newline and this always returned "" — which silently threw
 * away every rollout summary during consolidation (`最近沉淀：0 条` while 150
 * summaries sat on disk) and made the "Focus" line overwrite itself each turn.
 * `(?![\s\S])` is the only way to say "no more input" under `m`.
 */
function section(content: string, heading: string): string {
	const escaped = heading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const match = new RegExp(`^#{1,6}\\s+${escaped}\\s*\\n([\\s\\S]*?)(?=\\n#{1,6}\\s|(?![\\s\\S]))`, "m").exec(content);
	return match?.[1] ?? "";
}

export function listArchivedMemory(cwd: string, scope?: string): ArchivedMemoryEntry[] {
	const db = openDatabase(true);
	try {
		return archive(db).filter((entry) => (entry.scope === "global" || entry.cwd === cwd)
			&& (!scope || entry.scope === scope));
	} finally { db.close(); }
}

export function writeMemoryEntry(input: {
	cwd: string; type: string; key: string; value: string; body?: string; scope?: string; attribution?: MemoryAttribution;
}): { ok: true; entries: MemoryEntry[] } {
	assertNodeWritesEnabled();
	const { cwd, type, key, value } = input;
	const scope = input.scope ?? "project";
	if (!cwd.trim() || !type.trim() || !key.trim()) throw new Error("cwd, memory type and key are required");
	if (scope !== "project" && scope !== "global") throw new Error("Memory scope must be project or global");
	const db = openDatabase(false);
	try {
		db.exec("BEGIN IMMEDIATE");
		const now = new Date().toISOString();
		const previous = db.prepare("SELECT id,cwd,scope,key,value,body,updated_at AS updatedAt,revision_number AS revisionNumber FROM memory_entries WHERE cwd=? AND scope=? AND entry_type=? AND key=?")
			.get(cwd, scope, type, key) as { id: string; cwd: string; scope: string; key: string; value: string; body: string | null; updatedAt: string; revisionNumber:number } | undefined;
		const attribution=input.attribution??{type:"requirement_change",scope:"project",scopeId:cwd,evidence:["memory_entry_update"]};
		if (previous && (previous.value !== value || previous.body !== (input.body ?? null))) {
			recordMemoryRevision(db, {...previous,attribution});
			pruneMemoryRevisions(db, previous.id);
		}
		const meta=normalizeMemoryAttribution(attribution);
		db.prepare(`INSERT INTO memory_entries (id, cwd, scope, entry_type, key, value, body, created_at, updated_at,revision_number,attribution_type,attribution_scope,attribution_scope_id,evidence_json)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(cwd, scope, entry_type, key) DO UPDATE SET value = excluded.value, body = excluded.body, updated_at = excluded.updated_at,revision_number=memory_entries.revision_number+1,attribution_type=excluded.attribution_type,attribution_scope=excluded.attribution_scope,attribution_scope_id=excluded.attribution_scope_id,evidence_json=excluded.evidence_json`)
			.run(randomUUID(), cwd, scope, type, key, value, input.body ?? null, now, now, (previous?.revisionNumber??0)+1,meta.type,meta.scope,meta.scopeId,meta.evidenceJson);
		db.exec("COMMIT");
		const entries = db.prepare(`SELECT id, cwd, scope, entry_type AS type, key, value, body, created_at AS createdAt, updated_at AS updatedAt
			FROM memory_entries WHERE cwd = ? AND scope = ? ORDER BY updated_at DESC`).all(cwd, scope) as MemoryEntry[];
		const saved = entries.find((e) => e.type === type && e.key === key);
		if (saved) {
			const fullContent = `${saved.key}\n${saved.value}${saved.body ? `\n${saved.body}` : ""}`;
			void indexMemoryVector(saved.id, fullContent, { allowDownload: false }).catch(() => false);
		}
		return { ok: true, entries };
	} finally { db.close(); }
}

export function deleteMemoryEntry(input: {
	cwd: string; type: string; key: string; scope?: string;
}): { ok: true; deleted: boolean; entries: MemoryEntry[] } {
	assertNodeWritesEnabled();
	const scope = input.scope ?? "project";
	const db = openDatabase(false);
	try {
		db.exec("BEGIN IMMEDIATE");
		try {
			const existing = db.prepare(`SELECT id, cwd, scope, entry_type AS type, key, value, body, created_at AS createdAt, updated_at AS updatedAt
				FROM memory_entries WHERE cwd = ? AND scope = ? AND entry_type = ? AND key = ?`)
				.get(input.cwd, scope, input.type, input.key) as MemoryEntry | undefined;
			const archived = archive(db);
			if (existing) {
				archived.push({ id: randomUUID(), cwd: existing.cwd, type: existing.type, key: existing.key,
					value: existing.value, body: existing.body, reason: "用户归档删除", archivedAt: new Date().toISOString(), scope: existing.scope });
				writeArchive(db, archived);
			}
			const result = db.prepare("DELETE FROM memory_entries WHERE cwd = ? AND scope = ? AND entry_type = ? AND key = ?")
				.run(input.cwd, scope, input.type, input.key);
			if (existing) {
				db.prepare("DELETE FROM memory_vectors WHERE memory_id = ?").run(existing.id);
				try {
					const nowIso = new Date().toISOString();
					db.prepare("UPDATE memory_edges SET valid_to = ?, updated_at = ? WHERE memory_id = ? AND valid_to IS NULL").run(nowIso, nowIso, existing.id);
				} catch { /* graph table may not exist in minimal DBs */ }
			}
			const entries = db.prepare(`SELECT id, cwd, scope, entry_type AS type, key, value, body, created_at AS createdAt, updated_at AS updatedAt
				FROM memory_entries WHERE cwd = ? AND scope = ? ORDER BY updated_at DESC`).all(input.cwd, scope) as MemoryEntry[];
			db.exec("COMMIT");
			return { ok: true, deleted: Number(result.changes) > 0, entries };
		} catch (error) { db.exec("ROLLBACK"); throw error; }
	} finally { db.close(); }
}

/** Bound ~/.aether/memories/rollout_summaries/ sprawl by keeping the newest `maxKeep` files plus recent ones. */
export async function pruneStaleRolloutSummaries(
	targetDir = join(dataDir, "memories", "rollout_summaries"),
	options: { maxKeep?: number; minAgeDays?: number } = {},
): Promise<{ removed: number; kept: number }> {
	assertNodeWritesEnabled();
	const maxKeep = Math.max(20, options.maxKeep ?? 80);
	const minAgeMs = Math.max(1, options.minAgeDays ?? 14) * 86_400_000;
	const names = await readdir(targetDir).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return [] as string[];
		throw error;
	});
	const mdFiles = names.filter((n) => n.endsWith(".md") && !n.startsWith(".")).sort().reverse();
	if (mdFiles.length <= maxKeep) {
		return { removed: 0, kept: mdFiles.length };
	}
	const cutoff = Date.now() - minAgeMs;
	let removed = 0;
	let kept = 0;
	for (let i = 0; i < mdFiles.length; i += 1) {
		const file = mdFiles[i]!;
		if (i < maxKeep) {
			kept += 1;
			continue;
		}
		const datePart = file.slice(0, 10);
		const parsedDate = /^\d{4}-\d{2}-\d{2}$/.test(datePart) ? Date.parse(`${datePart}T00:00:00Z`) : NaN;
		if (Number.isFinite(parsedDate) && parsedDate > cutoff) {
			kept += 1;
			continue;
		}
		try {
			await rm(join(targetDir, file), { force: true });
			removed += 1;
		} catch {
			kept += 1;
		}
	}
	return { removed, kept };
}

export function restoreArchivedMemory(input: { cwd: string; scope?: string; entry: Partial<ArchivedMemoryEntry> }): { ok: true } {
	assertNodeWritesEnabled();
	const scope = input.scope ?? input.entry.scope ?? "project";
	const type = input.entry.type ?? "snippet";
	const key = input.entry.key ?? "";
	const value = input.entry.value ?? "";
	if (!key) throw new Error("archived memory entry requires a key");
	const db = openDatabase(false);
	try {
		db.exec("BEGIN IMMEDIATE");
		try {
			const now = new Date().toISOString();
			db.prepare(`INSERT INTO memory_entries (id, cwd, scope, entry_type, key, value, body, created_at, updated_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT(cwd, scope, entry_type, key) DO UPDATE SET value = excluded.value, body = excluded.body, updated_at = excluded.updated_at`)
				.run(randomUUID(), input.cwd, scope, type, key, value, input.entry.body ?? null, now, now);
			const archived = archive(db).filter((item) => !(item.key === key && item.type === type && item.scope === scope
				&& (scope === "global" || item.cwd === input.cwd)));
			writeArchive(db, archived);
			db.exec("COMMIT");
			return { ok: true };
		} catch (error) { db.exec("ROLLBACK"); throw error; }
	} finally { db.close(); }
}

