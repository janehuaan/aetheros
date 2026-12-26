import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { loadAetherPiModelConfig, type AetherPiModelConfig } from "./agent/model-config.js";
import { completeWithAetherModel } from "./agent/pi-completion.js";
import { getAppSettings } from "./conversation-config.js";
import { canReadMemory, normalizeMemoryAttribution, recordMemoryRevision, type MemoryAttribution } from "./memory-governance.js";
import { assertNodeWritesEnabled, dataDir, databasePath } from "./paths.js";
import {
	backfillMemoryVectors,
	embedText,
	getCachedMemoryVectorMap,
	getVectorIndexStats,
	indexMemoryVector,
	maxChunkPairSimilarity,
	maxChunkSimilarity,
} from "./semantic-memory.js";

export type MemCategory =
	| "profile"
	| "preference"
	| "project"
	| "decision"
	| "experience"
	| "feedback"
	| "temporary";

export type TurnMemoryEventKind = "tool_call" | "tool_result" | "tool_effect" | "approval" | "context_snapshot";

export type TurnMemoryEvent = {
	kind: TurnMemoryEventKind;
	summary: string;
};

export type MemEntityType =
	| "person"
	| "project"
	| "tool"
	| "preference"
	| "place"
	| "org"
	| "device"
	| "concept";

export type MemOperationAction = "ADD" | "UPDATE" | "DELETE" | "NOOP";

export interface MemOperation {
	action: MemOperationAction;
	targetId?: string;
	category: MemCategory;
	content: string;
	importance: number;
	confidence: number;
	tags: string[];
	relatedEntities: string[];
	reason?: string;
}

export interface MemRelationInput {
	source: string;
	sourceType: MemEntityType;
	relation: string;
	target: string;
	targetType: MemEntityType;
	supersedeRelation?: boolean;
	confidence: number;
}

export interface MemEngineDecision {
	operations: MemOperation[];
	relations: MemRelationInput[];
}

export interface MemoryGraphEntity {
	id: string;
	name: string;
	normalizedName: string;
	entityType: string;
	summary?: string | null;
	mentionCount: number;
	firstSeenAt: string;
	lastSeenAt: string;
}

export interface MemoryGraphEdge {
	id: string;
	sourceId: string;
	sourceName: string;
	sourceType: string;
	relation: string;
	targetId: string;
	targetName: string;
	targetType: string;
	memoryId: string | null;
	confidence: number;
	validFrom: string;
	validTo: string | null;
	updatedAt: string;
}

export interface MemoryEvolutionEntry {
	id: string;
	sessionId: string | null;
	action: "add" | "update" | "delete" | "merge" | "graph" | "decay";
	memoryId: string | null;
	summary: string;
	details: Record<string, unknown>;
	createdAt: string;
}

export interface MemApplyReport {
	added: number;
	updated: number;
	deleted: number;
	edgesUpserted: number;
	edgesSuperseded: number;
	memoryIds: string[];
}

export interface SleepConsolidationReport {
	ok: true;
	merged: number;
	decayed: number;
	pruned: number;
	graphCleaned: number;
	vectorsIndexed?: number;
	skillsPruned?: number;
	ranAt: string;
}

const VALID_CATEGORIES = new Set<MemCategory>([
	"profile",
	"preference",
	"project",
	"decision",
	"experience",
	"feedback",
	"temporary",
]);

const VALID_ENTITY_TYPES = new Set<MemEntityType>([
	"person",
	"project",
	"tool",
	"preference",
	"place",
	"org",
	"device",
	"concept",
]);

const SECRET_RE =
	/-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:\b(?:sk-[a-zA-Z0-9_-]{20,}|sk-ant-[a-zA-Z0-9_-]{20,}|ghp_[a-zA-Z0-9]{20,}|gho_[a-zA-Z0-9]{20,}|github_pat_[a-zA-Z0-9_]{20,}|AIza[0-9A-Za-z_-]{30,}|AKIA[0-9A-Z]{16}|xox[baprs]-[0-9A-Za-z-]{16,})\b)|\beyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{10,}\b|(?:password|passwd|secret_key|api_key|access_token)\s*[:=]\s*["']?[^\s"']{8,}/i;

const TRIVIAL_PROMPT_RE =
	/^(?:hi|hello|hey|ok|okay|yes|no|sure|thanks|thank you|thx|good|nice|cool|continue|go|你好|您好|嗯|哦|好|好的|好哒|收到|谢谢|感谢|明白|了解|行|可以|继续|开始|哈哈+|哈哈哈+|[a-zA-Z0-9])[\s!！?？。.,，~～]*$/i;

const FAST_MODEL_HINT_RE = /(?:flash|mini|haiku|fast|lite|nano|small|chat|turbo|instant|v3|qwen)/i;

const SELF_ENTITY_ALIASES = new Set(["我", "本人", "用户", "主人", "me", "user", "i", "myself"]);

function openDb(readOnly: boolean): DatabaseSync {
	const db = new DatabaseSync(databasePath, readOnly ? { readOnly: true, timeout: 5000 } : { timeout: 5000 });
	if (!readOnly) db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
	return db;
}

function tableExists(db: DatabaseSync, tableName: string): boolean {
	return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(tableName));
}

function clampText(raw: unknown, maxChars: number): string {
	if (typeof raw !== "string") return "";
	const cleaned = raw.replace(/\s+/g, " ").trim();
	if (!cleaned) return "";
	return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars - 1)}…` : cleaned;
}

function clampUnit(value: unknown, fallback: number): number {
	const num = typeof value === "number" ? value : Number(value);
	if (!Number.isFinite(num)) return fallback;
	return Math.max(0.05, Math.min(1, Number(num.toFixed(2))));
}

export function stripTurnBoilerplate(raw: string): string {
	return raw
		.replace(/<ambient_desktop_context>[\s\S]*?<\/ambient_desktop_context>/gi, "")
		.replace(/<ambient_desktop_context\b[\s\S]*$/gi, "")
		.replace(/<aether-attachments>[\s\S]*?<\/aether-attachments>/gi, "")
		.replace(/<aether-session-refs>[\s\S]*?<\/aether-session-refs>/gi, "")
		.replace(/<aether_runtime_context>[\s\S]*?<\/aether_runtime_context>/gi, "")
		.replace(/```[\s\S]{300,}?```/g, "[代码块略]")
		.replace(/\s+/g, " ")
		.trim();
}

export function containsSensitiveSecret(text: string): boolean {
	return SECRET_RE.test(text);
}

export function shouldExtractFromTurn(userPrompt: string, assistantAnswer: string, events?: TurnMemoryEvent[]): boolean {
	const hasEvents = (events ?? []).some((e) => typeof e?.summary === "string" && e.summary.trim());
	if (hasEvents) return true;
	const cleanedUser = stripTurnBoilerplate(userPrompt);
	if (!cleanedUser || cleanedUser.length < 6) return false;
	if (TRIVIAL_PROMPT_RE.test(cleanedUser)) return false;
	if (/^\[AetherOS\s/i.test(cleanedUser)) return false;
	if (containsSensitiveSecret(cleanedUser)) return false;
	if (cleanedUser.length < 10 && stripTurnBoilerplate(assistantAnswer).length < 24) return false;
	return true;
}

/** Collect lowercase aliases for the primary user (built-in self pronouns + profile nickname such as "jane"). */
export function loadSelfEntityAliases(db?: DatabaseSync): Set<string> {
	const aliases = new Set<string>(SELF_ENTITY_ALIASES);
	try {
		const profilePath = join(dataDir, "profile.json");
		if (existsSync(profilePath)) {
			const parsed = JSON.parse(readFileSync(profilePath, "utf8")) as { nickname?: unknown };
			if (typeof parsed.nickname === "string") {
				const nick = parsed.nickname.normalize("NFKC").toLocaleLowerCase().trim();
				if (nick.length >= 2 && nick.length <= 24) aliases.add(nick);
			}
		}
	} catch { /* ignore unreadable profile */ }
	if (db) {
		try {
			const rows = db
				.prepare("SELECT content FROM personal_memories WHERE category = 'profile' AND (expires_at IS NULL OR expires_at > ?) LIMIT 8")
				.all(new Date().toISOString()) as Array<{ content?: string }>;
			for (const row of rows) {
				const m = /(?:用户称谓|昵称|称呼|姓名|name)[:：]\s*([A-Za-z\u4e00-\u9fff][\w\u4e00-\u9fff-]{1,20})/i.exec(String(row.content ?? ""));
				if (m?.[1]) {
					aliases.add(m[1].normalize("NFKC").toLocaleLowerCase().trim());
				}
			}
		} catch { /* ignore */ }
	}
	return aliases;
}

export function normalizeEntityName(
	raw: string,
	extraSelfAliases?: Set<string>,
): { display: string; normalized: string } | null {
	const trimmed = raw.replace(/[《》「」『』"'`]/g, "").replace(/\s+/g, " ").trim();
	if (!trimmed || trimmed.length > 48) return null;
	const lower = trimmed.normalize("NFKC").toLocaleLowerCase();
	if (SELF_ENTITY_ALIASES.has(lower) || extraSelfAliases?.has(lower)) {
		return { display: "用户", normalized: "用户" };
	}
	return { display: trimmed, normalized: lower };
}

export function extractBigramsAndTokens(text: string): Set<string> {
	const normalized = text.normalize("NFKC").toLocaleLowerCase();
	const out = new Set<string>();
	for (const token of normalized.match(/[a-z0-9_.-]{2,}/gu) ?? []) {
		out.add(token);
	}
	for (const seq of normalized.match(/[\u3400-\u9fff]+/gu) ?? []) {
		if (seq.length === 1) continue;
		if (seq.length === 2) {
			out.add(seq);
			continue;
		}
		for (let i = 0; i < seq.length - 1; i += 1) {
			out.add(seq.slice(i, i + 2));
		}
	}
	return out;
}

