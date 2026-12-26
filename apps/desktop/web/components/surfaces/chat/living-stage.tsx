import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import {
	ArrowLeft,
	ArrowRight,
	BrainCircuit,
	ChevronDown,
	ChevronLeft,
	ChevronRight,
	Eye,
	Layers,
	RotateCcw,
	Search,
	Sparkles,
	Star,
	Volume2,
	VolumeX,
	Zap,
} from "../../icons";
import type { PetStatus } from "../../pet/desktop-pet";
import { TextShimmer } from "@/components/ui/notchset/text-shimmer";
import { MarkdownText } from "../../../lib/markdown";
import { formatAgentError } from "../../../lib/agent-error";
import { contentImages, toolCalls, type ActionChainItem } from "../../../lib/helpers";
import type { TurnProgress } from "../../../lib/turn-progress";
import type { BlockingConversationUiRequest, PersonalGoalRecord } from "../../../lib/app-types";
import type { ConversationUiResponse, GitStatusResult, RunningTool, TodoState } from "../../../types";
import {
	deriveLiveMurmur,
	parseStageBeats,
	speakStageText,
	stopStageSpeech,
	type StageScene,
} from "../../../lib/living-stage";
import { MessageImages } from "./message-images";
import { InlineUiRequestCard } from "./message-widgets";
import {
	AssistantWorkbenchFooter,
	EmptyConversationWorkbench,
	TurnChangedFilesDrawer,
} from "./message-workbench-controls";
import { AgentActionChain, ExecutionGroupDetails } from "../workspace/action-chain";
import { ReasoningBlock } from "../workspace/reasoning-block";
import { TurnProgressRow } from "../workspace/turn-progress-row";

const STAGE_SPRITES: Record<PetStatus, string> = {
	idle: "./aether-pet-idle.png",
	greeting: "./aether-pet-greeting.png",
	thinking: "./aether-pet-thinking.png",
	reading: "./aether-pet-reading.png",
	working: "./aether-pet-working.png",
	done: "./aether-pet-done.png",
	surprised: "./aether-pet-surprised.png",
	sleepy: "./aether-pet-sleepy.png",
};

const POKE_REACTIONS: Array<{ pose: PetStatus; line: string }> = [
	{ pose: "greeting", line: "我在呢～想切到哪一幕或者直接说下一件事？" },
	{ pose: "surprised", line: "哎呀别戳我啦！按 ⌥Space 我也能直接飞到你桌面旁边陪你聊哦～" },
	{ pose: "done", line: "随时待命，有什么想法直接丢过来！" },
];

