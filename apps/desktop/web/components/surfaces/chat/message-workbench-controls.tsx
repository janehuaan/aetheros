import { type RefObject, useCallback, useEffect, useMemo, useState } from "react";
import {
	Activity,
	ArrowRight,
	BrainCircuit,
	Check,
	ChevronDown,
	ChevronRight,
	Copy,
	ExternalLink,
	Eye,
	FileCode,
	FileText,
	GitBranch,
	Globe,
	Layers,
	Quote,
	RotateCcw,
	Send,
	Sparkles,
	Target,
	Terminal,
} from "../../icons";
import { desktopApi } from "../../../api";
import { MiniDiffView } from "../../diff-viewer";
import { isDiffContent } from "../../../lib/diff";
import { useFilePreview } from "../../../lib/file-links";
import { cleanPath, extractRawActionPath, type ActionChainItem } from "../../../lib/helpers";
import { extractRecapAndSuggestions, isCommandLike } from "../../../lib/recap";
import {
	countDiffLineChanges,
	detectInlineOptionChips,
	useMessageInteraction,
} from "../../../lib/message-interactions";
import type { PersonalGoalRecord } from "../../../lib/app-types";
import type { ConversationMessage, GitStatusResult, TodoState } from "../../../types";

/* ──────────────────────────────────────────────────────────────────────────
 * 1. Floating Selection Popover (划词即追问 / 解释 / 引用 / 复制 / 存记忆)
 * ────────────────────────────────────────────────────────────────────────── */