export function textSimilarity(a: string, b: string): number {
	const normA = a.normalize("NFKC").toLocaleLowerCase().replace(/\s+/g, " ").trim();
	const normB = b.normalize("NFKC").toLocaleLowerCase().replace(/\s+/g, " ").trim();
	if (!normA || !normB) return 0;
	if (normA === normB) return 1;
	const shorter = normA.length <= normB.length ? normA : normB;
	const longer = normA.length <= normB.length ? normB : normA;
	if (shorter.length >= 14 && longer.includes(shorter)) {
		return Math.max(0.76, shorter.length / longer.length);
	}
	const setA = extractBigramsAndTokens(normA);
	const setB = extractBigramsAndTokens(normB);
	if (setA.size === 0 || setB.size === 0) return 0;
	let intersection = 0;
	for (const item of setA) {
		if (setB.has(item)) intersection += 1;
	}
	const union = setA.size + setB.size - intersection;
	return union > 0 ? intersection / union : 0;
}

function extractJsonObject(raw: string): string | null {
	const trimmed = raw.trim();
	const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
	const candidate = (fenced?.[1] ?? trimmed).trim();
	const start = candidate.indexOf("{");
	const end = candidate.lastIndexOf("}");
	if (start === -1 || end <= start) return null;
	return candidate.slice(start, end + 1);
}

/** Strict parser for Mem0-style ADD/UPDATE/DELETE/NOOP + Entity-Relation JSON decisions. */
export function parseMemEngineDecision(rawText: string): MemEngineDecision | null {
	const jsonStr = extractJsonObject(rawText);
	if (!jsonStr) return null;
	let parsed: Record<string, unknown>;
	try {
		const raw = JSON.parse(jsonStr);
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
		parsed = raw as Record<string, unknown>;
	} catch {
		return null;
	}

	const operations: MemOperation[] = [];
	if (Array.isArray(parsed.operations)) {
		for (const item of parsed.operations.slice(0, 6)) {
			if (!item || typeof item !== "object" || Array.isArray(item)) continue;
			const obj = item as Record<string, unknown>;
			const rawAction = typeof obj.action === "string" ? obj.action.trim().toUpperCase() : "";
			if (rawAction !== "ADD" && rawAction !== "UPDATE" && rawAction !== "DELETE" && rawAction !== "NOOP") continue;
			if (rawAction === "NOOP") continue;

			const targetId = typeof obj.targetId === "string" && obj.targetId.trim() ? obj.targetId.trim().slice(0, 120) : undefined;
			if ((rawAction === "UPDATE" || rawAction === "DELETE") && !targetId) continue;

			const content = clampText(obj.content, 220);
			if (rawAction !== "DELETE" && content.length < 4) continue;
			if (content && containsSensitiveSecret(content)) continue;

			const rawCategory = typeof obj.category === "string" ? obj.category.trim().toLowerCase() : "experience";
			const category: MemCategory = VALID_CATEGORIES.has(rawCategory as MemCategory)
				? (rawCategory as MemCategory)
				: "experience";

			const tags = Array.isArray(obj.tags)
				? [...new Set(obj.tags.filter((t): t is string => typeof t === "string").map((t) => clampText(t, 24)).filter(Boolean))].slice(0, 6)
				: [];
			const relatedEntities = Array.isArray(obj.relatedEntities)
				? [...new Set(obj.relatedEntities.filter((e): e is string => typeof e === "string").map((e) => clampText(e, 32)).filter(Boolean))].slice(0, 6)
				: [];

			operations.push({
				action: rawAction,
				...(targetId ? { targetId } : {}),
				category,
				content,
				importance: clampUnit(obj.importance, category === "profile" || category === "preference" ? 0.85 : 0.72),
				confidence: clampUnit(obj.confidence, 0.85),
				tags,
				relatedEntities,
				...(typeof obj.reason === "string" && obj.reason.trim() ? { reason: clampText(obj.reason, 100) } : {}),
			});
		}
	}

	const relations: MemRelationInput[] = [];
	if (Array.isArray(parsed.relations)) {
		for (const item of parsed.relations.slice(0, 8)) {
			if (!item || typeof item !== "object" || Array.isArray(item)) continue;
			const obj = item as Record<string, unknown>;
			const srcRaw = clampText(obj.source, 48);
			const relRaw = clampText(obj.relation, 28);
			const dstRaw = clampText(obj.target, 48);
			if (!srcRaw || !relRaw || !dstRaw) continue;
			if (containsSensitiveSecret(`${srcRaw} ${relRaw} ${dstRaw}`)) continue;
			const srcNorm = normalizeEntityName(srcRaw);
			const dstNorm = normalizeEntityName(dstRaw);
			if (!srcNorm || !dstNorm || srcNorm.normalized === dstNorm.normalized) continue;

			const rawSrcType = typeof obj.sourceType === "string" ? obj.sourceType.trim().toLowerCase() : "concept";
			const rawDstType = typeof obj.targetType === "string" ? obj.targetType.trim().toLowerCase() : "concept";

			relations.push({
				source: srcNorm.display,
				sourceType: VALID_ENTITY_TYPES.has(rawSrcType as MemEntityType) ? (rawSrcType as MemEntityType) : "concept",
				relation: relRaw,
				target: dstNorm.display,
				targetType: VALID_ENTITY_TYPES.has(rawDstType as MemEntityType) ? (rawDstType as MemEntityType) : "concept",
				supersedeRelation: obj.supersedeRelation === true,
				confidence: clampUnit(obj.confidence, 0.85),
			});
		}
	}

	return { operations, relations };
}

/** Deterministic fallback for explicit user memory directives when no model is reachable. */
export function extractExplicitMemoriesFallback(userPrompt: string): MemEngineDecision {
	const cleaned = stripTurnBoilerplate(userPrompt);
	if (!cleaned || containsSensitiveSecret(cleaned)) return { operations: [], relations: [] };

	const explicitPatterns: Array<{ re: RegExp; category: MemCategory; importance: number }> = [
		{ re: /^(?:请)?(?:帮我)?记住[：:，,\s]+(.{4,160})$/i, category: "preference", importance: 0.9 },
		{ re: /^(?:以后|之后|从现在起)(?:请)?(?:都|统一|默认|一律|不要|别再)(.{4,140})$/i, category: "preference", importance: 0.88 },
		{ re: /^remember(?:\s+that)?[:,\s]+(.{4,160})$/i, category: "preference", importance: 0.88 },
		{ re: /^(?:我叫|我的名字是|我是做|我住在|我在.+工作|我现在主力用|我习惯用)(.{2,120})$/i, category: "profile", importance: 0.85 },
	];

	for (const { re, category, importance } of explicitPatterns) {
		const match = re.exec(cleaned);
		if (!match) continue;
		const content = clampText(cleaned, 180);
		if (content.length < 6) continue;
		return {
			operations: [{
				action: "ADD",
				category,
				content,
				importance,
				confidence: 0.88,
				tags: ["explicit_cue"],
				relatedEntities: [],
				reason: "用户明确指令记住",
			}],
			relations: [],
		};
	}

	return { operations: [], relations: [] };
}

function attributionTypeForCategory(category: MemCategory): "preference_change" | "requirement_change" {
	return category === "preference" || category === "profile" || category === "feedback"
		? "preference_change"
		: "requirement_change";
}

function upsertEntity(db: DatabaseSync, display: string, normalized: string, entityType: string, now: string): string {
	const existing = db
		.prepare("SELECT id, mention_count AS mentionCount FROM memory_entities WHERE normalized_name = ?")
		.get(normalized) as { id: string; mentionCount: number } | undefined;
	if (existing) {
		db.prepare("UPDATE memory_entities SET name = ?, entity_type = CASE WHEN entity_type = 'concept' AND ? != 'concept' THEN ? ELSE entity_type END, mention_count = mention_count + 1, last_seen_at = ? WHERE id = ?")
			.run(display, entityType, entityType, now, existing.id);
		return existing.id;
	}
	const id = `ent-${randomUUID().slice(0, 10)}`;
	db.prepare("INSERT INTO memory_entities(id, name, normalized_name, entity_type, mention_count, first_seen_at, last_seen_at) VALUES(?, ?, ?, ?, 1, ?, ?)")
		.run(id, display, normalized, entityType, now, now);
	return id;
}

function recordEvolution(
	db: DatabaseSync,
	entry: {
		sessionId?: string | null;
		action: MemoryEvolutionEntry["action"];
		memoryId?: string | null;
		summary: string;
		details?: Record<string, unknown>;
		now: string;
	},
): void {
	if (!tableExists(db, "memory_evolution_log")) return;
	db.prepare(
		"INSERT INTO memory_evolution_log(id, session_id, action, memory_id, summary, details_json, created_at) VALUES(?, ?, ?, ?, ?, ?, ?)",
	).run(
		`evo-${randomUUID().slice(0, 10)}`,
		entry.sessionId ?? null,
		entry.action,
		entry.memoryId ?? null,
		clampText(entry.summary, 200),
		JSON.stringify(entry.details ?? {}),
		entry.now,
	);
}

