import React, { useState } from "react";
import {
	AlertCircle,
	ArrowRight,
	Bot,
	BrainCircuit,
	Check,
	CheckCircle2,
	ChevronDown,
	Circle,
	Folder,
	Play,
	RefreshCw,
	Shield,
	Sparkles,
	Target,
	Terminal,
	Zap,
} from "../../icons.tsx";
import { MarkdownText } from "../../../lib/markdown";
import { Badge } from "@/components/ui/notchset/badge";

/**
 * 5.1 Context Reconstruction Card
 * 用户无需重新解释昨天发生的事情，智能体自动恢复长程目标与上下文上下文。
 */
export function ContextReconstructionCard({
	goalTitle = "",
	progress = 0,
	completedSteps = [],
	nextSteps = [],
	onNextClick,
}: {
	goalTitle?: string;
	progress?: number;
	completedSteps?: string[];
	nextSteps?: string[];
	onNextClick?: (step: string) => void;
}) {
	return (
		<div className="pa-context-card">
			<div className="pa-context-card-header">
				<span className="pa-context-goal-title">当前目标: {goalTitle}</span>
				<div className="pa-context-progress-wrap">
					<div className="pa-context-progress-bar">
						<div className="pa-context-progress-fill" style={{ width: `${progress}%` }} />
					</div>
					<span className="pa-context-progress-num">{progress}%</span>
				</div>
			</div>
			<div className="pa-context-card-body">
				<div className="pa-context-col">
					<div className="pa-context-col-title">已完成</div>
					<div className="pa-context-step-list">
						{completedSteps.map((step) => (
							<div key={step} className="pa-context-step-item completed">
								<div className="pa-step-icon check">
									<Check size={11} />
								</div>
								<span>{step}</span>
							</div>
						))}
					</div>
				</div>
				<div className="pa-context-col divider">
					<div className="pa-context-col-title">下一步</div>
					<div className="pa-context-step-list">
						{nextSteps.map((step) => (
							<div
								key={step}
								className="pa-context-step-item next"
								onClick={() => onNextClick?.(step)}
							>
								<div className="pa-step-icon circle" />
								<span>{step}</span>
							</div>
						))}
					</div>
				</div>
			</div>
		</div>
	);
}


/**
 * 结构化交付成果物模型
 */
export interface ParsedOutcome {
	isStructured: boolean;
	deliverablesTitle?: string;
	deliverables: string[];
	notesTitle?: string;
	notes: string[];
	verificationTitle?: string;
	verificationText?: string;
	actionPills: string[];
	proposalQuestion?: string;
	proposalOptions?: { label: string; text: string; primary?: boolean }[];
	unmatchedText?: string;
}

/**
 * 智能解析智能体回复中的结构化交付与决策内容
 */