export function MessageSelectionToolbar({
	feedRef,
	onAskSelection,
	onQuoteSelection,
	onRememberSelection,
}: {
	feedRef: RefObject<HTMLElement | null>;
	onAskSelection(selectedText: string, followUpQuestion?: string): void;
	onQuoteSelection(selectedText: string): void;
	onRememberSelection?(selectedText: string): void;
}) {
	const [selection, setSelection] = useState<{ text: string; top: number; left: number } | null>(null);
	const [askingInline, setAskingInline] = useState(false);
	const [inlineQuestion, setInlineQuestion] = useState("");
	const [copied, setCopied] = useState(false);

	const clearSelectionBar = useCallback(() => {
		setSelection(null);
		setAskingInline(false);
		setInlineQuestion("");
	}, []);

	useEffect(() => {
		if (typeof window === "undefined" || typeof document === "undefined") return;
		const feedEl = feedRef.current;
		if (!feedEl) return;

		const updateFromSelection = () => {
			const sel = window.getSelection();
			if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
				if (!askingInline) setSelection(null);
				return;
			}
			const raw = sel.toString().trim();
			if (raw.length < 2 || raw.length > 2000) {
				if (!askingInline) setSelection(null);
				return;
			}
			const range = sel.getRangeAt(0);
			const common = range.commonAncestorContainer;
			const commonEl = common.nodeType === Node.ELEMENT_NODE ? (common as Element) : common.parentElement;
			if (!commonEl || !feedEl.contains(commonEl)) {
				if (!askingInline) setSelection(null);
				return;
			}
			// Ignore selections inside interactive inputs/buttons
			if (commonEl.closest("input, textarea, button, .mw-selection-popover")) return;
			// Only show for actual message bodies
			if (!commonEl.closest(".reference-assistant-message, .reference-user-card, .mw-card")) return;

			const rect = range.getBoundingClientRect();
			if (rect.width === 0 && rect.height === 0) return;

			const centerX = rect.left + rect.width / 2;
			const clampedLeft = Math.max(150, Math.min(window.innerWidth - 150, centerX));
			const preferredTop = rect.top - 10;
			const top = preferredTop < 64 ? rect.bottom + 12 : preferredTop;

			setSelection({ text: raw, top, left: clampedLeft });
		};

		const onMouseUp = () => window.setTimeout(updateFromSelection, 10);
		const onKeyUp = (e: KeyboardEvent) => {
			if (e.key === "Escape") {
				clearSelectionBar();
				return;
			}
			if (e.shiftKey || e.key.startsWith("Arrow")) {
				window.setTimeout(updateFromSelection, 10);
			}
		};
		const onScroll = () => {
			if (!askingInline) setSelection(null);
		};
		const onMouseDown = (e: MouseEvent) => {
			const target = e.target as HTMLElement | null;
			if (target?.closest(".mw-selection-popover")) return;
			clearSelectionBar();
		};

		feedEl.addEventListener("mouseup", onMouseUp);
		feedEl.addEventListener("scroll", onScroll, { passive: true });
		document.addEventListener("keyup", onKeyUp);
		document.addEventListener("mousedown", onMouseDown);
		return () => {
			feedEl.removeEventListener("mouseup", onMouseUp);
			feedEl.removeEventListener("scroll", onScroll);
			document.removeEventListener("keyup", onKeyUp);
			document.removeEventListener("mousedown", onMouseDown);
		};
	}, [feedRef, askingInline, clearSelectionBar]);

	if (!selection) return null;

	const submitInlineAsk = () => {
		const q = inlineQuestion.trim();
		if (!q) return;
		const snippet = selection.text;
		clearSelectionBar();
		window.getSelection()?.removeAllRanges();
		onAskSelection(snippet, q);
	};

	return (
		<div
			className="mw-selection-popover"
			style={{ top: `${selection.top}px`, left: `${selection.left}px` }}
			role="toolbar"
			aria-label="划词快捷交互"
			onMouseDown={(e) => {
				if ((e.target as HTMLElement).tagName !== "INPUT") e.preventDefault();
			}}
		>
			{askingInline ? (
				<div className="mw-selection-ask-row">
					<input
						type="text"
						className="mw-selection-ask-input"
						autoFocus
						value={inlineQuestion}
						placeholder="针对选中内容追问…"
						onChange={(e) => setInlineQuestion(e.target.value)}
						onKeyDown={(e) => {
							if (e.key === "Enter" && !e.nativeEvent.isComposing) {
								e.preventDefault();
								submitInlineAsk();
							} else if (e.key === "Escape") {
								e.preventDefault();
								setAskingInline(false);
							}
						}}
					/>
					<button
						type="button"
						className="mw-selection-btn primary"
						disabled={!inlineQuestion.trim()}
						onClick={submitInlineAsk}
					>
						<Send size={11} />
						<span>发送</span>
					</button>
				</div>
			) : (
				<div className="mw-selection-btn-row">
					<button
						type="button"
						className="mw-selection-btn primary"
						onClick={() => setAskingInline(true)}
						title="针对选中片段输入追问"
					>
						<Sparkles size={11} />
						<span>追问</span>
					</button>
					<button
						type="button"
						className="mw-selection-btn"
						onClick={() => {
							const snippet = selection.text;
							clearSelectionBar();
							window.getSelection()?.removeAllRanges();
							onAskSelection(snippet, "请结合上下文详细解释这段内容，并举个具体例子。");
						}}
						title="让助手直接解释这段"
					>
						<span>解释</span>
					</button>
					<button
						type="button"
						className="mw-selection-btn"
						onClick={() => {
							const snippet = selection.text;
							clearSelectionBar();
							window.getSelection()?.removeAllRanges();
							onQuoteSelection(snippet);
						}}
						title="引用到下方输入框"
					>
						<Quote size={11} />
						<span>引用</span>
					</button>
					<button
						type="button"
						className="mw-selection-btn"
						onClick={() => {
							void navigator.clipboard.writeText(selection.text).then(() => {
								setCopied(true);
								setTimeout(() => {
									setCopied(false);
									clearSelectionBar();
								}, 700);
							});
						}}
						title="复制选中文本"
					>
						{copied ? <Check size={11} /> : <Copy size={11} />}
						<span>{copied ? "已复制" : "复制"}</span>
					</button>
					{onRememberSelection && (
						<button
							type="button"
							className="mw-selection-btn"
							onClick={() => {
								const snippet = selection.text;
								clearSelectionBar();
								window.getSelection()?.removeAllRanges();
								onRememberSelection(snippet);
							}}
							title="沉淀为长期记忆"
						>
							<BrainCircuit size={11} />
							<span>记下来</span>
						</button>
					)}
				</div>
			)}
		</div>
	);
}

