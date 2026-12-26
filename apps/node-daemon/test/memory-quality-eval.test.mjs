import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, test } from "vitest";

// 环境隔离必须先于 dist 模块加载：paths.js 在模块加载时求值 AETHER_DIR / AETHER_DB_PATH。
process.env.AETHER_DIR = await mkdtemp(join(tmpdir(), "aether-mem-eval-"));
// 语义路共用真实模型缓存（只读），数据库则完全隔离在临时 AETHER_DIR 内。
process.env.AETHER_MODEL_CACHE = join(homedir(), ".aether", "models");

const { writeMemoryEntry } = await import("../dist/memory-ops.js");
const { getSemanticMemoryStatus, searchSemanticMemory } = await import("../dist/semantic-memory.js");
const { initializeNodeDatabase } = await import("../dist/database.js");

const CORPUS = [
	{ key: "deploy-pipeline", value: "项目部署流水线使用 yarn kernel:update 热更新内核，回滚用 kernel:rollback" },
	{ key: "migration-v25", value: "Schema v25 新增 memory_fts fts5 虚表与 superseded_by 墓碑列，旧库升级无损" },
	{ key: "fts-retrieval", value: "selectContextMemories 优先走 memory_fts MATCH 粗筛，再由 rankMemoryCandidates BM25 精排" },
	{ key: "vector-recall", value: "searchCachedVectors 每轮上下文注入用 bge-small-zh 向量召回，minSimilarity 统一 0.42" },
	{ key: "feedback-loop", value: "touchRecalledMemories 召回后 confidence 有界强化 +0.02 并 clamp 上限 1" },
	{ key: "consolidation-sleep", value: "runMemorySleepConsolidation 执行艾宾浩斯衰减与向量相似合并" },
	{ key: "github-token", value: "AetherOS 的 GitHub token 存于 ~/.aether/agent/app_auth.json，与本机 gh keyring 是两套独立体系" },
	{ key: "push-403", value: "向 hua123an/aetheros 推送 403 的根因是 fine-grained PAT 未勾选 Contents: Read and write" },
	{ key: "cost-baseline", value: "scripts/cost-baseline.py 的 sessions_dir 存在路径漂移缺陷，默认指向旧版数据目录的 sessions 而非真实目录" },
	{ key: "notes-convention", value: "工程发现笔记统一放 ~/.aether/workspace/notes/ 目录，文件名 YYYY-MM-DD-简短描述.md" },
];

const QUERIES = [
	{ query: "内核热更新应该用哪个命令，怎么回滚", expectRelevant: ["deploy-pipeline"], expectAbsent: ["github-token", "push-403"] },
	{ query: "向量召回的相似度阈值和 RRF 融合参数是多少", expectRelevant: ["vector-recall", "fts-retrieval"], expectAbsent: ["github-token", "push-403"] },
	{ query: "记忆巩固的墓碑机制是怎么回事", expectRelevant: ["consolidation-sleep", "migration-v25"], expectAbsent: ["github-token", "push-403"] },
	{ query: "召回之后可信度怎么强化，反馈回路怎么工作", expectRelevant: ["feedback-loop"], expectAbsent: ["github-token", "push-403"] },
	{ query: "GitHub 推送 403 权限问题怎么排查", expectRelevant: ["github-token", "push-403"], expectAbsent: ["deploy-pipeline", "vector-recall"] },
	{ query: "成本统计脚本的路径漂移问题", expectRelevant: ["cost-baseline", "notes-convention"], expectAbsent: ["github-token", "push-403"] },
];

const NOISE_QUERIES = ["完全无关的西红柿炒鸡蛋做法", "今天天气怎么样"];

let workspace = "";

function rankMetrics(query, expected, resultIds) {
	const expectedSet = new Set(expected);
	const hits = resultIds.filter((id) => expectedSet.has(id));
	const recall = hits.length / Math.max(1, expected.length);
	const firstRank = resultIds.findIndex((id) => expectedSet.has(id)) + 1;
	const mrr = firstRank > 0 ? 1 / firstRank : 0;
	return { recall, mrr, firstRank };
}

// searchSemanticMemory 返回的 id 是 memory_entries 主键 UUID，不是语料 key；建 key→id 映射
const keyToId = new Map();
function buildKeyMap() {
	if (keyToId.size > 0) return keyToId;
	const db = new DatabaseSync(join(process.env.AETHER_DIR, "aether.db"), { readOnly: true });
	for (const row of db.prepare("SELECT id, key FROM memory_entries WHERE cwd = ?").all(workspace)) {
		keyToId.set(row.key, row.id);
	}
	db.close();
	return keyToId;
}

beforeEach(async () => {
	if (!workspace) {
		await initializeNodeDatabase();
		workspace = process.env.AETHER_DIR;
		for (const item of CORPUS) {
			writeMemoryEntry({ cwd: workspace, type: "semantic", key: item.key, value: item.value });
		}
	}
});

test("Phase 4 召回质量评估：precision / recall / MRR / 错误注入率", async () => {
	const status = getSemanticMemoryStatus();
	let recallSum = 0;
	let mrrSum = 0;
	for (const { query, expectRelevant, expectAbsent } of QUERIES) {
		const keyMap = buildKeyMap();
		const results = (await searchSemanticMemory(workspace, query, undefined, undefined, { crossWorkspace: true })) ?? [];
		const resultIds = results.map((r) => String(keyMap.get(r.id) ?? r.id));
		const m = rankMetrics(query, expectRelevant.concat(expectAbsent).map((key) => keyMap.get(key) ?? key), resultIds);
		recallSum += m.recall;
		mrrSum += m.mrr;
		console.log(`[eval] ${query} → recall=${m.recall.toFixed(2)} mrr=${m.mrr.toFixed(2)} firstRank=${m.firstRank}`);
		// 无关记忆不得进入召回结果
		const leaked = resultIds.filter((id) => expectAbsent.includes(id));
		assert.deepEqual(leaked, [], `查询「${query}」泄漏了无关记忆`);
	}
	// 错误注入率：噪声查询不得召回任何语料记忆
	let injected = 0;
	for (const noise of NOISE_QUERIES) {
		const results = (await searchSemanticMemory(workspace, noise, undefined, undefined, { crossWorkspace: true })) ?? [];
		injected += results.filter((r) => CORPUS.some((c) => c.key === r.id)).length;
	}
	console.log(`[eval] 平均 recall=${(recallSum / QUERIES.length).toFixed(2)} 平均 MRR=${(mrrSum / QUERIES.length).toFixed(2)} 错误注入=${injected}`);
	assert.ok(recallSum / QUERIES.length >= 0.75, `平均 recall ${(recallSum / QUERIES.length).toFixed(2)} 低于 0.75`);
	assert.ok(mrrSum / QUERIES.length >= 0.5, `平均 MRR ${(mrrSum / QUERIES.length).toFixed(2)} 低于 0.5`);
	assert.equal(injected, 0, `无关查询召回语料记忆 ${injected} 次`);
});
