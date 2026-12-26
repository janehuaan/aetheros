import { useEffect, useMemo, useRef, useState } from "react";
import {
	Activity,
	ArrowRight,
	ArrowUp,
	Check,
	Circle,
	Clock3,
	Folder,
	GitBranch,
	MessageSquare,
	Plus,
	RefreshCw,
	Sparkles,
	Target,
	Zap,
} from "../../icons.tsx";
import type { GitStatusResult } from "../../../types.ts";
import type { PersonalGoalRecord, TodayBriefing, View } from "../../../lib/app-types.ts";
import {
	desktopApi,
	type IntelStreamMessage,
} from "../../../api.ts";
import { MarkdownText } from "../../../lib/markdown.tsx";
import { useAgentOS } from "../../../lib/agent-os.ts";
import { draftStore } from "../../../lib/draft-store";
import { activeTools, goalPercent, projectGoals, workspaceFacts } from "./now-model";
import "./now-workbench.css";

// Separate from per-chat drafts, including when navigation unmounts Today mid-send.
const TODAY_DRAFT_KEY = "__today_draft__";

const WEEKDAYS = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"] as const;

interface NowSurfaceProps {
	workspace?: string;
	instanceId?: string;
	gitStatus?: GitStatusResult | null;
	gitLoading?: boolean;
	userProfile?: { nickname?: string; avatarEmoji?: string; avatarUrl?: string };
	onNavigate: (view: View) => void;
	onSendPrompt: (prompt: string) => Promise<void>;
	sending?: boolean;
	onRefreshGit?: () => void;
	onOpenSettings: () => void;
}

interface ProjectSummary {
	cwd: string;
	name: string;
	sessions: number;
	online: number;
	lastSeenAt: string;
	goal?: PersonalGoalRecord;
}

function basename(path?: string): string {
	if (!path) return "";
	return path.split(/[/\\]/).filter(Boolean).at(-1) ?? path;
}

function formatDateEyebrow(date: Date): string {
	return `${date.getMonth() + 1}月${date.getDate()}日 · ${WEEKDAYS[date.getDay()]}`;
}

function openUrl(url: string) {
	void desktopApi
		.openExternal(url)
		.catch(() => window.open(url, "_blank", "noopener,noreferrer"));
}