export function parseAgentOutcome(rawText: string): ParsedOutcome | null {
	if (!rawText || rawText.trim().length === 0) return null;

	const trimmed = rawText.trim();
	let deliverables: string[] = [];
	let deliverablesTitle = "交付成果与系统变更";
	let notes: string[] = [];
	let notesTitle = "系统运行态说明";
	let verificationTitle = "即刻验证方式";
	let verificationText = "";
	const actionPills: string[] = [];
	let proposalQuestion = "";
	let proposalOptions: { label: string; text: string; primary?: boolean }[] | undefined;

	// 1. 匹配 Deliverables ("做了什么" / "交付成果" / "完成内容")
	const deliverablesMatch = trimmed.match(
		/(?:^|\n)(?:###?\s*|\*\*\s*)(做了什么|交付成果|完成内容|执行结果|变更记录)(?:\*\*|:|：)?\s*\n([\s\S]*?)(?=(?:\n###?\s*|\n\*\*\s*|\n要不要我|\n是否需要|$))/i
	);
	if (deliverablesMatch) {
		deliverablesTitle = deliverablesMatch[1].trim();
		const lines = deliverablesMatch[2].split("\n").map((l) => l.trim()).filter(Boolean);
		deliverables = lines.map((l) => l.replace(/^(?:\d+\.|\-|\*)\s*/, "").trim()).filter(Boolean);
	}

	// 2. 匹配 Notes ("两点说明" / "说明" / "注意事项")
	const notesMatch = trimmed.match(
		/(?:^|\n)(?:###?\s*|\*\*\s*)((?:\d+点)?说明|注意事项|运行态说明|补充说明)(?:\*\*|:|：)?\s*\n([\s\S]*?)(?=(?:\n###?\s*|\n\*\*\s*|\n要不要我|\n是否需要|$))/i
	);
	if (notesMatch) {
		notesTitle = notesMatch[1].trim();
		const lines = notesMatch[2].split("\n").map((l) => l.trim()).filter(Boolean);
		notes = lines.map((l) => l.replace(/^(?:\d+\.|\-|\*)\s*/, "").trim()).filter(Boolean);
	}

	// 3. 匹配 Verification ("验证方式" / "如何验证")
	const verifyMatch = trimmed.match(
		/(?:^|\n)(?:###?\s*|\*\*\s*)(验证方式|如何验证|验证|测试方式)(?:\*\*|:|：)?\s*\n([\s\S]*?)(?=(?:\n###?\s*|\n\*\*\s*|\n要不要我|\n是否需要|$))/i
	);
	if (verifyMatch) {
		verificationTitle = verifyMatch[1].trim();
		verificationText = verifyMatch[2].trim();

		// 从验证文本中抽取带引号的指令，如 "用 radare2 分析这个二进制" 或 “反编译这个 APK”
		const quoteMatches = verificationText.matchAll(/(?:["“])([^"”\n]{4,40})(?:["”])/g);
		for (const q of quoteMatches) {
			if (q[1] && !actionPills.includes(q[1])) {
				actionPills.push(q[1]);
			}
		}
	}

	// 4. 匹配 Proposal / 决策询问 ("要不要我把...存成 skill?" 或 "是否需要...")
	const proposalMatch = trimmed.match(
		/(?:^|\n)(要不要我(?:把)?[\s\S]*?\?|是否需要我[\s\S]*?\?|建议下一步[\s\S]*?(?:\?|。))/i
	);
	if (proposalMatch) {
		proposalQuestion = proposalMatch[1].trim();
		if (/skill/i.test(proposalQuestion)) {
			proposalOptions = [
				{ label: "⚡ 立即存为全局 Skill (推荐)", text: "确认，请将这套流程整理并固化为全局 Skill。", primary: true },
				{ label: "📁 仅记入当前项目经验", text: "仅将该流程记录在当前项目的 ops 文档中。" },
				{ label: "✕ 暂不处理", text: "暂不处理，继续下一步。" },
			];
		} else if (/commit|提交|git/i.test(proposalQuestion)) {
			proposalOptions = [
				{ label: "⚡ 确认提交代码 (推荐)", text: "确认，请执行 git commit 并附带规范说明。", primary: true },
				{ label: "🔍 先查看详细 Diff", text: "请先展示详细的代码变更 diff。" },
				{ label: "✕ 暂不提交", text: "暂不提交当前代码变更。" },
			];
		} else {
			proposalOptions = [
				{ label: "✓ 确认执行 (Proceed)", text: "好的，请继续执行该提议。", primary: true },
				{ label: "✕ 暂不处理 (Skip)", text: "暂不处理该提议，继续当前任务。" },
			];
		}
	}

	// 判断是否构成结构化交付物
	const isStructured = deliverables.length > 0 || (notes.length > 0 && actionPills.length > 0) || Boolean(proposalQuestion && deliverables.length > 0);
	if (!isStructured) return null;

	return {
		isStructured: true,
		deliverablesTitle,
		deliverables,
		notesTitle,
		notes,
		verificationTitle,
		verificationText,
		actionPills,
		proposalQuestion,
		proposalOptions,
	};
}

function HighlightedRichText({ text }: { text: string }) {
	// 拆分冒号前缀如 "定位根因:"
	const colonMatch = text.match(/^([^:：]+[:：])\s*(.*)$/);
	let prefix = "";
	let body = text;
	if (colonMatch) {
		prefix = colonMatch[1];
		body = colonMatch[2];
	}

	// 拆分反引号代码段 `code`
	const parts = body.split(/(`[^`]+`)/);

	return (
		<span>
			{prefix && <strong style={{ color: "#f8fafc", marginRight: 4 }}>{prefix}</strong>}
			{parts.map((p, idx) => {
				if (p.startsWith("`") && p.endsWith("`")) {
					const code = p.slice(1, -1);
					return (
						<code
							key={idx}
							style={{
								padding: "1px 5px",
								borderRadius: "4px",
								fontSize: "11px",
								background: "rgba(245, 158, 11, 0.12)",
								color: "#fbbf24",
								border: "1px solid rgba(245, 158, 11, 0.2)",
								fontFamily: "var(--font-mono, monospace)",
								margin: "0 2px",
							}}
						>
							{code}
						</code>
					);
				}
				return <span key={idx} style={{ color: "#cbd5e1" }}>{p}</span>;
			})}
		</span>
	);
}

/**
 * Personal Agent OS 结构化任务交付看板 (Agent Outcome & Action Workspace Card)
 */
export function AgentOutcomeCard({
	outcome,
	onActionRun,
	onDecisionChoose,
}: {
	outcome: ParsedOutcome;
	onActionRun?: (actionText: string) => void;
	onDecisionChoose?: (decisionText: string) => void;
}) {
	return (
		<div
			className="agent-outcome-card"
			style={{
				display: "flex",
				flexDirection: "column",
				gap: "14px",
				margin: "8px 0 16px",
				padding: "18px 20px",
				background: "rgba(13, 20, 36, 0.8)",
				border: "1px solid rgba(255, 255, 255, 0.09)",
				borderRadius: "14px",
				backdropFilter: "blur(20px)",
				boxShadow: "0 8px 32px rgba(0, 0, 0, 0.35)",
				fontSize: "12.5px",
			}}
		>
			{/* Top Header Banner */}
			<div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", borderBottom: "1px solid rgba(255, 255, 255, 0.06)", paddingBottom: "12px" }}>
				<div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
					<div
						style={{
							width: "22px",
							height: "22px",
							borderRadius: "6px",
							background: "var(--accent)",
							display: "flex",
							alignItems: "center",
							justifyContent: "center",
							color: "#fff",
						}}
					>
						<Zap size={13} />
					</div>
					<span style={{ fontSize: "12px", fontWeight: 700, color: "#f8fafc", letterSpacing: "0.5px" }}>
						MISSION DELIVERED · 任务交付与系统变更
					</span>
				</div>
				<span
					style={{
						fontSize: "11px",
						padding: "2px 8px",
						borderRadius: "4px",
						background: "rgba(16, 185, 129, 0.12)",
						color: "#10b981",
						fontWeight: 600,
						border: "1px solid rgba(16, 185, 129, 0.2)",
					}}
				>
					● 交付已验证 (Verified)
				</span>
			</div>

			{/* Deliverables Section */}
			{outcome.deliverables.length > 0 && (
				<div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
					<div style={{ fontSize: "11.5px", fontWeight: 700, color: "#94a3b8", display: "flex", alignItems: "center", gap: "6px" }}>
						<Check size={13} color="#10b981" />
						<span>{outcome.deliverablesTitle}</span>
					</div>
					<div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
						{outcome.deliverables.map((item, idx) => (
							<div
								key={idx}
								style={{
									display: "flex",
									alignItems: "flex-start",
									gap: "8px",
									background: "rgba(255, 255, 255, 0.025)",
									padding: "8px 12px",
									borderRadius: "8px",
									border: "1px solid rgba(255, 255, 255, 0.04)",
									lineHeight: "1.5",
								}}
							>
								<span
									style={{
										minWidth: "18px",
										height: "18px",
										borderRadius: "50%",
										background: "rgba(16, 185, 129, 0.15)",
										color: "#10b981",
										display: "flex",
										alignItems: "center",
										justifyContent: "center",
										fontSize: "10.5px",
										fontWeight: 700,
										marginTop: "1px",
									}}
								>
									{idx + 1}
								</span>
								<div style={{ flex: 1 }}>
									<HighlightedRichText text={item} />
								</div>
							</div>
						))}
					</div>
				</div>
			)}

			{/* Notes Section */}
			{outcome.notes.length > 0 && (
				<div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
					<div style={{ fontSize: "11.5px", fontWeight: 700, color: "#94a3b8", display: "flex", alignItems: "center", gap: "6px" }}>
						<Sparkles size={13} color="#38bdf8" />
						<span>{outcome.notesTitle}</span>
					</div>
					<div style={{ display: "flex", flexDirection: "column", gap: "5px" }}>
						{outcome.notes.map((note, idx) => {
							const isSuccess = /无需重启|自动生效|已通过|正常/i.test(note);
							const isWarning = /悬空|未安装|注意|待补/i.test(note);
							const indicatorColor = isSuccess ? "#10b981" : isWarning ? "#eab308" : "#38bdf8";
							return (
								<div
									key={idx}
									style={{
										display: "flex",
										alignItems: "center",
										gap: "8px",
										background: "rgba(255, 255, 255, 0.02)",
										padding: "6px 12px",
										borderRadius: "6px",
										borderLeft: `2px solid ${indicatorColor}`,
										lineHeight: "1.4",
									}}
								>
									<span style={{ color: indicatorColor, fontSize: "10px" }}>●</span>
									<div style={{ flex: 1 }}>
										<HighlightedRichText text={note} />
									</div>
								</div>
							);
						})}
					</div>
				</div>
			)}

			{/* Verification & Action Pills */}
			{(outcome.verificationText || outcome.actionPills.length > 0) && (
				<div style={{ display: "flex", flexDirection: "column", gap: "8px", background: "rgba(56, 189, 248, 0.04)", padding: "10px 14px", borderRadius: "10px", border: "1px solid rgba(56, 189, 248, 0.12)" }}>
					<div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
						<span style={{ fontSize: "11px", fontWeight: 700, color: "#38bdf8", textTransform: "uppercase" }}>
							{outcome.verificationTitle}
						</span>
						<span style={{ fontSize: "10.5px", color: "#64748b" }}>点击下方指令一键填入验证</span>
					</div>
					{outcome.verificationText && (
						<p style={{ margin: 0, color: "#94a3b8", fontSize: "12px", lineHeight: "1.5" }}>
							{outcome.verificationText}
						</p>
					)}
					{outcome.actionPills.length > 0 && (
						<div style={{ display: "flex", flexWrap: "wrap", gap: "8px", marginTop: "4px" }}>
							{outcome.actionPills.map((pill, idx) => (
								<button
									key={idx}
									type="button"
									onClick={() => onActionRun?.(pill)}
									style={{
										display: "flex",
										alignItems: "center",
										gap: "6px",
										padding: "6px 12px",
										background: "rgba(56, 189, 248, 0.1)",
										border: "1px solid rgba(56, 189, 248, 0.3)",
										borderRadius: "6px",
										color: "#e0f2fe",
										fontSize: "12px",
										fontWeight: 500,
										cursor: "pointer",
										transition: "all 0.15s ease",
									}}
									onMouseEnter={(e) => {
										e.currentTarget.style.background = "rgba(56, 189, 248, 0.2)";
										e.currentTarget.style.borderColor = "#38bdf8";
									}}
									onMouseLeave={(e) => {
										e.currentTarget.style.background = "rgba(56, 189, 248, 0.1)";
										e.currentTarget.style.borderColor = "rgba(56, 189, 248, 0.3)";
									}}
								>
									<Play size={11} color="#38bdf8" />
									<span>{pill}</span>
								</button>
							))}
						</div>
					)}
				</div>
			)}

			{/* Interactive Proposal Card */}
			{outcome.proposalQuestion && (
				<div
					style={{
						display: "flex",
						flexDirection: "column",
						gap: "10px",
						background: "rgba(249, 115, 22, 0.05)",
						border: "1px solid rgba(249, 115, 22, 0.2)",
						borderRadius: "10px",
						padding: "12px 14px",
					}}
				>
					<div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
						<Sparkles size={13} color="var(--accent)" />
						<span style={{ fontSize: "11px", fontWeight: 700, color: "var(--accent)", textTransform: "uppercase" }}>
							PROPOSAL & DECISION · 智能体提议待裁决
						</span>
					</div>
					<p style={{ margin: 0, fontSize: "12.5px", color: "#f8fafc", fontWeight: 500, lineHeight: "1.5" }}>
						{outcome.proposalQuestion}
					</p>
					{outcome.proposalOptions && (
						<div style={{ display: "flex", flexWrap: "wrap", gap: "8px", marginTop: "4px" }}>
							{outcome.proposalOptions.map((opt, idx) => (
								<button
									key={idx}
									type="button"
									onClick={() => onDecisionChoose?.(opt.text)}
									style={{
										padding: "7px 14px",
										borderRadius: "6px",
										fontSize: "12px",
										fontWeight: opt.primary ? 600 : 400,
										background: opt.primary
											? "var(--accent)"
											: "rgba(255, 255, 255, 0.05)",
										color: opt.primary ? "#fff" : "#cbd5e1",
										border: opt.primary ? "none" : "1px solid rgba(255, 255, 255, 0.1)",
										cursor: "pointer",
										boxShadow: opt.primary ? "0 2px 8px var(--accent-soft)" : "none",
										transition: "all 0.15s ease",
									}}
									onMouseEnter={(e) => {
										if (!opt.primary) e.currentTarget.style.background = "rgba(255, 255, 255, 0.1)";
									}}
									onMouseLeave={(e) => {
										if (!opt.primary) e.currentTarget.style.background = "rgba(255, 255, 255, 0.05)";
									}}
								>
									{opt.label}
								</button>
							))}
						</div>
					)}
				</div>
			)}
		</div>
	);
}

/**
 * 通用「结论简报」解析结果。
 * 覆盖 `parseAgentOutcome` 覆盖不到的分析 / 建议 / 问答型回复。
 */
export interface AnswerBrief {
	isStructured: boolean;
	status: "done" | "working" | "confirm" | "blocked";
	tldr: string;
	points: string[];
	suggestions: string[];
	body: string;
}

function stripBriefMarkup(s: string): string {
	return s
		.replace(/^[\s>*#\-]+/, "")
		.replace(/\*\*/g, "")
		.replace(/`/g, "")
		.replace(/^[\s、.：:]+/, "")
		.trim();
}

/**
 * 把分析 / 建议 / 问答型回复结构化为 TL;DR + 要点 + 建议 + 折叠正文。
 * 判定过窄时返回 null（真正的短对话保持轻气泡，不强套卡片）。
 */
export function parseAnswerBrief(rawText: string): AnswerBrief | null {
	if (!rawText) return null;
	const trimmed = rawText.trim();
	// 短对话不套卡片
	if (trimmed.length < 45) return null;

	const lines = trimmed.split("\n");

	// 1. TL;DR —— 优先显式总结句式
	let tldr = "";
	const tldrPattern = /(?:一句话总结|一句话概括|结论是|结论|总之|简而言之|核心是|要点是|总结)[：:]\s*(.+)/;
	for (const l of lines) {
		const m = stripBriefMarkup(l).match(tldrPattern);
		if (m && m[1]) {
			tldr = stripBriefMarkup(m[1]).slice(0, 120);
			break;
		}
	}
	// 兜底：首段首句
	if (!tldr) {
		const firstPara = trimmed.split(/\n\s*\n/)[0]?.trim() ?? "";
		const firstSentence = (firstPara.split(/(?<=[。！？.!?])/)[0] ?? firstPara).trim();
		if (
			firstSentence.length >= 8 &&
			firstSentence.length <= 90 &&
			!/^[#*\-\d]/.test(firstSentence)
		) {
			tldr = stripBriefMarkup(firstSentence).slice(0, 120);
		}
	}

	// 2. 要点 —— 所有 bullet 行
	const points: string[] = [];
	for (const l of lines) {
		const m = l.trim().match(/^(?:[-*•]|\d+[.、)])\s+(.+)$/);
		if (m && m[1]) {
			const cleaned = stripBriefMarkup(m[1]);
			if (cleaned.length >= 4 && !points.includes(cleaned)) points.push(cleaned);
		}
		if (points.length >= 6) break;
	}

	// 3. 建议 —— 显式建议句式
	const suggestions: string[] = [];
	const suggestPattern = /(?:建议|下一步|你可以|推荐|不妨|可以尝试)[：:]?\s*(.+)/;
	for (const l of lines) {
		const m = stripBriefMarkup(l).match(suggestPattern);
		if (m && m[1]) {
			const s = stripBriefMarkup(m[1]).replace(/[。！!]+$/, "").slice(0, 40);
			if (s.length >= 4 && !suggestions.includes(s)) suggestions.push(s);
		}
		if (suggestions.length >= 3) break;
	}

	// 结构化判定：既无结论又无明显要点 → 保持轻气泡
	if (!tldr && points.length < 2) return null;

	// 4. 状态推断
	let status: AnswerBrief["status"] = "done";
	if (/(待确认|请确认|需要你|是否(?:开始|需要|要)|要不要|请你决定|等待确认)/.test(trimmed)) {
		status = "confirm";
	} else if (/(进行中|正在|尚未完成|待办|下一步)/.test(trimmed)) {
		status = "working";
	} else if (/(受阻|失败|无法|错误|阻塞|中断)/.test(trimmed)) {
		status = "blocked";
	}

	return { isStructured: true, status, tldr, points, suggestions, body: trimmed };
}


const BRIEF_STATUS_META: Record<AnswerBrief["status"], { label: string; tone: "ready" | "running" | "attention" | "review" }> = {
	done: { label: "已完成", tone: "ready" },
	working: { label: "进行中", tone: "running" },
	confirm: { label: "待确认", tone: "attention" },
	blocked: { label: "受阻", tone: "attention" },
};

/**
 * 通用「结论简报」卡片：结论先行 + 要点 + 建议 chips + 折叠正文。
 * 全程使用语义化主题变量，8 套主题自适应。
 */
export function AnswerBriefCard({
	brief,
	onSuggestion,
}: {
	brief: AnswerBrief;
	onSuggestion?: (text: string) => void;
}) {
	const [expanded, setExpanded] = useState(false);
	const meta = BRIEF_STATUS_META[brief.status];

	return (
		<div
			data-notchset
			className="mb-3 flex flex-col gap-3 border border-solid border-[var(--notchset-rule)] bg-[var(--notchset-tool)] p-4 text-foreground"
		>
			<div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
				<Badge variant="outline">ANSWER</Badge>
				<span className="font-mono text-[10px] tracking-[0.14em] text-muted-foreground">结论简报</span>
				<span className="ms-auto">
					<Badge tone={meta.tone}>{meta.label}</Badge>
				</span>
			</div>

			{brief.tldr && <div className="text-[14px] leading-relaxed font-semibold">{brief.tldr}</div>}

			{brief.points.length > 0 && (
				<div className="flex flex-col gap-1.5">
					{brief.points.map((p, i) => (
						<div key={i} className="flex gap-2 text-[12.5px] leading-relaxed text-muted-foreground">
							<span className="flex-none font-mono text-[10px] text-[var(--nb-signal-text)]">
								{String(i + 1).padStart(2, "0")}
							</span>
							<span>{p}</span>
						</div>
					))}
				</div>
			)}

			{brief.suggestions.length > 0 && (
				<div className="flex flex-wrap items-center gap-2">
					<span className="font-mono text-[10px] tracking-[0.1em] text-muted-foreground">NEXT</span>
					{brief.suggestions.map((s, i) => (
						<button
							key={i}
							type="button"
							onClick={() => onSuggestion?.(s)}
							className="cursor-pointer border border-solid border-border px-2.5 py-1 font-mono text-[10px] tracking-[0.08em] text-foreground uppercase transition-colors hover:border-foreground hover:bg-accent"
						>
							{s}
						</button>
					))}
				</div>
			)}

			{brief.body && (
				<div className="border-t border-solid border-border pt-2.5">
					<button
						type="button"
						onClick={() => setExpanded((v) => !v)}
						className="flex cursor-pointer items-center gap-1.5 bg-transparent p-0 font-mono text-[10px] tracking-[0.1em] text-muted-foreground uppercase transition-colors hover:text-foreground"
					>
						<ChevronDown
							size={12}
							className="transition-transform duration-200"
							style={{ transform: expanded ? "rotate(180deg)" : "none" }}
						/>
						{expanded ? "收起完整回答" : "展开完整回答"}
					</button>
					{expanded && (
						// The card is a [data-notchset] scope, which remaps --accent to
						// the Notchset palette. The legacy Markdown pipeline colours
						// inline code with var(--accent), so restore the app's own value
						// for the body only.
						<div
							className="mt-2.5"
							style={
								{
									"--accent": "var(--app-accent)",
									"--accent-soft": "var(--app-accent-soft)",
								} as React.CSSProperties
							}
						>
							<MarkdownText text={brief.body} />
						</div>
					)}
				</div>
			)}
		</div>
	);
}
