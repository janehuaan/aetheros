import { MemoryGovernancePanel } from "./memory-governance-panel";
import { useEffect, useRef, useState } from "react";
import {
	Archive,
	ArrowLeft,
	BookOpen,
	BrainCircuit,
	Check,
	FileText,
	Layers,
	Menu,
	Pencil,
	RefreshCw,
	RotateCcw,
	Save,
	Sparkles,
	Trash2,
	X,
	Zap,
} from "../../icons.tsx";
import { desktopApi } from "../../../api";
import { PersonalTab } from "./memory/personal-tab";
import type { PersonalMemoryRecord } from "../../../lib/app-types";
import type { ArchivedMemoryEntry } from "../../../types";
import {
	formatAuditTimestamp,
	parseMemoryEntry,
	prettyJson,
	shortWorkspacePath,
	type ParsedMemoryEntry,
} from "../../../lib/helpers";
import { MarkdownText } from "../../../lib/markdown";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../ui/select";
import { personalMemoryPageOffset } from "../../../lib/frontend-fixes";

export { formatAuditTimestamp, parseMemoryEntry, prettyJson };
export type { ParsedMemoryEntry };

export const MEMORY_STARTERS: Array<{ type: string; key: string; value: string; label: string }> = [
	{
		type: "user",
		key: "reply-style",
		value: "偏好简洁中文：先结论，再必要细节；少套话。",
		label: "回复风格",
	},
	{
		type: "project",
		key: "aether-context",
		value: "当前项目工作区：{{workspace}}。请将与该项目相关的上下文记录在此。",
		label: "项目上下文",
	},
	{
		type: "lesson",
		key: "dev-habit",
		value: "改完相关代码再跑针对性测试；不要为了过检查而降级功能。",
		label: "协作习惯",
	},
];

type MemorySurfaceTab = "handbook" | "index" | "rollout" | "skills" | "entries";