export function NowSurface({
	workspace,
	instanceId,
	gitStatus,
	gitLoading,
	userProfile,
	onNavigate,
	onSendPrompt,
	sending = false,
	onRefreshGit,
}: NowSurfaceProps) {
	const [briefing, setBriefing] = useState<TodayBriefing | null>(null);
	const {
		goals,
		openCards,
		activity,
		workspaceWorldState,
		workspaceWorldLoading,
		workspaceWorldError,
		runtimeSnapshot,
		liveSession,
		loading,
		reload,
		executeCard,
		dismissCard,
	} = useAgentOS({ workspace });

	const activeLiveSession =
		instanceId && liveSession.instanceId === instanceId ? liveSession : undefined;
	const isStreaming = Boolean(activeLiveSession?.isStreaming);

	// The proactive engine can emit many cards with the same title (for example
	// repeated self-repair findings). Group them so the page shows distinct
	// decisions instead of a wall of near-identical rows.
	const groupedCards = (() => {
		const groups = new Map<string, { key: string; title: string; summary: string; cards: typeof openCards }>();
		for (const card of openCards) {
			const key = card.title.trim().toLowerCase() || card.id;
			const existing = groups.get(key);
			if (existing) existing.cards.push(card);
			else groups.set(key, { key, title: card.title, summary: card.summary ?? "", cards: [card] });
		}
		return [...groups.values()];
	})();

	useEffect(() => {
		let current = true;
		const refreshBriefing = async (refreshState: boolean) => {
			try {
				const next = await desktopApi.getTodayBriefing();
				if (!current || !next) return;
				setBriefing(next);
				if (refreshState) await reload();
			} catch {
				// Local greeting and live state remain available if briefing RPC is unavailable.
			}
		};
		void refreshBriefing(true);
		const handler = () => {
			void refreshBriefing(false);
			// Proactive scans and card decisions change the action-card snapshot too;
			// without this the Today surface kept stale "open" cards until a manual reload.
			void reload();
		};
		if (typeof window !== "undefined") window.addEventListener("aether:proactive", handler);
		return () => {
			current = false;
			if (typeof window !== "undefined") window.removeEventListener("aether:proactive", handler);
		};
	}, [workspace, reload]);

	const [draft, setDraft] = useState(
		() => draftStore.getDraft(TODAY_DRAFT_KEY)?.text ?? "",
	);
	const draftRef = useRef(draft);
	const submittingRef = useRef(false);
	const [submitting, setSubmitting] = useState(false);
	const [sendError, setSendError] = useState<string>();
	const [now, setNow] = useState(() => new Date());
	const [busyCardId, setBusyCardId] = useState<string>();
	const [notice, setNotice] = useState<string>();
	const [intelMessages, setIntelMessages] = useState<IntelStreamMessage[]>([]);
	const [intelLoading, setIntelLoading] = useState(false);
	const [intelError, setIntelError] = useState<string>();
	const [intelLastPushAt, setIntelLastPushAt] = useState<string>();
	const inputRef = useRef<HTMLInputElement>(null);
	const scrollRef = useRef<HTMLDivElement>(null);

	useEffect(() => {
		scrollRef.current?.scrollTo({ top: 0 });
	}, []);

	useEffect(() => {
		const timer = setInterval(() => setNow(new Date()), 30_000);
		return () => clearInterval(timer);
	}, []);

	useEffect(() => {
		if (!notice) return;
		const timer = setTimeout(() => setNotice(undefined), 4200);
		return () => clearTimeout(timer);
	}, [notice]);

	const loadIntelStream = async () => {
		setIntelLoading(true);
		setIntelError(undefined);
		try {
			const res = await desktopApi.getIntelStream(100);
			setIntelMessages(Array.isArray(res?.messages) ? res.messages : []);
			setIntelLastPushAt(res?.lastPushAt);
		} catch (error) {
			setIntelError(error instanceof Error ? error.message : String(error));
		} finally {
			setIntelLoading(false);
		}
	};

	useEffect(() => {
		void loadIntelStream();
		const poll = setInterval(() => void loadIntelStream(), 60_000);
		return () => clearInterval(poll);
	}, []);


	const userName = userProfile?.nickname?.trim() || "用户";
	const hour = now.getHours();
	const fallbackGreeting =
		hour < 6
			? `夜深了，${userName}`
			: hour < 12
				? `上午好，${userName}`
				: hour < 18
					? `下午好，${userName}`
					: `晚上好，${userName}`;
	const greeting = briefing?.greeting?.trim() || fallbackGreeting;

	const liveRuns = useMemo(
		() =>
			runtimeSnapshot.runs.filter(
				(run) => run.status === "running" || run.status === "queued",
			),
		[runtimeSnapshot.runs],
	);
	const liveTools = activeTools(activeLiveSession?.runningTools ?? []);
	const isWorking =
		Boolean(activeLiveSession?.isStreaming) ||
		liveTools.length > 0 ||
		liveRuns.some((run) => run.status === "running");

	const subtitle = isWorking
		? "Aether 正在处理手头的任务，你可以随时补充说明。"
		: openCards.length
			? `有 ${openCards.length} 项建议等你确认${groupedCards.length < openCards.length ? `，已合并为 ${groupedCards.length} 类` : ""}。`
			: "直接输入想推进的事，交给 Aether 拆解并执行。";

	const projects = useMemo<ProjectSummary[]>(() => {
		const byCwd = new Map<string, ProjectSummary>();
		for (const instance of runtimeSnapshot.instances) {
			if (!instance.cwd) continue;
			const current = byCwd.get(instance.cwd) ?? {
				cwd: instance.cwd,
				name: basename(instance.cwd),
				sessions: 0,
				online: 0,
				lastSeenAt: "",
			};
			current.sessions += 1;
			if (instance.status === "online" || instance.status === "starting") current.online += 1;
			const seen = instance.lastSeenAt ?? instance.createdAt ?? "";
			if (seen > current.lastSeenAt) current.lastSeenAt = seen;
			byCwd.set(instance.cwd, current);
		}
		return [...byCwd.values()]
			.map((project) => ({
				...project,
				goal: projectGoals(goals, runtimeSnapshot.instances, project.cwd)[0],
			}))
			.sort((a, b) => (b.lastSeenAt > a.lastSeenAt ? 1 : -1))
			.slice(0, 3);
	}, [goals, runtimeSnapshot.instances]);

	const changedFiles = gitStatus?.isRepo ? gitStatus.files.length : 0;
	const knownWorkspaceFacts = workspaceFacts(workspaceWorldState);
	const inProgressCount = liveRuns.length + goals.length;

	const updateDraft = (text: string) => {
		draftRef.current = text;
		setDraft(text);
		draftStore.setDraft(TODAY_DRAFT_KEY, { text });
	};

	const fillPrompt = (prompt: string) => {
		updateDraft(prompt);
		inputRef.current?.focus();
	};

	const submitDraft = async (): Promise<void> => {
		const submitted = draftRef.current;
		const text = submitted.trim();
		if (!text || submittingRef.current) return;
		submittingRef.current = true;
		setSubmitting(true);
		setSendError(undefined);
		draftStore.setDraft(TODAY_DRAFT_KEY, { text: submitted });
		setIntelMessages((current) => [...current, {
			id: `local-${Date.now()}`,
			role: "user",
			content: text,
			createdAt: new Date().toISOString(),
		}]);
		try {
			await desktopApi.replyIntel(text);
			if (draftStore.getDraft(TODAY_DRAFT_KEY)?.text === submitted) {
				draftStore.clearDraft(TODAY_DRAFT_KEY);
				if (draftRef.current === submitted) {
					draftRef.current = "";
					setDraft("");
				}
			}
			void loadIntelStream();
		} catch (caught) {
			setSendError(
				`发送失败，草稿已保留：${caught instanceof Error ? caught.message : String(caught)}`,
			);
		} finally {
			submittingRef.current = false;
			setSubmitting(false);
		}
	};

	const handleExecuteCard = async (cardId: string) => {
		const card = openCards.find((item) => item.id === cardId);
		if (!card) return;
		setBusyCardId(cardId);
		try {
			const result = await executeCard(card);
			setNotice(
				result.success
					? `已通过统一网关执行：${result.message || card.title}`
					: `执行失败：${result.message || "未返回具体原因"}`,
			);
		} catch (error) {
			setNotice(`操作未完成：${error instanceof Error ? error.message : String(error)}`);
		} finally {
			setBusyCardId(undefined);
		}
	};

	const handleExecuteCards = async (groupKey: string, cards: typeof openCards) => {
		setBusyCardId(groupKey);
		let succeeded = 0;
		try {
			for (const card of cards) {
				const result = await executeCard(card);
				if (result.success) succeeded += 1;
			}
			setNotice(succeeded === cards.length ? `已处理 ${succeeded} 项同类建议` : `已处理 ${succeeded}/${cards.length} 项建议`);
		} catch (error) {
			setNotice(`操作未完成：${error instanceof Error ? error.message : String(error)}`);
		} finally {
			setBusyCardId(undefined);
		}
	};

	const handleDismissCards = async (groupKey: string, cards: typeof openCards) => {
		setBusyCardId(groupKey);
		try {
			for (const card of cards) await dismissCard(card);
		} catch (error) {
			setNotice(`操作未完成：${error instanceof Error ? error.message : String(error)}`);
		} finally {
			setBusyCardId(undefined);
		}
	};

	const handleDismissCard = async (cardId: string) => {
		const card = openCards.find((item) => item.id === cardId);
		if (!card) return;
		setBusyCardId(cardId);
		try {
			const success = await dismissCard(card);
			setNotice(success ? `已忽略：${card.title}` : `忽略失败：${card.title}`);
		} catch (error) {
			setNotice(`操作未完成：${error instanceof Error ? error.message : String(error)}`);
		} finally {
			setBusyCardId(undefined);
		}
	};

	const elapsed = (iso?: string): string => {
		if (!iso) return "";
		const started = new Date(iso).getTime();
		if (Number.isNaN(started)) return "";
		const seconds = Math.max(0, Math.round((now.getTime() - started) / 1000));
		if (seconds < 60) return `${seconds} 秒`;
		if (seconds < 3600) return `${Math.round(seconds / 60)} 分钟`;
		if (seconds < 86_400) return `${Math.round(seconds / 3600)} 小时`;
		return `${Math.round(seconds / 86_400)} 天`;
	};

	const intelTime = (iso: string): string => {
		const date = new Date(iso);
		if (Number.isNaN(date.getTime())) return "";
		return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
	};
	const intelDay = (iso: string): string => {
		const date = new Date(iso);
		if (Number.isNaN(date.getTime())) return "";
		return date.toLocaleDateString([], { month: "numeric", day: "numeric" });
	};
	const renderIntelMessage = (message: IntelStreamMessage) => (
		message.role === "assistant" ? (
			<div className="now-intel-message is-assistant" key={message.id}>
				<span className="now-intel-avatar" aria-hidden="true">A</span>
				<div className="now-intel-bubble">
					<div className="now-intel-bubble-head">
						<strong>Aether</strong>
						<span>{intelDay(message.createdAt)} {intelTime(message.createdAt)}</span>
						{message.kind === "hourly" && <span className="now-intel-badge">每小时更新</span>}
					</div>
					<div className="now-intel-content">
						<MarkdownText text={message.content} />
					</div>
				</div>
			</div>
		) : (
			<div className="now-intel-message is-user" key={message.id}>
				<div className="now-intel-bubble">
					<p>{message.content}</p>
					<span className="now-intel-time">{intelTime(message.createdAt)}</span>
				</div>
			</div>
		)
	);

	return (
		<div className="now-workbench">
			<div className="now-scroll" ref={scrollRef}>
				<div className="now-content" role="region" aria-label="个人助理首页">
					{/* Editorial Masthead */}
					<header className="now-masthead">
						<div className="now-masthead-top">
							<span className="now-date-eyebrow">{formatDateEyebrow(now)}</span>
							<div className="now-masthead-meta">
								{workspace && (
									<span className="now-workspace-chip" title={workspace}>
										工作区：{basename(workspace)}
										{gitStatus?.isRepo && (
											<>
												<GitBranch size={11} />
												{gitStatus.branch}
												{changedFiles > 0 ? ` · ${changedFiles} 变更` : ""}
											</>
										)}
										{onRefreshGit && (
											<button
												type="button"
												className="now-inline-icon"
												onClick={onRefreshGit}
												aria-label="刷新工作区状态"
												disabled={gitLoading}
											>
												<RefreshCw size={11} />
											</button>
										)}
									</span>
								)}
								<button
									type="button"
									className="now-refresh-btn"
									onClick={() => void reload()}
									title="刷新今日状态"
									aria-label="刷新今日状态"
									disabled={loading}
								>
									<RefreshCw size={13} />
								</button>
							</div>
						</div>

						<div className="now-masthead-title">
							<h1>{greeting}</h1>
							<p className="now-hero-sub">
								{isWorking && <span className="now-status-dot is-working" />}
								{subtitle}
								{briefing?.dailyFocus && (
									<span className="now-hero-focus"> · {briefing.dailyFocus}</span>
								)}
							</p>
						</div>
					</header>

					{(sendError || notice) && (
						<div className="now-hero-messages">
							{sendError && (
								<div role="alert" id="now-send-error" className="now-error">
									<span>{sendError}</span>
									<button
										className="now-link"
										type="button"
										disabled={sending || submitting}
										onClick={submitDraft}
									>
										重试发送
									</button>
								</div>
							)}
							{notice && (
								<div className="now-notice" role="status">
									<Check size={13} />
									<span>{notice}</span>
									<button
										className="now-link"
										type="button"
										onClick={() => onNavigate("activity")}
									>
										查看回执
									</button>
								</div>
							)}
						</div>
					)}

					{/* Conditional Full-Width Approvals Banner (keeps Bento rows aligned) */}
					{openCards.length > 0 && (
						<section className="now-card now-proposals-card" aria-labelledby="now-focus-title">
							<div className="now-card-head">
								<h2 id="now-focus-title">
									<Target size={14} />
									待你拍板
									<span className="now-count is-accent">{openCards.length}</span>
								</h2>
								<button
									type="button"
									className="now-link"
									onClick={() => onNavigate("activity")}
								>
									全部动态 <ArrowRight size={12} />
								</button>
							</div>
							<ul className="now-checklist">
								{groupedCards.slice(0, 4).map((group) => (
									<li key={group.key} title={group.summary}>
										<span className="now-check-label">
											<span className="now-check-title">
												{group.title}
												{group.cards.length > 1 && <span className="now-check-count">×{group.cards.length}</span>}
											</span>
											{group.summary && (
												<span className="now-check-meta">{group.summary}</span>
											)}
										</span>
										<div className="now-check-actions">
											<button
												type="button"
												className="now-approve"
												disabled={Boolean(busyCardId)}
												onClick={() => void handleExecuteCards(group.key, group.cards)}
											>
												{busyCardId === group.key ? <Circle size={12} /> : <Check size={12} />}
												<span>
													{busyCardId === group.key
														? "处理中…"
														: group.cards.length > 1
															? `批准执行 ×${group.cards.length}`
															: "批准执行"}
												</span>
											</button>
											<button
												type="button"
												className="now-dismiss-text"
												disabled={Boolean(busyCardId)}
												onClick={() => void handleDismissCards(group.key, group.cards)}
											>
												忽略
											</button>
										</div>
									</li>
								))}
							</ul>
						</section>
					)}

					<section className="now-card now-intel-chat" aria-label="情报推送">
						<div className="now-intel-chat-head">
							<div className="now-intel-chat-title">
								<Sparkles size={14} />
								<strong>Aether 情报</strong>
								<span>每小时更新</span>
							</div>
							<div className="now-intel-chat-meta">
								{intelLastPushAt && <span>最近更新 {intelTime(intelLastPushAt)}</span>}
								<button
									type="button"
									className="now-inline-icon"
									aria-label="刷新情报"
									title="刷新情报"
									disabled={intelLoading}
									onClick={() => void loadIntelStream()}
								>
									<RefreshCw size={11} className={intelLoading ? "spin" : undefined} />
								</button>
							</div>
						</div>
						<div className="now-intel-messages" aria-live="polite">
							{intelMessages.length > 0 ? intelMessages.map(renderIntelMessage) : (
								<p className="now-intel-empty">
									{intelLoading ? "正在读取情报…" : "还没有推送。我会每小时检查一次，有新的相关资讯就发在这里。"}
								</p>
							)}
							{intelError && <p className="now-intel-error" role="alert">情报暂不可用：{intelError}</p>}
						</div>
					</section>

					{/* Command Card */}
					<section className="now-command-card" aria-label="快速指令">
						<div className="now-search-pill">
							<input
								ref={inputRef}
								type="text"
								aria-label="补充情报偏好"
								aria-describedby={sendError ? "now-send-error" : undefined}
								value={draft}
								onChange={(event) => updateDraft(event.target.value)}
								onKeyDown={(event) => {
									if (
										event.key === "Enter" &&
										!event.nativeEvent.isComposing &&
										event.keyCode !== 229
									)
										void submitDraft();
								}}
								placeholder="告诉助理你想多关注什么，例如：多推 Rust / Agent 框架…"
							/>
							{!draft.trim() && <kbd className="now-kbd">⌘K</kbd>}
							<button
								className={`now-send${draft.trim() ? " is-ready" : ""}`}
								type="button"
								onClick={submitDraft}
								disabled={!draft.trim() || sending || submitting}
								aria-busy={sending || submitting}
								aria-label={sendError ? "重试发送" : "发送指令"}
								title="交给对话面板执行"
							>
								<ArrowUp size={15} />
							</button>
						</div>


					</section>



				</div>
			</div>
		</div>
	);
}
