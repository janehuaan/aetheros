import { memo, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import {
	Activity,
	Check,
	ChevronDown,
	ChevronUp,
	Copy,
	FileText,
	Globe,
	Hash,
	ListTodo,
	Play,
	Search,
	Send,
	Terminal,
} from "../components/icons";
import { parseFileLink, useFilePreview, type ParsedFileLink } from "./file-links";
import { highlightCodeLine } from "./code-highlight";
import { isSafeInlineMathBody, latexToMathML } from "./math-render";
import {
	extractTableChartData,
	isWidgetFenceLang,
	parseMermaidFlowchart,
	parseWidgetSpec,
	useMessageInteraction,
} from "./message-interactions";
import {
	ChartWidgetCard,
	HtmlSandboxWidget,
	MermaidFlowchartBlock,
	RichWidgetBlock,
	WidgetStreamingPlaceholder,
} from "../components/surfaces/chat/message-widgets";

const SHELL_LANGS = new Set(["bash", "sh", "zsh", "shell", "fish", "console"]);
const PREVIEWABLE_LANGS = new Set(["html", "htm", "svg"]);
const COLLAPSE_LINE_THRESHOLD = 18;

function CodeBlock({
	code,
	lang,
	closed = true,
	streaming = false,
}: {
	code: string;
	lang?: string;
	closed?: boolean;
	streaming?: boolean;
}) {
	const interaction = useMessageInteraction();
	const [copied, setCopied] = useState(false);
	const [collapsed, setCollapsed] = useState(false);
	const lines = useMemo(() => code.split("\n"), [code]);
	const [showLineNumbers, setShowLineNumbers] = useState(() => lines.length >= 3);
	const normalizedLang = (lang ?? "").trim().toLowerCase();

	// 1. Declarative Aether rich interactive widgets (metrics / chart / choice / steps / cards / html)
	if (isWidgetFenceLang(normalizedLang)) {
		if (!closed && streaming) {
			return <WidgetStreamingPlaceholder label="正在生成交互组件…" />;
		}
		const spec = parseWidgetSpec(normalizedLang, code);
		if (spec) {
			return <RichWidgetBlock spec={spec} />;
		}
	}

	// 2. Mermaid flowcharts rendered as interactive SVG
	if (normalizedLang === "mermaid") {
		if (!closed && streaming) {
			return <WidgetStreamingPlaceholder label="正在绘制流程图…" />;
		}
		const flow = parseMermaidFlowchart(code);
		if (flow) {
			return <MermaidFlowchartBlock flow={flow} rawCode={code} />;
		}
	}

	// 3. HTML / SVG inline sandboxed preview with source toggle
	if (PREVIEWABLE_LANGS.has(normalizedLang) && (closed || !streaming) && code.trim().length > 10) {
		return (
			<HtmlSandboxWidget
				html={code}
				lang={normalizedLang}
				defaultView="preview"
				initialHeight={normalizedLang === "svg" ? 180 : 240}
			/>
		);
	}

	const isLong = lines.length > COLLAPSE_LINE_THRESHOLD;
	const isShell = SHELL_LANGS.has(normalizedLang);

	const handleCopy = () => {
		void navigator.clipboard.writeText(code).then(() => {
			setCopied(true);
			setTimeout(() => setCopied(false), 1600);
		});
	};

	const handleRunShell = (e: React.MouseEvent) => {
		const trimmed = code.trim();
		if (!trimmed) return;
		const prompt = `请执行以下命令并汇报结果：\n\`\`\`${normalizedLang || "bash"}\n${trimmed}\n\`\`\``;
		if (e.altKey || e.shiftKey) {
			interaction?.onPrefillPrompt?.(prompt);
		} else {
			interaction?.onSendPrompt?.(prompt);
		}
	};

	const displayedLines = isLong && collapsed ? lines.slice(0, 10) : lines;

	return (
		<div className={`md-code-block ${isLong && collapsed ? "is-collapsed" : ""}`}>
			<div className="md-code-header">
				<div className="md-code-header-left">
					<div className="md-code-dots" aria-hidden="true">
						<span className="md-code-dot red" />
						<span className="md-code-dot yellow" />
						<span className="md-code-dot green" />
					</div>
					<div className="md-code-badge">
						<Terminal size={12} className="md-code-terminal-icon" />
						<span className="md-code-lang">{lang || "code"}</span>
					</div>
					{lines.length > 1 && <span className="md-code-linecount">{lines.length} 行</span>}
				</div>
				<div className="md-code-actions">
					{lines.length > 1 && (
						<button
							type="button"
							className={`md-code-action-btn ${showLineNumbers ? "active" : ""}`}
							onClick={() => setShowLineNumbers((v) => !v)}
							title={showLineNumbers ? "隐藏行号" : "显示行号"}
							aria-pressed={showLineNumbers}
						>
							<Hash size={11} />
						</button>
					)}
					{isShell && interaction?.onSendPrompt && (
						<button
							type="button"
							className="md-code-action-btn run"
							onClick={handleRunShell}
							title="点击让助手执行（按住 Option/Shift 填入输入框）"
						>
							<Play size={11} />
							<span>执行</span>
						</button>
					)}
					{isLong && (
						<button
							type="button"
							className="md-code-action-btn"
							onClick={() => setCollapsed((v) => !v)}
							title={collapsed ? "展开全部代码" : "折叠长代码块"}
						>
							{collapsed ? <ChevronDown size={11} /> : <ChevronUp size={11} />}
							<span>{collapsed ? "展开" : "折叠"}</span>
						</button>
					)}
					<button
						type="button"
						className={`md-code-copy-btn ${copied ? "copied" : ""}`}
						onClick={handleCopy}
						title="复制代码"
					>
						{copied ? <Check size={12} /> : <Copy size={12} />}
						<span>{copied ? "已复制" : "复制"}</span>
					</button>
				</div>
			</div>
			<pre className={`md-code${showLineNumbers && lines.length > 1 ? " has-line-numbers" : ""}`}>
				<code>
					{displayedLines.map((lineText, idx) => {
						const tokens = highlightCodeLine(lineText, normalizedLang);
						return (
							<span className="md-code-line" key={idx}>
								{showLineNumbers && lines.length > 1 && (
									<span className="md-code-ln" aria-hidden="true">{idx + 1}</span>
								)}
								<span className="md-code-line-text">
									{tokens.map((tok, ti) =>
										tok.kind === "plain" ? (
											tok.text
										) : (
											<span key={ti} className={`hl-${tok.kind}`}>{tok.text}</span>
										),
									)}
								</span>
								{idx < displayedLines.length - 1 ? "\n" : null}
							</span>
						);
					})}
				</code>
			</pre>
			{isLong && collapsed && (
				<button
					type="button"
					className="md-code-expand-bar"
					onClick={() => setCollapsed(false)}
				>
					<ChevronDown size={12} />
					<span>展开剩余 {lines.length - 10} 行代码</span>
				</button>
			)}
		</div>
	);
}

function InteractiveTable({ headers, rows }: { headers: string[]; rows: string[][] }) {
	const [sortCol, setSortCol] = useState<number | null>(null);
	const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");
	const [filter, setFilter] = useState("");
	const [view, setView] = useState<"table" | "chart">("table");
	const [copiedCsv, setCopiedCsv] = useState(false);

	const chartData = useMemo(() => extractTableChartData(headers, rows), [headers, rows]);

	const visibleRows = useMemo(() => {
		const q = filter.trim().toLowerCase();
		let list = q
			? rows.filter((row) => row.some((cell) => cell.toLowerCase().includes(q)))
			: [...rows];

		if (sortCol !== null) {
			list.sort((a, b) => {
				const rawA = (a[sortCol] ?? "").replace(/[,%¥$€£\s**`]/g, "");
				const rawB = (b[sortCol] ?? "").replace(/[,%¥$€£\s**`]/g, "");
				const numA = Number(rawA);
				const numB = Number(rawB);
				let cmp = 0;
				if (rawA !== "" && rawB !== "" && Number.isFinite(numA) && Number.isFinite(numB)) {
					cmp = numA - numB;
				} else {
					cmp = (a[sortCol] ?? "").localeCompare(b[sortCol] ?? "", "zh-CN", { numeric: true });
				}
				return sortDir === "asc" ? cmp : -cmp;
			});
		}
		return list;
	}, [rows, filter, sortCol, sortDir]);

	const toggleSort = (colIdx: number) => {
		if (sortCol !== colIdx) {
			setSortCol(colIdx);
			setSortDir("asc");
		} else if (sortDir === "asc") {
			setSortDir("desc");
		} else {
			setSortCol(null);
		}
	};

	const copyCsv = () => {
		const esc = (cell: string) => {
			const clean = cell.replace(/\*\*|`/g, "");
			return /[",\n]/.test(clean) ? `"${clean.replace(/"/g, '""')}"` : clean;
		};
		const csv = [headers.map(esc).join(","), ...visibleRows.map((r) => r.map(esc).join(","))].join("\n");
		void navigator.clipboard.writeText(csv).then(() => {
			setCopiedCsv(true);
			setTimeout(() => setCopiedCsv(false), 1500);
		});
	};

	if (view === "chart" && chartData) {
		return (
			<div className="mw-table-chart-switch">
				<div className="mw-table-toolbar">
					<span className="mw-table-meta">
						<Activity size={11} />
						<span>{chartData.valueHeader} · 图表视图</span>
					</span>
					<div className="mw-toolbar">
						<div className="mw-segmented" role="tablist" aria-label="表格或图表">
							<button type="button" role="tab" aria-selected={false} onClick={() => setView("table")}>
								表格
							</button>
							<button type="button" role="tab" aria-selected={true} className="active" onClick={() => setView("chart")}>
								柱状图
							</button>
						</div>
					</div>
				</div>
				<ChartWidgetCard
					chartType="bar"
					title={`${chartData.labelHeader} × ${chartData.valueHeader}`}
					unit={chartData.unit}
					data={chartData.data}
				/>
			</div>
		);
	}

	return (
		<div className="md-table-card">
			<div className="mw-table-toolbar">
				<span className="mw-table-meta">
					{visibleRows.length === rows.length ? `${rows.length} 行` : `${visibleRows.length} / ${rows.length} 行`}
				</span>
				<div className="mw-toolbar">
					{rows.length >= 5 && (
						<label className="mw-table-search">
							<Search size={11} />
							<input
								type="text"
								value={filter}
								placeholder="筛选行…"
								aria-label="筛选表格"
								onChange={(e) => setFilter(e.target.value)}
							/>
						</label>
					)}
					{chartData && (
						<div className="mw-segmented" role="tablist" aria-label="表格或图表">
							<button type="button" role="tab" aria-selected={true} className="active" onClick={() => setView("table")}>
								表格
							</button>
							<button type="button" role="tab" aria-selected={false} onClick={() => setView("chart")}>
								柱状图
							</button>
						</div>
					)}
					<button type="button" className="mw-mini-btn" onClick={copyCsv} title="复制为 CSV">
						{copiedCsv ? <Check size={11} /> : <Copy size={11} />}
						<span>{copiedCsv ? "已复制" : "CSV"}</span>
					</button>
				</div>
			</div>
			<div className="md-table-wrap">
				<table className="md-table">
					<thead>
						<tr>
							{headers.map((cell, cellIndex) => {
								const isSorted = sortCol === cellIndex;
								return (
									<th key={cellIndex}>
										<button
											type="button"
											className={`md-table-sort-btn ${isSorted ? "sorted" : ""}`}
											onClick={() => toggleSort(cellIndex)}
											title="点击按此列排序"
										>
											<span>{renderInline(cell)}</span>
											<span className="md-table-sort-arrow" aria-hidden="true">
												{isSorted ? (sortDir === "asc" ? "▲" : "▼") : "⇅"}
											</span>
										</button>
									</th>
								);
							})}
						</tr>
					</thead>
					<tbody>
						{visibleRows.length === 0 ? (
							<tr>
								<td colSpan={headers.length} className="md-table-empty">
									没有匹配「{filter}」的数据行
								</td>
							</tr>
						) : (
							visibleRows.map((row, rowIndex) => (
								<tr key={rowIndex}>
									{row.map((cell, cellIndex) => (
										<td key={cellIndex}>{renderInline(cell)}</td>
									))}
								</tr>
							))
						)}
					</tbody>
				</table>
			</div>
		</div>
	);
}