export function MemorySurface({
	workspace,
	entries,
	draft,
	scope = "project",
	meta,
	busy,
	onOpenSidebar,
	onClose,
	onRefresh,
	onScopeChange,
	onMaintain,
	onDraftChange,
	onSave,
	onSaveEntry,
	onDelete,
}: {
	workspace?: string;
	entries: string[];
	draft: { type: string; key: string; value: string; body?: string };
	scope?: "project" | "global";
	meta?: {
		lastMaintainAt?: string;
		sessionCountSinceMaintain?: number;
		lastLlmExtractAt?: string;
		lastIdleOrganizeAt?: string;
		projectCount?: number;
		globalCount?: number;
		archiveCount?: number;
		digestCount?: number;
		latestDigest?: string | null;
		hasVectors?: boolean;
		hasLexicon?: boolean;
		features?: {
			proactiveInject?: boolean;
			softExtractEveryTurn?: boolean;
			autoSessionDigest?: boolean;
			promoteUserToGlobal?: boolean;
			searchArchive?: boolean;
		};
	};
	busy?: string;
	onOpenSidebar(): void;
	onClose?(): void;
	onRefresh(): void;
	onScopeChange?(scope: "project" | "global"): void;
	onMaintain?(): void;
	onDraftChange(field: "type" | "key" | "value" | "body", value: string): void;
	onSave(): void;
	onSaveEntry(memoryType: string, key: string, value: string): void;
	onDelete(memoryType: string, key: string): void;
}) {
	const [activeDomain, setActiveDomain] = useState<"user" | "knowledge" | "experience">("user");
	// Governance is a first-class part of the memory surface, not a hidden diagnostic: it holds the
	// only UI for memory visibility, cross-agent access and rollback, so it starts expanded.
	const [showMemoryManagement, setShowMemoryManagement] = useState(true);
	const [knowledgeTab, setKnowledgeTab] = useState<"handbook" | "index" | "entries">("handbook");
	const [experienceTab, setExperienceTab] = useState<"skills" | "rollout" | "harness">("skills");
	const [personalMemories, setPersonalMemories] = useState<PersonalMemoryRecord[]>([]);
	const [personalMemoryTotal, setPersonalMemoryTotal] = useState(0);
	const [loadingPersonal, setLoadingPersonal] = useState(false);
	const [personalMemoryQuery, setPersonalMemoryQuery] = useState({ category: "all", page: 0 });
	const personalMemoryRequest = useRef(0);

	const loadPersonalAgentData = async (category = personalMemoryQuery.category, page = personalMemoryQuery.page) => {
		const requestId = ++personalMemoryRequest.current;
		setLoadingPersonal(true);
		try {
			const res = await desktopApi.listPersonalMemories(category === "all" ? undefined : category, undefined, 12, personalMemoryPageOffset(page)).catch(() => ({ memories: [], total: 0 }));
			if (requestId === personalMemoryRequest.current) {
				setPersonalMemories(res.memories);
				setPersonalMemoryTotal(res.total ?? res.memories.length);
			}
		} finally {
			if (requestId === personalMemoryRequest.current) setLoadingPersonal(false);
		}
	};
	useEffect(() => { void loadPersonalAgentData(); }, [personalMemoryQuery.category, personalMemoryQuery.page, workspace]);
	const [filter, setFilter] = useState("");
	const [typeFilter, setTypeFilter] = useState<string>("all");

	// Memory Hub State
	const [hubData, setHubData] = useState<{
		summary: string;
		handbook: string;
		rolloutSummaries: Array<{ slug: string; fileName: string; date: string; content: string }>;
		skills: Array<{
			name: string;
			content: string;
			description?: string;
			origin?: "curated" | "synthesized" | "custom";
			synthesized?: boolean;
		}>;
		stats: { pending: number; running: number; completed: number; failed: number; unconsolidatedStage1: number };
		recentJobs: any[];
	} | null>(null);
	const [loadingHub, setLoadingHub] = useState(false);
	const [isEditingHandbook, setIsEditingHandbook] = useState(false);
	const [handbookDraft, setHandbookDraft] = useState("");
	const [savingHandbook, setSavingHandbook] = useState(false);
	const [consolidating, setConsolidating] = useState(false);
	const [pruningSkills, setPruningSkills] = useState(false);
	const [skillOriginFilter, setSkillOriginFilter] = useState<"synthesized" | "curated" | "all">("synthesized");
	const [expandedSkillName, setExpandedSkillName] = useState<string | null>(null);
	const [expandedRollout, setExpandedRollout] = useState<string | null>(null);
	const [notice, setNotice] = useState<string | null>(null);

	const loadHub = async () => {
		setLoadingHub(true);
		try {
			const data = await desktopApi.getMemoryHub(workspace);
			setHubData(data);
			setHandbookDraft(data.handbook || "");
		} catch {
			// ignore
		} finally {
			setLoadingHub(false);
		}
	};

		useEffect(() => {
			void loadHub();
		}, [workspace]);

	const handleConsolidateNow = async () => {
		setConsolidating(true);
		try {
			const res = await desktopApi.triggerMemoryConsolidation(true);
			const parts = ["已完成记忆手册整理与严格质量提炼"];
			if (typeof res.skillsPruned === "number" && res.skillsPruned > 0) parts.push(`清理低质技能 ${res.skillsPruned} 条`);
			if (typeof res.skillsSynthesized === "number" && res.skillsSynthesized > 0) parts.push(`新提炼可复用技能 ${res.skillsSynthesized} 条`);
			setNotice(parts.join(" · "));
			await loadHub();
			onRefresh();
		} catch {
			setNotice("触发失败，请稍后重试");
		} finally {
			setConsolidating(false);
			setTimeout(() => setNotice(null), 4500);
		}
	};

	const handlePruneSynthesizedSkills = async () => {
		setPruningSkills(true);
		try {
			const res = await desktopApi.pruneSynthesizedSkills();
			setNotice(`已清理 ${res.removed} 条低质/重复自动技能，保留 ${res.kept} 条高价值自进化技能（固定技能不受影响）`);
			await loadHub();
		} catch {
			setNotice("清理低质技能失败，请稍后重试");
		} finally {
			setPruningSkills(false);
			setTimeout(() => setNotice(null), 5000);
		}
	};

	const handleDeleteMemorySkill = async (name: string) => {
		try {
			await desktopApi.deleteMemorySkill(name);
			setNotice(`已删除技能：${name}`);
			await loadHub();
		} catch {
			setNotice(`删除技能失败：${name}`);
		} finally {
			setTimeout(() => setNotice(null), 3000);
		}
	};

	const handleSaveHandbook = async () => {
		setSavingHandbook(true);
		try {
			await desktopApi.saveMemoryHandbook(handbookDraft, workspace);
			setIsEditingHandbook(false);
			setNotice("知识手册保存成功，已同步触发全局索引重构！");
			await loadHub();
		} catch {
			setNotice("保存手册失败，请重试");
		} finally {
			setSavingHandbook(false);
			setTimeout(() => setNotice(null), 3500);
		}
	};

	const parsedEntries = entries.map(parseMemoryEntry).filter((entry) => entry.parsed);
	const filteredEntries = parsedEntries.filter((entry) => {
		if (typeFilter !== "all" && entry.type !== typeFilter) return false;
		const q = filter.trim().toLowerCase();
		if (!q) return true;
		return (
			entry.key.toLowerCase().includes(q) ||
			entry.value.toLowerCase().includes(q) ||
			entry.type.toLowerCase().includes(q)
		);
	});
	const refreshing = busy === "memory-refresh" || loadingHub;
	const seeding = busy === "write-memory";
	const maintaining = busy === "memory-maintain";
	const empty = parsedEntries.length === 0;
	const workspaceLabel = workspace ? shortWorkspacePath(workspace) : "全局";
	const scopeLabel = scope === "global" ? "用户全局 (~/.aether/memories)" : `项目级 (${workspaceLabel})`;

	const [showArchive, setShowArchive] = useState(false);
	const [archivedEntries, setArchivedEntries] = useState<ArchivedMemoryEntry[]>([]);
	const [loadingArchive, setLoadingArchive] = useState(false);
	const [restoringKey, setRestoringKey] = useState<string | null>(null);

	const loadArchive = async () => {
		setLoadingArchive(true);
		try {
			const res = await desktopApi.listArchivedMemory(workspace, scope);
			setArchivedEntries(res || []);
		} catch {
			setArchivedEntries([]);
		} finally {
			setLoadingArchive(false);
		}
	};

	const handleRestore = async (entry: ArchivedMemoryEntry) => {
		setRestoringKey(entry.key);
		try {
			await desktopApi.restoreArchivedMemory(workspace, scope, {
				type: entry.type,
				key: entry.key,
				value: entry.value,
				body: entry.body,
			});
			setNotice(`已恢复条目: ${entry.key}`);
			setTimeout(() => setNotice(null), 3000);
			await loadArchive();
			onRefresh();
		} catch {
			setNotice(`恢复失败: ${entry.key}`);
			setTimeout(() => setNotice(null), 3000);
		} finally {
			setRestoringKey(null);
		}
	};

	return (
		<section className="operation-panel-page">
			<header className="operation-page-header">
				{onClose && (
					<button
						type="button"
						className="icon-button quiet"
						title="返回对话"
						aria-label="返回对话"
						onClick={onClose}
					>
						<ArrowLeft size={16} />
					</button>
				)}
				<div className="surface-heading">
					<strong>记忆</strong>
					<span>
						关于你 · 项目知识 · 沉淀经验 · {scopeLabel}
					</span>
				</div>
				<div className="surface-actions">
					{hubData?.stats && (
						<span
							style={{
								display: "inline-flex",
								alignItems: "center",
								gap: 5,
								padding: "3px 9px",
								borderRadius: 999,
								background:
									hubData.stats.running > 0
										? "var(--accent-soft)"
										: hubData.stats.unconsolidatedStage1 > 0
											? "var(--warn-soft)"
											: "var(--bg-muted)",
								color:
									hubData.stats.running > 0
										? "var(--accent)"
										: hubData.stats.unconsolidatedStage1 > 0
											? "var(--warn)"
											: "var(--text-muted)",
								fontSize: 11.5,
								fontWeight: 500,
							}}
						>
							{hubData.stats.running > 0 ? (
								<>
									<RefreshCw size={11} className="spin" />
									整理中
								</>
							) : hubData.stats.unconsolidatedStage1 > 0 ? (
								<>待整理 {hubData.stats.unconsolidatedStage1} 轮</>
							) : (
								<>已同步</>
							)}
						</span>
					)}
					<button
						type="button"
						className="button secondary"
						onClick={handleConsolidateNow}
						disabled={consolidating}
						title="整理并提炼最新记忆与技能"
						style={{ display: "inline-flex", alignItems: "center", gap: 5 }}
					>
						{consolidating ? <RefreshCw size={13} className="spin" /> : <Sparkles size={13} />}
						<span>整理记忆</span>
					</button>
					<button
						type="button"
						className="button secondary"
						onClick={onMaintain}
						disabled={maintaining || refreshing}
						title="合并重复记忆、淘汰过时条目并重建索引"
						style={{ display: "inline-flex", alignItems: "center", gap: 5 }}
					>
						<RefreshCw size={14} className={maintaining ? "spin" : undefined} />
						<span>{maintaining ? "维护中…" : "维护记忆"}</span>
					</button>
					<button
						type="button"
						className="button secondary"
						onClick={() => {
							onRefresh();
							void loadHub();
						}}
						disabled={refreshing}
						title="刷新记忆数据"
					>
						<RefreshCw size={14} className={refreshing ? "spin" : undefined} />
					</button>
					<button
						type="button"
						className="button secondary"
						aria-expanded={showMemoryManagement}
						aria-controls="memory-governance"
						title="记忆的可见范围、跨智能体授权与历史版本回滚"
						onClick={() => setShowMemoryManagement(value => !value)}
					>
						{showMemoryManagement ? "收起治理" : "记忆治理"}
					</button>
					<button type="button" className="button secondary rail-toggle" onClick={onOpenSidebar}>
						<Menu size={15} />
					</button>
				</div>
			</header>
			{showMemoryManagement && (
				<div id="memory-governance">
					<MemoryGovernancePanel workspace={workspace ?? ""} />
				</div>
			)}

			{notice && (
				<div
					style={{
						padding: "8px 16px",
						background: "var(--accent-soft)",
						color: "var(--accent)",
						fontSize: 12.5,
						display: "flex",
						alignItems: "center",
						justifyContent: "space-between",
						borderBottom: "1px solid var(--border)",
					}}
				>
					<span>{notice}</span>
					<button
						type="button"
						onClick={() => setNotice(null)}
						style={{ background: "none", border: "none", color: "inherit", cursor: "pointer" }}
					>
						<X size={13} />
					</button>
				</div>
			)}

			<div className="memory-tabs-bar" role="tablist" aria-label="记忆分类">
				<button
					type="button"
					onClick={() => setActiveDomain("user")}
					className={`context-tab ${activeDomain === "user" ? "active" : ""}`}
				>
					<BrainCircuit size={14} />
					<span>关于我 · {personalMemories.length}</span>
				</button>
				<button
					type="button"
					onClick={() => setActiveDomain("knowledge")}
					className={`context-tab ${activeDomain === "knowledge" ? "active" : ""}`}
				>
					<BookOpen size={14} />
					<span>项目知识 · {meta?.projectCount ?? entries.length}</span>
				</button>
				<button
					type="button"
					onClick={() => setActiveDomain("experience")}
					className={`context-tab ${activeDomain === "experience" ? "active" : ""}`}
				>
					<Zap size={14} />
					<span>经验与技能 · {hubData?.skills.length ?? 0}</span>
				</button>
			</div>

			<div className="operation-panel-body" style={{ flex: 1, minHeight: 0, overflow: "auto", padding: "24px 28px" }}>
				{/* ----------------- DOMAIN 1: USER MODEL ----------------- */}
				{activeDomain === "user" && (
						<PersonalTab
							memories={personalMemories}
							total={personalMemoryTotal}
							page={personalMemoryQuery.page}
							category={personalMemoryQuery.category}
							onQueryChange={(category, page) => setPersonalMemoryQuery({ category, page })}
							loading={loadingPersonal}
						onRefresh={() => void loadPersonalAgentData()}
						projectMemoryCount={meta?.projectCount ?? entries.length}
						onShowProjectKnowledge={() => setActiveDomain("knowledge")}
					/>
				)}

				{/* ----------------- DOMAIN 2: PROJECT KNOWLEDGE ----------------- */}
				{activeDomain === "knowledge" && (
					<div style={{ maxWidth: 1000, margin: "0 auto", display: "flex", flexDirection: "column", gap: 16 }}>
						<div style={{ display: "flex", gap: 8, marginBottom: 4 }}>
							<button
								type="button"
								className={`button secondary ${knowledgeTab === "handbook" ? "active" : ""}`}
								style={{
									background: knowledgeTab === "handbook" ? "var(--accent-soft)" : undefined,
									borderColor: knowledgeTab === "handbook" ? "var(--accent)" : undefined,
									color: knowledgeTab === "handbook" ? "var(--accent)" : undefined,
									fontWeight: knowledgeTab === "handbook" ? 600 : undefined,
								}}
								onClick={() => setKnowledgeTab("handbook")}
							>
								<BookOpen size={13} />
								<span>知识手册 (MEMORY.md)</span>
							</button>
							<button
								type="button"
								className={`button secondary ${knowledgeTab === "index" ? "active" : ""}`}
								style={{
									background: knowledgeTab === "index" ? "var(--accent-soft)" : undefined,
									borderColor: knowledgeTab === "index" ? "var(--accent)" : undefined,
									color: knowledgeTab === "index" ? "var(--accent)" : undefined,
									fontWeight: knowledgeTab === "index" ? 600 : undefined,
								}}
								onClick={() => setKnowledgeTab("index")}
							>
								<FileText size={13} />
								<span>认知索引 (Prompt 常驻)</span>
							</button>
							<button
								type="button"
								className={`button secondary ${knowledgeTab === "entries" ? "active" : ""}`}
								style={{
									background: knowledgeTab === "entries" ? "var(--accent-soft)" : undefined,
									borderColor: knowledgeTab === "entries" ? "var(--accent)" : undefined,
									color: knowledgeTab === "entries" ? "var(--accent)" : undefined,
									fontWeight: knowledgeTab === "entries" ? 600 : undefined,
								}}
								onClick={() => setKnowledgeTab("entries")}
							>
								<Archive size={13} />
								<span>结构化条目 ({parsedEntries.length})</span>
							</button>
						</div>

						{knowledgeTab === "handbook" && (
					<div style={{ display: "flex", flexDirection: "column", gap: 18, maxWidth: 960, margin: "0 auto" }}>
						<div
							className="glass-card"
							style={{
								display: "flex",
								alignItems: "center",
								justifyContent: "space-between",
								padding: "16px 22px",
							}}
						>
							<div>
								<h3 style={{ margin: 0, fontSize: 14.5, fontWeight: 650 }}>长期知识手册 (Handbook)</h3>
								<p style={{ margin: "3px 0 0", fontSize: 12.5, color: "var(--text-secondary)" }}>
									由 Stage 1 与 Phase 2 自动提炼与去重，Agent 按需通过文件读取工具读取。支持白盒透明直接编辑。
								</p>
							</div>
							<div style={{ display: "flex", gap: 8 }}>
								{isEditingHandbook ? (
									<>
										<button
											type="button"
											className="button secondary"
											onClick={() => {
												setIsEditingHandbook(false);
												setHandbookDraft(hubData?.handbook || "");
											}}
										>
											取消
										</button>
										<button
											type="button"
											className="button primary"
											onClick={handleSaveHandbook}
											disabled={savingHandbook}
											style={{ display: "inline-flex", alignItems: "center", gap: 5 }}
										>
											{savingHandbook ? <RefreshCw size={13} className="spin" /> : <Save size={13} />}
											<span>保存修改</span>
										</button>
									</>
								) : (
									<button
										type="button"
										className="button secondary"
										onClick={() => setIsEditingHandbook(true)}
										style={{ display: "inline-flex", alignItems: "center", gap: 5 }}
									>
										<Pencil size={13} />
										<span>编辑手册</span>
									</button>
								)}
							</div>
						</div>

						{isEditingHandbook ? (
							<div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
								<textarea
									className="glass-card"
									value={handbookDraft}
									onChange={(e) => setHandbookDraft(e.target.value)}
									rows={22}
									style={{
										width: "100%",
										fontFamily: "var(--font-mono, monospace)",
										fontSize: 13,
										lineHeight: 1.6,
										padding: 20,
										color: "var(--text)",
										resize: "vertical",
									}}
									placeholder="# AetherOS Knowledge Handbook..."
								/>
							</div>
						) : (
							<div
								className="glass-card"
								style={{
									padding: "28px 32px",
									lineHeight: 1.65,
								}}
							>
								{hubData?.handbook ? (
									<MarkdownText text={hubData.handbook} />
								) : (
									<div style={{ textAlign: "center", padding: "40px 20px", color: "var(--text-tertiary)" }}>
										<BookOpen size={32} style={{ opacity: 0.4, marginBottom: 10 }} />
										<p style={{ margin: 0, fontSize: 13.5 }}>暂无长期知识手册内容</p>
										<p style={{ margin: "4px 0 16px", fontSize: 12 }}>
											进行几轮对话后，系统会自动提炼，或点击上方“编辑手册”自行编写
										</p>
										<button
											type="button"
											className="button primary"
											onClick={() => {
												setIsEditingHandbook(true);
												setHandbookDraft(
													"# AetherOS Knowledge Handbook\n\n## User Preferences & Habits\n- 偏好简洁回答\n\n## Architecture & Conventions\n- 项目遵循两阶段记忆规范\n\n## Troubleshooting Lessons\n- macOS ditto 解决符号链接打包问题\n",
												);
											}}
										>
											初始化标准模板
										</button>
									</div>
								)}
							</div>
						)}
					</div>
				)}
						{knowledgeTab === "index" && (
					<div style={{ display: "flex", flexDirection: "column", gap: 18, maxWidth: 960, margin: "0 auto" }}>
						<div
							className="glass-card"
							style={{
								padding: "16px 20px",
								display: "flex",
								alignItems: "flex-start",
								gap: 14,
							}}
						>
							<Sparkles size={18} style={{ color: "var(--accent)", flexShrink: 0, marginTop: 2 }} />
							<div>
								<strong style={{ fontSize: 13.5, color: "var(--accent)" }}>
									常驻 Prompt 认知路由表 (Progressive Disclosure)
								</strong>
								<p style={{ margin: "4px 0 0", fontSize: 12, color: "var(--text-secondary)", lineHeight: 1.5 }}>
									本文件仅占用 <strong>约 200-350 Tokens</strong> 自动注入到每个新 Turn 的系统提示词中。它仅作为“认知目录”，让 Agent 知道当前掌握了哪些知识模块。当具体任务需要用到对应知识时，Agent 会自主通过工具读取 <code>MEMORY.md</code> 的相应章节。
								</p>
							</div>
						</div>

						<div
							className="glass-card"
							style={{
								padding: "24px 28px",
								lineHeight: 1.65,
							}}
						>
							{hubData?.summary ? (
								<MarkdownText text={hubData.summary} />
							) : (
								<div style={{ textAlign: "center", padding: "40px 20px", color: "var(--text-tertiary)" }}>
									<FileText size={32} style={{ opacity: 0.4, marginBottom: 10 }} />
									<p style={{ margin: 0, fontSize: 13.5 }}>索引目录尚未生成</p>
									<p style={{ margin: "4px 0 16px", fontSize: 12 }}>
										点击右上角“立即全局整理”，系统将根据当前知识库自动合成超紧凑索引
									</p>
									<button
										type="button"
										className="button primary"
										onClick={handleConsolidateNow}
										disabled={consolidating}
									>
										一键生成索引
									</button>
								</div>
							)}
						</div>
					</div>
				)}
						{knowledgeTab === "entries" && (
					<div style={{ maxWidth: 1000, margin: "0 auto" }}>
						<div
							style={{
								display: "flex",
								alignItems: "center",
								justifyContent: "space-between",
								marginBottom: 16,
								gap: 12,
							}}
						>
							<div style={{ display: "flex", gap: 8, flex: 1 }}>
								<input
									value={filter}
									onChange={(e) => setFilter(e.target.value)}
									placeholder="搜索条目键名或内容..."
									style={{
										padding: "0 12px",
										height: 32,
										boxSizing: "border-box",
										borderRadius: 6,
										border: "1px solid var(--border)",
										background: "var(--bg-card)",
										color: "var(--text)",
										fontSize: 12.5,
										flex: 1,
									}}
								/>
								<Select value={typeFilter} onValueChange={setTypeFilter}>
									<SelectTrigger style={{ width: 120, height: 32, boxSizing: "border-box" }}>
										<SelectValue placeholder="所有分类" />
									</SelectTrigger>
									<SelectContent>
										<SelectItem value="all">所有分类</SelectItem>
										<SelectItem value="user">用户偏好</SelectItem>
										<SelectItem value="feedback">纠错反馈</SelectItem>
										<SelectItem value="project">项目规范</SelectItem>
										<SelectItem value="lesson">排障经验</SelectItem>
									</SelectContent>
								</Select>
							</div>
							<div style={{ display: "flex", gap: 8 }}>
								<button
									type="button"
									className="button secondary"
									onClick={() => {
										setShowArchive(!showArchive);
										if (!showArchive) void loadArchive();
									}}
									style={{ display: "inline-flex", alignItems: "center", gap: 5, height: 32, boxSizing: "border-box" }}
								>
									<Archive size={13} />
									<span>归档库 ({archivedEntries.length})</span>
								</button>
							</div>
						</div>

						{showArchive && (
							<div
								style={{
									padding: 16,
									borderRadius: 8,
									border: "1px dashed var(--border)",
									background: "var(--bg-muted)",
									marginBottom: 16,
								}}
							>
								<div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 10 }}>
									<strong style={{ fontSize: 13 }}>软删除归档记录</strong>
									<button type="button" className="button secondary" onClick={() => setShowArchive(false)}>
										关闭
									</button>
								</div>
								{loadingArchive ? (
									<div style={{ textAlign: "center", padding: 12 }}><RefreshCw size={14} className="spin" /></div>
								) : archivedEntries.length === 0 ? (
									<p style={{ margin: 0, fontSize: 12, color: "var(--text-tertiary)" }}>暂无已归档条目</p>
								) : (
									<div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
										{archivedEntries.map((a) => (
											<div
												key={a.key}
												style={{
													display: "flex",
													alignItems: "center",
													justifyContent: "space-between",
													padding: "8px 12px",
													borderRadius: 6,
													background: "var(--bg-card)",
												}}
											>
												<div>
													<span style={{ fontSize: 11, color: "var(--text-tertiary)", marginRight: 6 }}>[{a.type}]</span>
													<strong style={{ fontSize: 12.5 }}>{a.key}</strong>
													<p style={{ margin: "2px 0 0", fontSize: 12, color: "var(--text-secondary)" }}>{a.value}</p>
												</div>
												<button
													type="button"
													className="button secondary"
													onClick={() => handleRestore(a)}
													disabled={restoringKey === a.key}
													style={{ fontSize: 11.5 }}
												>
													<RotateCcw size={12} /> 恢复
												</button>
											</div>
										))}
									</div>
								)}
							</div>
						)}

						{filteredEntries.length === 0 ? (
							<div style={{ textAlign: "center", padding: "40px 20px", color: "var(--text-tertiary)" }}>
								<p>未找到匹配条目</p>
							</div>
						) : (
							<div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
								{filteredEntries.map((entry) => (
									<div
										key={`${entry.type}-${entry.key}`}
										style={{
											display: "flex",
											alignItems: "flex-start",
											justifyContent: "space-between",
											padding: "12px 16px",
											borderRadius: 8,
											border: "1px solid var(--border)",
											background: "var(--bg-card)",
										}}
									>
										<div style={{ flex: 1, marginRight: 12 }}>
											<div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 4 }}>
												<span
													style={{
														fontSize: 10.5,
														padding: "1px 5px",
														borderRadius: 4,
														background: "var(--bg-muted)",
														color: "var(--text-secondary)",
														fontWeight: 600,
													}}
												>
													{entry.type}
												</span>
												<strong style={{ fontSize: 13 }}>{entry.key}</strong>
											</div>
											<p style={{ margin: 0, fontSize: 12.5, color: "var(--text)", lineHeight: 1.5 }}>
												{entry.value}
											</p>
										</div>
										<button
											type="button"
											className="button secondary"
											onClick={() => onDelete(entry.type, entry.key)}
											title="删除此条"
											style={{ padding: "4px 8px", color: "var(--danger)" }}
										>
											<Trash2 size={13} />
										</button>
									</div>
								))}
							</div>
						)}
					</div>
				)}
					</div>
				)}

				{/* ----------------- DOMAIN 3: AGENT EXPERIENCE ----------------- */}
				{activeDomain === "experience" && (
					<div style={{ maxWidth: 1000, margin: "0 auto", display: "flex", flexDirection: "column", gap: 16 }}>
						<div style={{ display: "flex", gap: 8, marginBottom: 4 }}>
							<button
								type="button"
								className={`button secondary ${experienceTab === "skills" ? "active" : ""}`}
								style={{
									background: experienceTab === "skills" ? "var(--accent-soft)" : undefined,
									borderColor: experienceTab === "skills" ? "var(--accent)" : undefined,
									color: experienceTab === "skills" ? "var(--accent)" : undefined,
									fontWeight: experienceTab === "skills" ? 600 : undefined,
								}}
								onClick={() => setExperienceTab("skills")}
							>
								<Zap size={13} />
								<span>自进化技能库 ({hubData?.skills.length ?? 0})</span>
							</button>
							<button
								type="button"
								className={`button secondary ${experienceTab === "rollout" ? "active" : ""}`}
								style={{
									background: experienceTab === "rollout" ? "var(--accent-soft)" : undefined,
									borderColor: experienceTab === "rollout" ? "var(--accent)" : undefined,
									color: experienceTab === "rollout" ? "var(--accent)" : undefined,
									fontWeight: experienceTab === "rollout" ? 600 : undefined,
								}}
								onClick={() => setExperienceTab("rollout")}
							>
								<Layers size={13} />
								<span>会话证据归档 ({hubData?.rolloutSummaries.length ?? 0})</span>
							</button>
							<button
								type="button"
								className={`button secondary ${experienceTab === "harness" ? "active" : ""}`}
								style={{
									background: experienceTab === "harness" ? "var(--accent-soft)" : undefined,
									borderColor: experienceTab === "harness" ? "var(--accent)" : undefined,
									color: experienceTab === "harness" ? "var(--accent)" : undefined,
									fontWeight: experienceTab === "harness" ? 600 : undefined,
								}}
								onClick={() => setExperienceTab("harness")}
							>
								<Sparkles size={13} />
								<span>技能进化实验</span>
							</button>
						</div>

						{experienceTab === "skills" && (() => {
							const allSkills = hubData?.skills ?? [];
							const synthSkills = allSkills.filter((s) => s.origin === "synthesized" || s.synthesized);
							const fixedSkills = allSkills.filter((s) => !(s.origin === "synthesized" || s.synthesized));
							const visibleSkills =
								skillOriginFilter === "synthesized"
									? synthSkills
									: skillOriginFilter === "curated"
										? fixedSkills
										: allSkills;
							return (
					<div style={{ display: "flex", flexDirection: "column", gap: 14, maxWidth: 960, margin: "0 auto", width: "100%" }}>
						<div
							className="glass-card"
							style={{
								padding: "16px 20px",
								display: "flex",
								justifyContent: "space-between",
								alignItems: "center",
								flexWrap: "wrap",
								gap: 12,
							}}
						>
							<div>
								<h3 style={{ margin: 0, fontSize: 14, fontWeight: 650 }}>自进化技能库（严格重复验证门禁 · 上限 18 条）</h3>
								<p style={{ margin: "2px 0 0", fontSize: 12, color: "var(--text-secondary)" }}>
									仅在同类排障/构建步骤跨会话重复出现且含可执行命令或校验步骤时才提炼；日常问答不再自动污染技能库。
								</p>
							</div>
							<div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
								<button
									type="button"
									className="button secondary"
									onClick={() => void handlePruneSynthesizedSkills()}
									disabled={pruningSkills || consolidating}
									title="只清理低质/重复的 synthesized 自动技能，绝不删手动与内置固定技能"
									style={{ display: "inline-flex", alignItems: "center", gap: 5 }}
								>
									<Trash2 size={13} />
									<span>{pruningSkills ? "清理中…" : "清理低质自动技能"}</span>
								</button>
								<button
									type="button"
									onClick={handleConsolidateNow}
									disabled={consolidating}
									style={{
										display: "flex",
										alignItems: "center",
										gap: 6,
										padding: "7px 14px",
										borderRadius: 6,
										fontSize: 12.5,
										fontWeight: 500,
										cursor: consolidating ? "not-allowed" : "pointer",
										background: "var(--accent)",
										color: "#fff",
										border: "none",
										whiteSpace: "nowrap",
										boxShadow: "0 2px 8px rgba(0,0,0,0.15)",
										transition: "all 0.2s ease",
									}}
								>
									<Sparkles size={14} />
									<span>{consolidating ? "正在严格提炼…" : "一键提炼自进化技能"}</span>
								</button>
							</div>
						</div>

						<div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
							<button
								type="button"
								className={`context-tab ${skillOriginFilter === "synthesized" ? "active" : ""}`}
								style={{ fontSize: 12, padding: "5px 11px" }}
								onClick={() => setSkillOriginFilter("synthesized")}
							>
								✨ 自进化沉淀 ({synthSkills.length})
							</button>
							<button
								type="button"
								className={`context-tab ${skillOriginFilter === "curated" ? "active" : ""}`}
								style={{ fontSize: 12, padding: "5px 11px" }}
								onClick={() => setSkillOriginFilter("curated")}
							>
								📦 固定/手动技能 ({fixedSkills.length})
							</button>
							<button
								type="button"
								className={`context-tab ${skillOriginFilter === "all" ? "active" : ""}`}
								style={{ fontSize: 12, padding: "5px 11px" }}
								onClick={() => setSkillOriginFilter("all")}
							>
								全部 ({allSkills.length})
							</button>
						</div>

						{visibleSkills.length > 0 ? (
							<div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
								{visibleSkills.map((skill) => {
									const isExpanded = expandedSkillName === skill.name;
									const canDelete = skill.origin !== "curated";
									return (
									<div
										key={skill.name}
										className="glass-card"
										style={{
											padding: "14px 18px",
										}}
									>
										<div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
											<button
												type="button"
												onClick={() => setExpandedSkillName(isExpanded ? null : skill.name)}
												style={{
													display: "flex",
													alignItems: "center",
													gap: 8,
													background: "transparent",
													border: "none",
													color: "inherit",
													cursor: "pointer",
													padding: 0,
													textAlign: "left",
													minWidth: 0,
													flex: 1,
												}}
											>
												<Zap size={14} style={{ color: skill.synthesized ? "var(--accent)" : "var(--text-secondary)", flexShrink: 0 }} />
												<strong style={{ fontSize: 13.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{skill.name}</strong>
												<span
													style={{
														fontSize: 10.5,
														padding: "1px 6px",
														borderRadius: 4,
														background: skill.synthesized ? "var(--accent-soft)" : "var(--bg-muted)",
														color: skill.synthesized ? "var(--accent)" : "var(--text-secondary)",
														flexShrink: 0,
													}}
												>
													{skill.synthesized ? "✨ 自进化" : skill.origin === "custom" ? "🛠️ 自定义" : "📦 固定技能"}
												</span>
												{skill.description && (
													<span style={{ fontSize: 11.5, color: "var(--text-muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
														{skill.description}
													</span>
												)}
											</button>
											<div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
												<button
													type="button"
													className="button quiet"
													style={{ fontSize: 11.5, padding: "2px 8px" }}
													onClick={() => setExpandedSkillName(isExpanded ? null : skill.name)}
												>
													{isExpanded ? "收起" : "展开"}
												</button>
												{canDelete && (
													<button
														type="button"
														className="button quiet danger"
														title="删除此沉淀技能"
														style={{ padding: "3px 6px" }}
														onClick={() => void handleDeleteMemorySkill(skill.name)}
													>
														<Trash2 size={12} />
													</button>
												)}
											</div>
										</div>
										{isExpanded && (
											<div style={{ marginTop: 12, padding: 14, borderRadius: 8, background: "var(--bg-muted)", fontSize: 13, lineHeight: 1.6 }}>
												<MarkdownText text={skill.content ? (skill.content.trim().startsWith("---") && skill.content.split("---").length >= 3 ? skill.content.split("---").slice(2).join("---").trim() : skill.content) : (skill.description || "暂无具体正文规约")} />
											</div>
										)}
									</div>
									);
								})}
							</div>
						) : (
							<div style={{ textAlign: "center", padding: "40px 20px", color: "var(--text-tertiary)" }}>
								<Zap size={32} style={{ opacity: 0.4, marginBottom: 10 }} />
								<p style={{ margin: 0, fontSize: 13.5 }}>
									{skillOriginFilter === "synthesized" ? "当前没有冗余自动技能，库很干净" : "暂无技能"}
								</p>
								<p style={{ margin: "4px 0 0", fontSize: 12 }}>
									只有经过跨会话重复验证、包含真实可执行排障/构建步骤的经验才会被提炼为自进化技能。
								</p>
							</div>
						)}
					</div>
							);
						})()}
						{experienceTab === "rollout" && (
					<div style={{ display: "flex", flexDirection: "column", gap: 18, maxWidth: 960, margin: "0 auto" }}>
						<div
							className="glass-card"
							style={{
								padding: "16px 20px",
							}}
						>
							<h3 style={{ margin: 0, fontSize: 14, fontWeight: 650 }}>会话回溯与证据链归档 (Rollout Summaries)</h3>
							<p style={{ margin: "2px 0 0", fontSize: 12, color: "var(--text-secondary)" }}>
								Stage 1 在每轮会话结束后自动异步提取，归档到 <code>~/.aether/memories/rollout_summaries/</code>，提供事实溯源支撑。
							</p>
						</div>

						{hubData?.rolloutSummaries && hubData.rolloutSummaries.length > 0 ? (
							<div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
								{hubData.rolloutSummaries.map((item) => {
									const isExpanded = expandedRollout === item.fileName;
									return (
										<div
											key={item.fileName}
											className="glass-card"
											style={{
												padding: "18px 22px",
											}}
										>
											<div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 8 }}>
												<div style={{ display: "flex", alignItems: "center", gap: 8 }}>
													<span
														style={{
															fontSize: 11,
															padding: "2px 6px",
															borderRadius: 4,
															background: "var(--bg-muted)",
															color: "var(--text-secondary)",
															fontWeight: 600,
														}}
													>
														{item.date}
													</span>
													<strong style={{ fontSize: 13.5 }}>{item.slug}</strong>
												</div>
												<button
													type="button"
													className="button secondary"
													onClick={() => setExpandedRollout(isExpanded ? null : item.fileName)}
													style={{ fontSize: 11.5, padding: "3px 8px" }}
												>
													{isExpanded ? "收起" : "展开全文"}
												</button>
											</div>

											{isExpanded ? (
												<div style={{ marginTop: 12, borderTop: "1px solid var(--border)", paddingTop: 12 }}>
													<MarkdownText text={item.content} />
												</div>
											) : (
												<p
													style={{
														margin: 0,
														fontSize: 12.5,
														color: "var(--text-secondary)",
														lineHeight: 1.5,
														display: "-webkit-box",
														WebkitLineClamp: 2,
														WebkitBoxOrient: "vertical",
														overflow: "hidden",
													}}
												>
													{((item?.content || "").split("## Extracted Raw Memories")[0] ?? "").replace(/#.*\n/, "").trim()}
												</p>
											)}
										</div>
									);
								})}
							</div>
						) : (
							<div style={{ textAlign: "center", padding: "40px 20px", color: "var(--text-tertiary)" }}>
								<Layers size={32} style={{ opacity: 0.4, marginBottom: 10 }} />
								<p style={{ margin: 0, fontSize: 13.5 }}>尚无会话归档记录</p>
								<p style={{ margin: "4px 0 0", fontSize: 12 }}>
									与 Agent 完成对话后，系统将自动归档结构化会话总结
								</p>
							</div>
						)}
					</div>
				)}
				{experienceTab === "harness" && <HarnessLabPanel workspace={workspace} />}
					</div>
				)}
			</div>
		</section>
	);
}

type HarnessCandidateView = {
	id: string;
	name: string;
	dimension: string;
	content: string;
	notes: string;
};

type HarnessExperimentView = {
	id: string;
	task_label: string;
	state: string;
	selected_id?: string;
	selection_reason?: string;
	candidates?: HarnessCandidateView[];
	probes?: Array<{ candidate_id: string; summary: string; delivered: boolean; score?: number }>;
	baseline_probe?: { score?: number };
};

function HarnessLabPanel({ workspace }: { workspace?: string }) {
	const [task, setTask] = useState("");
	const [mustContain, setMustContain] = useState("");
	const [mustNotContain, setMustNotContain] = useState("");
	const [benchmarkManifest, setBenchmarkManifest] = useState("");
	const [experiments, setExperiments] = useState<HarnessExperimentView[]>([]);
	const [loading, setLoading] = useState(false);
	const [running, setRunning] = useState(false);
	const [accepting, setAccepting] = useState<string | null>(null);
	const [benchmarking, setBenchmarking] = useState<string | null>(null);
	const [notice, setNotice] = useState<string | null>(null);

	const load = async () => {
		setLoading(true);
		try {
			const result = await desktopApi.listHarnessExperiments(workspace || "general");
			setExperiments((result.experiments ?? []) as HarnessExperimentView[]);
		} catch {
			setExperiments([]);
		} finally {
			setLoading(false);
		}
	};
	useEffect(() => { void load(); }, [workspace]);

	const run = async () => {
		if (!workspace || !task.trim()) return;
		setRunning(true);
		try {
			const required = mustContain.split("\n").map((line) => line.trim()).filter(Boolean);
			const forbidden = mustNotContain.split("\n").map((line) => line.trim()).filter(Boolean);
			if (required.length + forbidden.length > 20) {
				setNotice("最多可以设置 20 条检查项。");
				return;
			}
			const result = await desktopApi.harnessEvolveReadonly(
				task.trim(), workspace, workspace, task.trim().slice(0, 120),
				required.length + forbidden.length > 0
					? { must_contain: required, must_not_contain: forbidden }
					: undefined,
			);
			setNotice(result.selectedId === "baseline" ? "基线胜出，没有改写现有技能。" : "候选技能已选出；检查证据后可手动采纳。 ");
			setTask("");
			await load();
		} catch (error) {
			setNotice(`实验失败：${error instanceof Error ? error.message : String(error)}`);
		} finally {
			setRunning(false);
		}
	};

	const accept = async (id: string) => {
		setAccepting(id);
		try {
			const result = await desktopApi.acceptHarnessSkill(id);
			setNotice(`技能通过安全扫描并已采纳：${result.filePath}`);
			await load();
		} catch (error) {
			setNotice(`采纳失败：${error instanceof Error ? error.message : String(error)}`);
		} finally {
			setAccepting(null);
		}
	};

	const runBenchmark = async (experimentId: string) => {
		if (!workspace || !benchmarkManifest.trim()) return;
		setBenchmarking(experimentId);
		try {
			const { report, reportPath } = await desktopApi.runHarnessBenchmark(
				experimentId, benchmarkManifest.trim(), workspace,
			);
			const delta = report.score_delta >= 0 ? "+" : "";
			setNotice(`${report.benchmark_id} 完成：基线 ${(report.baseline_score * 100).toFixed(1)}%，候选 ${(report.candidate_score * 100).toFixed(1)}%，变化 ${delta}${(report.score_delta * 100).toFixed(1)} 个百分点。报告已保存：${reportPath}`);
		} catch (error) {
			setNotice(`基准运行失败：${error instanceof Error ? error.message : String(error)}`);
		} finally {
			setBenchmarking(null);
		}
	};

	return (
		<div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
			<div className="glass-card" style={{ padding: 18 }}>
				<h3 style={{ margin: "0 0 6px", fontSize: 14 }}>技能进化实验</h3>
				<p style={{ margin: "0 0 12px", color: "var(--text-secondary)", fontSize: 12, lineHeight: 1.6 }}>
				运行基线、两个候选技能和一个组合候选，再盲选并反思结果。可添加大小写不敏感的字面文本检查做客观评分（不判断语义）；当前只开放只读任务。每个 agent 阶段最多 60 秒、10 次只读工具调用，结果不会自动写入正式技能库。
				</p>
				<textarea
					value={task}
					onChange={(event) => setTask(event.target.value)}
					placeholder="例如：审查当前工作树的改动并列出具体风险。"
					rows={4}
					maxLength={32000}
					style={{ width: "100%", resize: "vertical", boxSizing: "border-box", padding: 12, borderRadius: 8, border: "1px solid var(--border)", background: "var(--bg-card)", color: "var(--text)", font: "inherit", fontSize: 12.5 }}
				/>
				<div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10, marginTop: 10 }}>
					<label style={{ display: "flex", flexDirection: "column", gap: 5, color: "var(--text-secondary)", fontSize: 11.5 }}>
						必须出现的文本（每行一项）
						<textarea value={mustContain} onChange={(event) => setMustContain(event.target.value)} rows={3} placeholder={"例如：\n结论\n文件路径"} style={{ resize: "vertical", padding: 9, borderRadius: 7, border: "1px solid var(--border)", background: "var(--bg-card)", color: "var(--text)", font: "inherit" }} />
					</label>
					<label style={{ display: "flex", flexDirection: "column", gap: 5, color: "var(--text-secondary)", fontSize: 11.5 }}>
						禁止出现的文本（每行一项）
						<textarea value={mustNotContain} onChange={(event) => setMustNotContain(event.target.value)} rows={3} placeholder={"例如：\n未验证\n暂无证据"} style={{ resize: "vertical", padding: 9, borderRadius: 7, border: "1px solid var(--border)", background: "var(--bg-card)", color: "var(--text)", font: "inherit" }} />
					</label>
				</div>
				<div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: 10, gap: 12 }}>
					<span style={{ fontSize: 11.5, color: "var(--text-tertiary)" }}>工作区：{workspace ? shortWorkspacePath(workspace) : "未选择"} · 只读实验</span>
					<button type="button" className="button primary" onClick={run} disabled={!workspace || !task.trim() || running}>
						{running ? <><RefreshCw size={13} className="spin" /> 正在运行…</> : <><Sparkles size={13} /> 开始实验</>}
					</button>
				</div>
				{notice && <p role="status" style={{ margin: "10px 0 0", fontSize: 12 }}>{notice}</p>}
			</div>
			<div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
				<strong style={{ fontSize: 13 }}>实验记录</strong>
				<button type="button" className="button secondary" onClick={() => void load()} disabled={loading}>
					<RefreshCw size={13} className={loading ? "spin" : undefined} /> 刷新
				</button>
			</div>
			<div className="glass-card" style={{ padding: 16 }}>
				<strong style={{ fontSize: 13 }}>运行 benchmark task pack</strong>
				<p style={{ color: "var(--text-secondary)", fontSize: 11.5, lineHeight: 1.5 }}>选择一个已选出的候选技能，再用 JSON manifest 对基线和候选逐任务对比。最多 8 个只读任务；评分规则不会发送给被测 agent。</p>
				<div style={{ display: "flex", gap: 8 }}>
					<input value={benchmarkManifest} onChange={(event) => setBenchmarkManifest(event.target.value)} placeholder="工作区内 manifest 路径，例如 .aetheros/harness-bench/review.json" style={{ flex: 1, minWidth: 0, padding: 9, borderRadius: 7, border: "1px solid var(--border)", background: "var(--bg-card)", color: "var(--text)", font: "inherit", fontSize: 12 }} />
				</div>
			</div>
			<OfficialBenchmarkPanel experiments={experiments} />
			{experiments.map((experiment) => {
				const selected = experiment.candidates?.find((candidate) => candidate.id === experiment.selected_id);
				return (
					<div key={experiment.id} className="glass-card" style={{ padding: 16 }}>
						<div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10 }}>
							<div>
								<strong style={{ fontSize: 13 }}>{experiment.task_label}</strong>
								<div style={{ color: "var(--text-tertiary)", fontSize: 11, marginTop: 3 }}>状态：{experiment.state} · 选择：{experiment.selected_id ?? "未选择"}</div>
							</div>
							<div style={{ display: "flex", gap: 6 }}>
								{selected && (experiment.state === "selected" || experiment.state === "accepted") && <button type="button" className="button secondary" onClick={() => void runBenchmark(experiment.id)} disabled={!benchmarkManifest.trim() || benchmarking !== null}>{benchmarking === experiment.id ? "运行中…" : "对比 benchmark"}</button>}
								{selected && experiment.state === "selected" && <button type="button" className="button secondary" onClick={() => void accept(experiment.id)} disabled={accepting === experiment.id}>{accepting === experiment.id ? "检查中…" : "采纳选中技能"}</button>}
							</div>
						</div>
						{selected && <p style={{ margin: "10px 0 0", fontSize: 12 }}>{selected.name}: {selected.notes}</p>}
						{experiment.selection_reason && <p style={{ margin: "6px 0 0", fontSize: 12, color: "var(--text-secondary)" }}>盲选理由：{experiment.selection_reason}</p>}
						<details style={{ marginTop: 10 }}>
							<summary style={{ cursor: "pointer", fontSize: 11.5 }}>查看候选技能与试跑证据</summary>
							<div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 10 }}>
								{experiment.candidates?.map((candidate) => {
									const receipt = experiment.probes?.find((probe) => probe.candidate_id === candidate.id);
									return <div key={candidate.id} style={{ padding: 10, borderRadius: 6, background: "var(--bg-muted)", fontSize: 11.5 }}><strong>{candidate.name} · {candidate.dimension}{receipt?.score !== undefined ? ` · 评分 ${(receipt.score * 100).toFixed(0)}%` : ""}</strong><p style={{ whiteSpace: "pre-wrap", margin: "5px 0" }}>{receipt?.summary ?? "暂无试跑记录"}</p><details><summary>查看技能正文</summary><pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{candidate.content}</pre></details></div>;
								})}
							</div>
						</details>
					</div>
				);
			})}
			{!loading && experiments.length === 0 && <p style={{ color: "var(--text-tertiary)", fontSize: 12 }}>还没有实验。先选一个只读、结果可以比较的任务。</p>}
		</div>
	);
}

