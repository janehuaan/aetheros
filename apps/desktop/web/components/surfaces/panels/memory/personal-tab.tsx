import { useCallback, useEffect, useState } from "react";
import { BrainCircuit, Plus, Trash2, RefreshCw, X, Sparkles } from "../../../icons.tsx";
import type { MemoryGraphSnapshot, PersonalMemoryRecord } from "../../../../lib/app-types.ts";
import { desktopApi } from "../../../../api.ts";
import { clampPage } from "../../../../lib/frontend-fixes.ts";

const EVOLUTION_ACTION_LABELS: Record<string, { label: string; color: string }> = {
	add: { label: "新增", color: "var(--accent)" },
	update: { label: "冲突更新", color: "var(--warn)" },
	delete: { label: "作废", color: "#ef4444" },
	merge: { label: "合并去重", color: "var(--accent-2)" },
	graph: { label: "知识图谱", color: "#8b5cf6" },
	decay: { label: "衰减清理", color: "var(--text-muted)" },
};

function formatShortTime(iso: string | null | undefined): string {
	if (!iso) return "尚未运行";
	const parsed = Date.parse(iso);
	if (!Number.isFinite(parsed)) return iso;
	return new Date(parsed).toLocaleString("zh-CN", {
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
	});
}

function sourceBadgeForMemory(source: string): { label: string; tone: string } {
	if (source === "auto_mem") return { label: "✨ 自动记忆", tone: "#0f766e" };
	if (source === "proactive_habit" || source.startsWith("proactive:")) return { label: "⚡ 主动洞察", tone: "#7c3aed" };
	return { label: "✍️ 手动", tone: "var(--text-secondary)" };
}

const CATEGORIES = [
	{ id: "all", label: "全部" },
	{ id: "profile", label: "画像", color: "var(--accent-2)" },
	{ id: "preference", label: "偏好", color: "var(--accent)" },
	{ id: "project", label: "项目", color: "var(--accent-2)" },
	{ id: "decision", label: "决策", color: "var(--accent)" },
	{ id: "experience", label: "经验", color: "var(--warn)" },
	{ id: "feedback", label: "反馈", color: "var(--text-secondary)" },
	{ id: "temporary", label: "临时", color: "var(--text-muted)" },
];