function InteractiveTaskList({
	items,
	showCaret,
}: {
	items: Array<{ text: string; checked: boolean }>;
	showCaret: boolean;
}) {
	const interaction = useMessageInteraction();
	const [overrides, setOverrides] = useState<Record<number, boolean>>({});
	const [sentSync, setSentSync] = useState(false);

	const checkedStates = items.map((item, idx) => overrides[idx] ?? item.checked);
	const doneCount = checkedStates.filter(Boolean).length;
	const hasUserEdits = Object.keys(overrides).length > 0;

	const toggleItem = (idx: number) => {
		setSentSync(false);
		setOverrides((prev) => ({
			...prev,
			[idx]: !(prev[idx] ?? items[idx]?.checked ?? false),
		}));
	};

	const sendChecklistSync = () => {
		const checkedItems = items.filter((_, i) => checkedStates[i]).map((it) => it.text);
		const uncheckedItems = items.filter((_, i) => !checkedStates[i]).map((it) => it.text);
		const parts: string[] = [];
		if (checkedItems.length > 0) parts.push(`已勾选：\n${checkedItems.map((t) => `- [x] ${t}`).join("\n")}`);
		if (uncheckedItems.length > 0) parts.push(`未勾选：\n${uncheckedItems.map((t) => `- [ ] ${t}`).join("\n")}`);
		setSentSync(true);
		interaction?.onSendPrompt?.(`我更新了清单勾选项：\n${parts.join("\n")}\n请按已勾选的项目继续推进。`);
	};

	return (
		<div className="mw-checklist-card">
			<div className="mw-checklist-head">
				<span className="mw-checklist-progress">
					<ListTodo size={12} />
					<span>
						清单 {doneCount} / {items.length}
					</span>
				</span>
				{hasUserEdits && interaction?.onSendPrompt && (
					<button
						type="button"
						className="mw-mini-btn accent"
						onClick={sendChecklistSync}
					>
						{sentSync ? <Check size={11} /> : <Send size={11} />}
						<span>{sentSync ? "已同步" : "同步勾选给助手"}</span>
					</button>
				)}
			</div>
			<ul className="mw-checklist">
				{items.map((item, idx) => {
					const isChecked = checkedStates[idx] ?? false;
					return (
						<li key={idx} className={isChecked ? "is-checked" : ""}>
							<label className="mw-checklist-row">
								<input
									type="checkbox"
									checked={isChecked}
									onChange={() => toggleItem(idx)}
								/>
								<span className="mw-checklist-box" aria-hidden="true">
									{isChecked && <Check size={10} />}
								</span>
								<span className="mw-checklist-text">
									{renderInline(item.text)}
									{showCaret && idx === items.length - 1 ? <span className="md-stream-caret" aria-hidden="true" /> : null}
								</span>
							</label>
						</li>
					);
				})}
			</ul>
		</div>
	);
}