function OfficialBenchmarkPanel({ experiments }: { experiments: HarnessExperimentView[] }) {
	const [kind, setKind] = useState("job_bench");
	const [repository, setRepository] = useState("");
	const [judgeModel, setJudgeModel] = useState("");
	const [judgeBase, setJudgeBase] = useState("");
	const [tasks, setTasks] = useState<Array<{ id: string; domain: string }>>([]);
	const [taskId, setTaskId] = useState("");
	const [experimentId, setExperimentId] = useState("");
	const [busy, setBusy] = useState(false);
	const [result, setResult] = useState("");
	const eligible = experiments.filter((e) => (e.state === "selected" || e.state === "accepted") && e.selected_id && e.selected_id !== "baseline");
	const activeExperimentId = eligible.some((e) => e.id === experimentId) ? experimentId : eligible[0]?.id || "";
	const config = () => ({ kind, repository, judge_model: judgeModel || undefined, judge_api_base: judgeBase || undefined });
	const discover = async () => {
		setBusy(true);
		try {
			const data = await desktopApi.listOfficialHarnessTasks(config());
			setTasks(data.tasks); setTaskId(data.tasks[0]?.id ?? "");
			setResult(`发现 ${data.tasks.length} 个官方任务。`);
		} catch (error) { setResult(String(error)); }
		finally { setBusy(false); }
	};
	const run = async () => {
		setBusy(true);
		try {
			const data = await desktopApi.runOfficialHarnessBenchmark(activeExperimentId, taskId, config());
			setResult(data.report.outcomes.map((outcome) => `${outcome.variant}: ${outcome.status}${outcome.score ? ` ${(outcome.score.normalized * 100).toFixed(1)}%` : ""}${outcome.reports ? ` ${outcome.reports.map(([, score]) => `${(score.normalized * 100).toFixed(1)}%`).join(", ")}` : ""}${outcome.error ? ` — ${outcome.error}` : ""}`).join("\n") + `\n报告：${data.reportPath}`);
		} catch (error) { setResult(String(error)); }
		finally { setBusy(false); }
	};
	const inputStyle = { padding: 8, borderRadius: 6, border: "1px solid var(--border)", background: "var(--bg-card)", color: "var(--text)", fontSize: 12 };
	return <div className="glass-card" style={{ padding: 16, display: "flex", flexDirection: "column", gap: 9 }}>
		<strong style={{ fontSize: 13 }}>官方 benchmark</strong>
		<p style={{ margin: 0, color: "var(--text-secondary)", fontSize: 12 }}>在独立目录运行 JobBench 或 LAB 任务，并按官方评分规则比较基线与候选。</p>
		<select aria-label="Benchmark" style={inputStyle} value={kind} onChange={(e) => { setKind(e.target.value); setTasks([]); setTaskId(""); }}>
			<option value="job_bench">JobBench</option><option value="lab">LAB</option>
		</select>
		<input aria-label="官方 benchmark 目录" style={inputStyle} value={repository} onChange={(e) => { setRepository(e.target.value); setTasks([]); setTaskId(""); }} placeholder="已安装的官方 benchmark 目录（绝对路径）" />
		<input style={inputStyle} value={judgeModel} onChange={(e) => setJudgeModel(e.target.value)} placeholder="官方 grader 模型 ID" />
		<input style={inputStyle} value={judgeBase} onChange={(e) => setJudgeBase(e.target.value)} placeholder="评分 API base URL（可选）" />
		<button className="button secondary" type="button" onClick={() => void discover()} disabled={busy || !repository.trim()}>读取官方任务</button>
		<select aria-label="官方任务" style={inputStyle} value={taskId} onChange={(e) => setTaskId(e.target.value)}><option value="">选择官方任务</option>{tasks.map((task) => <option key={task.id} value={task.id}>{task.domain} · {task.id}</option>)}</select>
		<select aria-label="对比候选技能" style={inputStyle} value={activeExperimentId} onChange={(e) => setExperimentId(e.target.value)}>{eligible.length === 0 && <option value="">先选出一个候选技能</option>}{eligible.map((e) => <option key={e.id} value={e.id}>{e.task_label}</option>)}</select>
		<button className="button primary" type="button" onClick={() => void run()} disabled={busy || !taskId || eligible.length === 0}>{busy ? "运行中…" : "运行官方对比"}</button>
		{result && <p role="status" style={{ fontSize: 12, whiteSpace: "pre-wrap", overflowWrap: "anywhere", margin: 0 }}>{result}</p>}
	</div>;
}