/** Atomically apply ADD/UPDATE/DELETE memory operations and bi-temporal entity graph relations. */
export function applyMemEngineDecision(
	decision: MemEngineDecision,
	options: {
		sessionId?: string;
		cwd?: string;
		source?: string;
		evidence?: string[];
		now?: string;
	} = {},
): MemApplyReport {
	assertNodeWritesEnabled();
	const report: MemApplyReport = {
		added: 0,
		updated: 0,
		deleted: 0,
		edgesUpserted: 0,
		edgesSuperseded: 0,
		memoryIds: [],
	};
	if (decision.operations.length === 0 && decision.relations.length === 0) return report;
	if (!existsSync(databasePath)) return report;

	const now = options.now ?? new Date().toISOString();
	const source = options.source ?? "auto_mem";
	const evidence = (options.evidence ?? []).map((e) => clampText(e, 240)).filter(Boolean);
	const toIndexAfterCommit: Array<{ id: string; content: string }> = [];
	const db = openDb(false);
	try {
		db.exec("BEGIN IMMEDIATE");
		try {
			const hasGraphTables = tableExists(db, "memory_entities") && tableExists(db, "memory_edges");
			const activeMemories = db
				.prepare("SELECT id, category, content, confidence, importance, tags, related_entities AS relatedEntities, updated_at AS updatedAt, revision_number AS revisionNumber FROM personal_memories WHERE expires_at IS NULL OR expires_at > ?")
				.all(now) as Array<{
					id: string;
					category: string;
					content: string;
					confidence: number;
					importance: number;
					tags: string;
					relatedEntities: string;
					updatedAt: string;
					revisionNumber: number;
				}>;

			const activeById = new Map(activeMemories.map((m) => [m.id, m]));
			let lastTouchedMemoryId: string | null = null;

			for (const op of decision.operations) {
				if (op.action === "ADD") {
					// Idempotent near-duplicate guard across active memories
					let duplicate: (typeof activeMemories)[number] | undefined;
					let bestSim = 0;
					for (const candidate of activeMemories) {
						const sim = textSimilarity(candidate.content, op.content);
						if (sim > bestSim) {
							bestSim = sim;
							duplicate = candidate;
						}
					}
					if (duplicate && bestSim >= 0.78) {
						const mergedTags = [...new Set([...safeParseJsonArray(duplicate.tags), ...op.tags])].slice(0, 8);
						const mergedEntities = [...new Set([...safeParseJsonArray(duplicate.relatedEntities), ...op.relatedEntities])].slice(0, 8);
						const nextImportance = Math.min(1, Math.max(duplicate.importance, op.importance));
						const nextConfidence = Math.min(1, Math.max(duplicate.confidence, op.confidence));
						db.prepare("UPDATE personal_memories SET importance = ?, confidence = ?, tags = ?, related_entities = ?, updated_at = ?, last_accessed_at = ? WHERE id = ?")
							.run(nextImportance, nextConfidence, JSON.stringify(mergedTags), JSON.stringify(mergedEntities), now, now, duplicate.id);
						lastTouchedMemoryId = duplicate.id;
						report.memoryIds.push(duplicate.id);
						continue;
					}

					const id = `amem-${randomUUID().slice(0, 10)}`;
					const attribution: MemoryAttribution = {
						type: attributionTypeForCategory(op.category),
						scope: options.sessionId ? "session" : "global",
						scopeId: options.sessionId,
						evidence: evidence.length ? evidence : ["auto_mem_extract"],
					};
					const meta = normalizeMemoryAttribution(attribution);
					db.prepare(`INSERT INTO personal_memories(
						id, category, content, source, confidence, importance, access_count,
						created_at, updated_at, last_accessed_at, expires_at, tags, related_entities,
						revision_number, attribution_type, attribution_scope, attribution_scope_id, evidence_json
					) VALUES(?, ?, ?, ?, ?, ?, 0, ?, ?, NULL, NULL, ?, ?, 1, ?, ?, ?, ?)`)
						.run(
							id,
							op.category,
							op.content,
							source,
							op.confidence,
							op.importance,
							now,
							now,
							JSON.stringify(op.tags),
							JSON.stringify(op.relatedEntities),
							meta.type,
							meta.scope,
							meta.scopeId,
							meta.evidenceJson,
						);
					const inserted = {
						id,
						category: op.category,
						content: op.content,
						confidence: op.confidence,
						importance: op.importance,
						tags: JSON.stringify(op.tags),
						relatedEntities: JSON.stringify(op.relatedEntities),
						updatedAt: now,
						revisionNumber: 1,
					};
					activeMemories.push(inserted);
					activeById.set(id, inserted);
					lastTouchedMemoryId = id;
					report.added += 1;
					report.memoryIds.push(id);
					toIndexAfterCommit.push({ id, content: op.content });
					recordEvolution(db, {
						sessionId: options.sessionId,
						action: "add",
						memoryId: id,
						summary: `新增[${op.category}] ${op.content}`,
						details: { reason: op.reason, tags: op.tags },
						now,
					});
				} else if (op.action === "UPDATE" && op.targetId) {
					const existing = activeById.get(op.targetId);
					if (!existing) continue;
					if (existing.content.trim() === op.content.trim()) continue;
					const attribution: MemoryAttribution = {
						type: attributionTypeForCategory(op.category),
						scope: options.sessionId ? "session" : "global",
						scopeId: options.sessionId,
						evidence: [...evidence, op.reason ?? "auto_mem_reconcile"].filter(Boolean),
					};
					recordMemoryRevision(db, {
						id: existing.id,
						cwd: "",
						scope: "user",
						key: existing.category,
						value: existing.content,
						body: null,
						updatedAt: existing.updatedAt,
						revisionNumber: existing.revisionNumber,
						attribution,
						confidence: existing.confidence,
					});
					const meta = normalizeMemoryAttribution(attribution);
					const mergedTags = [...new Set([...safeParseJsonArray(existing.tags), ...op.tags])].slice(0, 8);
					const mergedEntities = [...new Set([...safeParseJsonArray(existing.relatedEntities), ...op.relatedEntities])].slice(0, 8);
					const nextRev = existing.revisionNumber + 1;
					db.prepare(`UPDATE personal_memories SET
						category = ?, content = ?, source = ?, confidence = ?, importance = ?,
						updated_at = ?, tags = ?, related_entities = ?, revision_number = ?,
						attribution_type = ?, attribution_scope = ?, attribution_scope_id = ?, evidence_json = ?
						WHERE id = ?`)
						.run(
							op.category,
							op.content,
							source,
							Math.max(existing.confidence, op.confidence),
							Math.max(existing.importance, op.importance),
							now,
							JSON.stringify(mergedTags),
							JSON.stringify(mergedEntities),
							nextRev,
							meta.type,
							meta.scope,
							meta.scopeId,
							meta.evidenceJson,
							existing.id,
						);
					db.prepare("DELETE FROM memory_vectors WHERE memory_id = ?").run(existing.id);
					existing.content = op.content;
					existing.category = op.category;
					existing.updatedAt = now;
					existing.revisionNumber = nextRev;
					lastTouchedMemoryId = existing.id;
					report.updated += 1;
					report.memoryIds.push(existing.id);
					toIndexAfterCommit.push({ id: existing.id, content: op.content });
					recordEvolution(db, {
						sessionId: options.sessionId,
						action: "update",
						memoryId: existing.id,
						summary: `更新[${op.category}] ${op.content}`,
						details: { reason: op.reason, revisionNumber: nextRev },
						now,
					});
				} else if (op.action === "DELETE" && op.targetId) {
					const existing = activeById.get(op.targetId);
					if (!existing) continue;
					const attribution: MemoryAttribution = {
						type: attributionTypeForCategory(op.category),
						scope: options.sessionId ? "session" : "global",
						scopeId: options.sessionId,
						evidence: [...evidence, op.reason ?? "auto_mem_retract"].filter(Boolean),
					};
					recordMemoryRevision(db, {
						id: existing.id,
						cwd: "",
						scope: "user",
						key: existing.category,
						value: existing.content,
						body: null,
						updatedAt: existing.updatedAt,
						revisionNumber: existing.revisionNumber,
						attribution,
						confidence: existing.confidence,
					});
					// Soft-expire so governance history remains intact and cleanable during sleep maintenance
					db.prepare("UPDATE personal_memories SET expires_at = ?, updated_at = ?, revision_number = revision_number + 1 WHERE id = ?")
						.run(now, now, existing.id);
					if (hasGraphTables) {
						db.prepare("UPDATE memory_edges SET valid_to = ?, updated_at = ? WHERE memory_id = ? AND valid_to IS NULL")
							.run(now, now, existing.id);
					}
					activeById.delete(existing.id);
					report.deleted += 1;
					recordEvolution(db, {
						sessionId: options.sessionId,
						action: "delete",
						memoryId: existing.id,
						summary: `作废旧记忆: ${clampText(existing.content, 80)}`,
						details: { reason: op.reason },
						now,
					});
				}
			}

			if (hasGraphTables && decision.relations.length > 0) {
				const selfAliases = loadSelfEntityAliases(db);
				const sessionDigestRow = options.sessionId
					? (db.prepare("SELECT id FROM memory_entries WHERE key = ? ORDER BY updated_at DESC LIMIT 1").get(`session:${options.sessionId}`) as { id?: string } | undefined)
					: undefined;
				const fallbackMemoryIdForEdge = (srcDisp: string, dstDisp: string): string | null => {
					if (lastTouchedMemoryId) return lastTouchedMemoryId;
					const needle = `${srcDisp} ${dstDisp}`.toLocaleLowerCase();
					let bestId: string | null = null;
					let bestScore = 0;
					for (const mem of activeById.values()) {
						const sim = textSimilarity(needle, mem.content);
						const containsTarget = dstDisp.length >= 2 && mem.content.toLocaleLowerCase().includes(dstDisp.toLocaleLowerCase());
						const score = sim + (containsTarget ? 0.35 : 0);
						if (score > bestScore && score >= 0.3) {
							bestScore = score;
							bestId = mem.id;
						}
					}
					return bestId ?? sessionDigestRow?.id ?? null;
				};
				const addedEdgesSummary: string[] = [];
				for (const rel of decision.relations) {
					const srcNorm = normalizeEntityName(rel.source, selfAliases);
					const dstNorm = normalizeEntityName(rel.target, selfAliases);
					if (!srcNorm || !dstNorm || srcNorm.normalized === dstNorm.normalized) continue;
					const srcId = upsertEntity(db, srcNorm.display, srcNorm.normalized, rel.sourceType, now);
					const dstId = upsertEntity(db, dstNorm.display, dstNorm.normalized, rel.targetType, now);
					const cleanRel = rel.relation.trim();
					const linkedMemId = fallbackMemoryIdForEdge(srcNorm.display, dstNorm.display);

					const exactActive = db
						.prepare("SELECT id FROM memory_edges WHERE source_entity_id = ? AND relation = ? AND target_entity_id = ? AND valid_to IS NULL")
						.get(srcId, cleanRel, dstId) as { id: string } | undefined;

					if (rel.supersedeRelation) {
						const superseded = db
							.prepare("UPDATE memory_edges SET valid_to = ?, updated_at = ? WHERE source_entity_id = ? AND relation = ? AND target_entity_id != ? AND valid_to IS NULL")
							.run(now, now, srcId, cleanRel, dstId);
						report.edgesSuperseded += Number(superseded.changes ?? 0);
					}

					if (exactActive) {
						db.prepare("UPDATE memory_edges SET confidence = MAX(confidence, ?), memory_id = COALESCE(memory_id, ?), updated_at = ? WHERE id = ?")
							.run(rel.confidence, linkedMemId, now, exactActive.id);
					} else {
						const edgeId = `edge-${randomUUID().slice(0, 10)}`;
						db.prepare(`INSERT INTO memory_edges(
							id, source_entity_id, relation, target_entity_id, memory_id,
							confidence, valid_from, valid_to, created_at, updated_at
						) VALUES(?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`)
							.run(edgeId, srcId, cleanRel, dstId, linkedMemId, rel.confidence, now, now, now);
						report.edgesUpserted += 1;
						addedEdgesSummary.push(`${srcNorm.display} -[${cleanRel}]-> ${dstNorm.display}`);
					}
				}
				if (addedEdgesSummary.length > 0) {
					recordEvolution(db, {
						sessionId: options.sessionId,
						action: "graph",
						memoryId: lastTouchedMemoryId,
						summary: `图谱新增 ${addedEdgesSummary.length} 条关系: ${addedEdgesSummary.slice(0, 2).join("；")}`,
						details: { edges: addedEdgesSummary, superseded: report.edgesSuperseded },
						now,
					});
				}
			}

			db.exec("COMMIT");
		} catch (error) {
			db.exec("ROLLBACK");
			throw error;
		}
	} finally {
		db.close();
	}
	if (toIndexAfterCommit.length > 0) {
		void Promise.all(
			toIndexAfterCommit.map((item) => indexMemoryVector(item.id, item.content, { allowDownload: false }).catch(() => false)),
		);
	}
	return report;
}