function blocksEqual(a: Block, b: Block): boolean {
	if (a.type !== b.type) return false;
	switch (a.type) {
		case "paragraph":
			return b.type === "paragraph" && a.value === b.value;
		case "code":
			return b.type === "code" && a.value === b.value && a.lang === b.lang && a.closed === b.closed;
		case "math":
			return b.type === "math" && a.value === b.value;
		case "heading":
			return b.type === "heading" && a.level === b.level && a.value === b.value;
		case "hr":
			return true;
		case "quote":
			return b.type === "quote" && a.lines.length === b.lines.length && a.lines.every((l, i) => l === b.lines[i]);
		case "list":
			return (
				b.type === "list" &&
				a.ordered === b.ordered &&
				a.start === b.start &&
				a.items.length === b.items.length &&
				a.items.every((item, i) => item === b.items[i])
			);
		case "taskList":
			return (
				b.type === "taskList" &&
				a.items.length === b.items.length &&
				a.items.every((item, i) => item.text === b.items[i]?.text && item.checked === b.items[i]?.checked)
			);
		case "table":
			return (
				b.type === "table" &&
				a.headers.length === b.headers.length &&
				a.headers.every((h, i) => h === b.headers[i]) &&
				a.rows.length === b.rows.length &&
				a.rows.every((r, ri) => r.length === b.rows[ri]?.length && r.every((c, ci) => c === b.rows[ri]?.[ci]))
			);
	}
}

