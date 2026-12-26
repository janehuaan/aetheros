import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { access, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fetch, ProxyAgent } from "undici";
import { queryMemoryGraph, touchRecalledMemories } from "./mem-engine.js";
import { canReadMemory } from "./memory-governance.js";
import { selectContextMemories, type ContextMemoryRecord } from "./memory-ops.js";
import { systemProxy } from "./network-proxy.js";
import { assertNodeWritesEnabled, dataDir, databasePath } from "./paths.js";

const LEGACY_MODEL = "Xenova/bge-small-zh-v1.5";
const PREFERRED_MODEL = "Xenova/bge-small-zh-v1.5";
const MODEL_CACHE_ROOT = process.env.AETHER_MODEL_CACHE ?? join(dataDir, "models");

function modelCacheDir(model: string): string {
	return join(MODEL_CACHE_ROOT, model.split("/").pop() ?? model);
}

const MODEL_FILES = [
	"config.json",
	"tokenizer.json",
	"tokenizer_config.json",
	"special_tokens_map.json",
	"onnx/model_quantized.onnx",
];

function cachedModelFiles(model: string): boolean {
	const dir = modelCacheDir(model);
	return MODEL_FILES.every((file) => existsSync(join(dir, file)));
}

const requestedModel = process.env.AETHER_EMBEDDING_MODEL?.trim();
const MODEL = requestedModel
	|| (cachedModelFiles(PREFERRED_MODEL) ? PREFERRED_MODEL : cachedModelFiles(LEGACY_MODEL) ? LEGACY_MODEL : PREFERRED_MODEL);
export const EMBEDDING_MODEL_NAME = MODEL.split("/").pop() ?? MODEL;
export const INDEX_VERSION = `${MODEL}:chunks-v1`;
const QUERY_INSTRUCTION = /bge-(?:base|large)-zh/i.test(MODEL) ? "为这个句子生成表示以用于检索相关文章：" : "";

/**
 * Cosine similarity below which an embedding match is not a match.
 *
 * This is a *cosine* value from `bge-small-zh-v1.5`, in [-1, 1]. It is unrelated to the character
 * n-gram threshold in `memory-ops.ts` even though the two numbers once happened to coincide; tying
 * them together would mean tuning one silently retunes the other. Keep them separate and name the
 * unit.
 */
export const VECTOR_COSINE_MIN_SIMILARITY = 0.38;

/** Single source of truth for retrieval thresholds & limits (audit fix: was scattered magic numbers). */
export const MEMORY_RETRIEVAL_CONFIG = {
	vectorMinSimilarity: VECTOR_COSINE_MIN_SIMILARITY,
	rrfK: 60,
	rrfVectorWeight: 1.15,
	vectorTopK: 16,
	contextMemoryLimit: 8,
	vectorBackfillBatch: 8,
} as const;
const REQUIRED_MODEL_FILES = MODEL_FILES;

type TextEncoder = ((text: string, options: { pooling: "cls"; normalize: true }) => Promise<{ data: Float32Array }>) & {
	dispose?: () => Promise<void> | void;
};
let encoder: Promise<TextEncoder> | undefined;
let encoderModelDir: string | undefined;
let onnxRuntimeLoaded = false;

export function wasSemanticEncoderLoaded(): boolean {
	return onnxRuntimeLoaded;
}

export async function disposeSemanticEncoder(): Promise<void> {
	const current = encoder;
	encoder = undefined;
	encoderModelDir = undefined;
	if (!current) return;
	try {
		const loaded = await current;
		if (typeof loaded?.dispose === "function") await loaded.dispose();
	} catch {
		// Best-effort cleanup during shutdown
	}
}