function safeParseJsonArray(raw: unknown): string[] {
	if (typeof raw !== "string") return [];
	try {
		const parsed = JSON.parse(raw);
		return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
	} catch {
		return [];
	}
}

/** Query active bi-temporal Entity-Relation Graph by natural language query (1-hop expansion). */
export function queryMemoryGraph(
	query: string,
	limit = 8,
	agentId?: string,
): { edges: MemoryGraphEdge[]; linkedMemoryIds: string[] } {
	if (!query.trim() || !existsSync(databasePath)) return { edges: [], linkedMemoryIds: [] };
	const db = openDb(true);
	try {
		if (!tableExists(db, "memory_entities") || !tableExists(db, "memory_edges")) {
			return { edges: [], linkedMemoryIds: [] };
		}
		const queryNorm = query.normalize("NFKC").toLocaleLowerCase();
		const queryTokens = extractBigramsAndTokens(queryNorm);
		const entities = db
			.prepare("SELECT id, name, normalized_name AS normalizedName, entity_type AS entityType, mention_count AS mentionCount FROM memory_entities ORDER BY mention_count DESC, last_seen_at DESC LIMIT 200")
			.all() as Array<{ id: string; name: string; normalizedName: string; entityType: string; mentionCount: number }>;

		const selfAliases = loadSelfEntityAliases(db);
		const matchedEntityIds: string[] = [];
		const matchedScores = new Map<string, number>();

		for (const ent of entities) {
			if (ent.normalizedName === "用户") continue; // Don't expand generic "用户" unless explicitly matched via other entities or self-alias
			let score = 0;
			if (ent.normalizedName.length >= 2 && queryNorm.includes(ent.normalizedName)) {
				score = 3 + Math.min(2, ent.normalizedName.length / 8);
			} else {
				const entTokens = extractBigramsAndTokens(ent.normalizedName);
				if (entTokens.size > 0) {
					let overlap = 0;
					for (const tok of entTokens) {
						if (queryTokens.has(tok)) overlap += 1;
					}
					const ratio = overlap / entTokens.size;
					if (overlap >= 2 || (entTokens.size === 1 && overlap === 1)) {
						score = ratio * 2;
					}
				}
			}
			if (score > 0) {
				matchedEntityIds.push(ent.id);
				matchedScores.set(ent.id, score);
			}
		}

		// If query mentions the user's nickname (e.g. "Jane") or personal preference triggers, include unified "用户" hub
		const mentionsSelfAlias = [...selfAliases].some((alias) => alias.length >= 2 && alias !== "用户" && queryNorm.includes(alias));
		if (mentionsSelfAlias || (matchedEntityIds.length === 0 && /(?:我的|我平时|我习惯|我喜欢|偏好|画像|背景|之前说过|记得)/.test(query))) {
			const userEnt = entities.find((e) => e.normalizedName === "用户");
			if (userEnt && !matchedEntityIds.includes(userEnt.id)) {
				matchedEntityIds.push(userEnt.id);
				matchedScores.set(userEnt.id, mentionsSelfAlias ? 2.5 : 1);
			}
		}

		if (matchedEntityIds.length === 0) return { edges: [], linkedMemoryIds: [] };

		const topEntityIds = matchedEntityIds
			.sort((a, b) => (matchedScores.get(b) ?? 0) - (matchedScores.get(a) ?? 0))
			.slice(0, 8);
		const placeholders = topEntityIds.map(() => "?").join(",");

		const rows = db
			.prepare(`SELECT
				e.id, e.source_entity_id AS sourceId, s.name AS sourceName, s.entity_type AS sourceType,
				e.relation, e.target_entity_id AS targetId, t.name AS targetName, t.entity_type AS targetType,
				e.memory_id AS memoryId, e.confidence, e.valid_from AS validFrom, e.valid_to AS validTo, e.updated_at AS updatedAt
				FROM memory_edges e
				JOIN memory_entities s ON s.id = e.source_entity_id
				JOIN memory_entities t ON t.id = e.target_entity_id
				WHERE e.valid_to IS NULL
				  AND (e.source_entity_id IN (${placeholders}) OR e.target_entity_id IN (${placeholders}))
				ORDER BY e.confidence DESC, e.updated_at DESC
				LIMIT ?`)
			.all(...topEntityIds, ...topEntityIds, Math.max(1, Math.min(20, limit * 2))) as unknown as MemoryGraphEdge[];

		const visibleEdges = rows.filter((edge) => !edge.memoryId || canReadMemory(db, edge.memoryId, agentId)).slice(0, limit);
		const linkedMemoryIds = [...new Set(visibleEdges.map((edge) => edge.memoryId).filter((id): id is string => Boolean(id)))];
		return { edges: visibleEdges, linkedMemoryIds };
	} finally {
		db.close();
	}
}

/** Ebbinghaus spacing reinforcement with a 15-minute cooldown so repeated same-session lookups don't inflate access_count. */
export function touchRecalledMemories(memoryIds: string[], cooldownMs = 15 * 60 * 1000): void {
	if (memoryIds.length === 0 || !existsSync(databasePath)) return;
	try {
		assertNodeWritesEnabled();
	} catch {
		return;
	}
	const unique = [...new Set(memoryIds)].slice(0, 16);
	const nowMs = Date.now();
	const now = new Date(nowMs).toISOString();
	const cutoff = new Date(nowMs - Math.max(0, cooldownMs)).toISOString();
	let db: DatabaseSync | undefined;
	try {
		db = openDb(false);
		// Recall reinforcement mirrors sleep decay: a bounded small confidence step on each cooled-down touch.
		const personalStmt = db.prepare(`
			UPDATE personal_memories
			SET access_count = access_count + 1, confidence = MIN(1, confidence + 0.02), last_accessed_at = ?
			WHERE id = ? AND (last_accessed_at IS NULL OR last_accessed_at < ?)
		`);
		const entryStmt = db.prepare(`
			UPDATE memory_entries
			SET access_count = access_count + 1, last_accessed_at = ?
			WHERE id = ? AND (last_accessed_at IS NULL OR last_accessed_at < ?)
		`);
		for (const id of unique) {
			personalStmt.run(now, id, cutoff);
			entryStmt.run(now, id, cutoff);
		}
	} catch (error) {
		// Never fail a read path if DB is momentarily locked or read-only; keep a diagnostic trace
		console.warn(`[mem-engine] touchRecalledMemories failed: ${error instanceof Error ? error.message : String(error)}`);
	} finally {
		db?.close();
	}
}