const MemoizedMarkdownBlock = memo(
	function MemoizedMarkdownBlock({
		block,
		showCaret,
		streaming,
	}: {
		block: Block;
		showCaret: boolean;
		streaming: boolean;
	}) {
		const caret = showCaret ? <span className="md-stream-caret" aria-hidden="true" /> : null;
		if (block.type === "code") {
			return <CodeBlock code={block.value} lang={block.lang} closed={block.closed} streaming={streaming} />;
		}
		if (block.type === "math") {
			return (
				<div
					className="md-math-block"
					role="math"
					aria-label={block.value}
					title={block.value}
					dangerouslySetInnerHTML={{ __html: latexToMathML(block.value, true) }}
				/>
			);
		}
		if (block.type === "taskList") {
			return <InteractiveTaskList items={block.items} showCaret={showCaret} />;
		}
		if (block.type === "list") {
			const ListTag = block.ordered ? "ol" : "ul";
			return (
				<ListTag
					className={block.ordered ? "md-list md-list-ol" : "md-list"}
					start={block.ordered ? block.start : undefined}
				>
					{block.items.map((item, itemIndex) => (
						<li key={itemIndex}>
							{renderInline(item)}
							{showCaret && itemIndex === block.items.length - 1 ? caret : null}
						</li>
					))}
				</ListTag>
			);
		}
		if (block.type === "heading") {
			const Tag = `h${block.level}` as "h1" | "h2" | "h3" | "h4" | "h5" | "h6";
			return (
				<Tag className={`md-h md-h${block.level}`}>
					{renderInline(block.value)}
					{caret}
				</Tag>
			);
		}
		if (block.type === "hr") {
			return <hr className="md-hr" />;
		}
		if (block.type === "quote") {
			return (
				<blockquote className="md-quote">
					{block.lines.map((line, lineIndex) => (
						<p className="md-p" key={lineIndex}>
							{renderInline(line)}
							{showCaret && lineIndex === block.lines.length - 1 ? caret : null}
						</p>
					))}
				</blockquote>
			);
		}
		if (block.type === "table") {
			return <InteractiveTable headers={block.headers} rows={block.rows} />;
		}
		return (
			<p className="md-p">
				{renderInline(block.value)}
				{caret}
			</p>
		);
	},
	(prev, next) =>
		prev.showCaret === next.showCaret &&
		prev.streaming === next.streaming &&
		blocksEqual(prev.block, next.block),
);

function MarkdownBlocks({ blocks, streaming }: { blocks: Block[]; streaming: boolean }) {
	const lastIndex = blocks.length - 1;
	return (
		<>
			{blocks.map((block, index) => (
				<MemoizedMarkdownBlock
					key={index}
					block={block}
					showCaret={streaming && index === lastIndex}
					streaming={streaming}
				/>
			))}
		</>
	);
}

/** Lightweight markdown for chat with interactive workbench blocks (no raw HTML injection into parent DOM). */
export const MarkdownText = memo(function MarkdownText({
	text = "",
	streaming = false,
}: {
	text?: string | null;
	streaming?: boolean;
}) {
	const safeText = typeof text === "string" ? text : "";
	const displayedText = useRevealedText(safeText);
	const blocks = useMemo(() => splitBlocks(displayedText), [displayedText]);
	const isActivelyRevealing = streaming || displayedText.length < safeText.length;
	return (
		<div className={isActivelyRevealing ? "md md-streaming" : "md"}>
			<MarkdownBlocks blocks={blocks} streaming={isActivelyRevealing} />
		</div>
	);
});