export function getSemanticMemoryStatus(): {
	modelCached: boolean;
	modelName: string;
	indexVersion: string;
	vectorCount: number;
} {
	const modelCached = isLocalEmbeddingModelCached();
	let vectorCount = 0;
	if (existsSync(databasePath)) {
		const db = new DatabaseSync(databasePath, { readOnly: true, timeout: 5000 });
		try {
			const row = db
				.prepare("SELECT COUNT(*) AS cnt FROM memory_vectors WHERE model = ?")
				.get(INDEX_VERSION) as { cnt?: number } | undefined;
			vectorCount = Number(row?.cnt ?? 0);
		} catch {
			vectorCount = 0;
		} finally {
			db.close();
		}
	}
	return { modelCached, modelName: EMBEDDING_MODEL_NAME, indexVersion: INDEX_VERSION, vectorCount };
}

function resolvedModelDir(): string {
	return join(process.env.AETHER_MODEL_CACHE ?? join(dataDir, "models"), EMBEDDING_MODEL_NAME);
}

/** Fast check whether the 23MB local ONNX bge-small-zh-v1.5 model is already cached on disk. */
export function isLocalEmbeddingModelCached(): boolean {
	const dir = resolvedModelDir();
	return REQUIRED_MODEL_FILES.every((file) => existsSync(join(dir, file)));
}

async function loadEncoder(allowDownload: boolean): Promise<TextEncoder> {
	const modelDir = resolvedModelDir();
	if (!allowDownload && !isLocalEmbeddingModelCached()) {
		throw new Error(`Local embedding model not cached at ${modelDir}`);
	}
	onnxRuntimeLoaded = true;
	// Optional capability dependency: the kernel may ship without transformers/onnxruntime.
	const { pipeline } = await import("@huggingface/transformers").catch(() => {
		throw new Error("Local embeddings are not installed in this kernel (@huggingface/transformers was excluded to save ~60 MiB); callers fall back to lexical matching.");
	});
	if (allowDownload) {
		await mkdir(join(modelDir, "onnx"), { recursive: true });
		const proxyUrl = process.env.https_proxy ?? process.env.HTTPS_PROXY ?? systemProxy();
		const dispatcher = proxyUrl ? new ProxyAgent(proxyUrl) : undefined;
		try {
			for (const file of REQUIRED_MODEL_FILES) {
				const destination = join(modelDir, file);
				if (await access(destination).then(() => true, () => false)) continue;
				// HuggingFace is commonly blocked on this network; the mirror speaks the
				// same resolve API and is configurable for other deployments.
				const mirror = process.env.AETHER_HF_MIRROR?.replace(/\/$/, "") ?? process.env.HF_ENDPOINT?.replace(/\/$/, "") ?? "https://hf-mirror.com";
				const response = await fetch(`${mirror}/${MODEL}/resolve/main/${file}`, {
					dispatcher,
					signal: AbortSignal.timeout(300_000),
				});
				if (!response.ok || !response.body) {
					await response.body?.cancel();
					throw new Error(`Local embedding model download failed: ${file} HTTP ${response.status}`);
				}
				try {
					await writeFile(`${destination}.part`, response.body as unknown as AsyncIterable<Uint8Array>);
					await rename(`${destination}.part`, destination);
				} catch (error) {
					await rm(`${destination}.part`, { force: true });
					throw error;
				}
			}
		} finally {
			await dispatcher?.close();
		}
	}
	const createFeatureExtractor = pipeline as unknown as (
		task: "feature-extraction",
		path: string,
		options: { dtype: "q8"; local_files_only: true },
	) => Promise<TextEncoder>;
	return createFeatureExtractor("feature-extraction", modelDir, { dtype: "q8", local_files_only: true });
}

async function getEncoder(allowDownload: boolean): Promise<TextEncoder> {
	const modelDir = resolvedModelDir();
	if (encoder && encoderModelDir === modelDir) return encoder;
	encoderModelDir = modelDir;
	encoder = loadEncoder(allowDownload).catch((error) => {
		if (encoderModelDir === modelDir) {
			encoder = undefined;
			encoderModelDir = undefined;
		}
		throw error;
	});
	return encoder;
}