/** Inspect complete entity graph, stats, and recent evolution log for Desktop Memory UI. */
export function getMemoryGraphSnapshot(options: {
	limitEntities?: number;
	limitEdges?: number;
	limitLog?: number;
} = {}): {
	entities: MemoryGraphEntity[];
	edges: MemoryGraphEdge[];
	evolutionLog: MemoryEvolutionEntry[];
	stats: {
		totalPersonalMemories: number;
		autoExtractedMemories: number;
		entityCount: number;
		activeEdgeCount: number;
		supersededEdgeCount: number;
		evolutionCount: number;
		lastSleepConsolidationAt: string | null;
		vectorIndexedCount: number;
		vectorTotalCount: number;
		vectorModelReady: boolean;
		vectorModelName: string;
	};
} {
	const vectorStats = getVectorIndexStats();
	const empty = {
		entities: [],
		edges: [],
		evolutionLog: [],
		stats: {
			totalPersonalMemories: 0,
			autoExtractedMemories: 0,
			entityCount: 0,
			activeEdgeCount: 0,
			supersededEdgeCount: 0,
			evolutionCount: 0,
			lastSleepConsolidationAt: null,
			vectorIndexedCount: vectorStats.indexedMemories,
			vectorTotalCount: vectorStats.totalMemories,
			vectorModelReady: vectorStats.modelReady,
			vectorModelName: vectorStats.modelName,
		},
	};
	if (!existsSync(databasePath)) return empty;
	const db = openDb(true);
	try {
		const now = new Date().toISOString();
		const totalPersonalMemories = Number(
			(db.prepare("SELECT COUNT(*) AS n FROM personal_memories WHERE expires_at IS NULL OR expires_at > ?").get(now) as { n?: number } | undefined)?.n ?? 0,
		);
		const autoExtractedMemories = Number(
			(db.prepare("SELECT COUNT(*) AS n FROM personal_memories WHERE (expires_at IS NULL OR expires_at > ?) AND source IN ('auto_mem', 'proactive_habit')").get(now) as { n?: number } | undefined)?.n ?? 0,
		);
		const lastSleepRow = db.prepare("SELECT value FROM key_values WHERE key = 'last_sleep_consolidation_at'").get() as { value?: string } | undefined;

		if (!tableExists(db, "memory_entities") || !tableExists(db, "memory_edges")) {
			return {
				...empty,
				stats: {
					...empty.stats,
					totalPersonalMemories,
					autoExtractedMemories,
					lastSleepConsolidationAt: lastSleepRow?.value ?? null,
				},
			};
		}

		const limitEntities = Math.max(1, Math.min(120, options.limitEntities ?? 60));
		const limitEdges = Math.max(1, Math.min(120, options.limitEdges ?? 80));
		const limitLog = Math.max(1, Math.min(80, options.limitLog ?? 30));

		const entities = db
			.prepare(`SELECT id, name, normalized_name AS normalizedName, entity_type AS entityType,
				summary, mention_count AS mentionCount, first_seen_at AS firstSeenAt, last_seen_at AS lastSeenAt
				FROM memory_entities ORDER BY mention_count DESC, last_seen_at DESC LIMIT ?`)
			.all(limitEntities) as unknown as MemoryGraphEntity[];

		const edges = db
			.prepare(`SELECT
				e.id, e.source_entity_id AS sourceId, s.name AS sourceName, s.entity_type AS sourceType,
				e.relation, e.target_entity_id AS targetId, t.name AS targetName, t.entity_type AS targetType,
				e.memory_id AS memoryId, e.confidence, e.valid_from AS validFrom, e.valid_to AS validTo, e.updated_at AS updatedAt
				FROM memory_edges e
				JOIN memory_entities s ON s.id = e.source_entity_id
				JOIN memory_entities t ON t.id = e.target_entity_id
				ORDER BY (e.valid_to IS NOT NULL) ASC, e.updated_at DESC LIMIT ?`)
			.all(limitEdges) as unknown as MemoryGraphEdge[];

		const evolutionRows = tableExists(db, "memory_evolution_log")
			? (db
					.prepare("SELECT id, session_id AS sessionId, action, memory_id AS memoryId, summary, details_json AS detailsJson, created_at AS createdAt FROM memory_evolution_log ORDER BY created_at DESC LIMIT ?")
					.all(limitLog) as Array<{
						id: string;
						sessionId: string | null;
						action: MemoryEvolutionEntry["action"];
						memoryId: string | null;
						summary: string;
						detailsJson: string;
						createdAt: string;
					}>)
			: [];

		const evolutionLog: MemoryEvolutionEntry[] = evolutionRows.map((row) => {
			let details: Record<string, unknown> = {};
			try {
				const parsed = JSON.parse(row.detailsJson);
				if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) details = parsed as Record<string, unknown>;
			} catch { /* ignore */ }
			return {
				id: row.id,
				sessionId: row.sessionId,
				action: row.action,
				memoryId: row.memoryId,
				summary: row.summary,
				details,
				createdAt: row.createdAt,
			};
		});

		const entityCount = Number((db.prepare("SELECT COUNT(*) AS n FROM memory_entities").get() as { n?: number } | undefined)?.n ?? 0);
		const activeEdgeCount = Number((db.prepare("SELECT COUNT(*) AS n FROM memory_edges WHERE valid_to IS NULL").get() as { n?: number } | undefined)?.n ?? 0);
		const supersededEdgeCount = Number((db.prepare("SELECT COUNT(*) AS n FROM memory_edges WHERE valid_to IS NOT NULL").get() as { n?: number } | undefined)?.n ?? 0);
		const evolutionCount = tableExists(db, "memory_evolution_log")
			? Number((db.prepare("SELECT COUNT(*) AS n FROM memory_evolution_log").get() as { n?: number } | undefined)?.n ?? 0)
			: 0;

		return {
			entities,
			edges,
			evolutionLog,
			stats: {
				totalPersonalMemories,
				autoExtractedMemories,
				entityCount,
				activeEdgeCount,
				supersededEdgeCount,
				evolutionCount,
				lastSleepConsolidationAt: lastSleepRow?.value ?? null,
				vectorIndexedCount: vectorStats.indexedMemories,
				vectorTotalCount: vectorStats.totalMemories,
				vectorModelReady: vectorStats.modelReady,
				vectorModelName: vectorStats.modelName,
			},
		};
	} finally {
		db.close();
	}
}

/** Retract an active knowledge graph edge from the Desktop Memory UI. */
export function retractMemoryEdge(edgeId: string): { success: boolean } {
	assertNodeWritesEnabled();
	if (!edgeId.trim() || !existsSync(databasePath)) return { success: false };
	const now = new Date().toISOString();
	const db = openDb(false);
	try {
		if (!tableExists(db, "memory_edges")) return { success: false };
		const existing = db
			.prepare(`SELECT e.id, s.name AS sourceName, e.relation, t.name AS targetName
				FROM memory_edges e
				JOIN memory_entities s ON s.id = e.source_entity_id
				JOIN memory_entities t ON t.id = e.target_entity_id
				WHERE e.id = ?`)
			.get(edgeId) as { id: string; sourceName: string; relation: string; targetName: string } | undefined;
		if (!existing) return { success: false };
		const res = db.prepare("UPDATE memory_edges SET valid_to = ?, updated_at = ? WHERE id = ? AND valid_to IS NULL").run(now, now, edgeId);
		if (Number(res.changes ?? 0) > 0) {
			recordEvolution(db, {
				action: "graph",
				summary: `手动撤回关系: ${existing.sourceName} -[${existing.relation}]-> ${existing.targetName}`,
				details: { edgeId },
				now,
			});
			return { success: true };
		}
		// If already retracted, delete permanently on second click
		const del = db.prepare("DELETE FROM memory_edges WHERE id = ?").run(edgeId);
		return { success: Number(del.changes ?? 0) > 0 };
	} finally {
		db.close();
	}
}

/** Cross-modal bridge: distill accepted proactive desktop insights/habits into long-term memory + graph. */
export function recordProactiveHabitMemory(input: {
	content: string;
	category?: MemCategory;
	appName?: string;
	host?: string;
	tags?: string[];
}): MemApplyReport {
	const cleaned = clampText(input.content, 200);
	if (!cleaned || containsSensitiveSecret(cleaned)) {
		return { added: 0, updated: 0, deleted: 0, edgesUpserted: 0, edgesSuperseded: 0, memoryIds: [] };
	}
	const relations: MemRelationInput[] = [];
	if (input.appName && input.appName.trim()) {
		relations.push({
			source: "用户",
			sourceType: "person",
			relation: "常用工具",
			target: clampText(input.appName, 40),
			targetType: "tool",
			confidence: 0.78,
		});
	}
	if (input.host && input.host.trim()) {
		relations.push({
			source: "用户",
			sourceType: "person",
			relation: "常看站点",
			target: clampText(input.host, 40),
			targetType: "concept",
			confidence: 0.75,
		});
	}
	return applyMemEngineDecision(
		{
			operations: [{
				action: "ADD",
				category: input.category ?? "experience",
				content: cleaned,
				importance: 0.72,
				confidence: 0.85,
				tags: [...new Set(["proactive_habit", ...(input.tags ?? [])])].slice(0, 6),
				relatedEntities: [input.appName, input.host].filter((x): x is string => Boolean(x && x.trim())),
				reason: "主动感知习惯沉淀",
			}],
			relations,
		},
		{ source: "proactive_habit", evidence: ["proactive_desktop_insight"] },
	);
}