/**
 * Render the text exactly as it arrived, coalescing only within a frame.
 *
 * This used to animate the reveal on every animation frame and cap it at a few hundred characters
 * per second, so text lagged behind the model and reflowed the paragraph twice per frame on a
 * 120Hz display. The result read as a typewriter, and the constant height changes shook the
 * thread. Now a chunk is painted as soon as it is handed over; only chunks that land in the same
 * frame are merged, which changes nothing on screen but avoids a reflow per chunk.
 */
function useRevealedText(text: string): string {
	const [displayed, setDisplayed] = useState(text);
	const pendingRef = useRef<string | null>(null);
	const frameRef = useRef<number | undefined>(undefined);

	useEffect(() => {
		// Reduced motion and hidden windows both mean "no animation budget to spend",
		// and both want the final text immediately.
		const immediate = typeof document !== "undefined" && document.hidden
			|| (typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches);
		if (immediate) {
			if (frameRef.current !== undefined) cancelAnimationFrame(frameRef.current);
			frameRef.current = undefined;
			pendingRef.current = null;
			setDisplayed(text);
			return;
		}
		pendingRef.current = text;
		if (frameRef.current !== undefined) return;
		frameRef.current = requestAnimationFrame(() => {
			frameRef.current = undefined;
			const next = pendingRef.current;
			pendingRef.current = null;
			if (next !== null) setDisplayed(next);
		});
	}, [text]);

	useEffect(() => () => {
		if (frameRef.current !== undefined) cancelAnimationFrame(frameRef.current);
		frameRef.current = undefined;
	}, []);

	return displayed;
}

type Block =
	| { type: "paragraph"; value: string }
	| { type: "code"; value: string; lang?: string; closed: boolean }
	| { type: "math"; value: string }
	| { type: "list"; items: string[]; ordered: boolean; start?: number }
	| { type: "taskList"; items: Array<{ text: string; checked: boolean }> }
	| { type: "heading"; level: number; value: string }
	| { type: "hr" }
	| { type: "quote"; lines: string[] }
	| { type: "table"; headers: string[]; rows: string[][] };

const TASK_ITEM_RE = /^\s*[-*+]\s+\[([ xX])\]\s+(.+)$/;

