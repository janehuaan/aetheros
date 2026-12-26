import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";

describe("Native Mem Engine (Mem0 Reconciliation + Bi-Temporal Graph + Sleep Consolidation)", () => {
	it("filters noise/secrets, parses structured decisions, and runs full ADD/UPDATE/DELETE + Graph + Sleep lifecycle", async () => {
		const isolated = await mkdtemp(join(tmpdir(), "aether-mem-engine-test-"));
		process.env.AETHER_DIR = isolated;
		try {
			const { initializeNodeDatabase } = await import("../dist/database.js");
			const mem = await import("../dist/mem-engine.js");
			const memoryOps = await import("../dist/memory-ops.js");
			const contextBuilder = await import("../dist/context-builder.js");
			const paths = await import("../dist/paths.js");

			await initializeNodeDatabase();

			// 1. Noise & secret gating
			expect(mem.shouldExtractFromTurn("好的", "收到")).toBe(false);
			expect(mem.shouldExtractFromTurn("OPENAI_API_KEY=sk-proj-1234567890abcdefghijklmnop", "saved")).toBe(false);
			expect(mem.shouldExtractFromTurn("我最近主力浏览器从 Chrome 换成 Arc 了，以后链接都按 Arc 习惯处理", "明白，已记录")).toBe(true);

			// 2. Deterministic explicit-cue fallback
			const fallback = mem.extractExplicitMemoriesFallback("记住：以后技术分析先给一句话结论，再给代码修改方案");
			expect(fallback.operations).toHaveLength(1);
			expect(fallback.operations[0].action).toBe("ADD");
			expect(fallback.operations[0].category).toBe("preference");

			// 3. Parse fenced JSON decision + normalize self entity + strip secrets
			const parsedAdd = mem.parseMemEngineDecision([
				"```json",
				JSON.stringify({
					operations: [
						{
							action: "ADD",
							category: "preference",
							content: "用户主力浏览器是 Chrome，偏好简洁中文回答",
							importance: 0.9,
							confidence: 0.95,
							tags: ["browser", "style"],
							relatedEntities: ["Chrome"],
							reason: "明确表达工具与回复偏好",
						},
						{
							action: "ADD",
							category: "project",
							content: "用户正在研发 AetherOS 桌面 AI 伴侣，底层只使用官方 Pi SDK 1.6.1",
							importance: 0.95,
							confidence: 0.95,
							tags: ["aetheros", "pi-sdk"],
							relatedEntities: ["AetherOS", "Pi SDK"],
						},
						{
							action: "ADD",
							category: "temporary",
							content: "泄露测试 sk-proj-abcdefghijklmnopqrstuvwxyz123456",
							importance: 0.5,
							confidence: 0.9,
						},
					],
					relations: [
						{ source: "我", sourceType: "person", relation: "主力浏览器", target: "Chrome", targetType: "tool", supersedeRelation: true, confidence: 0.95 },
						{ source: "AetherOS", sourceType: "project", relation: "使用SDK", target: "Pi SDK 1.6.1", targetType: "tool", supersedeRelation: true, confidence: 0.95 },
						{ source: "用户", sourceType: "person", relation: "开发", target: "AetherOS", targetType: "project", confidence: 0.95 },
					],
				}),
				"```",
			].join("\n"));

			expect(parsedAdd).not.toBeNull();
			expect(parsedAdd.operations).toHaveLength(2); // Secret operation stripped!
			expect(parsedAdd.relations).toHaveLength(3);
			expect(parsedAdd.relations[0].source).toBe("用户"); // "我" normalized to "用户"

			const addReport = mem.applyMemEngineDecision(parsedAdd, { sessionId: "sess-1", evidence: ["user: chrome + aetheros"] });
			expect(addReport.added).toBe(2);
			expect(addReport.edgesUpserted).toBe(3);

			const browserMemId = addReport.memoryIds[0];
			const projectMemId = addReport.memoryIds[1];

			// Idempotent ADD deduplication guard
			const dupAddReport = mem.applyMemEngineDecision(
				{ operations: [parsedAdd.operations[0]], relations: [] },
				{ sessionId: "sess-1" },
			);
			expect(dupAddReport.added).toBe(0);

			// 4. Conflict resolution: UPDATE preference + supersede bi-temporal graph edge (Chrome -> Arc)
			const updateDecision = mem.parseMemEngineDecision(JSON.stringify({
				operations: [
					{
						action: "UPDATE",
						targetId: browserMemId,
						category: "preference",
						content: "用户已将主力浏览器从 Chrome 切换为 Arc，偏好简洁中文回答",
						importance: 0.95,
						confidence: 0.98,
						tags: ["arc"],
						relatedEntities: ["Arc"],
						reason: "用户更换主力浏览器",
					},
				],
				relations: [
					{ source: "用户", sourceType: "person", relation: "主力浏览器", target: "Arc", targetType: "tool", supersedeRelation: true, confidence: 0.98 },
				],
			}));
			const updateReport = mem.applyMemEngineDecision(updateDecision, { sessionId: "sess-2" });
			expect(updateReport.updated).toBe(1);
			expect(updateReport.edgesSuperseded).toBe(1);
			expect(updateReport.edgesUpserted).toBe(1);

			// Verify governance revision history preserved the old Chrome value for rollback!
			const revisions = memoryOps.memoryRevisionHistory(browserMemId, isolated);
			expect(revisions.length).toBe(1);
			expect(revisions[0].value).toContain("Chrome");

			// Verify bi-temporal graph: Arc is active, Chrome is superseded (valid_to != null)
			const snapAfterUpdate = mem.getMemoryGraphSnapshot();
			expect(snapAfterUpdate.stats.activeEdgeCount).toBe(3);
			expect(snapAfterUpdate.stats.supersededEdgeCount).toBe(1);
			const activeBrowserEdge = snapAfterUpdate.edges.find((e) => e.relation === "主力浏览器" && !e.validTo);
			expect(activeBrowserEdge?.targetName).toBe("Arc");

			// 5. 1-hop Graph Expansion + Context Injection + Access Reinforcement
			const graphHit = mem.queryMemoryGraph("帮我检查 AetherOS 的架构", 8);
			expect(graphHit.edges.some((e) => e.targetName === "Pi SDK 1.6.1")).toBe(true);
			expect(graphHit.linkedMemoryIds).toContain(projectMemId);

			// Context Builder injects <untrusted_memory> graph relations AND recalls linked memory
			const builtContext = await contextBuilder.buildRuntimeContextAsync(isolated, "AetherOS 底层依赖是什么");
			expect(builtContext).toContain("AetherOS —[使用SDK]→ Pi SDK 1.6.1");

			// Verify Ebbinghaus access_count reinforcement happened on recall!
			const dbCheck = new DatabaseSync(paths.databasePath, { readOnly: true });
			const touched = dbCheck.prepare("SELECT access_count AS accessCount, last_accessed_at AS lastAccessedAt FROM personal_memories WHERE id = ?").get(projectMemId);
			dbCheck.close();
			expect(touched.accessCount).toBeGreaterThanOrEqual(1);
			expect(touched.lastAccessedAt).toBeTruthy();

			// 6. Cross-modal Proactive Habit Bridge
			const habitReport = mem.recordProactiveHabitMemory({
				content: "用户在 GitHub 上重点跟踪 Pi SDK 发布动态与 PR 变更",
				appName: "Google Chrome",
				host: "github.com",
				tags: ["release"],
			});
			expect(habitReport.added).toBe(1);
			expect(habitReport.edgesUpserted).toBe(2);

			// 7. Sleep Consolidation: duplicate merging + >14d temporary decay + pruning
			const oldDate = new Date(Date.now() - 20 * 24 * 60 * 60 * 1000).toISOString();
			const seedDb = new DatabaseSync(paths.databasePath);
			seedDb.prepare(`INSERT INTO personal_memories(id, category, content, source, confidence, importance, access_count, created_at, updated_at, tags, related_entities)
				VALUES(?, 'temporary', ?, 'auto_mem', 0.7, 0.5, 0, ?, ?, '[]', '[]')`).run(
				"temp-stale-1",
				"明天下午临时看一眼测试日志",
				oldDate,
				oldDate,
			);
			// Insert two near-duplicate experience memories for sleep merge
			const nowIso = new Date().toISOString();
			seedDb.prepare(`INSERT INTO personal_memories(id, category, content, source, confidence, importance, access_count, created_at, updated_at, tags, related_entities)
				VALUES(?, 'experience', ?, 'auto_mem', 0.85, 0.8, 1, ?, ?, '["react"]', '[]')`).run(
				"dup-exp-1",
				"在 React 组件中所有 Hook 必须放在早退 return 语句之前避免 Error 300",
				nowIso,
				nowIso,
			);
			seedDb.prepare(`INSERT INTO personal_memories(id, category, content, source, confidence, importance, access_count, created_at, updated_at, tags, related_entities)
				VALUES(?, 'experience', ?, 'auto_mem', 0.8, 0.72, 0, ?, ?, '["hooks"]', '[]')`).run(
				"dup-exp-2",
				"在 React 组件中所有 Hook 必须放在早退 return 语句之前，避免触发 Error 300 崩溃",
				nowIso,
				nowIso,
			);
			seedDb.close();

			const sleepReport = mem.runMemorySleepConsolidation();
			expect(sleepReport.ok).toBe(true);
			expect(sleepReport.decayed).toBeGreaterThanOrEqual(1);
			expect(sleepReport.merged).toBeGreaterThanOrEqual(1);

			// Verify evolution log recorded add, update, graph, decay, merge
			const finalSnap = mem.getMemoryGraphSnapshot({ limitLog: 50 });
			const actions = new Set(finalSnap.evolutionLog.map((e) => e.action));
			expect(actions.has("add")).toBe(true);
			expect(actions.has("update")).toBe(true);
			expect(actions.has("graph")).toBe(true);
			expect(actions.has("decay")).toBe(true);
			expect(actions.has("merge")).toBe(true);
			expect(finalSnap.stats.lastSleepConsolidationAt).toBeTruthy();

			// 8. Retract edge from UI
			const edgeToRetract = finalSnap.edges.find((e) => !e.validTo);
			assert.ok(edgeToRetract);
			expect(mem.retractMemoryEdge(edgeToRetract.id).success).toBe(true);

			// 9. DELETE operation soft-expires memory and retracts linked edges
			const delReport = mem.applyMemEngineDecision(
				{ operations: [{ action: "DELETE", targetId: browserMemId, category: "preference", content: "", importance: 0.5, confidence: 0.9, tags: [], relatedEntities: [], reason: "用户取消记录" }], relations: [] },
				{ sessionId: "sess-3" },
			);
			expect(delReport.deleted).toBe(1);

			// 10. Vector-powered semantic duplicate merge (0% lexical overlap, cosine >= 0.84)
			const semMod = await import("../dist/semantic-memory.js");
			const vecDb = new DatabaseSync(paths.databasePath);
			const tNow = new Date().toISOString();
			vecDb.prepare(`INSERT INTO personal_memories(id, category, content, source, confidence, importance, access_count, created_at, updated_at, tags, related_entities)
				VALUES(?, 'preference', ?, 'auto_mem', 0.9, 0.88, 1, ?, ?, '["ui"]', '[]')`).run(
				"sem-dup-a",
				"喜欢暗黑主题界面",
				tNow,
				tNow,
			);
			vecDb.prepare(`INSERT INTO personal_memories(id, category, content, source, confidence, importance, access_count, created_at, updated_at, tags, related_entities)
				VALUES(?, 'preference', ?, 'auto_mem', 0.85, 0.8, 0, ?, ?, '["theme"]', '[]')`).run(
				"sem-dup-b",
				"偏好深色夜间外观",
				tNow,
				tNow,
			);
			const vecA = JSON.stringify([{ offset: 0, vector: [0.9, 0.435, 0.01] }]);
			const vecB = JSON.stringify([{ offset: 0, vector: [0.89, 0.455, 0.01] }]);
			vecDb.prepare("INSERT OR REPLACE INTO memory_vectors(memory_id, version, model, vector) VALUES(?, 'v1', ?, ?)").run("sem-dup-a", semMod.INDEX_VERSION, vecA);
			vecDb.prepare("INSERT OR REPLACE INTO memory_vectors(memory_id, version, model, vector) VALUES(?, 'v1', ?, ?)").run("sem-dup-b", semMod.INDEX_VERSION, vecB);
			vecDb.close();

			const vecSleep = mem.runMemorySleepConsolidation();
			expect(vecSleep.merged).toBeGreaterThanOrEqual(1);

			// 11. Strict Skill Synthesis Quality Gate & Safe Junk Skill Pruning
			const { mkdir, writeFile } = await import("node:fs/promises");
			const skillsDir = join(isolated, "memories", "skills");
			await mkdir(join(skillsDir, "8"), { recursive: true });
			await writeFile(join(skillsDir, "8", "SKILL.md"), "---\nname: 8\nsynthesized: true\ncreated_at: 2026-10-20\n---\n# 8\n随便两行\n没有步骤\n", "utf8");
			await mkdir(join(skillsDir, "0-gemini-3-5-flash-lite-核心工程开发与调试推进"), { recursive: true });
			await writeFile(join(skillsDir, "0-gemini-3-5-flash-lite-核心工程开发与调试推进", "SKILL.md"), "---\nname: 0-gemini\nsynthesized: true\ncreated_at: 2026-10-20\n---\n# 核心工程开发与调试推进\n- 梳理项目结构\n- 完成讨论\n", "utf8");
			await mkdir(join(skillsDir, "custom-handcrafted-skill"), { recursive: true });
			await writeFile(join(skillsDir, "custom-handcrafted-skill", "SKILL.md"), "---\nname: custom-handcrafted-skill\ndescription: User skill\n---\n# Custom\nKeep me always!\n", "utf8");
			await mkdir(join(skillsDir, "fix-electron-codesign-packaging"), { recursive: true });
			await writeFile(
				join(skillsDir, "fix-electron-codesign-packaging", "SKILL.md"),
				[
					"---",
					"name: fix-electron-codesign-packaging",
					"description: 修复 Electron macOS 打包签名与 LaunchServices 缓存",
					"synthesized: true",
					"created_at: 2026-11-26",
					"---",
					"# 修复 Electron macOS 打包签名流程",
					"1. 执行 `yarn typecheck` 与 `yarn --cwd apps/node-daemon build` 校验编译无 TS2352 错误。",
					"2. 运行 `bash scripts/package-electron-app.sh` 并检查 `codesign` 使用 Apple Development 证书签名。",
					"3. 使用 `ditto` 覆盖 `/Applications/AetherOS.app` 并执行 `lsregister -f` 刷新图标与权限缓存。",
				].join("\n"),
				"utf8",
			);

			expect(memoryOps.evaluateSynthesizedSkillQuality({ slug: "8", title: "8", body: "随便两行" }).ok).toBe(false);
			const pruneRes = await memoryOps.pruneLowQualitySynthesizedSkills();
			expect(pruneRes.removed).toBe(2);
			expect(pruneRes.kept).toBe(1);
			const hub = await memoryOps.getMemoryHub(isolated);
			const skillNames = hub.skills.map((s) => s.name);
			expect(skillNames).toContain("custom-handcrafted-skill");
			expect(skillNames).toContain("fix-electron-codesign-packaging");
			expect(skillNames).not.toContain("8");
			expect(skillNames).not.toContain("0-gemini-3-5-flash-lite-核心工程开发与调试推进");
		} finally {
			delete process.env.AETHER_DIR;
			await rm(isolated, { recursive: true, force: true });
		}
	});
});