export function PersonalTab({
	memories,
	total,
	page,
	category,
	onQueryChange,
	loading,
	onRefresh,
	projectMemoryCount = 0,
	onShowProjectKnowledge,
}: {
	memories: PersonalMemoryRecord[];
	total: number;
	page: number;
	category: string;
	onQueryChange: (category: string, page: number) => void;
	loading: boolean;
	onRefresh: () => void;
	projectMemoryCount?: number;
	onShowProjectKnowledge?: () => void;
}) {
	const categoryFilter = category;
	const [showNewMemory, setShowNewMemory] = useState(false);
	const [newCategory, setNewCategory] = useState<any>("preference");
	const [newContent, setNewContent] = useState("");
	const [newImportance, setNewImportance] = useState(0.8);
	const [newTags, setNewTags] = useState("");
	const [submitting, setSubmitting] = useState(false);
	const [graphData, setGraphData] = useState<MemoryGraphSnapshot | null>(null);
	const [memPanel, setMemPanel] = useState<"none" | "graph" | "evolution">("none");
	const [sleeping, setSleeping] = useState(false);
	const [sleepNotice, setSleepNotice] = useState<string | null>(null);

	const loadGraphData = useCallback(async () => {
		try {
			const snap = await desktopApi.getMemoryGraph({ limitEntities: 60, limitEdges: 60, limitLog: 25 });
			setGraphData(snap);
		} catch {
			// ignore when daemon is starting up
		}
	}, []);

	useEffect(() => {
		void loadGraphData();
	}, [loadGraphData, total, memories.length]);

	const visibleMemories = memories;
	const pageCount = Math.max(1, Math.ceil(total / 12));
	const safePage = clampPage(page, total);
	useEffect(() => {
		if (page !== safePage) onQueryChange(category, safePage);
	}, [page, safePage, category, onQueryChange]);

	const handleRunSleepConsolidation = async () => {
		setSleeping(true);
		setSleepNotice(null);
		try {
			const res = await desktopApi.runMemorySleepConsolidation();
			const extras: string[] = [];
			if ((res.vectorsIndexed ?? 0) > 0) extras.push(`新增向量 ${res.vectorsIndexed}`);
			if ((res.skillsPruned ?? 0) > 0) extras.push(`清理低质技能 ${res.skillsPruned}`);
			setSleepNotice(
				`睡眠整理完成：合并 ${res.merged} · 衰减 ${res.decayed} · 清理过期 ${res.pruned} · 图谱净化 ${res.graphCleaned}${extras.length ? ` · ${extras.join(" · ")}` : ""}`,
			);
			onRefresh();
			await loadGraphData();
		} catch (caught) {
			setSleepNotice(`睡眠整理失败：${caught instanceof Error ? caught.message : String(caught)}`);
		} finally {
			setSleeping(false);
		}
	};

	const handleRetractEdge = async (edgeId: string) => {
		try {
			await desktopApi.deleteMemoryEdge(edgeId);
			await loadGraphData();
		} catch {
			// ignore
		}
	};

	const handleCreateMemory = async () => {
		if (!newContent.trim()) return;
		setSubmitting(true);
		try {
			const tagList = newTags
				.split(/[,，\s]+/)
				.map((s) => s.trim())
				.filter(Boolean);

			const newRecord: PersonalMemoryRecord = {
				id: `mem-${Date.now()}`,
				category: newCategory,
				content: newContent.trim(),
				source: "user",
				confidence: 1.0,
				importance: newImportance,
				accessCount: 1,
				createdAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
				tags: tagList,
				relatedEntities: [],
			};

			await desktopApi.upsertPersonalMemory(newRecord);
			setNewContent("");
			setNewTags("");
			setShowNewMemory(false);
			onRefresh();
		} catch {
			// ignore
		} finally {
			setSubmitting(false);
		}
	};

	const handleDeleteMemory = async (id: string) => {
		try {
			await desktopApi.deletePersonalMemory(id);
			onRefresh();
		} catch {
			// ignore
		}
	};

	return (
		<div style={{ display: "flex", flexDirection: "column", gap: 18, maxWidth: 960, margin: "0 auto" }}>
			{/* Header */}
			<div
				className="glass-card"
				style={{
					padding: "16px 22px",
					display: "flex",
					alignItems: "center",
					justifyContent: "space-between",
					gap: 16,
				}}
			>
				<div>
					<div style={{ display: "flex", alignItems: "center", gap: 8 }}>
						<BrainCircuit size={16} style={{ color: "var(--accent)" }} />
						<h3 style={{ margin: 0, fontSize: 14.5, fontWeight: 600 }}>自主记忆引擎（Mem0 冲突消解 + 知识图谱）</h3>
					</div>
					<p style={{ margin: "3px 0 0", fontSize: 12.5, color: "var(--text-muted)" }}>
						每轮对话后台自动抽取事实与实体关系、冲突自动覆盖留痕（可回滚），空闲期自动合并去重与遗忘衰减。
					</p>
				</div>
				<div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
					<button
						type="button"
						className="button secondary"
						onClick={() => void handleRunSleepConsolidation()}
						disabled={sleeping || loading}
						title="立即执行睡眠整理：去重合并、临时记忆衰减、清理失效图谱"
						style={{ display: "inline-flex", alignItems: "center", gap: 5 }}
					>
						<Sparkles size={13} className={sleeping ? "spin" : undefined} />
						<span>{sleeping ? "整理中…" : "睡眠整理"}</span>
					</button>
					<button
						type="button"
						className="button secondary"
						onClick={() => {
							onRefresh();
							void loadGraphData();
						}}
						disabled={loading}
						title="刷新"
					>
						<RefreshCw size={13} className={loading ? "spin" : undefined} />
					</button>
					<button
						type="button"
						className="button primary"
						onClick={() => setShowNewMemory((prev) => !prev)}
						style={{ display: "inline-flex", alignItems: "center", gap: 5 }}
					>
						<Plus size={14} />
						<span>添加记忆</span>
					</button>
				</div>
			</div>

			{/* Mem Engine Telemetry Strip & Graph/Evolution Switcher */}
			<div
				className="glass-card"
				style={{
					padding: "10px 16px",
					display: "flex",
					alignItems: "center",
					justifyContent: "space-between",
					flexWrap: "wrap",
					gap: 10,
					fontSize: 12,
				}}
			>
				<div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap", color: "var(--text-secondary)" }}>
					<span
						title={
							graphData?.stats.vectorModelReady
								? `本地中文向量模型 ${graphData.stats.vectorModelName ?? "bge-small-zh-v1.5"} 已就绪并参与每轮语义召回与冲突去重`
								: "等待本地向量模型就绪"
						}
						style={{
							display: "inline-flex",
							alignItems: "center",
							gap: 4,
							padding: "2px 8px",
							borderRadius: 999,
							background: graphData?.stats.vectorModelReady ? "rgba(16, 185, 129, 0.12)" : "var(--bg-muted)",
							color: graphData?.stats.vectorModelReady ? "#059669" : "var(--text-muted)",
							fontWeight: 600,
						}}
					>
						🧮 向量 {graphData?.stats.vectorIndexedCount ?? 0}/{graphData?.stats.vectorTotalCount ?? 0}
						<span style={{ opacity: 0.78, fontWeight: 500 }}>({graphData?.stats.vectorModelName ?? "bge-small-zh-v1.5"})</span>
					</span>
					<span>自动沉淀 <strong style={{ color: "var(--text)" }}>{graphData?.stats.autoExtractedMemories ?? 0}</strong></span>
					<span>·</span>
					<span>图谱实体 <strong style={{ color: "var(--text)" }}>{graphData?.stats.entityCount ?? 0}</strong></span>
					<span>·</span>
					<span>活跃关系 <strong style={{ color: "var(--text)" }}>{graphData?.stats.activeEdgeCount ?? 0}</strong></span>
					<span>·</span>
					<span>上次睡眠整理: <strong style={{ color: "var(--text)" }}>{formatShortTime(graphData?.stats.lastSleepConsolidationAt)}</strong></span>
				</div>
				<div style={{ display: "flex", gap: 6 }}>
					<button
						type="button"
						className={`context-tab ${memPanel === "graph" ? "active" : ""}`}
						style={{ fontSize: 11.5, padding: "4px 10px" }}
						onClick={() => setMemPanel((cur) => (cur === "graph" ? "none" : "graph"))}
					>
						🕸️ 知识图谱 ({graphData?.stats.activeEdgeCount ?? 0})
					</button>
					<button
						type="button"
						className={`context-tab ${memPanel === "evolution" ? "active" : ""}`}
						style={{ fontSize: 11.5, padding: "4px 10px" }}
						onClick={() => setMemPanel((cur) => (cur === "evolution" ? "none" : "evolution"))}
					>
						🧬 进化动态 ({graphData?.stats.evolutionCount ?? 0})
					</button>
				</div>
			</div>

			{sleepNotice && (
				<div
					className="glass-card"
					style={{
						padding: "10px 14px",
						fontSize: 12,
						borderColor: "var(--accent)",
						display: "flex",
						alignItems: "center",
						justifyContent: "space-between",
					}}
				>
					<span>{sleepNotice}</span>
					<button type="button" className="icon-button quiet" onClick={() => setSleepNotice(null)}>
						<X size={13} />
					</button>
				</div>
			)}

			{memPanel === "graph" && (
				<div className="glass-card" style={{ padding: "14px 18px", display: "flex", flexDirection: "column", gap: 10 }}>
					<div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
						<strong style={{ fontSize: 13 }}>双时态实体关系图谱（自动参与对话 1 跳扩展召回与主动洞察）</strong>
						<span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
							活跃 {graphData?.stats.activeEdgeCount ?? 0} · 历史替换 {graphData?.stats.supersededEdgeCount ?? 0}
						</span>
					</div>
					{!graphData || graphData.edges.length === 0 ? (
						<div style={{ fontSize: 12.5, color: "var(--text-muted)", padding: "8px 0" }}>
							暂无图谱关系。正常对话或点击悬浮气泡「存记忆」后，引擎会自动提炼实体与关系三元组。
						</div>
					) : (
						<div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
							{graphData.edges.map((edge) => {
								const retracted = Boolean(edge.validTo);
								return (
									<div
										key={edge.id}
										style={{
											display: "inline-flex",
											alignItems: "center",
											gap: 6,
											padding: "5px 10px",
											borderRadius: 999,
											border: "1px solid var(--border)",
											background: retracted ? "var(--bg-muted)" : "rgba(139, 92, 246, 0.08)",
											opacity: retracted ? 0.55 : 1,
											textDecoration: retracted ? "line-through" : "none",
											fontSize: 12,
										}}
									>
										<strong>{edge.sourceName}</strong>
										<span style={{ color: "#8b5cf6", fontSize: 11 }}>—[{edge.relation}]→</span>
										<strong>{edge.targetName}</strong>
										<button
											type="button"
											className="icon-button quiet"
											title={retracted ? "永久删除此历史关系" : "撤回此关系（标记为已过期）"}
											onClick={() => void handleRetractEdge(edge.id)}
											style={{ padding: 2 }}
										>
											<X size={11} />
										</button>
									</div>
								);
							})}
						</div>
					)}
				</div>
			)}

			{memPanel === "evolution" && (
				<div className="glass-card" style={{ padding: "14px 18px", display: "flex", flexDirection: "column", gap: 8 }}>
					<strong style={{ fontSize: 13 }}>最近记忆自动进化日志</strong>
					{!graphData || graphData.evolutionLog.length === 0 ? (
						<div style={{ fontSize: 12.5, color: "var(--text-muted)", padding: "8px 0" }}>
							暂无自动进化记录。对话结束后引擎会自动记录每次新增、冲突更新、合并与衰减操作。
						</div>
					) : (
						<div style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 240, overflowY: "auto" }}>
							{graphData.evolutionLog.map((entry) => {
								const badge = EVOLUTION_ACTION_LABELS[entry.action] ?? { label: entry.action, color: "var(--text-secondary)" };
								return (
									<div
										key={entry.id}
										style={{
											display: "flex",
											alignItems: "baseline",
											justifyContent: "space-between",
											gap: 10,
											fontSize: 12,
											padding: "5px 8px",
											borderRadius: 7,
											background: "var(--bg-muted)",
										}}
									>
										<div style={{ display: "flex", alignItems: "baseline", gap: 7, minWidth: 0 }}>
											<span style={{ fontSize: 10.5, fontWeight: 650, color: badge.color, flexShrink: 0 }}>
												[{badge.label}]
											</span>
											<span style={{ color: "var(--text)", wordBreak: "break-word" }}>{entry.summary}</span>
										</div>
										<span style={{ fontSize: 11, color: "var(--text-muted)", flexShrink: 0 }}>
											{formatShortTime(entry.createdAt)}
										</span>
									</div>
								);
							})}
						</div>
					)}
				</div>
			)}

			{/* Category Filter Tabs */}
			<div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
				{CATEGORIES.map((cat) => {
					const count =
						cat.id === "all"
							? memories.length
								: "—";
					return (
						<button
							key={cat.id}
							type="button"
							className={`context-tab ${categoryFilter === cat.id ? "active" : ""}`}
								onClick={() => onQueryChange(cat.id, 0)}
							style={{ fontSize: 12, padding: "5px 10px" }}
						>
							<span>{cat.label}</span>
							<span style={{ opacity: 0.7, marginLeft: 4 }}>({count})</span>
						</button>
					);
				})}
			</div>

			{/* New Memory Drawer/Card */}
			{showNewMemory && (
				<div
					className="glass-card"
					style={{
						padding: "18px 22px",
						borderRadius: 12,
						border: "1px solid var(--accent)",
						display: "flex",
						flexDirection: "column",
						gap: 12,
					}}
				>
					<div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
						<h4 style={{ margin: 0, fontSize: 14, fontWeight: 650 }}>添加结构化记忆准则</h4>
						<button
							type="button"
							className="icon-button quiet"
							onClick={() => setShowNewMemory(false)}
						>
							<X size={14} />
						</button>
					</div>

					<div style={{ display: "flex", gap: 14 }}>
						<div style={{ flex: 1 }}>
							<label style={{ display: "block", fontSize: 12, color: "var(--text-secondary)", marginBottom: 4 }}>
								记忆分类
							</label>
							<select
								value={newCategory}
								onChange={(e) => setNewCategory(e.target.value)}
								style={{
									width: "100%",
									padding: "8px 10px",
									borderRadius: 6,
									border: "1px solid var(--border)",
									background: "var(--bg-muted)",
									color: "var(--text)",
									fontSize: 13,
								}}
							>
								{CATEGORIES.filter((c) => c.id !== "all").map((c) => (
									<option key={c.id} value={c.id}>
										{c.label}
									</option>
								))}
							</select>
						</div>
						<div style={{ flex: 1 }}>
							<label style={{ display: "block", fontSize: 12, color: "var(--text-secondary)", marginBottom: 4 }}>
								重要度 ({Math.round(newImportance * 100)}%)
							</label>
							<input
								type="range"
								min="0.1"
								max="1.0"
								step="0.05"
								value={newImportance}
								onChange={(e) => setNewImportance(parseFloat(e.target.value))}
								style={{ width: "100%", marginTop: 8 }}
							/>
						</div>
					</div>

					<div>
						<label style={{ display: "block", fontSize: 12, color: "var(--text-secondary)", marginBottom: 4 }}>
							记忆内容 (对 Agent 的要求、偏好或背景)
						</label>
						<textarea
							value={newContent}
							onChange={(e) => setNewContent(e.target.value)}
							placeholder="例如：优先使用 Bun 和 ESM；重构时冻结核心 Execution Core 底层..."
							rows={3}
							style={{
								width: "100%",
								padding: "8px 12px",
								borderRadius: 6,
								border: "1px solid var(--border)",
								background: "var(--bg-muted)",
								color: "var(--text)",
								fontSize: 13,
								resize: "vertical",
							}}
						/>
					</div>

					<div>
						<label style={{ display: "block", fontSize: 12, color: "var(--text-secondary)", marginBottom: 4 }}>
							标签 (以逗号隔开)
						</label>
						<input
							type="text"
							value={newTags}
							onChange={(e) => setNewTags(e.target.value)}
							placeholder="architecture, coding-style, rule"
							style={{
								width: "100%",
								padding: "8px 12px",
								borderRadius: 6,
								border: "1px solid var(--border)",
								background: "var(--bg-muted)",
								color: "var(--text)",
								fontSize: 13,
							}}
						/>
					</div>

					<div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 4 }}>
						<button
							type="button"
							className="button secondary"
							onClick={() => setShowNewMemory(false)}
						>
							取消
						</button>
						<button
							type="button"
							className="button primary"
							disabled={!newContent.trim() || submitting}
							onClick={handleCreateMemory}
						>
							{submitting ? "正在保存..." : "确认添加"}
						</button>
					</div>
				</div>
			)}

			{/* Memory Cards */}
				{visibleMemories.length === 0 ? (
				<div className="glass-card" style={{ padding: 32, textAlign: "center", color: "var(--text-secondary)", display: "flex", flexDirection: "column", alignItems: "center", gap: 10 }}>
					<span>暂无此分类的结构化记忆。可以在此手动添加，或等待 Agent 在对话中自适应沉淀。</span>
					{projectMemoryCount > 0 && (
						<span style={{ fontSize: 12.5 }}>
							历史对话沉淀在「项目知识」中（当前工作区 {projectMemoryCount} 条）。
							{onShowProjectKnowledge && (
								<button type="button" className="button secondary" style={{ marginLeft: 8 }} onClick={onShowProjectKnowledge}>
									查看项目知识
								</button>
							)}
						</span>
					)}
				</div>
			) : (
				<div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(300px, 1fr))", gap: 12 }}>
					{visibleMemories.map((mem) => {
						const catObj = CATEGORIES.find((c) => c.id === mem.category);
						const catColor = catObj?.color || "var(--accent)";

						return (
							<div
								key={mem.id}
								className="glass-card"
								style={{
									padding: "16px 18px",
									borderRadius: 12,
									display: "flex",
									flexDirection: "column",
									justifyContent: "space-between",
									gap: 12,
								}}
							>
								<div>
									<div
										style={{
											display: "flex",
											alignItems: "center",
											justifyContent: "space-between",
											marginBottom: 8,
										}}
									>
										<div style={{ display: "flex", alignItems: "center", gap: 6 }}>
											<span
												style={{
													fontSize: 11,
													padding: "2px 8px",
													borderRadius: 4,
													background: `${catColor}20`,
													color: catColor,
													fontWeight: 650,
													textTransform: "uppercase",
												}}
											>
												{mem.category}
											</span>
											<span
												style={{
													fontSize: 10.5,
													color: sourceBadgeForMemory(mem.source).tone,
													fontWeight: 550,
												}}
											>
												{sourceBadgeForMemory(mem.source).label}
											</span>
										</div>
										<button
											type="button"
											className="button quiet danger"
											onClick={() => handleDeleteMemory(mem.id)}
											title="删除记忆"
											style={{ padding: "2px 6px" }}
										>
											<Trash2 size={12} />
										</button>
									</div>
									<div style={{ fontSize: 13, color: "var(--text)", lineHeight: 1.55 }}>
										{mem.content}
									</div>
								</div>

								{/* Footer stats */}
								<div
									style={{
										paddingTop: 8,
										borderTop: "1px solid var(--border)",
										display: "flex",
										alignItems: "center",
										justifyContent: "space-between",
										fontSize: 11,
										color: "var(--text-secondary)",
									}}
								>
									<div style={{ display: "flex", alignItems: "center", gap: 6 }}>
										<span>重要度: {Math.round(mem.importance * 100)}%</span>
										<span>·</span>
										<span>访问: {mem.accessCount}次</span>
									</div>
									{mem.tags.length > 0 && (
										<div style={{ display: "flex", gap: 4, overflow: "hidden" }}>
											{mem.tags.slice(0, 2).map((t, i) => (
												<span
													key={i}
													style={{
														padding: "1px 5px",
														borderRadius: 3,
														background: "var(--bg-muted)",
														fontSize: 10,
													}}
												>
													#{t}
												</span>
											))}
										</div>
									)}
								</div>
							</div>
							);
						})}
					</div>
				)}

				{total > 0 && pageCount > 1 && (
					<div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 10 }}>
						<button
							type="button"
							className="button secondary"
							disabled={safePage === 0}
							onClick={() => onQueryChange(categoryFilter, Math.max(0, safePage - 1))}
						>
							上一页
						</button>
						<span style={{ fontSize: 12, color: "var(--text-secondary)" }}>
							第 {safePage + 1} / {pageCount} 页 · 共 {total} 条
						</span>
						<button
							type="button"
							className="button secondary"
							disabled={safePage === pageCount - 1}
							onClick={() => onQueryChange(categoryFilter, Math.min(pageCount - 1, safePage + 1))}
						>
							下一页
						</button>
					</div>
				)}
			</div>
	);
}