export function LivingStageFilmstrip({
	scenes,
	selectedSceneIdx,
	onSelectScene,
	voiceEnabled,
	onToggleVoice,
	embedded = false,
	showVoiceToggle = !embedded,
	bookmarkedSceneIds,
	bookmarkFilterOnly = false,
	onToggleBookmarkFilter,
}: {
	scenes: StageScene[];
	selectedSceneIdx: number;
	onSelectScene: (idx: number) => void;
	voiceEnabled: boolean;
	onToggleVoice: () => void;
	embedded?: boolean;
	showVoiceToggle?: boolean;
	bookmarkedSceneIds?: ReadonlySet<string>;
	bookmarkFilterOnly?: boolean;
	onToggleBookmarkFilter?: () => void;
}) {
	const trackRef = useRef<HTMLDivElement | null>(null);
	const clampedSceneIdx = Math.min(Math.max(0, selectedSceneIdx), Math.max(0, scenes.length - 1));
	const hasBookmarks = Boolean(bookmarkedSceneIds && bookmarkedSceneIds.size > 0);
	const visibleEntries = useMemo(() => {
		const all = scenes.map((scene, idx) => ({ scene, idx }));
		if (!bookmarkFilterOnly || !hasBookmarks) return all;
		const filtered = all.filter((entry) => bookmarkedSceneIds?.has(entry.scene.id));
		return filtered.length > 0 ? filtered : all;
	}, [scenes, bookmarkFilterOnly, hasBookmarks, bookmarkedSceneIds]);

	useEffect(() => {
		const track = trackRef.current;
		if (!track) return;
		const activeBtn = track.querySelector<HTMLElement>('[aria-selected="true"]');
		activeBtn?.scrollIntoView({ block: "nearest", inline: "nearest" });
	}, [clampedSceneIdx, scenes.length, bookmarkFilterOnly]);

	if (scenes.length === 0) return null;

	const currentVisiblePos = visibleEntries.findIndex((entry) => entry.idx === clampedSceneIdx);
	const prevTargetIdx = currentVisiblePos > 0 ? visibleEntries[currentVisiblePos - 1]!.idx : Math.max(0, clampedSceneIdx - 1);
	const nextTargetIdx =
		currentVisiblePos >= 0 && currentVisiblePos < visibleEntries.length - 1
			? visibleEntries[currentVisiblePos + 1]!.idx
			: Math.min(scenes.length - 1, clampedSceneIdx + 1);

	return (
		<div className={`ls-filmstrip-bar${embedded ? " is-header-embedded" : ""}`}>
			<div className="ls-filmstrip-nav">
				{/* The header-embedded stepper omits the arrows: keyboard ← / → steps
				   scenes (window-level listener), and dropping the buttons keeps the
				   strip clear of the header's side columns. */}
				{!embedded && (
				<button
					type="button"
					className="ls-nav-arrow"
					disabled={currentVisiblePos === 0 || clampedSceneIdx <= 0}
					onClick={() => onSelectScene(prevTargetIdx)}
					title="上一幕 (←)"
					aria-label="上一幕"
				>
					<ChevronLeft size={13} />
				</button>
				)}
				<div ref={trackRef} className="ls-filmstrip-track" role="tablist" aria-label="对话场景分镜">
					{visibleEntries.map(({ scene: sc, idx }) => {
						const isCurrent = idx === clampedSceneIdx;
						const isStarred = Boolean(bookmarkedSceneIds?.has(sc.id));
						const showTitle = !embedded || isCurrent;
						return (
							<button
								key={sc.id}
								type="button"
								role="tab"
								aria-selected={isCurrent}
								className={`ls-scene-pill${isCurrent ? " active" : ""}${!showTitle ? " is-index-only" : ""}${isStarred ? " is-starred" : ""}`}
								onClick={() => onSelectScene(idx)}
								title={`第 ${sc.sceneNumber} 幕${isStarred ? "（已收藏）" : ""}：${sc.title}`}
							>
								{isStarred && <Star size={9} className="ls-scene-star" aria-hidden="true" />}
								<span className="ls-scene-num">{String(sc.sceneNumber).padStart(2, "0")}</span>
								{showTitle && <span className="ls-scene-title">{sc.title}</span>}
							</button>
						);
					})}
				</div>
				{!embedded && (
				<button
					type="button"
					className="ls-nav-arrow"
					disabled={
						(currentVisiblePos >= 0 && currentVisiblePos >= visibleEntries.length - 1) ||
						clampedSceneIdx >= scenes.length - 1
					}
					onClick={() => onSelectScene(nextTargetIdx)}
					title="下一幕 (→)"
					aria-label="下一幕"
				>
					<ChevronRight size={13} />
				</button>
				)}
				{hasBookmarks && onToggleBookmarkFilter && (
					<button
						type="button"
						className={`ls-bookmark-filter-btn${bookmarkFilterOnly ? " active" : ""}`}
						onClick={onToggleBookmarkFilter}
						title={bookmarkFilterOnly ? "显示全部幕" : `只看已收藏的 ${bookmarkedSceneIds!.size} 幕`}
						aria-label={bookmarkFilterOnly ? "显示全部幕" : "只看已收藏分镜"}
						aria-pressed={bookmarkFilterOnly}
					>
						<Star size={11} />
					</button>
				)}
			</div>

			{showVoiceToggle && (
				<div className="ls-filmstrip-tools">
					<button
						type="button"
						className={`mw-mini-btn ${voiceEnabled ? "accent" : ""}`}
						onClick={onToggleVoice}
						title={voiceEnabled ? "关闭语音旁白" : "开启语音旁白（自动念出核心字幕）"}
					>
						{voiceEnabled ? <Volume2 size={12} /> : <VolumeX size={12} />}
						<span>{voiceEnabled ? "播报中" : "静音"}</span>
					</button>
				</div>
			)}
		</div>
	);
}