/* ──────────────────────────────────────────────────────────────────────────
 * 2. Turn Changed Files Drawer (本轮变更文件聚合条 + 内联 Diff 抽屉)
 * ────────────────────────────────────────────────────────────────────────── */

export interface ChangedFileEntry {
	/** Usable workspace-relative (or absolute) path for IPC/preview/diff/editor operations. */
	path: string;
	/** Compact human-readable path for UI display. */
	displayPath: string;
	basename: string;
	actionType: "edit" | "write";
	diffText?: string;
	additions: number;
	deletions: number;
}

function toRelativeWorkspacePath(filePath: string, workspaceCwd?: string): string | undefined {
	const cleanFile = filePath.replace(/\\/g, "/").trim();
	if (!cleanFile) return undefined;
	if (!cleanFile.startsWith("/")) {
		const stripped = cleanFile.replace(/^\.\//, "");
		if (workspaceCwd) {
			const cwdBase = workspaceCwd.replace(/\\/g, "/").replace(/\/+$/, "").split("/").filter(Boolean).at(-1);
			if (cwdBase && stripped.startsWith(`${cwdBase}/`)) {
				// Leave intact unless clearly matching workspace root basename; backend also handles fallback
				return stripped;
			}
		}
		return stripped;
	}
	if (!workspaceCwd) return undefined;
	const cleanCwd = workspaceCwd.replace(/\\/g, "/").replace(/\/+$/, "");
	if (!cleanCwd || !cleanFile.startsWith(`${cleanCwd}/`)) return undefined;
	return cleanFile.slice(cleanCwd.length + 1);
}

export function extractChangedFiles(actions: ActionChainItem[], workspaceCwd?: string): ChangedFileEntry[] {
	const byPath = new Map<string, ChangedFileEntry>();
	for (const action of actions) {
		const isFileChange =
			action.actionType === "edit" ||
			action.actionType === "write" ||
			(typeof action.output === "string" && isDiffContent(action.output));
		if (!isFileChange) continue;
		const rawPath = (
			action.rawPath ||
			extractRawActionPath(action.args) ||
			action.target ||
			action.summary ||
			""
		).trim();
		if (!rawPath || (rawPath.includes(" ") && !rawPath.includes("/"))) continue;
		const relPath = toRelativeWorkspacePath(rawPath, workspaceCwd);
		const canonicalPath = relPath ?? rawPath;
		const displayPath = relPath ?? (cleanPath(rawPath, workspaceCwd) || rawPath);
		const diffText = typeof action.output === "string" && isDiffContent(action.output) ? action.output : undefined;
		const stats = diffText ? countDiffLineChanges(diffText) : { additions: 0, deletions: 0 };
		const existing = byPath.get(canonicalPath);
		if (existing) {
			if (diffText) {
				existing.diffText = existing.diffText ? `${existing.diffText}\n${diffText}` : diffText;
				existing.additions += stats.additions;
				existing.deletions += stats.deletions;
			}
		} else {
			byPath.set(canonicalPath, {
				path: canonicalPath,
				displayPath,
				basename: canonicalPath.split(/[\\/]/).filter(Boolean).at(-1) ?? canonicalPath,
				actionType: action.actionType === "write" ? "write" : "edit",
				diffText,
				additions: stats.additions,
				deletions: stats.deletions,
			});
		}
	}
	return Array.from(byPath.values());
}

export function TurnChangedFilesDrawer({
	actions,
	workspaceCwd,
	isGitRepo,
	onRefreshGit,
}: {
	actions: ActionChainItem[];
	workspaceCwd?: string;
	isGitRepo?: boolean;
	onRefreshGit?: () => void;
}) {
	const filePreview = useFilePreview();
	const interaction = useMessageInteraction();
	const files = useMemo(() => extractChangedFiles(actions, workspaceCwd), [actions, workspaceCwd]);
	const [activePath, setActivePath] = useState<string | null>(null);
	const [liveDiffs, setLiveDiffs] = useState<Record<string, { text?: string; loading?: boolean; error?: string; notGitRepo?: boolean }>>({});
	const [confirmRevertPath, setConfirmRevertPath] = useState<string | null>(null);
	const [revertState, setRevertState] = useState<Record<string, { busy?: boolean; done?: boolean; error?: string }>>({});
	const [editorError, setEditorError] = useState<string | null>(null);

	if (files.length === 0) return null;

	const activeFile = activePath ? files.find((f) => f.path === activePath) : null;
	const totalAdd = files.reduce((s, f) => s + f.additions, 0);
	const totalDel = files.reduce((s, f) => s + f.deletions, 0);

	const openDiffForFile = (file: ChangedFileEntry) => {
		const nextPath = activePath === file.path ? null : file.path;
		setActivePath(nextPath);
		setConfirmRevertPath(null);
		setEditorError(null);
		if (!nextPath || file.diffText || isGitRepo === false) return;
		const relPath = toRelativeWorkspacePath(file.path, workspaceCwd);
		if (!relPath || !workspaceCwd || liveDiffs[file.path]?.loading) return;
		setLiveDiffs((prev) => ({ ...prev, [file.path]: { loading: true } }));
		void desktopApi
			.getGitDiff({ cwd: workspaceCwd, path: relPath })
			.then((res) => {
				const errText = res?.error || "";
				const notGitRepo = /not a git repository/i.test(errText);
				setLiveDiffs((prev) => ({
					...prev,
					[file.path]: {
						text: res?.diff?.trim() || undefined,
						error: notGitRepo ? undefined : errText || undefined,
						notGitRepo,
					},
				}));
			})
			.catch((err) => {
				const msg = err instanceof Error ? err.message : String(err);
				const notGitRepo = /not a git repository/i.test(msg);
				setLiveDiffs((prev) => ({
					...prev,
					[file.path]: { error: notGitRepo ? undefined : msg, notGitRepo },
				}));
			});
	};

	const handleRevertFile = (file: ChangedFileEntry) => {
		const relPath = toRelativeWorkspacePath(file.path, workspaceCwd);
		if (!relPath || !workspaceCwd) {
			setRevertState((prev) => ({ ...prev, [file.path]: { error: "仅支持工作区内的 Git 文件回滚" } }));
			setConfirmRevertPath(null);
			return;
		}
		setRevertState((prev) => ({ ...prev, [file.path]: { busy: true } }));
		setConfirmRevertPath(null);
		void desktopApi
			.gitDiscard({ cwd: workspaceCwd, paths: [relPath] })
			.then((res) => {
				if (res?.ok) {
					setRevertState((prev) => ({ ...prev, [file.path]: { done: true } }));
					setLiveDiffs((prev) => {
						const next = { ...prev };
						delete next[file.path];
						return next;
					});
					onRefreshGit?.();
				} else {
					setRevertState((prev) => ({
						...prev,
						[file.path]: { error: res?.error || "回滚失败（可能不在 Git 仓库中）" },
					}));
				}
			})
			.catch((err) => {
				setRevertState((prev) => ({
					...prev,
					[file.path]: { error: err instanceof Error ? err.message : String(err) },
				}));
			});
	};

	const activeLive = activeFile ? liveDiffs[activeFile.path] : undefined;
	const activeDiffText = activeFile ? activeFile.diffText || activeLive?.text : undefined;
	const activeRelPath = activeFile ? toRelativeWorkspacePath(activeFile.path, workspaceCwd) : undefined;
	const activeRevert = activeFile ? revertState[activeFile.path] : undefined;
	const effectiveNotGitRepo = isGitRepo === false || activeLive?.notGitRepo === true;

	return (
		<div className="mw-changed-files" role="region" aria-label="本轮变更文件">
			<div className="mw-changed-files-bar">
				<span className="mw-changed-files-label">
					<FileCode size={12} />
					<span>变更 {files.length} 个文件</span>
					{(totalAdd > 0 || totalDel > 0) && (
						<span className="mw-diff-totals">
							{totalAdd > 0 && <em className="add">+{totalAdd}</em>}
							{totalDel > 0 && <em className="del">-{totalDel}</em>}
						</span>
					)}
				</span>
				<div className="mw-changed-file-pills">
					{files.map((file) => {
						const isSelected = activePath === file.path;
						const reverted = revertState[file.path]?.done === true;
						return (
							<button
								key={file.path}
								type="button"
								className={`mw-changed-file-pill ${isSelected ? "active" : ""}${reverted ? " is-reverted" : ""}`}
								title={`点击验收 ${file.path} 的 Diff、打开编辑器或回滚`}
								onClick={() => openDiffForFile(file)}
							>
								<FileText size={11} />
								<span className="mw-changed-file-name">{file.basename}</span>
								{reverted ? (
									<span className="mw-pill-stat reverted">已回滚</span>
								) : (
									<>
										{file.additions > 0 && <span className="mw-pill-stat add">+{file.additions}</span>}
										{file.deletions > 0 && <span className="mw-pill-stat del">-{file.deletions}</span>}
									</>
								)}
								<ChevronDown
									size={11}
									style={{
										transform: isSelected ? "rotate(180deg)" : undefined,
										transition: "transform 150ms ease",
									}}
								/>
							</button>
						);
					})}
				</div>
			</div>

			{activeFile && (
				<div className="mw-changed-diff-drawer">
					<div className="mw-changed-diff-drawer-head">
						<span className="mono" title={activeFile.path}>{activeFile.displayPath}</span>
						<div className="mw-changed-diff-actions">
							{/\.html?$/i.test(activeFile.basename) && interaction?.onPreviewWorkspaceFile && (
								<button
									type="button"
									className="mw-mini-btn accent"
									title="在右侧启动实时预览（支持保存自动热刷新与公网分享）"
									onClick={() => interaction.onPreviewWorkspaceFile?.(activeFile.path)}
								>
									<Globe size={11} />
									<span>在线预览</span>
								</button>
							)}
							{filePreview && (
								<button
									type="button"
									className="mw-mini-btn"
									onClick={() => filePreview.openFilePreview({ path: activeFile.path, label: activeFile.basename })}
								>
									<Eye size={11} />
									<span>预览</span>
								</button>
							)}
							<button
								type="button"
								className="mw-mini-btn"
								title="在系统默认编辑器中打开此文件"
								onClick={() => {
									setEditorError(null);
									void desktopApi
										.openFileInEditor(activeFile.path, workspaceCwd)
										.then((res) => {
											if (res && !res.success && res.error) setEditorError(res.error);
										})
										.catch((err) => {
											setEditorError(err instanceof Error ? err.message : "打开文件失败");
										});
								}}
							>
								<ExternalLink size={11} />
								<span>编辑器打开</span>
							</button>
							{activeRelPath && workspaceCwd && !effectiveNotGitRepo && !activeRevert?.done && (
								confirmRevertPath === activeFile.path ? (
									<span className="mw-revert-confirm">
										<span>回滚到 HEAD？</span>
										<button
											type="button"
											className="mw-mini-btn danger"
											disabled={activeRevert?.busy}
											onClick={() => handleRevertFile(activeFile)}
										>
											{activeRevert?.busy ? "回滚中…" : "确认回滚"}
										</button>
										<button
											type="button"
											className="mw-mini-btn"
											onClick={() => setConfirmRevertPath(null)}
										>
											取消
										</button>
									</span>
								) : (
									<button
										type="button"
										className="mw-mini-btn"
										title="使用 git restore 撤销此文件的未提交改动"
										onClick={() => setConfirmRevertPath(activeFile.path)}
									>
										<RotateCcw size={11} />
										<span>撤销改动</span>
									</button>
								)
							)}
							{activeRevert?.done && (
								<span className="mw-revert-done">
									<Check size={11} />
									<span>已回滚</span>
								</span>
							)}
						</div>
					</div>
					{(activeRevert?.error || editorError) && (
						<div className="mw-changed-diff-notice error">{activeRevert?.error || editorError}</div>
					)}
					{activeLive?.loading ? (
						<div className="mw-changed-diff-notice">正在读取 Git Diff…</div>
					) : activeDiffText ? (
						<MiniDiffView
							diffText={activeDiffText}
							filename={activeFile.path}
							workspaceCwd={workspaceCwd}
						/>
					) : (
						<div className="mw-changed-diff-notice">
							{activeRevert?.done
								? "该文件已恢复至 Git HEAD 版本。"
								: effectiveNotGitRepo
									? "当前工作区未启用 Git，可点击上方「在线预览」「预览」或「编辑器打开」查看。"
									: "当前暂无可展示的 Git 差异（文件可能未纳入 Git 版本控制或已与 HEAD 一致），可点击上方「预览」或「编辑器打开」查看。"}
						</div>
					)}
				</div>
			)}
		</div>
	);
}

/* ──────────────────────────────────────────────────────────────────────────
 * 3. Conversation Minimap Turn Rail (右侧悬浮轮次刻度轨)
 * ────────────────────────────────────────────────────────────────────────── */

export interface TurnNavEntry {
	key: string;
	turnNumber: number;
	preview: string;
}

export function ConversationMinimapRail({
	turns,
	feedRef,
}: {
	turns: TurnNavEntry[];
	feedRef: RefObject<HTMLElement | null>;
}) {
	const [activeKey, setActiveKey] = useState<string | null>(turns.at(-1)?.key ?? null);
	const [open, setOpen] = useState(false);

	useEffect(() => {
		const feedEl = feedRef.current;
		if (!feedEl || turns.length < 3) return;

		// One querySelector + getBoundingClientRect per turn per scroll event: a 600-turn
		// conversation made every scroll tick walk the whole feed. Throttle to a frame and
		// skip the walk entirely while the rail is closed.
		let frame = 0;
		const updateActive = () => {
			if (frame) return;
			frame = window.requestAnimationFrame(() => {
				frame = 0;
				if (!open) return;
				const feedRect = feedEl.getBoundingClientRect();
				const anchorY = feedRect.top + feedRect.height * 0.3;
				let bestKey = turns[0]?.key ?? null;
				let bestDist = Infinity;
				for (const turn of turns) {
					const node = feedEl.querySelector<HTMLElement>(`[data-turn-key="${CSS.escape(turn.key)}"]`);
					if (!node) continue;
					const rect = node.getBoundingClientRect();
					const dist = Math.abs(rect.top - anchorY);
					if (dist < bestDist) {
						bestDist = dist;
						bestKey = turn.key;
					}
				}
				setActiveKey(bestKey);
			});
		};

		updateActive();
		feedEl.addEventListener("scroll", updateActive, { passive: true });
		return () => {
			feedEl.removeEventListener("scroll", updateActive);
			if (frame) window.cancelAnimationFrame(frame);
		};
	}, [feedRef, turns, open]);

	if (turns.length < 3) return null;

	const jumpToTurn = (key: string) => {
		const feedEl = feedRef.current;
		if (!feedEl) return;
		const node = feedEl.querySelector<HTMLElement>(`[data-turn-key="${CSS.escape(key)}"]`);
		if (!node) return;
		node.scrollIntoView({ behavior: "smooth", block: "start" });
		setActiveKey(key);
		setOpen(false);
		node.classList.remove("mw-turn-flash");
		void node.offsetWidth;
		node.classList.add("mw-turn-flash");
	};

	return (
		<nav
			className={`mw-minimap-rail ${open ? "is-open" : ""}`}
			aria-label={`对话目录（${turns.length} 轮）`}
			onMouseEnter={() => setOpen(true)}
			onMouseLeave={() => setOpen(false)}
			onKeyDown={(e) => {
				if (e.key === "Escape") setOpen(false);
			}}
		>
			<button
				type="button"
				className="mw-minimap-ticks"
				aria-label={`展开对话目录（共 ${turns.length} 轮）`}
				aria-expanded={open}
				title={`对话目录 · ${turns.length} 轮`}
				onClick={() => setOpen((v) => !v)}
			>
				{turns.map((turn) => (
					<span
						key={turn.key}
						className={`mw-minimap-tick ${activeKey === turn.key ? "active" : ""}`}
					/>
				))}
			</button>
			{open && (
				<div className="mw-minimap-popover" role="region" aria-label="对话轮次列表">
					<div className="mw-minimap-popover-title">对话目录 · {turns.length} 轮</div>
					<div className="mw-minimap-list">
						{turns.map((turn) => (
							<button
								key={turn.key}
								type="button"
								className={`mw-minimap-item ${activeKey === turn.key ? "active" : ""}`}
								onClick={() => jumpToTurn(turn.key)}
							>
								<span className="mw-minimap-num">{String(turn.turnNumber).padStart(2, "0")}</span>
								<span className="mw-minimap-text">{turn.preview}</span>
							</button>
						))}
					</div>
				</div>
			)}
		</nav>
	);
}

/* ──────────────────────────────────────────────────────────────────────────
 * 4. Assistant Workbench Footer (内联方案快捷选 + 下一步行动胶囊)
 * ────────────────────────────────────────────────────────────────────────── */

export function AssistantWorkbenchFooter({
	message,
	text,
	lastUserPrompt,
	todoState,
}: {
	message: ConversationMessage;
	text: string;
	lastUserPrompt?: string;
	todoState?: TodoState;
}) {
	const interaction = useMessageInteraction();
	const optionChips = useMemo(() => detectInlineOptionChips(text), [text]);
	const { suggestions } = useMemo(
		() =>
			extractRecapAndSuggestions(text, {
				lastUserPrompt,
				todos: todoState?.todos ?? [],
				toolCalls: message.toolCalls ?? [],
				isError: Boolean(message.isError || message.errorMessage),
			}),
		[text, lastUserPrompt, todoState, message.toolCalls, message.isError, message.errorMessage],
	);

	if (!interaction?.onSendPrompt || (optionChips.length === 0 && suggestions.length === 0)) {
		return null;
	}

	return (
		<div className="mw-turn-workbench-bar" role="region" aria-label="快捷后续操作">
			{optionChips.length > 0 && (
				<div className="mw-quick-options-row">
					<span className="mw-bar-label">
						<Sparkles size={11} />
						<span>快速拍板</span>
					</span>
					<div className="mw-chip-group">
						{optionChips.map((chip, idx) => (
							<button
								key={`${chip.label}-${idx}`}
								type="button"
								className={`mw-action-chip choice ${chip.recommended ? "recommended" : ""}`}
								title="点击直接回复此选项（按住 Option/Shift 填入输入框）"
								onClick={(e) => {
									if (e.altKey || e.shiftKey) interaction.onPrefillPrompt?.(chip.prompt);
									else interaction.onSendPrompt?.(chip.prompt);
								}}
							>
								<span>{chip.label}</span>
								{chip.recommended && <span className="mw-rec-pill">推荐</span>}
								<ChevronRight size={11} />
							</button>
						))}
					</div>
				</div>
			)}

			{suggestions.length > 0 && (
				<div className="mw-quick-suggestions-row">
					<span className="mw-bar-label">
						<ArrowRight size={11} />
						<span>下一步</span>
					</span>
					<div className="mw-chip-group">
						{suggestions.slice(0, 3).map((s, idx) => {
							const isCmd = isCommandLike(s);
							return (
								<button
									key={`${s}-${idx}`}
									type="button"
									className="mw-action-chip"
									title={`点击直接发送（按住 Option/Shift 填入输入框）：“${s}”`}
									onClick={(e) => {
										if (e.altKey || e.shiftKey) interaction.onPrefillPrompt?.(s);
										else interaction.onSendPrompt?.(s);
									}}
								>
									{isCmd ? <Terminal size={11} /> : <Sparkles size={11} />}
									<span>{s}</span>
								</button>
							);
						})}
					</div>
				</div>
			)}
		</div>
	);
}

/* ──────────────────────────────────────────────────────────────────────────
 * 5. Context-Aware Interactive Empty Workbench (真实上下文启动卡)
 * ────────────────────────────────────────────────────────────────────────── */

export function EmptyConversationWorkbench({
	gitStatus,
	activeGoal,
	onPickStarter,
}: {
	gitStatus?: GitStatusResult | null;
	activeGoal?: PersonalGoalRecord | null;
	onPickStarter(prompt: string, sendImmediately?: boolean): void;
}) {
	const dirtyCount = gitStatus?.isRepo ? (gitStatus.files?.length ?? 0) : 0;

	const cards = useMemo(() => {
		const list: Array<{
			id: string;
			icon: "git" | "goal" | "chart" | "choice" | "preview";
			badge: string;
			title: string;
			desc: string;
			prompt: string;
			send?: boolean;
		}> = [];

		if (dirtyCount > 0) {
			list.push({
				id: "git-review",
				icon: "git",
				badge: `Git · ${gitStatus?.branch ?? "HEAD"}`,
				title: `审查当前 ${dirtyCount} 个未提交改动`,
				desc: "总结核心变更、指出潜在风险，并给出后续提交建议",
				prompt: `请审查当前工作区（${gitStatus?.branch ?? "当前分支"}）的 ${dirtyCount} 个未提交改动，按风险等级给出结构化结论和下一步选择。`,
				send: true,
			});
		}

		if (activeGoal) {
			list.push({
				id: "active-goal",
				icon: "goal",
				badge: "当前目标",
				title: `推进：${activeGoal.title}`,
				desc: "梳理已完成节点与下一步可执行路线图",
				prompt: `围绕当前目标「${activeGoal.title}」，请用步骤路线图梳理下一步最关键的行动项，并让我选先做哪一项。`,
				send: true,
			});
		}

		list.push(
			{
				id: "starter-compare",
				icon: "choice",
				badge: "方案决策",
				title: "对比多个方案并让我拍板",
				desc: "生成并排对比卡片与交互式决策选项，直接点击选型",
				prompt: "帮我对比以下几个方案的优缺点，用对比卡片和决策选项卡让我直接选择：",
			},
			{
				id: "starter-chart",
				icon: "chart",
				badge: "数据可视化",
				title: "分析数据并生成交互图表",
				desc: "用指标看板、柱状图或流程图把复杂信息可视化呈现",
				prompt: "请分析以下数据，并用指标卡片和交互式图表展示核心结论：",
			},
			{
				id: "starter-preview",
				icon: "preview",
				badge: "交互原型",
				title: "写一个可直接在消息里玩的原型",
				desc: "生成带交互的 HTML/SVG 组件，在消息流里原地体验",
				prompt: "帮我设计并生成一个可直接内联交互预览的轻量 HTML 小工具：",
			},
		);

		return list.slice(0, 4);
	}, [dirtyCount, gitStatus?.branch, activeGoal]);

	return (
		<div className="reference-draft-welcome">
			<div className="reference-draft-hero mw-empty-workbench">
				<div className="reference-draft-icon">
					<Sparkles size={26} />
				</div>
				<h2>开启新对话</h2>
				<p>支持富交互卡片、数据图表、流程图、原地预览、划词追问与本地工具执行。</p>
				<div className="mw-starter-grid">
					{cards.map((card) => {
						const IconComp =
							card.icon === "git"
								? GitBranch
								: card.icon === "goal"
									? Target
									: card.icon === "chart"
										? Activity
										: card.icon === "preview"
											? Eye
											: Layers;
						return (
							<button
								key={card.id}
								type="button"
								className="mw-starter-card"
								onClick={() => onPickStarter(card.prompt, card.send)}
							>
								<div className="mw-starter-head">
									<span className="mw-badge">
										<IconComp size={11} />
										<span>{card.badge}</span>
									</span>
									<ArrowRight size={12} className="mw-starter-arrow" />
								</div>
								<strong className="mw-starter-title">{card.title}</strong>
								<span className="mw-starter-desc">{card.desc}</span>
							</button>
						);
					})}
				</div>
			</div>
		</div>
	);
}