export function cosineSimilarity(a: number[], b: number[]): number {
	const len = Math.min(a.length, b.length);
	if (len === 0) return 0;
	let dot = 0;
	let normA = 0;
	let normB = 0;
	for (let i = 0; i < len; i += 1) {
		const x = a[i] ?? 0;
		const y = b[i] ?? 0;
		dot += x * y;
		normA += x * x;
		normB += y * y;
	}
	if (normA === 0 || normB === 0) return 0;
	return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

export function maxChunkSimilarity(queryVector: number[], chunks: number[][]): number {
	let best = 0;
	for (const vec of chunks) {
		const sim = cosineSimilarity(queryVector, vec);
		if (sim > best) best = sim;
	}
	return best;
}

export function maxChunkPairSimilarity(chunksA: number[][], chunksB: number[][]): number {
	let best = 0;
	for (const vecA of chunksA) {
		for (const vecB of chunksB) {
			const sim = cosineSimilarity(vecA, vecB);
			if (sim > best) best = sim;
		}
	}
	return best;
}

/** Encode text into a normalized local embedding vector. Returns null if the active model is not cached and allowDownload=false. */
export async function embedText(
	text: string,
	options: { allowDownload?: boolean; signal?: AbortSignal } = {},
): Promise<number[] | null> {
	const cleaned = text.trim();
	if (!cleaned) return null;
	const allowDownload = options.allowDownload ?? false;
	if (!allowDownload && !isLocalEmbeddingModelCached()) return null;
	options.signal?.throwIfAborted();
	const enc = await getEncoder(allowDownload);
	options.signal?.throwIfAborted();
	const output = await enc(cleaned.slice(0, 1024), { pooling: "cls", normalize: true });
	return Array.from(output.data as Float32Array);
}

async function embedRequired(text: string, signal?: AbortSignal): Promise<number[]> {
	const vec = await embedText(text, { allowDownload: true, signal });
	if (!vec) throw new Error("Failed to compute embedding vector");
	return vec;
}

type MemoryRow = { id: string; content: string; scope: string; label?: string; confidence?: number; importance?: number };
type ChunkVector = { offset: number; vector: number[] };

function parseStoredChunkVectors(raw: string): ChunkVector[] {
	try {
		const parsed = JSON.parse(raw);
		if (!Array.isArray(parsed)) return [];
		return parsed.filter(
			(item): item is ChunkVector =>
				Boolean(item && typeof item === "object" && typeof (item as ChunkVector).offset === "number" && Array.isArray((item as ChunkVector).vector)),
		);
	} catch {
		return [];
	}
}

/** Compute & cache active-model chunk vectors for a single memory entry. */
export async function indexMemoryVector(
	memoryId: string,
	content: string,
	options: { allowDownload?: boolean; signal?: AbortSignal } = {},
): Promise<boolean> {
	const trimmed = content.trim();
	if (!memoryId || !trimmed || !existsSync(databasePath)) return false;
	const allowDownload = options.allowDownload ?? false;
	if (!allowDownload && !isLocalEmbeddingModelCached()) return false;
	try {
		assertNodeWritesEnabled();
	} catch {
		return false;
	}
	const version = createHash("sha256").update(content).digest("hex");
	const dbCheck = new DatabaseSync(databasePath, { readOnly: true, timeout: 5000 });
	try {
		const cached = dbCheck
			.prepare("SELECT 1 FROM memory_vectors WHERE memory_id = ? AND version = ? AND model = ?")
			.get(memoryId, version, INDEX_VERSION);
		if (cached) return false;
	} finally {
		dbCheck.close();
	}

	const chunks: ChunkVector[] = [];
	for (const match of content.matchAll(/[\s\S]{1,384}/gu)) {
		options.signal?.throwIfAborted();
		const vector = await embedText(match[0], { allowDownload, signal: options.signal });
		if (!vector) return false;
		chunks.push({ offset: match.index ?? 0, vector });
		if (chunks.length >= 16) break;
	}
	if (chunks.length === 0) return false;

	const db = new DatabaseSync(databasePath, { timeout: 5000 });
	db.exec("PRAGMA busy_timeout = 5000");
	try {
		db.prepare("INSERT OR REPLACE INTO memory_vectors(memory_id, version, model, vector) VALUES(?, ?, ?, ?)")
			.run(memoryId, version, INDEX_VERSION, JSON.stringify(chunks));
		return true;
	} finally {
		db.close();
	}
}

/** Backfill missing active-model vectors for all active personal & project memories. */
export async function backfillMemoryVectors(options: {
	limit?: number;
	allowDownload?: boolean;
	signal?: AbortSignal;
} = {}): Promise<{ indexed: number; skipped: number; total: number; modelReady: boolean }> {
	const allowDownload = options.allowDownload ?? false;
	const modelReady = isLocalEmbeddingModelCached();
	if (!existsSync(databasePath)) {
		return { indexed: 0, skipped: 0, total: 0, modelReady };
	}
	if (!allowDownload && !modelReady) {
		return { indexed: 0, skipped: 0, total: 0, modelReady: false };
	}
	try {
		assertNodeWritesEnabled();
	} catch {
		return { indexed: 0, skipped: 0, total: 0, modelReady };
	}

	const limit = Math.max(1, Math.min(500, options.limit ?? 200));
	const nowIso = new Date().toISOString();
	let rows: Array<{ id: string; content: string }> = [];
	let existingVersions = new Map<string, string>();
	const dbRead = new DatabaseSync(databasePath, { readOnly: true, timeout: 5000 });
	try {
		rows = dbRead
			.prepare(`SELECT id, content FROM personal_memories WHERE expires_at IS NULL OR expires_at > ?
				UNION ALL
				SELECT id, key || char(10) || value || CASE WHEN body IS NOT NULL AND body <> '' THEN char(10) || body ELSE '' END AS content
				FROM memory_entries`)
			.all(nowIso) as Array<{ id: string; content: string }>;
		const vecRows = dbRead
			.prepare("SELECT memory_id AS id, version FROM memory_vectors WHERE model = ?")
			.all(INDEX_VERSION) as Array<{ id: string; version: string }>;
		existingVersions = new Map(vecRows.map((r) => [r.id, r.version]));
	} finally {
		dbRead.close();
	}

	let indexed = 0;
	let skipped = 0;
	for (const row of rows) {
		if (indexed >= limit) break;
		options.signal?.throwIfAborted();
		const version = createHash("sha256").update(row.content).digest("hex");
		if (existingVersions.get(row.id) === version) {
			skipped += 1;
			continue;
		}
		const didIndex = await indexMemoryVector(row.id, row.content, { allowDownload, signal: options.signal }).catch(() => false);
		if (didIndex) indexed += 1;
		else skipped += 1;
	}
	return { indexed, skipped, total: rows.length, modelReady: isLocalEmbeddingModelCached() };
}

/** Synchronous read of cached chunk vectors for fast in-memory cosine comparison (e.g. Sleep Consolidation). */
export function getCachedMemoryVectorMap(memoryIds?: string[]): Map<string, number[][]> {
	const result = new Map<string, number[][]>();
	if (!existsSync(databasePath)) return result;
	const db = new DatabaseSync(databasePath, { readOnly: true, timeout: 5000 });
	try {
		const rows = memoryIds && memoryIds.length > 0
			? (db
					.prepare(`SELECT memory_id AS id, vector FROM memory_vectors WHERE model = ? AND memory_id IN (${memoryIds.map(() => "?").join(",")})`)
					.all(INDEX_VERSION, ...memoryIds) as Array<{ id: string; vector: string }>)
			: (db
					.prepare("SELECT memory_id AS id, vector FROM memory_vectors WHERE model = ?")
					.all(INDEX_VERSION) as Array<{ id: string; vector: string }>);
		for (const row of rows) {
			const parsed = parseStoredChunkVectors(row.vector);
			if (parsed.length > 0) {
				result.set(row.id, parsed.map((c) => c.vector));
			}
		}
	} catch {
		// ignore if table absent in legacy DB
	} finally {
		db.close();
	}
	return result;
}

/** Report live vector index coverage for the Desktop Memory UI. */
export function getVectorIndexStats(): {
	indexedMemories: number;
	totalMemories: number;
	modelReady: boolean;
	modelName: string;
} {
	const modelReady = isLocalEmbeddingModelCached();
	if (!existsSync(databasePath)) {
		return { indexedMemories: 0, totalMemories: 0, modelReady, modelName: EMBEDDING_MODEL_NAME };
	}
	const db = new DatabaseSync(databasePath, { readOnly: true, timeout: 5000 });
	try {
		const nowIso = new Date().toISOString();
		const personalCount = Number(
			(db.prepare("SELECT COUNT(*) AS n FROM personal_memories WHERE expires_at IS NULL OR expires_at > ?").get(nowIso) as { n?: number } | undefined)?.n ?? 0,
		);
		const entryCount = Number(
			(db.prepare("SELECT COUNT(*) AS n FROM memory_entries").get() as { n?: number } | undefined)?.n ?? 0,
		);
		const indexedMemories = Number(
			(db.prepare(`SELECT COUNT(*) AS n FROM memory_vectors WHERE model = ? AND (
				memory_id IN (SELECT id FROM personal_memories WHERE expires_at IS NULL OR expires_at > ?)
				OR memory_id IN (SELECT id FROM memory_entries)
			)`).get(INDEX_VERSION, nowIso) as { n?: number } | undefined)?.n ?? 0,
		);
		return {
			indexedMemories,
			totalMemories: personalCount + entryCount,
			modelReady,
			modelName: EMBEDDING_MODEL_NAME,
		};
	} catch {
		return { indexedMemories: 0, totalMemories: 0, modelReady, modelName: EMBEDDING_MODEL_NAME };
	} finally {
		db.close();
	}
}

/**
 * Fast vector recall over cached `memory_vectors` (lazily encoding up to 4 unindexed rows)
 * for automatic per-turn Context Builder & Proactive AI 2.0 injection.
 */
export async function searchCachedVectors(
	cwd: string,
	query: string,
	options: {
		limit?: number;
		agentId?: string;
		minSimilarity?: number;
		allowDownload?: boolean;
		timeoutMs?: number;
		signal?: AbortSignal;
		crossWorkspace?: boolean;
	} = {},
): Promise<Array<ContextMemoryRecord & { similarity: number }>> {
	if (!query.trim() || !existsSync(databasePath)) return [];
	const allowDownload = options.allowDownload ?? false;
	if (!allowDownload && !isLocalEmbeddingModelCached()) return [];

	const limit = Math.max(1, Math.min(16, options.limit ?? 8));
	const minSimilarity = options.minSimilarity ?? MEMORY_RETRIEVAL_CONFIG.vectorMinSimilarity;
	const timeoutMs = options.timeoutMs ?? 1_500;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	const onParentAbort = () => controller.abort();
	options.signal?.addEventListener("abort", onParentAbort, { once: true });

	try {
		const queryVector = await embedText(`${QUERY_INSTRUCTION}${query}`, { allowDownload, signal: controller.signal });
		if (!queryVector) return [];

		const nowIso = new Date().toISOString();
		const db = new DatabaseSync(databasePath, { readOnly: true, timeout: 5000 });
		let visible: Array<MemoryRow & { source: "project_memory" | "personal_memory" }> = [];
		const cachedById = new Map<string, { version: string; chunks: ChunkVector[] }>();
		try {
			const crossWs = options.crossWorkspace !== false;
			const projectRows = (crossWs
				? db
					.prepare(`SELECT id, cwd AS entryCwd, entry_type || ': ' || key AS label,
						key || char(10) || value || CASE WHEN body IS NOT NULL AND body <> '' THEN char(10) || body ELSE '' END AS content,
						scope FROM memory_entries`)
					.all()
				: db
					.prepare(`SELECT id, cwd AS entryCwd, entry_type || ': ' || key AS label,
						key || char(10) || value || CASE WHEN body IS NOT NULL AND body <> '' THEN char(10) || body ELSE '' END AS content,
						scope FROM memory_entries WHERE (cwd = ? AND scope = 'project') OR scope = 'global'`)
					.all(cwd)) as Array<{ id: string; entryCwd?: string; label: string; content: string; scope: string }>;
			const personalRows = db
				.prepare(`SELECT id, category AS label, content, 'user' AS scope, confidence, importance
					FROM personal_memories WHERE expires_at IS NULL OR expires_at > ?`)
				.all(nowIso) as Array<{ id: string; label: string; content: string; scope: string; confidence: number; importance: number }>;

			for (const r of projectRows) {
				if (canReadMemory(db, r.id, options.agentId)) {
					const sameWs = !r.entryCwd || r.entryCwd === cwd || r.scope === "global";
					const wsTag = !sameWs && r.entryCwd ? ` [${r.entryCwd.replace(/\\/g, "/").split("/").filter(Boolean).at(-1) ?? ""}]` : "";
					visible.push({ ...r, label: `${r.label}${wsTag}`, source: "project_memory", sameWorkspace: sameWs } as typeof visible[number] & { sameWorkspace?: boolean });
				}
			}
			for (const r of personalRows) {
				if (canReadMemory(db, r.id, options.agentId)) visible.push({ ...r, source: "personal_memory" });
			}
			if (visible.length === 0) return [];

			const vecRows = db
				.prepare("SELECT memory_id AS id, version, vector FROM memory_vectors WHERE model = ?")
				.all(INDEX_VERSION) as Array<{ id: string; version: string; vector: string }>;
			for (const v of vecRows) {
				cachedById.set(v.id, { version: v.version, chunks: parseStoredChunkVectors(v.vector) });
			}
		} finally {
			db.close();
		}

		const scored: Array<ContextMemoryRecord & { similarity: number; _rankScore: number }> = [];
		const missing: Array<{ id: string; content: string }> = [];
		for (const record of visible) {
			const version = createHash("sha256").update(record.content).digest("hex");
			const cached = cachedById.get(record.id);
			if (!cached || cached.version !== version || cached.chunks.length === 0) {
				missing.push({ id: record.id, content: record.content });
				continue;
			}
			const bestSim = maxChunkSimilarity(queryVector, cached.chunks.map((c) => c.vector));
			if (bestSim >= minSimilarity) {
				const sameWs = (record as { sameWorkspace?: boolean }).sameWorkspace !== false;
				scored.push({
					id: record.id,
					source: record.source,
					scope: record.scope,
					label: record.label ?? record.scope,
					content: record.content.slice(0, 12_000),
					version,
					totalChars: record.content.length,
					...(record.confidence !== undefined ? { confidence: Number(record.confidence) } : {}),
					...(record.importance !== undefined ? { importance: Number(record.importance) } : {}),
					similarity: bestSim,
					_rankScore: bestSim + (sameWs ? 0.06 : 0),
				});
			}
		}

		// Background backfill any missing vectors without slowing down the active turn!
		if (missing.length > 0) {
			void Promise.all(
				missing.slice(0, MEMORY_RETRIEVAL_CONFIG.vectorBackfillBatch).map((item) => indexMemoryVector(item.id, item.content, { allowDownload: false }).catch(() => false)),
			);
		}

		scored.sort((a, b) => b._rankScore - a._rankScore);
		return scored.slice(0, limit).map(({ _rankScore: _ignored, ...rest }) => rest);
	} catch {
		return [];
	} finally {
		clearTimeout(timer);
		options.signal?.removeEventListener("abort", onParentAbort);
	}
}

export async function searchSemanticMemory(
	cwd: string,
	query: string,
	agentId?: string,
	signal?: AbortSignal,
	options: { crossWorkspace?: boolean } = {},
) {
	const crossWorkspace = options.crossWorkspace !== false;
	const db = new DatabaseSync(databasePath);
	db.exec("PRAGMA busy_timeout=5000");
	try {
		const nowIso = new Date().toISOString();
		const records = (crossWorkspace
			? db
				.prepare(`SELECT id,key||char(10)||value||CASE WHEN body IS NOT NULL AND body<>'' THEN char(10)||body ELSE '' END AS content,scope
				FROM memory_entries
				UNION ALL SELECT id,content,'user' AS scope FROM personal_memories WHERE expires_at IS NULL OR expires_at>?`)
				.all(nowIso)
			: db
				.prepare(`SELECT id,key||char(10)||value||CASE WHEN body IS NOT NULL AND body<>'' THEN char(10)||body ELSE '' END AS content,scope
				FROM memory_entries WHERE (cwd=? AND scope='project') OR scope='global'
				UNION ALL SELECT id,content,'user' AS scope FROM personal_memories WHERE expires_at IS NULL OR expires_at>?`)
				.all(cwd, nowIso)) as MemoryRow[];
		const visible = records.filter((record) => canReadMemory(db, record.id, agentId));
		if (!visible.length) return [];
		signal?.throwIfAborted();
		const queryVector = await embedRequired(query, signal);
		const matches = [];
		for (const record of visible) {
			signal?.throwIfAborted();
			if (!canReadMemory(db, record.id, agentId)) continue;
			const version = createHash("sha256").update(record.content).digest("hex");
			const cached = db
				.prepare("SELECT vector FROM memory_vectors WHERE memory_id=? AND version=? AND model=?")
				.get(record.id, version, INDEX_VERSION) as { vector: string } | undefined;
			const chunks: ChunkVector[] = cached ? parseStoredChunkVectors(cached.vector) : [];
			if (!cached || chunks.length === 0) {
				chunks.length = 0;
				for (const chunk of record.content.matchAll(/[\s\S]{1,384}/gu)) {
					signal?.throwIfAborted();
					chunks.push({ offset: chunk.index ?? 0, vector: await embedRequired(chunk[0], signal) });
				}
				db.prepare("INSERT OR REPLACE INTO memory_vectors(memory_id,version,model,vector) VALUES(?,?,?,?)")
					.run(record.id, version, INDEX_VERSION, JSON.stringify(chunks));
			}
			const best = chunks
				.map((chunk) => ({
					offset: chunk.offset,
					similarity: cosineSimilarity(queryVector, chunk.vector),
				}))
				.sort((left, right) => right.similarity - left.similarity)[0];
			if (!best) continue;
			matches.push({
				...record,
				totalChars: record.content.length,
				content: Array.from(record.content.slice(best.offset)).slice(0, 4000).join(""),
				version,
				...best,
			});
		}
		const semantic = matches
			.sort((left, right) => right.similarity - left.similarity)
			.filter((item) => item.similarity >= MEMORY_RETRIEVAL_CONFIG.vectorMinSimilarity && canReadMemory(db, item.id, agentId))
			.slice(0, MEMORY_RETRIEVAL_CONFIG.vectorTopK);
		const lexical = selectContextMemories(cwd, query, 16, agentId, { crossWorkspace }).map((record) => ({
			id: record.id,
			content: record.content,
			scope: record.scope,
			version: record.version,
			totalChars: record.totalChars,
			offset: 0,
			similarity: 0,
		}));
		const graph = queryMemoryGraph(query, 8, agentId);
		const graphRows = graph.linkedMemoryIds
			.map((memId) => visible.find((record) => record.id === memId))
			.filter((record): record is MemoryRow => Boolean(record))
			.map((record) => ({
				id: record.id,
				content: Array.from(record.content).slice(0, 4000).join(""),
				scope: record.scope,
				version: createHash("sha256").update(record.content).digest("hex"),
				totalChars: record.content.length,
				offset: 0,
				similarity: 0,
			}));
		const combined = new Map<string, { record: (typeof semantic)[number]; score: number }>();
		const rolloutRows = await searchRolloutSummaries(queryVector);
		for (const results of [semantic, lexical, graphRows, rolloutRows]) {
			for (const [index, record] of results.entries()) {
				const previous = combined.get(record.id);
				combined.set(record.id, { record: previous?.record ?? record, score: (previous?.score ?? 0) + 1 / (MEMORY_RETRIEVAL_CONFIG.rrfK + index + 1) });
			}
		}
		const finalResults = [...combined.values()]
			.sort((left, right) => right.score - left.score)
			.slice(0, MEMORY_RETRIEVAL_CONFIG.contextMemoryLimit)
			.map((item) => ({ ...item.record, retrievalScore: item.score }));
		const recalledUserIds = finalResults.filter((item) => item.scope === "user").map((item) => item.id);
		if (recalledUserIds.length > 0) touchRecalledMemories(recalledUserIds);
		return finalResults;
	} finally {
		db.close();
	}
}

/**
 * Semantic recall over consolidated rollout summaries (audit fix: rollout_summaries were a recall
 * blind spot — consumed only by the consolidation pass, unreachable from any retrieval path).
 * Chunk vectors are cached in memory_vectors under synthetic `rollout:<fileName>` ids, versioned by
 * content hash; at most `vectorBackfillBatch` uncached files are embedded per call so a cold first
 * query stays bounded and warms up gradually.
 */
export async function searchRolloutSummaries(
	queryVector: number[],
	options: { topK?: number; minSimilarity?: number } = {},
): Promise<Array<{ id: string; content: string; scope: string; version: string; totalChars: number; offset: number; similarity: number }>> {
	const dir = join(dataDir, "memories", "rollout_summaries");
	if (!isLocalEmbeddingModelCached() || !existsSync(dir)) return [];
	let files: string[];
	try {
		files = (await readdir(dir)).filter((name) => name.endsWith(".md"));
	} catch {
		return [];
	}
	const topK = options.topK ?? MEMORY_RETRIEVAL_CONFIG.vectorTopK;
	const minSimilarity = options.minSimilarity ?? MEMORY_RETRIEVAL_CONFIG.vectorMinSimilarity;
	const db = new DatabaseSync(databasePath);
	db.exec("PRAGMA busy_timeout=5000");
	try {
		let embedded = 0;
		const scored: Array<{ id: string; content: string; scope: string; version: string; totalChars: number; offset: number; similarity: number }> = [];
		for (const name of files) {
			const raw = await readFile(join(dir, name), "utf8").catch(() => "");
			if (!raw.trim()) continue;
			const version = createHash("sha256").update(raw).digest("hex");
			const memoryId = `rollout:${name}`;
			const cached = db
				.prepare("SELECT vector FROM memory_vectors WHERE memory_id=? AND version=? AND model=?")
				.get(memoryId, version, INDEX_VERSION) as { vector: string } | undefined;
			let chunks = cached ? parseStoredChunkVectors(cached.vector) : [];
			if (!cached || chunks.length === 0) {
				if (embedded >= MEMORY_RETRIEVAL_CONFIG.vectorBackfillBatch) continue;
				chunks = [];
				for (const chunk of raw.matchAll(/[\s\S]{1,384}/gu)) {
					const vector = await embedText(chunk[0]);
					if (!vector) {
						chunks = [];
						break;
					}
					chunks.push({ offset: chunk.index ?? 0, vector });
				}
				if (chunks.length === 0) continue;
				try {
					assertNodeWritesEnabled();
					db.prepare("INSERT OR REPLACE INTO memory_vectors(memory_id,version,model,vector) VALUES(?,?,?,?)")
						.run(memoryId, version, INDEX_VERSION, JSON.stringify(chunks));
				} catch {
					// Read-only daemon mode: keep in-process chunks for this query without persisting
				}
				embedded += 1;
			}
			const best = chunks
				.map((chunk) => ({ offset: chunk.offset, similarity: cosineSimilarity(queryVector, chunk.vector) }))
				.sort((left, right) => right.similarity - left.similarity)[0];
			if (!best || best.similarity < minSimilarity) continue;
			scored.push({
				id: memoryId,
				content: Array.from(raw.slice(best.offset)).slice(0, 4000).join(""),
				scope: "project",
				version,
				totalChars: raw.length,
				offset: best.offset,
				similarity: best.similarity,
			});
		}
		return scored.sort((left, right) => right.similarity - left.similarity).slice(0, topK);
	} finally {
		db.close();
	}
}