export function LivingStageView({
	scenes,
	isWorking,
	runningTools,
	turnProgress,
	turnMeta,
	todoState,
	workspace,
	gitStatus,
	activeGoal,
	assistantName = "Sakurana",
	canRetryLastTurn,
	justSteered,
	pendingUiRequest,
	respondingUiRequest,
	onRespondUiRequest,
	onRetryMessage,
	onPickStarter,
	onRefreshGit,
	renderUserSceneRow,
	renderAssistantActions,
	selectedSceneIdx: controlledSceneIdx,
	onSelectScene,
	voiceEnabled: controlledVoiceEnabled,
	onToggleVoice,
	hideFilmstrip = false,
}: {
	scenes: StageScene[];
	isWorking: boolean;
	runningTools: RunningTool[];
	turnProgress?: TurnProgress;
	turnMeta?: string;
	todoState?: TodoState;
	workspace?: string;
	gitStatus?: GitStatusResult | null;
	activeGoal?: PersonalGoalRecord | null;
	assistantName?: string;
	canRetryLastTurn: boolean;
	justSteered?: boolean;
	pendingUiRequest?: BlockingConversationUiRequest;
	respondingUiRequest?: boolean;
	onRespondUiRequest?: (response: ConversationUiResponse) => Promise<void>;
	onRetryMessage: (entryId?: string) => void;
	onPickStarter: (prompt: string, sendNow?: boolean) => void;
	onRefreshGit?: () => void;
	renderUserSceneRow: (scene: StageScene) => ReactNode;
	renderAssistantActions: (text: string, scene: StageScene) => ReactNode;
	selectedSceneIdx?: number;
	onSelectScene?: (idx: number) => void;
	voiceEnabled?: boolean;
	onToggleVoice?: () => void;
	hideFilmstrip?: boolean;
}) {
	const [internalSceneIdx, setInternalSceneIdx] = useState<number>(() => Math.max(0, scenes.length - 1));
	const [beatIdx, setBeatIdx] = useState(0);
	const [showFullScene, setShowFullScene] = useState(false);
	const [internalVoiceEnabled, setInternalVoiceEnabled] = useState(false);
	const [pokeReaction, setPokeReaction] = useState<{ pose: PetStatus; line: string } | null>(null);

	const selectedSceneIdx = controlledSceneIdx ?? internalSceneIdx;
	const setSelectedSceneIdx = (next: number | ((prev: number) => number)) => {
		const resolved = typeof next === "function" ? next(selectedSceneIdx) : next;
		if (onSelectScene) onSelectScene(resolved);
		else setInternalSceneIdx(resolved);
	};
	const voiceEnabled = controlledVoiceEnabled ?? internalVoiceEnabled;
	const toggleVoice = () => {
		if (onToggleVoice) {
			onToggleVoice();
			return;
		}
		setInternalVoiceEnabled((v) => {
			const next = !v;
			if (!next) stopStageSpeech();
			else if (spokenText) speakStageText(spokenText);
			return next;
		});
	};

	const prevSceneCountRef = useRef(scenes.length);
	const pokeCountRef = useRef(0);
	const pokeTimerRef = useRef<number | undefined>(undefined);
	const lastSpokenRef = useRef<string>("");

	// Snap to newest scene whenever a new scene arrives or session switches
	useEffect(() => {
		if (scenes.length !== prevSceneCountRef.current) {
			if (!onSelectScene) setInternalSceneIdx(Math.max(0, scenes.length - 1));
			setBeatIdx(0);
			setShowFullScene(false);
			prevSceneCountRef.current = scenes.length;
		} else if (!onSelectScene && selectedSceneIdx >= scenes.length) {
			setInternalSceneIdx(Math.max(0, scenes.length - 1));
		}
	}, [scenes.length, selectedSceneIdx, onSelectScene]);

	// Reset beat when switching scenes
	const clampedSceneIdx = Math.min(Math.max(0, selectedSceneIdx), Math.max(0, scenes.length - 1));
	const activeScene = scenes[clampedSceneIdx];
	const isLatestScene = clampedSceneIdx === scenes.length - 1;

	useEffect(() => {
		setBeatIdx(0);
		setShowFullScene(false);
	}, [activeScene?.id]);

	// Keyboard ← / → scene stepping when not typing in an input
	useEffect(() => {
		if (typeof window === "undefined" || scenes.length < 2) return;
		const onKeyDown = (e: KeyboardEvent) => {
			const target = e.target as HTMLElement | null;
			if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) {
				return;
			}
			if (e.metaKey || e.ctrlKey || e.altKey) return;
			if (e.key === "ArrowLeft") {
				e.preventDefault();
				const next = Math.max(0, clampedSceneIdx - 1);
				if (onSelectScene) onSelectScene(next);
				else setInternalSceneIdx(next);
			} else if (e.key === "ArrowRight") {
				e.preventDefault();
				const next = Math.min(scenes.length - 1, clampedSceneIdx + 1);
				if (onSelectScene) onSelectScene(next);
				else setInternalSceneIdx(next);
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [scenes.length, clampedSceneIdx, onSelectScene]);

	const assistant = activeScene?.assistantItem;
	const assistantText = assistant?.text ?? "";
	const isSceneStreaming = Boolean(isWorking && isLatestScene);

	const beats = useMemo(() => parseStageBeats(assistantText), [assistantText]);
	const safeBeatIdx = Math.min(beatIdx, Math.max(0, beats.length - 1));
	const activeBeat = beats[safeBeatIdx];
	const hasMultipleBeats = beats.length > 1 && !isSceneStreaming;

	const liveMurmur = useMemo(
		() =>
			deriveLiveMurmur({
				isWorking: isSceneStreaming,
				turnProgress: isLatestScene ? turnProgress : undefined,
				runningTools: isLatestScene ? runningTools : [],
				latestReasoning: assistant?.reasoning || activeScene?.actionReasonings.at(-1),
				latestStreamText: assistantText,
				hasError: Boolean(assistant?.message.errorMessage),
				hasPendingUi: Boolean(isLatestScene && pendingUiRequest),
				justSteered: Boolean(isLatestScene && justSteered),
			}),
		[
			isSceneStreaming,
			isLatestScene,
			turnProgress,
			runningTools,
			assistant?.reasoning,
			assistant?.message.errorMessage,
			activeScene?.actionReasonings,
			assistantText,
			pendingUiRequest,
			justSteered,
		],
	);

	const effectivePose: PetStatus = pokeReaction?.pose ?? liveMurmur.pose;
	const spokenText =
		pokeReaction?.line ??
		(isSceneStreaming
			? liveMurmur.murmur
			: activeBeat?.spokenLine || liveMurmur.murmur);

	// Optional voice narration when voice mode is enabled
	useEffect(() => {
		if (!voiceEnabled) {
			lastSpokenRef.current = "";
			stopStageSpeech();
			return;
		}
		if (isSceneStreaming || !spokenText || spokenText === lastSpokenRef.current) return;
		lastSpokenRef.current = spokenText;
		speakStageText(spokenText);
	}, [voiceEnabled, isSceneStreaming, spokenText]);

	useEffect(() => {
		return () => {
			stopStageSpeech();
			if (pokeTimerRef.current !== undefined) window.clearTimeout(pokeTimerRef.current);
		};
	}, []);

	const handlePokeActor = () => {
		const next = POKE_REACTIONS[pokeCountRef.current % POKE_REACTIONS.length]!;
		pokeCountRef.current += 1;
		setPokeReaction(next);
		if (voiceEnabled) speakStageText(next.line);
		if (pokeTimerRef.current !== undefined) window.clearTimeout(pokeTimerRef.current);
		pokeTimerRef.current = window.setTimeout(() => {
			setPokeReaction(null);
			pokeTimerRef.current = undefined;
		}, 3400);
	};

	const activeActions: ActionChainItem[] = activeScene?.actions ?? [];

	// Empty Living Stage
	if (!activeScene) {
		return (
			<div className="ls-stage ls-stage-empty">
				<div className="ls-empty-actor-row">
					<button
						type="button"
						className="ls-actor-avatar-btn"
						onClick={handlePokeActor}
						title="点一点打招呼"
					>
						<span className={`ls-actor-halo pose-${effectivePose}`} aria-hidden="true" />
						<img
							src={STAGE_SPRITES[effectivePose]}
							alt={assistantName}
							className="ls-actor-sprite small"
							draggable={false}
						/>
					</button>
					<div className="ls-dialogue-bubble">
						<div className="ls-dialogue-head">
							<strong>{assistantName}</strong>
							<span className="ls-mood-pill">{liveMurmur.badge}</span>
							<span className="ls-hotkey-hint" title="在任何 macOS 应用中随时召唤桌面伴侣">
								⌥Space 桌面随叫随到
							</span>
						</div>
						<p className="ls-dialogue-text">{spokenText}</p>
					</div>
				</div>
				<EmptyConversationWorkbench
					gitStatus={gitStatus}
					activeGoal={activeGoal}
					onPickStarter={onPickStarter}
				/>
			</div>
		);
	}

	const lastUserText = activeScene.userItem
		? (activeScene.title ?? "")
		: undefined;

	return (
		<div className={`ls-stage ${isSceneStreaming ? "is-live" : ""}`}>
			{/* 1. Top Scene Filmstrip (rendered inline only when not docked in the top ChatStatusBar) */}
			{!hideFilmstrip && (
				<LivingStageFilmstrip
					scenes={scenes}
					selectedSceneIdx={clampedSceneIdx}
					onSelectScene={(idx) => setSelectedSceneIdx(idx)}
					voiceEnabled={voiceEnabled}
					onToggleVoice={toggleVoice}
				/>
			)}

			{/* 2. Scene User Cue */}
			{activeScene.userItem && (
				<div className="ls-scene-cue">
					{renderUserSceneRow(activeScene)}
				</div>
			)}

			{/* 3. Living Companion Actor + Dialogue Subtitle Strip */}
			<div className={`ls-presence-strip pose-${effectivePose}`}>
				<button
					type="button"
					className="ls-actor-avatar-btn"
					onClick={handlePokeActor}
					title={`点一点 ${assistantName}`}
				>
					<span className={`ls-actor-halo pose-${effectivePose}`} aria-hidden="true" />
					<img
						src={STAGE_SPRITES[effectivePose]}
						alt={assistantName}
						className="ls-actor-sprite"
						draggable={false}
					/>
				</button>

				<div className="ls-dialogue-bubble">
					<div className="ls-dialogue-head">
						<strong>{assistantName}</strong>
						<span className={`ls-mood-pill pose-${effectivePose}`}>
							{isSceneStreaming && <span className="ls-live-dot" aria-hidden="true" />}
							{liveMurmur.badge}
						</span>
						{liveMurmur.detail && <span className="ls-dialogue-detail">{liveMurmur.detail}</span>}
						{!isSceneStreaming && spokenText && (
							<button
								type="button"
								className="ls-speak-once-btn"
								title="念出这句话"
								onClick={() => speakStageText(spokenText)}
							>
								🔊
							</button>
						)}
					</div>
					<p className="ls-dialogue-text">{spokenText}</p>
				</div>
			</div>

			{/* 4. Behind-the-Scenes Actions & Changed Files */}
			{(activeScene.hasActions || (isLatestScene && runningTools.length > 0)) && (
				<div className="ls-backstage">
					<ExecutionGroupDetails
						isLive={isSceneStreaming}
						summary={
							<>
								<Search size={13} />
								<span>
									{isSceneStreaming
										? "幕后正在操作…"
										: `幕后执行了 ${activeActions.length} 步操作`}
									{activeActions.some((a) => a.isError) ? " · 有失败" : ""}
								</span>
								<ChevronDown size={12} />
							</>
						}
					>
						{activeScene.actionReasonings.length > 0 && (
							<ReasoningBlock
								reasoning={activeScene.actionReasonings.join("\n\n")}
								isWorking={isSceneStreaming}
							/>
						)}
						<AgentActionChain
							defaultOpen
							actions={activeActions}
							runningTools={isSceneStreaming ? runningTools : []}
							isWorking={isSceneStreaming}
							workspaceCwd={workspace}
						/>
					</ExecutionGroupDetails>
					{activeActions.length > 0 && (
						<TurnChangedFilesDrawer
							actions={activeActions}
							workspaceCwd={workspace}
							isGitRepo={gitStatus?.isRepo}
							onRefreshGit={onRefreshGit}
						/>
					)}
				</div>
			)}

			{/* 5. Spotlight Visual Centerpiece */}
			<div className="ls-centerpiece">
				{assistant?.message.recalledMemories && assistant.message.recalledMemories.length > 0 && (
					<div className="reference-memory-recall-row">
						<span className="reference-memory-recall-badge">
							<BrainCircuit size={12} />
							<span>命中 {assistant.message.recalledMemories.length} 条记忆</span>
						</span>
					</div>
				)}

				{assistant?.reasoning && (
					<ReasoningBlock reasoning={assistant.reasoning} isWorking={isSceneStreaming} />
				)}

				{/* Keynote Beat Stepper Header (for multi-section replies) */}
				{hasMultipleBeats && (
					<div className="ls-beats-header">
						<div className="ls-beats-tabs" role="tablist" aria-label="本幕分镜节拍">
							{beats.map((b, idx) => (
								<button
									key={`${b.title}-${idx}`}
									type="button"
									role="tab"
									aria-selected={!showFullScene && idx === safeBeatIdx}
									className={`ls-beat-tab ${!showFullScene && idx === safeBeatIdx ? "active" : ""}`}
									onClick={() => {
										setShowFullScene(false);
										setBeatIdx(idx);
									}}
								>
									<span className="ls-beat-idx">{idx + 1}</span>
									<span>{b.title}</span>
									{b.hasRichBlock && <Sparkles size={10} className="ls-beat-spark" />}
								</button>
							))}
						</div>
						<button
							type="button"
							className={`mw-mini-btn ${showFullScene ? "accent" : ""}`}
							onClick={() => setShowFullScene((v) => !v)}
						>
							<Eye size={11} />
							<span>{showFullScene ? "分镜聚焦" : "整幕展开"}</span>
						</button>
					</div>
				)}

				{/* Centerpiece Content Body */}
				{assistantText ? (
					<div
						key={`${activeScene.id}-${showFullScene ? "all" : safeBeatIdx}`}
						className="reference-assistant-message ls-centerpiece-body"
					>
						<MarkdownText
							text={hasMultipleBeats && !showFullScene && activeBeat ? activeBeat.markdown : assistantText}
							streaming={isSceneStreaming}
						/>
					</div>
				) : isSceneStreaming && !assistant?.message.errorMessage ? (
					<div className="ls-live-placeholder" data-notchset>
						<TextShimmer className="text-[13px]">
							{liveMurmur.murmur || "正在为你呈现这一幕…"}
						</TextShimmer>
					</div>
				) : !isWorking && assistant?.reasoning && !assistant.message.errorMessage && toolCalls(assistant.message).length === 0 ? (
					<div className="reference-thinking-only-notice">
						<span>💭 模型已完成深度思考推演（上方已展开），未附加最终总结正文。</span>
						{assistant.isLatestAssistant && canRetryLastTurn && (
							<button
								type="button"
								className="reference-inline-retry-btn"
								onClick={() => onRetryMessage(assistant.message.entryId)}
								title="重新生成"
							>
								<RotateCcw size={11} />
								<span>重试</span>
							</button>
						)}
					</div>
				) : null}

				{/* Beat Prev/Next Footer when stepping through multi-beat scenes */}
				{hasMultipleBeats && !showFullScene && (
					<div className="ls-beat-footer">
						<button
							type="button"
							className="mw-mini-btn"
							disabled={safeBeatIdx <= 0}
							onClick={() => setBeatIdx((i) => Math.max(0, i - 1))}
						>
							<ArrowLeft size={11} />
							<span>上一节</span>
						</button>
						<div className="ls-beat-dots" aria-hidden="true">
							{beats.map((_, i) => (
								<span key={i} className={`ls-beat-dot ${i === safeBeatIdx ? "active" : ""}`} />
							))}
						</div>
						{safeBeatIdx < beats.length - 1 ? (
							<button
								type="button"
								className="mw-mini-btn accent"
								onClick={() => setBeatIdx((i) => Math.min(beats.length - 1, i + 1))}
							>
								<span>下一节：{beats[safeBeatIdx + 1]?.title}</span>
								<ChevronRight size={11} />
							</button>
						) : (
							<button
								type="button"
								className="mw-mini-btn"
								onClick={() => setShowFullScene(true)}
							>
								<Layers size={11} />
								<span>查看完整内容</span>
							</button>
						)}
					</div>
				)}

				{assistant && contentImages(assistant.message.content).length > 0 && (
					<MessageImages images={contentImages(assistant.message.content)} />
				)}

				{assistant?.message.errorMessage &&
					(/abort|已停止|cancelled/i.test(assistant.message.errorMessage) ? (
						<div className="reference-aborted-notice">
							<span className="aborted-dot" />
							<span>生成已终止</span>
							{assistant.isLatestAssistant && canRetryLastTurn && !isWorking && (
								<button
									type="button"
									className="reference-inline-retry-btn"
									onClick={() => onRetryMessage(assistant.message.entryId)}
									title="重新生成当前回复"
								>
									<RotateCcw size={11} />
									<span>重试</span>
								</button>
							)}
						</div>
					) : (
						<div className="reference-error-box">
							<div className="reference-error-text">{formatAgentError(assistant.message.errorMessage)}</div>
							{assistant.isLatestAssistant && canRetryLastTurn && !isWorking && (
								<button
									type="button"
									className="reference-error-retry-btn"
									onClick={() => onRetryMessage(assistant.message.entryId)}
									title="重新生成当前回复"
								>
									<RotateCcw size={11} />
									<span>重试</span>
								</button>
							)}
						</div>
					))}

				{assistantText && (
					<div className="reference-assistant-footer ls-actions-footer">
						{renderAssistantActions(assistantText, activeScene)}
					</div>
				)}

				{assistant && assistant.isLatestAssistant && !isWorking && assistantText && !assistant.message.errorMessage && (
					<AssistantWorkbenchFooter
						message={assistant.message}
						text={assistantText}
						lastUserPrompt={lastUserText}
						todoState={todoState}
					/>
				)}
			</div>

			{/* 6. Live Progress & Inline Decision Card */}
			{isLatestScene && <TurnProgressRow progress={turnProgress} isWorking={isWorking} />}
			{isLatestScene && pendingUiRequest && onRespondUiRequest && (
				<InlineUiRequestCard
					key={pendingUiRequest.id}
					request={pendingUiRequest}
					busy={Boolean(respondingUiRequest)}
					onRespond={onRespondUiRequest}
				/>
			)}
			{isLatestScene && !isWorking && turnMeta && (
				<div className="turn-meta" role="status">
					<Zap size={11} /> {turnMeta}
				</div>
			)}
		</div>
	);
}