function splitBlocks(text?: string | null): Block[] {
	const safeText = typeof text === "string" ? text : "";
	const lines = safeText.replace(/\r\n/g, "\n").split("\n");
	const blocks: Block[] = [];
	let i = 0;
	while (i < lines.length) {
		const line = lines[i] ?? "";
		const trimmed = line.trim();

		if (trimmed.startsWith("```")) {
			const fence = line.trimStart();
			const lang = fence.slice(3).trim();
			i += 1;
			const body: string[] = [];
			while (i < lines.length && !(lines[i] ?? "").trimStart().startsWith("```")) {
				body.push(lines[i] ?? "");
				i += 1;
			}
			const closed = i < lines.length;
			if (closed) i += 1;
			blocks.push({ type: "code", value: body.join("\n"), lang: lang || undefined, closed });
			continue;
		}

		// Display math block: $$ ... $$ or \[ ... \]
		if (trimmed.startsWith("$$")) {
			if (trimmed.length > 4 && trimmed.endsWith("$$")) {
				blocks.push({ type: "math", value: trimmed.slice(2, -2).trim() });
				i += 1;
				continue;
			}
			const body: string[] = [];
			const firstRest = trimmed.slice(2).trim();
			if (firstRest) body.push(firstRest);
			let j = i + 1;
			let closed = false;
			while (j < lines.length) {
				const cur = (lines[j] ?? "").trim();
				if (cur.endsWith("$$")) {
					const before = cur.slice(0, -2).trim();
					if (before) body.push(before);
					closed = true;
					j += 1;
					break;
				}
				body.push(lines[j] ?? "");
				j += 1;
			}
			if (closed && body.join("\n").trim()) {
				blocks.push({ type: "math", value: body.join("\n").trim() });
				i = j;
				continue;
			}
		}
		if (trimmed.startsWith("\\[")) {
			if (trimmed.length > 4 && trimmed.endsWith("\\]")) {
				blocks.push({ type: "math", value: trimmed.slice(2, -2).trim() });
				i += 1;
				continue;
			}
			const body: string[] = [];
			const firstRest = trimmed.slice(2).trim();
			if (firstRest) body.push(firstRest);
			let j = i + 1;
			let closed = false;
			while (j < lines.length) {
				const cur = (lines[j] ?? "").trim();
				if (cur.endsWith("\\]")) {
					const before = cur.slice(0, -2).trim();
					if (before) body.push(before);
					closed = true;
					j += 1;
					break;
				}
				body.push(lines[j] ?? "");
				j += 1;
			}
			if (closed && body.join("\n").trim()) {
				blocks.push({ type: "math", value: body.join("\n").trim() });
				i = j;
				continue;
			}
		}

		// ATX headings: # .. ######
		const headingMatch = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(trimmed);
		if (headingMatch) {
			blocks.push({
				type: "heading",
				level: Math.min(6, headingMatch[1]?.length ?? 1),
				value: headingMatch[2] ?? "",
			});
			i += 1;
			continue;
		}

		// Horizontal rule
		if (/^(-{3,}|\*{3,}|_{3,})\s*$/.test(trimmed)) {
			blocks.push({ type: "hr" });
			i += 1;
			continue;
		}

		// Blockquote
		if (/^\s*>\s?/.test(line)) {
			const quoteLines: string[] = [];
			while (i < lines.length && /^\s*>\s?/.test(lines[i] ?? "")) {
				quoteLines.push((lines[i] ?? "").replace(/^\s*>\s?/, ""));
				i += 1;
			}
			blocks.push({ type: "quote", lines: quoteLines });
			continue;
		}

		// GFM table: | h1 | h2 | + | --- | --- | + body rows
		if (isTableRow(trimmed) && i + 1 < lines.length && isTableDivider(lines[i + 1] ?? "")) {
			const headers = splitTableRow(trimmed);
			i += 2; // skip header + divider
			const rows: string[][] = [];
			while (i < lines.length && isTableRow((lines[i] ?? "").trim())) {
				const cells = splitTableRow((lines[i] ?? "").trim());
				while (cells.length < headers.length) cells.push("");
				rows.push(cells.slice(0, headers.length));
				i += 1;
			}
			blocks.push({ type: "table", headers, rows });
			continue;
		}

		// GFM task list: - [ ] / - [x]
		if (TASK_ITEM_RE.test(line)) {
			const items: Array<{ text: string; checked: boolean }> = [];
			while (i < lines.length) {
				const m = TASK_ITEM_RE.exec(lines[i] ?? "");
				if (!m) break;
				items.push({ checked: m[1] !== " ", text: m[2]! });
				i += 1;
			}
			blocks.push({ type: "taskList", items });
			continue;
		}

		// Unordered list
		if (/^\s*[-*+]\s+/.test(line)) {
			const items: string[] = [];
			while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i] ?? "") && !TASK_ITEM_RE.test(lines[i] ?? "")) {
				items.push((lines[i] ?? "").replace(/^\s*[-*+]\s+/, ""));
				i += 1;
			}
			blocks.push({ type: "list", items, ordered: false });
			continue;
		}

		// Ordered list: 1. item
		const orderedStart = /^\s*(\d+)[.)]\s+/.exec(line);
		if (orderedStart) {
			const items: string[] = [];
			const start = Number(orderedStart[1] ?? "1") || 1;
			while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i] ?? "")) {
				items.push((lines[i] ?? "").replace(/^\s*\d+[.)]\s+/, ""));
				i += 1;
			}
			blocks.push({ type: "list", items, ordered: true, start });
			continue;
		}

		if (trimmed === "") {
			i += 1;
			continue;
		}

		const para: string[] = [line];
		i += 1;
		while (
			i < lines.length &&
			(lines[i] ?? "").trim() !== "" &&
			!(lines[i] ?? "").trimStart().startsWith("```") &&
			!(lines[i] ?? "").trim().startsWith("$$") &&
			!(lines[i] ?? "").trim().startsWith("\\[") &&
			!/^\s*[-*+]\s+/.test(lines[i] ?? "") &&
			!/^\s*\d+[.)]\s+/.test(lines[i] ?? "") &&
			!/^(#{1,6})\s+/.test((lines[i] ?? "").trim()) &&
			!/^\s*>\s?/.test(lines[i] ?? "") &&
			!/^(-{3,}|\*{3,}|_{3,})\s*$/.test((lines[i] ?? "").trim()) &&
			!(isTableRow((lines[i] ?? "").trim()) && i + 1 < lines.length && isTableDivider(lines[i + 1] ?? ""))
		) {
			para.push(lines[i] ?? "");
			i += 1;
		}
		blocks.push({ type: "paragraph", value: para.join("\n") });
	}
	return blocks.length > 0 ? blocks : [{ type: "paragraph", value: safeText }];
}

function isTableRow(trimmed: string): boolean {
	return trimmed.includes("|") && /^\|?.+\|.+/.test(trimmed);
}

function isTableDivider(line: string): boolean {
	const trimmed = line.trim();
	if (!trimmed.includes("-")) return false;
	return /^\|?(\s*:?-+:?\s*\|)+\s*:?-+:?\s*\|?\s*$/.test(trimmed);
}

function splitTableRow(trimmed: string): string[] {
	let row = trimmed;
	if (row.startsWith("|")) row = row.slice(1);
	if (row.endsWith("|")) row = row.slice(0, -1);
	return row.split("|").map((cell) => cell.trim());
}