/** Idle / On-demand Sleep Consolidation: Ebbinghaus decay, duplicate merging (with rollback revisions), and graph cleanup. */
export function runMemorySleepConsolidation(options: { nowMs?: number } = {}): SleepConsolidationReport {
	assertNodeWritesEnabled();
	const nowMs = options.nowMs ?? Date.now();
	const nowIso = new Date(nowMs).toISOString();
	if (!existsSync(databasePath)) {
		return { ok: true, merged: 0, decayed: 0, pruned: 0, graphCleaned: 0, ranAt: nowIso };
	}

	const db = openDb(false);
	let merged = 0;
	let decayed = 0;
	let pruned = 0;
	let graphCleaned = 0;

	try {
		db.exec("BEGIN IMMEDIATE");
		try {
			const hasGraph = tableExists(db, "memory_entities") && tableExists(db, "memory_edges");

			// 1. Ebbinghaus decay for stale temporary & neglected low-importance memories
			const activeRows = db
				.prepare(`SELECT id, category, content, source, confidence, importance, access_count AS accessCount,
					created_at AS createdAt, updated_at AS updatedAt, last_accessed_at AS lastAccessedAt,
					tags, related_entities AS relatedEntities, revision_number AS revisionNumber
					FROM personal_memories WHERE superseded_by IS NULL AND (expires_at IS NULL OR expires_at > ?)`)
				.all(nowIso) as Array<{
					id: string;
					category: string;
					content: string;
					source: string;
					confidence: number;
					importance: number;
					accessCount: number;
					createdAt: string;
					updatedAt: string;
					lastAccessedAt: string | null;
					tags: string;
					relatedEntities: string;
					revisionNumber: number;
				}>;

			const retiredIds = new Set<string>();
			const FOURTEEN_DAYS_MS = 14 * 24 * 60 * 60 * 1000;
			const FORTY_FIVE_DAYS_MS = 45 * 24 * 60 * 60 * 1000;

			for (const row of activeRows) {
				const lastTouchMs = Date.parse(row.lastAccessedAt ?? row.updatedAt ?? row.createdAt);
				if (!Number.isFinite(lastTouchMs)) continue;
				const idleMs = Math.max(0, nowMs - lastTouchMs);

				if (row.category === "temporary" && idleMs >= FOURTEEN_DAYS_MS && row.accessCount === 0 && row.importance < 0.75) {
					db.prepare("UPDATE personal_memories SET expires_at = ?, updated_at = ? WHERE id = ?").run(nowIso, nowIso, row.id);
					retiredIds.add(row.id);
					decayed += 1;
					recordEvolution(db, {
						action: "decay",
						memoryId: row.id,
						summary: `临时记忆超 14 天未召回已自然衰减过期: ${clampText(row.content, 60)}`,
						now: nowIso,
					});
				} else if (
					row.category !== "profile"
					&& row.category !== "preference"
					&& idleMs >= FORTY_FIVE_DAYS_MS
					&& row.accessCount === 0
					&& row.importance > 0.3
				) {
					const nextImportance = Math.max(0.25, Number((row.importance - 0.08).toFixed(2)));
					db.prepare("UPDATE personal_memories SET importance = ?, updated_at = ? WHERE id = ?")
						.run(nextImportance, nowIso, row.id);
					row.importance = nextImportance;
					decayed += 1;
				}
			}

			// 1b. Same Ebbinghaus decay applied to structured memory_entries (schema v2 columns)
			const entryRows = db
				.prepare(`SELECT id, value, importance, access_count AS accessCount,
					updated_at AS updatedAt, last_accessed_at AS lastAccessedAt
					FROM memory_entries
					WHERE superseded_by IS NULL AND (expires_at IS NULL OR expires_at > ?)`)
				.all(nowIso) as Array<{
					id: string;
					value: string;
					importance: number;
					accessCount: number;
					updatedAt: string;
					lastAccessedAt: string | null;
				}>;
			for (const row of entryRows) {
				const lastTouchMs = Date.parse(row.lastAccessedAt ?? row.updatedAt);
				if (!Number.isFinite(lastTouchMs)) continue;
				const idleMs = Math.max(0, nowMs - lastTouchMs);
				if (idleMs >= FOURTEEN_DAYS_MS && row.accessCount === 0 && row.importance < 0.75) {
					db.prepare("UPDATE memory_entries SET expires_at = ?, updated_at = ? WHERE id = ?").run(nowIso, nowIso, row.id);
					decayed += 1;
					recordEvolution(db, {
						action: "decay",
						memoryId: row.id,
						summary: `结构化记忆超 14 天未召回已自然衰减过期: ${clampText(row.value, 60)}`,
						now: nowIso,
					});
				} else if (idleMs >= FORTY_FIVE_DAYS_MS && row.accessCount === 0 && row.importance > 0.3) {
					const nextImportance = Math.max(0.25, Number((row.importance - 0.08).toFixed(2)));
					db.prepare("UPDATE memory_entries SET importance = ?, updated_at = ? WHERE id = ?").run(nextImportance, nowIso, row.id);
					decayed += 1;
				}
			}

			// 2. Near-duplicate merging within the same category using BOTH lexical & bge-small-zh-v1.5 vector cosine similarity!
			const survivors = activeRows.filter((row) => !retiredIds.has(row.id));
			const cachedVectors = getCachedMemoryVectorMap(survivors.map((row) => row.id));
			const byCategory = new Map<string, typeof survivors>();
			for (const row of survivors) {
				const list = byCategory.get(row.category) ?? [];
				list.push(row);
				byCategory.set(row.category, list);
			}

			const absorbedIds = new Set<string>();
			for (const [category, rows] of byCategory.entries()) {
				// Sort by highest quality / most recent first so the strongest memory survives
				rows.sort(
					(a, b) =>
						b.importance + b.confidence * 0.5 + Math.min(0.4, b.accessCount * 0.08)
						- (a.importance + a.confidence * 0.5 + Math.min(0.4, a.accessCount * 0.08))
						|| b.updatedAt.localeCompare(a.updatedAt),
				);
				for (let i = 0; i < rows.length; i += 1) {
					const keeper = rows[i]!;
					if (absorbedIds.has(keeper.id)) continue;
					for (let j = i + 1; j < rows.length; j += 1) {
						const dup = rows[j]!;
						if (absorbedIds.has(dup.id)) continue;
						const lexicalSim = textSimilarity(keeper.content, dup.content);
						const vecA = cachedVectors.get(keeper.id);
						const vecB = cachedVectors.get(dup.id);
						const vectorSim = vecA && vecB ? maxChunkPairSimilarity(vecA, vecB) : 0;
						const matchedByVector = vectorSim >= 0.84;
						const sim = matchedByVector ? Math.max(lexicalSim, vectorSim) : lexicalSim;
						if (lexicalSim < 0.62 && !matchedByVector) continue;

						// Keep the richer text when one is a strict superset
						const mergedContent =
							dup.content.length > keeper.content.length && dup.content.includes(keeper.content)
								? dup.content
								: keeper.content;
						const mergedTags = [...new Set([...safeParseJsonArray(keeper.tags), ...safeParseJsonArray(dup.tags)])].slice(0, 8);
						const mergedEntities = [...new Set([...safeParseJsonArray(keeper.relatedEntities), ...safeParseJsonArray(dup.relatedEntities)])].slice(0, 8);
						const mergedAccess = keeper.accessCount + dup.accessCount;
						const mergedImportance = Math.min(1, Number(Math.max(keeper.importance, dup.importance, keeper.importance + 0.04).toFixed(2)));
						const mergedConfidence = Math.min(1, Math.max(keeper.confidence, dup.confidence));

						if (mergedContent !== keeper.content) {
							recordMemoryRevision(db, {
								id: keeper.id,
								cwd: "",
								scope: "user",
								key: keeper.category,
								value: keeper.content,
								body: null,
								updatedAt: keeper.updatedAt,
								revisionNumber: keeper.revisionNumber,
								attribution: { type: "requirement_change", scope: "global", evidence: [`sleep_merge:${dup.id}`] },
								confidence: keeper.confidence,
							});
							keeper.revisionNumber += 1;
							keeper.content = mergedContent;
						}

						db.prepare(`UPDATE personal_memories SET
							content = ?, importance = ?, confidence = ?, access_count = ?,
							tags = ?, related_entities = ?, revision_number = ?, updated_at = ?
							WHERE id = ?`)
							.run(
								mergedContent,
								mergedImportance,
								mergedConfidence,
								mergedAccess,
								JSON.stringify(mergedTags),
								JSON.stringify(mergedEntities),
								keeper.revisionNumber,
								nowIso,
								keeper.id,
							);
						db.prepare("DELETE FROM memory_vectors WHERE memory_id = ?").run(keeper.id);

						// Re-point any graph edges from duplicate -> keeper
						if (hasGraph) {
							db.prepare("UPDATE memory_edges SET memory_id = ?, updated_at = ? WHERE memory_id = ?")
								.run(keeper.id, nowIso, dup.id);
						}

						// Soft-expire duplicate but keep the row as a superseded tombstone for rollback/audit
						db.prepare("UPDATE personal_memories SET expires_at = ?, superseded_by = ?, updated_at = ? WHERE id = ?")
							.run(nowIso, keeper.id, nowIso, dup.id);
						absorbedIds.add(dup.id);
						merged += 1;
						recordEvolution(db, {
							action: "merge",
							memoryId: keeper.id,
							summary: `合并${matchedByVector ? "语义" : "重复"}[${category}]记忆 (${Math.round(sim * 100)}% 相似): ${clampText(mergedContent, 70)}`,
							details: { absorbedId: dup.id, similarity: Number(sim.toFixed(2)), matchedByVector },
							now: nowIso,
						});
					}
				}
			}

			// 3. Prune expired personal memories that are already past expiry > 7 days (or just expired during cleanup? Keep 7-day grace for user rollback; immediately prune legacy pre-expired rows older than 1 day)
			const pruneCutoff = new Date(nowMs - 24 * 60 * 60 * 1000).toISOString();
			const oldExpired = db
				.prepare("SELECT id FROM personal_memories WHERE expires_at IS NOT NULL AND expires_at <= ? AND superseded_by IS NULL")
				.all(pruneCutoff) as Array<{ id: string }>; // superseded tombstones are kept, never hard-deleted
			for (const row of oldExpired) {
				db.prepare("DELETE FROM memory_vectors WHERE memory_id = ?").run(row.id);
				db.prepare("DELETE FROM memory_access WHERE memory_id = ?").run(row.id);
				db.prepare("DELETE FROM memory_revisions WHERE memory_id = ?").run(row.id);
				db.prepare("DELETE FROM personal_memories WHERE id = ?").run(row.id);
				pruned += 1;
			}

			// 4. Unify split self-entity nodes (e.g., "Jane" -> "用户"), backfill NULL edge memory_id, and prune orphans
			if (hasGraph) {
				const selfAliases = loadSelfEntityAliases(db);
				const canonicalSelf = db.prepare("SELECT id FROM memory_entities WHERE normalized_name = '用户'").get() as { id: string } | undefined;
				const aliasEntities = db
					.prepare("SELECT id, normalized_name AS normalizedName, mention_count AS mentionCount FROM memory_entities WHERE normalized_name != '用户'")
					.all() as Array<{ id: string; normalizedName: string; mentionCount: number }>;
				const splitSelf = aliasEntities.filter((e) => selfAliases.has(e.normalizedName));
				if (splitSelf.length > 0) {
					const targetSelfId = canonicalSelf?.id ?? upsertEntity(db, "用户", "用户", "person", nowIso);
					for (const dup of splitSelf) {
						// Move edges avoiding exact active duplicates
						const dupEdges = db
							.prepare("SELECT id, source_entity_id AS src, relation, target_entity_id AS dst, confidence, memory_id AS memId FROM memory_edges WHERE source_entity_id = ? OR target_entity_id = ?")
							.all(dup.id, dup.id) as Array<{ id: string; src: string; relation: string; dst: string; confidence: number; memId: string | null }>;
						for (const edge of dupEdges) {
							const nextSrc = edge.src === dup.id ? targetSelfId : edge.src;
							const nextDst = edge.dst === dup.id ? targetSelfId : edge.dst;
							if (nextSrc === nextDst) {
								db.prepare("DELETE FROM memory_edges WHERE id = ?").run(edge.id);
								graphCleaned += 1;
								continue;
							}
							const existing = db
								.prepare("SELECT id FROM memory_edges WHERE source_entity_id = ? AND relation = ? AND target_entity_id = ? AND valid_to IS NULL AND id != ?")
								.get(nextSrc, edge.relation, nextDst, edge.id) as { id: string } | undefined;
							if (existing) {
								db.prepare("UPDATE memory_edges SET confidence = MAX(confidence, ?), memory_id = COALESCE(memory_id, ?), updated_at = ? WHERE id = ?")
									.run(edge.confidence, edge.memId, nowIso, existing.id);
								db.prepare("DELETE FROM memory_edges WHERE id = ?").run(edge.id);
								graphCleaned += 1;
							} else {
								db.prepare("UPDATE memory_edges SET source_entity_id = ?, target_entity_id = ?, updated_at = ? WHERE id = ?")
									.run(nextSrc, nextDst, nowIso, edge.id);
							}
						}
						db.prepare("UPDATE memory_entities SET mention_count = mention_count + ? WHERE id = ?").run(dup.mentionCount, targetSelfId);
						db.prepare("DELETE FROM memory_entities WHERE id = ?").run(dup.id);
						graphCleaned += 1;
					}
				}

				// Backfill NULL memory_id on active edges using best-matching active personal memory or memory_entry
				const unlinkedEdges = db
					.prepare(`SELECT e.id, s.name AS srcName, t.name AS dstName
						FROM memory_edges e
						JOIN memory_entities s ON s.id = e.source_entity_id
						JOIN memory_entities t ON t.id = e.target_entity_id
						WHERE e.valid_to IS NULL AND e.memory_id IS NULL LIMIT 80`)
					.all() as Array<{ id: string; srcName: string; dstName: string }>;
				if (unlinkedEdges.length > 0) {
					const allPersonal = db
						.prepare("SELECT id, content FROM personal_memories WHERE expires_at IS NULL OR expires_at > ?")
						.all(nowIso) as Array<{ id: string; content: string }>;
					const allEntries = db
						.prepare("SELECT id, value || ' ' || COALESCE(body, '') AS content FROM memory_entries ORDER BY updated_at DESC LIMIT 80")
						.all() as Array<{ id: string; content: string }>;
					const linkStmt = db.prepare("UPDATE memory_edges SET memory_id = ?, updated_at = ? WHERE id = ?");
					for (const edge of unlinkedEdges) {
						const dstLower = edge.dstName.toLocaleLowerCase();
						const match = allPersonal.find((m) => dstLower.length >= 2 && m.content.toLocaleLowerCase().includes(dstLower))
							?? allEntries.find((m) => dstLower.length >= 2 && m.content.toLocaleLowerCase().includes(dstLower));
						if (match) linkStmt.run(match.id, nowIso, edge.id);
					}
				}

				const orphanEdges = db
					.prepare(`DELETE FROM memory_edges
						WHERE memory_id IS NOT NULL
						  AND memory_id NOT IN (SELECT id FROM personal_memories)
						  AND memory_id NOT IN (SELECT id FROM memory_entries)`)
					.run();
				graphCleaned += Number(orphanEdges.changes ?? 0);

				const orphanEntities = db
					.prepare(`DELETE FROM memory_entities
						WHERE id NOT IN (SELECT source_entity_id FROM memory_edges)
						  AND id NOT IN (SELECT target_entity_id FROM memory_edges)`)
					.run();
				graphCleaned += Number(orphanEntities.changes ?? 0);
			}

			db.prepare(`INSERT INTO key_values(key, value, updated_at) VALUES('last_sleep_consolidation_at', ?, ?)
				ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
				.run(nowIso, nowIso);

			db.exec("COMMIT");
		} catch (error) {
			db.exec("ROLLBACK");
			throw error;
		}
	} finally {
		db.close();
	}

	return { ok: true, merged, decayed, pruned, graphCleaned, ranAt: nowIso };
}

/** Async Sleep Consolidation: backfills missing bge-small-zh-v1.5 vectors FIRST so semantic duplicates merge accurately. */
export async function runMemorySleepConsolidationAsync(options: { nowMs?: number } = {}): Promise<SleepConsolidationReport> {
	const bf = await backfillMemoryVectors({ allowDownload: false }).catch(() => ({
		indexed: 0,
		skipped: 0,
		total: 0,
		modelReady: false,
	}));
	const report = runMemorySleepConsolidation(options);
	// Re-index any survivor memories whose content changed during merge
	const afterBf = report.merged > 0
		? await backfillMemoryVectors({ allowDownload: false }).catch(() => ({ indexed: 0, skipped: 0, total: 0, modelReady: false }))
		: { indexed: 0 };
	return {
		...report,
		vectorsIndexed: bf.indexed + afterBf.indexed,
	};
}

type MemModelChoice = {
	providerId: string;
	modelId: string;
	apiKey?: string;
};

/**
 * Rank background-memory candidates. A relay's `defaultModel` may be an alias that is
 * not listed in `models.json` (for example `workbuddy-ai/glm-5.3-flash` while the
 * provider only lists `auto/glm-5.3-flash`). Blindly falling back to `models[0]` picked
 * a prose-only cheap routing group that never returned the required JSON, so every
 * extraction silently degraded to the explicit-cue fallback and personal memory stayed empty.
 */
function selectMemModelCandidates(config: AetherPiModelConfig): MemModelChoice[] {
	const choices: MemModelChoice[] = [];
	const seen = new Set<string>();
	const add = (provider: AetherPiModelConfig["providers"][number], model: AetherPiModelConfig["providers"][number]["models"][number] | undefined) => {
		if (!model) return;
		const key = `${provider.providerId}/${model.id}`;
		if (seen.has(key)) return;
		seen.add(key);
		choices.push({ providerId: provider.providerId, modelId: model.id, ...(provider.apiKey ? { apiKey: provider.apiKey } : {}) });
	};
	const defaultModelId = config.defaultModel?.modelId ?? "";
	const defaultProvider = config.defaultModel
		? config.providers.find((p) => p.providerId === config.defaultModel?.providerId)
		: undefined;
	if (defaultProvider) add(defaultProvider, defaultProvider.models.find((m) => m.id === defaultModelId));

	const providers = [...config.providers].sort((a, b) => Number(Boolean(b.apiKey)) - Number(Boolean(a.apiKey)));
	const suffix = defaultModelId.includes("/") ? defaultModelId.split("/").pop() ?? "" : defaultModelId;
	const scored: Array<{ provider: AetherPiModelConfig["providers"][number]; model: AetherPiModelConfig["providers"][number]["models"][number]; score: number }> = [];
	for (const provider of providers) {
		for (const model of provider.models) {
			let score = 0;
			if (model.id === defaultModelId) score += 100;
			if (suffix && model.id.toLowerCase().endsWith(suffix.toLowerCase())) score += 40;
			if (/deepseek/i.test(model.id)) score += 50;
			if (/^auto\//i.test(model.id)) score += 20;
			if (/ds-glm/i.test(model.id)) score += 15;
			if (/cheap-first/i.test(model.id)) score -= 60;
			if (model.reasoning) score -= 10;
			scored.push({ provider, model, score });
		}
	}
	scored.sort((a, b) => b.score - a.score);
	for (const item of scored) add(item.provider, item.model);
	return choices.slice(0, 4);
}

async function loadCandidateMemoriesForReconciliation(query: string, limit = 12): Promise<Array<{
	id: string;
	category: string;
	content: string;
	importance: number;
}>> {
	if (!existsSync(databasePath)) return [];
	let rows: Array<{ id: string; category: string; content: string; importance: number; updatedAt: string }> = [];
	const db = openDb(true);
	try {
		const now = new Date().toISOString();
		rows = db
			.prepare("SELECT id, category, content, importance, updated_at AS updatedAt FROM personal_memories WHERE expires_at IS NULL OR expires_at > ? ORDER BY updated_at DESC LIMIT 120")
			.all(now) as Array<{ id: string; category: string; content: string; importance: number; updatedAt: string }>;
	} finally {
		db.close();
	}
	if (rows.length <= limit) return rows;

	const queryVector = await embedText(query.slice(0, 600), { allowDownload: false }).catch(() => null);
	const cachedVectors = queryVector ? getCachedMemoryVectorMap(rows.map((r) => r.id)) : new Map<string, number[][]>();

	const scored = rows.map((row) => {
		const lex = textSimilarity(query, row.content);
		const vecs = queryVector ? cachedVectors.get(row.id) : undefined;
		const sem = queryVector && vecs ? maxChunkSimilarity(queryVector, vecs) : 0;
		return {
			row,
			score: sem * 4.2 + lex * 2.2 + row.importance * 0.35,
		};
	});
	scored.sort((a, b) => b.score - a.score || b.row.updatedAt.localeCompare(a.row.updatedAt));
	return scored.slice(0, limit).map((item) => item.row);
}

/**
 * Full Mem0-grade Turn-End Pipeline:
 * Extract atomic facts + resolve conflicts (ADD/UPDATE/DELETE/NOOP) + build Bi-Temporal Entity Graph.
 */
export async function extractAndReconcileTurnMemory(input: {
	sessionId: string;
	cwd: string;
	userPrompt: string;
	assistantAnswer: string;
	events?: TurnMemoryEvent[];
}): Promise<MemApplyReport> {
	const empty: MemApplyReport = { added: 0, updated: 0, deleted: 0, edgesUpserted: 0, edgesSuperseded: 0, memoryIds: [] };
	const appSettings = await getAppSettings().catch(() => ({} as Record<string, unknown>));
	if (appSettings.autoMemory === false) return empty;
	if (!shouldExtractFromTurn(input.userPrompt, input.assistantAnswer, input.events)) return empty;

	const cleanUser = stripTurnBoilerplate(input.userPrompt).slice(0, 1400);
	const cleanAssistant = stripTurnBoilerplate(input.assistantAnswer).slice(0, 1200);
	const evidence = [`user: ${clampText(cleanUser, 140)}`];
	const eventLines = (input.events ?? [])
		.filter((e) => typeof e?.summary === "string" && e.summary.trim())
		.slice(0, 12)
		.map((e) => ({ kind: e.kind, text: clampText(e.summary, 200) }));
	for (const e of eventLines) {
		evidence.push(`${e.kind}: ${e.text}`);
	}

	const config = await loadAetherPiModelConfig().catch(() => null);
	const candidates = config ? selectMemModelCandidates(config) : [];
	if (candidates.length === 0) {
		const fallback = extractExplicitMemoriesFallback(cleanUser);
		return applyMemEngineDecision(fallback, { sessionId: input.sessionId, cwd: input.cwd, evidence });
	}

	const existingCandidates = await loadCandidateMemoriesForReconciliation(`${cleanUser} ${cleanAssistant}`, 12);
	const graphHints = queryMemoryGraph(`${cleanUser} ${cleanAssistant}`, 8);

	const systemPrompt = [
		"你是 AetherOS 的长期记忆引擎（Mem0 冲突消解 + 知识图谱内核）。",
		"你的职责是从这一轮真实对话中，只提炼真正值得跨会话长期记住的原子事实，并与「已有记忆」做精准冲突仲裁（ADD / UPDATE / DELETE / NOOP）。",
		"",
		"严格原则：",
		"1. 宁缺毋滥：纯一次性闲聊、临时调试细节、通用百科知识、助手客套话 -> operations 返回空数组 []！",
		"2. 只提取对未来有长期价值的信息：用户身份画像(profile)、沟通/工具偏好(preference)、持续推进的项目/技术栈(project)、明确架构/产品决策(decision)、踩坑总结与经验(experience)、对助手的纠正反馈(feedback)、短期近几天计划(temporary)。",
		"3. 冲突仲裁规则：",
		"   - 已有记忆已经完整涵盖 -> 不要重复 ADD。",
		"   - 用户改变了偏好、更换了工具/车型/方案、或补充了已有记忆的新进展 -> 用 UPDATE + 原 targetId，把 content 改写为最新完整状态。",
		"   - 用户明确推翻/取消某条已有记忆 -> 用 DELETE + 原 targetId。",
		"   - 全新长期事实 -> 用 ADD。",
		"4. 每条 content 必须是独立、简洁、第三人称中文原子陈述（例如「用户偏好简洁中文回复，先给结论再给细节」），严禁包含密码、Token、API Key、私钥。",
		"5. 实体关系图谱 relations：只抽取高价值实体三元组（如 用户 -[开发]-> AetherOS，AetherOS -[使用]-> Pi SDK 1.6.1，用户 -[关注]-> 领克07）。如果新关系取代同一主体的旧唯一属性（如换车、换主力浏览器、换城市、升级 SDK 版本），设 supersedeRelation: true。",
		"",
		"严格只输出单个合法 JSON 对象（不要 markdown 围栏外文字）：",
		'{"operations":[{"action":"ADD"|"UPDATE"|"DELETE","targetId":"仅UPDATE/DELETE填已有id","category":"profile|preference|project|decision|experience|feedback|temporary","content":"简洁中文事实","importance":0.8,"confidence":0.9,"tags":["标签"],"relatedEntities":["实体"],"reason":"简短原因"}],"relations":[{"source":"用户","sourceType":"person|project|tool|preference|place|org|device|concept","relation":"简洁关系动词","target":"实体名","targetType":"person|project|tool|preference|place|org|device|concept","supersedeRelation":false,"confidence":0.9}]}',
	].join("\n");

	const userLines: string[] = [
		`工作区：${input.cwd}`,
		`用户发言：${cleanUser}`,
		`助手回复摘要：${cleanAssistant}`,
	];
	if (eventLines.length > 0) {
		userLines.push(
			"",
			"本轮工具/审批事件（与对话文本并列的可追溯事实来源，每条标注 kind）：",
			...eventLines.map((e) => `- [${e.kind}] ${e.text}`),
		);
	}
	if (existingCandidates.length > 0) {
		userLines.push(
			"",
			"已有相关长期记忆（请对照做去重/UPDATE/DELETE，不要重复 ADD）：",
			...existingCandidates.map((m) => `- id=${m.id} [${m.category}] ${m.content}`),
		);
	}
	if (graphHints.edges.length > 0) {
		userLines.push(
			"",
			"已有相关知识图谱关系：",
			...graphHints.edges.map((e) => `- ${e.sourceName} -[${e.relation}]-> ${e.targetName}`),
		);
	}

	for (const chosen of candidates) {
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), 11_000);
		try {
			const response = await completeWithAetherModel({
				providerId: chosen.providerId,
				modelId: chosen.modelId,
				config: config!,
				purpose: "background",
				...(chosen.apiKey ? { apiKey: chosen.apiKey } : {}),
				context: {
					systemPrompt,
					messages: [{ role: "user", content: userLines.join("\n"), timestamp: Date.now() }],
				},
				options: {
					maxTokens: 650,
					temperature: 0.15,
					signal: controller.signal,
				},
			});
			const text = response.content
				.filter((part): part is { type: "text"; text: string } => part.type === "text")
				.map((part) => part.text)
				.join("\n");
			const parsed = parseMemEngineDecision(text);
			if (parsed) {
				return applyMemEngineDecision(parsed, { sessionId: input.sessionId, cwd: input.cwd, evidence });
			}
		} catch {
			// Try the next candidate; the deterministic extractor remains the final fallback.
		} finally {
			clearTimeout(timer);
		}
	}

	const fallback = extractExplicitMemoriesFallback(cleanUser);
	return applyMemEngineDecision(fallback, { sessionId: input.sessionId, cwd: input.cwd, evidence });
}

const sessionExtractionChains = new Map<string, Promise<void>>();
let pendingTurnsSinceSleep = 0;

export function getPendingTurnsSinceSleep(): number {
	return pendingTurnsSinceSleep;
}

export function resetPendingTurnsSinceSleep(): void {
	pendingTurnsSinceSleep = 0;
}

/** Non-blocking serialized turn-end memory extraction queue (0ms added chat latency). */
export function scheduleAutoMemoryExtraction(input: {
	sessionId: string;
	cwd: string;
	userPrompt: string;
	assistantAnswer: string;
	events?: TurnMemoryEvent[];
}): void {
	if (!shouldExtractFromTurn(input.userPrompt, input.assistantAnswer, input.events)) return;
	pendingTurnsSinceSleep += 1;
	const prev = sessionExtractionChains.get(input.sessionId) ?? Promise.resolve();
	const next = prev
		.catch(() => undefined)
		.then(async () => {
			try {
				await extractAndReconcileTurnMemory(input);
			} catch (error) {
				console.warn(`[mem-engine] turn extraction failed for ${input.sessionId}: ${error instanceof Error ? error.message : String(error)}`);
			}
		})
		.finally(() => {
			if (sessionExtractionChains.get(input.sessionId) === next) {
				sessionExtractionChains.delete(input.sessionId);
			}
		});
	sessionExtractionChains.set(input.sessionId, next);
}