function tryParseInlineCodeFileLink(rawCode: string): ParsedFileLink | null {
	const trimmed = rawCode.trim();
	if (!trimmed || trimmed.length > 260) return null;
	// Reject commands, flags, URLs, globs, env expressions, or anything with whitespace
	if (/[\s;|&$`*?<>(){}[\]'"]/.test(trimmed)) return null;
	if (/^(https?|mailto|tel|ftp|data|javascript):/i.test(trimmed)) return null;
	// Require path separator so bare words like `foo.ts` or `index.html` don't get false-positived unless clearly path-like,
	// OR absolute/home/relative path prefix
	const hasPathShape =
		trimmed.startsWith("/") ||
		trimmed.startsWith("~/") ||
		trimmed.startsWith("./") ||
		trimmed.startsWith("../") ||
		trimmed.includes("/");
	if (!hasPathShape) return null;
	// Avoid matching MIME types (`text/html`), version ratios (`$1.38/$3.00`), or route patterns (`/api/v1`)
	const cleanNoLine = trimmed.replace(/#L?\d+(?:-L?\d+)?$/i, "").replace(/:\d+(?::\d+)?$/, "");
	if (!/\.[a-zA-Z0-9]{1,8}$/.test(cleanNoLine)) return null;
	const normalized = cleanNoLine.startsWith("~/") ? cleanNoLine : trimmed.replace(/:(\d+)(?::\d+)?$/, "#L$1");
	return parseFileLink(normalized);
}

function InlineCodeToken({ raw }: { raw: string }) {
	const previewCtx = useFilePreview();
	const interaction = useMessageInteraction();
	const fileLink = previewCtx ? tryParseInlineCodeFileLink(raw) : null;
	if (!fileLink || !previewCtx) {
		return <code className="md-inline-code">{raw}</code>;
	}
	const isHtml = /\.html?$/i.test(fileLink.filePath);
	const basename = fileLink.filePath.split(/[\\/]/).filter(Boolean).at(-1) ?? raw;
	return (
		<span className="md-inline-file-wrap">
			<button
				type="button"
				className="md-inline-file-pill"
				title={`点击查看文件代码：${fileLink.filePath}`}
				onClick={(e) => {
					e.preventDefault();
					e.stopPropagation();
					previewCtx.openFilePreview({
						path: fileLink.filePath,
						lineStart: fileLink.lineStart,
						lineEnd: fileLink.lineEnd,
						label: basename,
					});
				}}
			>
				<FileText size={11} className="md-inline-file-icon" />
				<span>{raw}</span>
			</button>
			{isHtml && interaction?.onPreviewWorkspaceFile && (
				<button
					type="button"
					className="md-inline-file-live-btn"
					title={`在右侧实时预览 ${basename}`}
					aria-label={`在线预览 ${basename}`}
					onClick={(e) => {
						e.preventDefault();
						e.stopPropagation();
						interaction.onPreviewWorkspaceFile?.(fileLink.filePath);
					}}
				>
					<Globe size={11} />
					<span>预览</span>
				</button>
			)}
		</span>
	);
}

function FileLinkPill({ label, fileLink }: { label: string; fileLink: ParsedFileLink }) {
	const previewCtx = useFilePreview();
	const filename = fileLink.filePath.split(/[\\/]/).filter(Boolean).at(-1) ?? fileLink.filePath;
	const lineBadge = fileLink.lineStart
		? `L${fileLink.lineStart}${fileLink.lineEnd ? `-${fileLink.lineEnd}` : ""}`
		: "";

	let cleanLabel = label === fileLink.rawHref ? filename : label;
	if (lineBadge && (cleanLabel.endsWith(`:${lineBadge}`) || cleanLabel.endsWith(`:#${lineBadge}`))) {
		cleanLabel = cleanLabel.slice(0, -(lineBadge.length + 1));
	}

	const handleClick = (e: React.MouseEvent) => {
		e.preventDefault();
		e.stopPropagation();
		if (previewCtx) {
			previewCtx.openFilePreview({
				path: fileLink.filePath,
				lineStart: fileLink.lineStart,
				lineEnd: fileLink.lineEnd,
				label: cleanLabel,
			});
		}
	};

	return (
		<button
			type="button"
			className="md-file-link"
			onClick={handleClick}
			title={`项目内代码预览: ${fileLink.filePath}${fileLink.lineStart ? ` (第 ${fileLink.lineStart} 行)` : ""}`}
		>
			<FileText size={12} className="md-file-link-icon" />
			<span className="md-file-link-text">{cleanLabel}</span>
			{lineBadge && <span className="md-file-link-line">{lineBadge}</span>}
		</button>
	);
}

function isLocalPreviewUrl(href: string): boolean {
	return /^https?:\/\/(?:localhost|127\.0\.0\.1):\d{2,5}(?:\/|$)/i.test(href);
}

function LocalPreviewLink({ href, children }: { href: string; children: ReactNode }) {
	const interaction = useMessageInteraction();
	if (!interaction?.onOpenPreviewUrl) {
		return (
			<a className="md-link" href={href} rel="noreferrer noopener" target="_blank">
				{children}
			</a>
		);
	}
	return (
		<button
			type="button"
			className="md-local-preview-link"
			title={`在右侧实时预览面板中打开 ${href}`}
			onClick={() => interaction.onOpenPreviewUrl?.(href)}
		>
			<Globe size={11} />
			<span>{children}</span>
			<span className="md-local-preview-tag">预览</span>
		</button>
	);
}

export function renderInline(text?: string | null, depth = 0): ReactNode[] {
	const safeText = typeof text === "string" ? text : "";
	if (!safeText) return [];
	if (depth > 4) return [safeText];
	const nodes: ReactNode[] = [];
	// Order matters: inline code protects literal `*`/`_`/`$`, then inline LaTeX `\(...\)` or `$...$`,
	// links `[label](href)`, bare localhost preview URLs, then bold/strikethrough/italic with underscore word-boundary guards.
	const pattern =
		/(`[^`\n]+`|\\\([^)\n]+\\\)|(?<![\\$A-Za-z0-9])\$(?!\$)([^$\n]+?)\$(?![0-9$])|\[[^\]]+\]\([^)\s]+\)|https?:\/\/(?:localhost|127\.0\.0\.1):\d{2,5}(?:\/[^\s"'<>)\]`]*)?|\*\*(?=\S)(?:(?!\*\*).)+?(?<=\S)\*\*|(?<![A-Za-z0-9_])__(?=\S)(?:(?!__).)+?(?<=\S)__(?![A-Za-z0-9_])|~~(?=\S)(?:(?!~~).)+?(?<=\S)~~|\*(?=\S)[^*\n]+?(?<=\S)\*|(?<![A-Za-z0-9_])_(?=\S)[^_\n]+?(?<=\S)_(?![A-Za-z0-9_]))/g;
	let last = 0;
	let key = 0;
	for (let match = pattern.exec(safeText); match !== null; match = pattern.exec(safeText)) {
		if (match.index > last) {
			nodes.push(safeText.slice(last, match.index));
		}
		const token = match[0];
		if (token.startsWith("`") && token.endsWith("`")) {
			const rawCode = token.slice(1, -1);
			nodes.push(<InlineCodeToken key={key++} raw={rawCode} />);
		} else if (token.startsWith("\\(") && token.endsWith("\\)")) {
			const expr = token.slice(2, -2).trim();
			if (expr) {
				nodes.push(
					<span
						className="md-math-inline"
						key={key++}
						role="math"
						aria-label={expr}
						title={expr}
						dangerouslySetInnerHTML={{ __html: latexToMathML(expr, false) }}
					/>,
				);
			} else {
				nodes.push(token);
			}
		} else if (token.startsWith("$") && token.endsWith("$")) {
			const rawExpr = token.slice(1, -1);
			if (isSafeInlineMathBody(rawExpr)) {
				nodes.push(
					<span
						className="md-math-inline"
						key={key++}
						role="math"
						aria-label={rawExpr}
						title={rawExpr}
						dangerouslySetInnerHTML={{ __html: latexToMathML(rawExpr, false) }}
					/>,
				);
			} else {
				// Not math (e.g. currency like `$1.38/$3.00`): emit opening `$` as plain text and
				// let scanning resume right after it so a later `$...$` in the same line is never skipped.
				nodes.push("$");
				last = match.index + 1;
				pattern.lastIndex = match.index + 1;
				continue;
			}
		} else if (isLocalPreviewUrl(token)) {
			const cleaned = token.replace(/[.,;!?]+$/, "");
			const trailing = token.slice(cleaned.length);
			nodes.push(
				<LocalPreviewLink key={key++} href={cleaned}>
					{cleaned}
				</LocalPreviewLink>,
			);
			if (trailing) nodes.push(trailing);
		} else {
			const linkMatch = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(token);
			if (linkMatch) {
				const href = linkMatch[2] ?? "";
				const label = linkMatch[1] ?? href;
				const safe = href.startsWith("http://") || href.startsWith("https://") || href.startsWith("mailto:");
				if (safe && isLocalPreviewUrl(href)) {
					nodes.push(
						<LocalPreviewLink key={key++} href={href}>
							{renderInline(label, depth + 1)}
						</LocalPreviewLink>,
					);
				} else if (safe) {
					nodes.push(
						<a className="md-link" href={href} key={key++} rel="noreferrer noopener" target="_blank">
							{renderInline(label, depth + 1)}
						</a>,
					);
				} else {
					const fileLink = parseFileLink(href);
					if (fileLink) {
						nodes.push(
							<FileLinkPill
								key={key++}
								label={label}
								fileLink={fileLink}
							/>,
						);
					} else {
						nodes.push(token);
					}
				}
			} else if ((token.startsWith("**") && token.endsWith("**")) || (token.startsWith("__") && token.endsWith("__"))) {
				nodes.push(<strong key={key++}>{renderInline(token.slice(2, -2), depth + 1)}</strong>);
			} else if (token.startsWith("~~") && token.endsWith("~~")) {
				nodes.push(<del key={key++}>{renderInline(token.slice(2, -2), depth + 1)}</del>);
			} else {
				nodes.push(<em key={key++}>{renderInline(token.slice(1, -1), depth + 1)}</em>);
			}
		}
		last = match.index + token.length;
	}
	if (last < safeText.length) nodes.push(safeText.slice(last));
	return nodes;
}
