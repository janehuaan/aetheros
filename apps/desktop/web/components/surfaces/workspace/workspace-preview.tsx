import { DeferredMessage } from "../chat/deferred-message";
import {
	Fragment,
	lazy,
	memo,
	Suspense,
	type ClipboardEvent,
	type DragEvent,
	type KeyboardEvent,
	type ReactNode,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { desktopApi } from "../../../api";
import { isMacOS, formatShortcut } from "../../../lib/platform";
import { projectNameFromWorkspace } from "../../../lib/frontend-fixes";
import { formatAgentError } from "../../../lib/agent-error";
import { useChatScroll } from "../../../lib/use-chat-scroll";
import { stableMessageKey } from "../../../lib/thread-timeline";
import {
	type DocumentAttachment,
	type ImageAttachment,
	type ReferencedSessionAttachment,
	MAX_DOCUMENT_ATTACHMENTS,
	MAX_IMAGE_ATTACHMENTS,
	MAX_REFERENCED_SESSIONS,
	MAX_TOTAL_DOCUMENT_TEXT_BYTES,
	MAX_TOTAL_IMAGE_BASE64_BYTES,
	SUPPORTED_IMAGE_TYPES,
} from "../../../lib/app-types";
import { messageWithSessionRefs } from "../../../lib/attachment-prompt";
	import { isDiffContent } from "../../../lib/diff";
	import { ErrorBoundary } from "../../error-boundary";
	import { draftStore } from "../../../lib/draft-store";
	import { utf8ByteLength } from "../../../lib/document-size";
	import { TodayBriefingHero } from "./today-briefing-hero";
import { supabase } from "../../../lib/supabase-client";
import {
	contentImages,
	contentText,
	fmtCost,
	fmtTokens,
	formatActionItem,
	formatConversationTime,
	formatDate,
	formatDuration,
	formatTime,
	instanceTitle,
	isConversationMessage,
	isDocumentFile,
	isRecord,
	isToolCallBlock,
	LOCAL_SLASH,
	messageBlockCounts,
	messageReasoning,
	parseCommand,
	prepareDocumentAttachment,
	prepareImageAttachment,
	shortWorkspacePath,
	statusLabel,
	modelSupportsReasoning,
	getHighestThinkingLevel,
	thinkingLevelsForModel,
	toolCallIconName,
	toolCalls,
	toolCallSummary,
	visibleMessageText,
	type ActionChainItem,
	type ToolCallBlock,
} from "../../../lib/helpers";
import { MarkdownText } from "../../../lib/markdown";
import {
	IMAGE_RATIO_OPTIONS,
	IMAGE_SIZE_OPTIONS,
	loadMediaHistory,
	MEDIA_HISTORY_STORAGE_KEY,
	mediaErrorMessage,
	VIDEO_DURATION_OPTIONS,
	VIDEO_RATIO_OPTIONS,
	VIDEO_RESOLUTION_OPTIONS,
	type VideoRatio,
	type VideoResolution,
	videoDimensions,
} from "../../../lib/media";
import { joinSpeechText } from "../../../lib/speech-recognition";
import type { TurnProgress } from "../../../lib/turn-progress";
import type {
	AgentInstance,
	AgentMode,
	AgnesImageRatio,
	AgnesImageSize,
	AgnesMediaCapabilities,
	AvailableModel,
	ConversationCapabilities,
	ConversationMessage,
	ConversationModelOption,
	ConversationSnapshot,
	ConversationState,
	ConversationStats,
	DesktopSnapshot,
	GeneratedMediaItem,
	ImageContent,
	MediaComposerMode,
	RunningTool,
	RunStatus,
	ThinkingLevel,
	VisionFallbackConfig,
	WorkspaceSummary,
	AutoPilotTask,
} from "../../../types";
import { MiniDiffView } from "../../diff-viewer";
const LivePreviewPanel = lazy(() =>
	import("./live-preview-panel").then((m) => ({ default: m.LivePreviewPanel })),
);
const SwarmCanvas = lazy(() =>
	import("./swarm-canvas").then((m) => ({ default: m.SwarmCanvas })),
);
const AutoPilotModal = lazy(() =>
	import("./autopilot-modal").then((m) => ({ default: m.AutoPilotModal })),
);
import { useSwarmWorkflow } from "../../../lib/swarm-live";
import {
	ArrowDown,
	ArrowLeft,
	ArrowUp,
	AtSign,
	Bell,
	Bookmark,
	BookOpen,
	Bot,
	BrainCircuit,
	Cable,
	Check,
	ChevronDown,
	ChevronRight,
	ChevronsUpDown,
	CircleStop,
	Clapperboard,
	Clock3,
	Copy,
	Cpu,
	Download,
	ExternalLink,
	FileCode,
	FileJson,
	FileText,
	Folder,
	FolderMinus,
	FolderPlus,
	GitBranch,
	Github,
	Globe,
	History,
	Home,
	Image as ImageIcon,
	Keyboard,
	Layers,
	ListTodo,
	LogIn,
	Menu,
	MessageSquare,
	Mic,
	Moon,
	MoreHorizontal,
	Package,
	PanelLeftClose,
	PanelLeftOpen,
	PanelRight,
	Paperclip,
	Pause,
	Pencil,
	Pin,
	Play,
	Plus,
	Quote,
	RefreshCw,
	RotateCcw,
	Save,
	Search,
	Send,
	Server,
	Share2,
	Slash,
	Sliders,
	Sparkles,
	Square,
	Store,
	Sun,
	Terminal,
	TerminalSquare,
	Trash2,
	User,
	UserRound,
	Users,
	Volume2,
	VolumeX,
	WandSparkles,
	Wrench,
	X,
	Zap,
	Target,
	Shield,
	Settings,
	CalendarClock,
	AlertCircle,
	Cloud,
} from "../../icons";
import "../today/styles/today-os-dashboard.css";
import type { PersonalGoalRecord, SafetyStatus } from "../../../lib/app-types";
import { TodoPanel } from "../../todo-panel";
import { MessageImages } from "../chat/message-images";
import { MessageDocuments } from "../chat/message-documents";
import type { TodoState, GitStatusResult, TaskRun } from "../../../types";
import { Avatar } from "@/components/ui/notchset/avatar";
import { Badge } from "@/components/ui/notchset/badge";
import { TextShimmer } from "@/components/ui/notchset/text-shimmer";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "../../ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "../../ui/popover";
import type { DeleteProjectTarget } from "../dialogs/delete-project-dialog";
import { AgentActionChain, ExecutionGroupDetails } from "./action-chain";
import type { AppMode } from "./mode-tab-bar";
import { ReasoningBlock } from "./reasoning-block";
import { TurnProgressRow } from "./turn-progress-row";
import { ContextInspector } from "../inspector/context-inspector";
import { WorkspacePanelControls, supportsContextInspector, supportsMainNavigation } from "./panel-controls";
import { ComposerPredictions } from "./composer-predictions";
import "../crew/crew.css";
import { expandMentions, mentionCandidates as buildMentionCandidates } from "../../../lib/mentions";
import { collapseDuplicateUserTurns, withOptimisticMessage } from "../../../lib/feed-dedupe";
import { QueuedFollowUpNotice } from "./queued-follow-up-notice";
import { MessageInteractionContext, type MessageInteractionContextValue } from "../../../lib/message-interactions";
import { buildStageScenes } from "../../../lib/living-stage";
import {
	loadBookmarkedKeys,
	saveBookmarkedKeys,
	searchStageScenes,
	toggleBookmarkedKey,
	type ChatSearchMatch,
} from "../../../lib/chat-search-bookmarks";
import { exportMessageAsCardPng, exportMessageAsMarkdown } from "../../../lib/message-export";
import { LivingStageFilmstrip, LivingStageView } from "../chat/living-stage";
import { InlineUiRequestCard } from "../chat/message-widgets";
import {
	AssistantWorkbenchFooter,
	ConversationMinimapRail,
	EmptyConversationWorkbench,
	MessageSelectionToolbar,
	TurnChangedFilesDrawer,
	type TurnNavEntry,
} from "../chat/message-workbench-controls";
import type { BlockingConversationUiRequest } from "../../../lib/app-types";
import type { ConversationUiResponse } from "../../../types";

type ChatNavView =
	| "today"
	| "chat"
	| "tasks"
	| "capabilities"
	| "memory"
	| "intelligence"
	| "daemon"
	| "git"
	| "goals"
	| "activity"
	| "projects"
	| "agent";

function shortModelName(name: string): string {
	const trimmed = name.trim();
	if (trimmed.length <= 18) return trimmed;
	return `${trimmed.slice(0, 16)}…`;
}

function formatModelContext(context?: number): string {
	if (!context) return "";
	if (context >= 1_000_000) {
		const m = Math.round(context / 1_000_000);
		return `${m}M 上下文`;
	}
	if (context >= 190_000 && context <= 210_000) return "200K 上下文";
	if (context >= 240_000 && context <= 270_000) return "256K 上下文";
	if (context >= 120_000 && context <= 135_000) return "128K 上下文";
	if (context >= 60_000 && context <= 70_000) return "64K 上下文";
	if (context >= 30_000 && context <= 35_000) return "32K 上下文";
	return `${Math.round(context / 1024)}K 上下文`;
}

function inferModelFamily(modelId: string, modelName: string): string {
	const s = `${modelId} ${modelName}`.toLowerCase();
	if (s.includes("gemini")) return "Google Gemini";
	if (s.includes("claude")) return "Anthropic Claude";
	if (s.includes("deepseek")) return "DeepSeek";
	if (s.includes("gpt") || s.includes("o1") || s.includes("o3") || s.includes("o4") || s.includes("openai")) return "OpenAI";
	if (s.includes("qwen")) return "阿里通义千问";
	if (s.includes("glm")) return "智谱清言";
	if (s.includes("moonshot") || s.includes("kimi")) return "月之暗面 Kimi";
	if (s.includes("minimax")) return "MiniMax";
	if (s.includes("agnes") || s.includes("mimo")) return "Agnes 原生架构";
	return "通用模型";
}

function hasVisionContext(content: unknown): boolean {
	return contentText(content).includes("<aether-vision-context");
}

export function sendMessageAction(
	onSend: (message: string, images: ImageContent[], documents: DocumentAttachment[]) => Promise<void>,
	message: string,
	images: ImageContent[] = [],
): void {
	void onSend(message, images, []).catch(() => undefined);
}

function buildQuotedSnippet(rawText: string): string {
	const selected = typeof window !== "undefined" ? window.getSelection()?.toString().trim() ?? "" : "";
	const source = selected && rawText.includes(selected) ? selected : rawText;
	const normalized = source.replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
	return normalized.length > 240 ? `${normalized.slice(0, 240)}…` : normalized;
}

function formatQuotedMessage(quote: string, body: string): string {
	const quoted = quote.split("\n").map((line) => `> ${line}`).join("\n");
	return body ? `${quoted}\n\n${body}` : quoted;
}

const THINKING_SHORT_ZH: Record<string, string> = {
	off: "关闭",
	minimal: "极低",
	low: "轻度",
	medium: "标准",
	high: "深度",
	xhigh: "极高",
	max: "最大",
};

export function ReferenceWorkspacePreview({
	projectInstances,
	chatInstances,
	selectedInstanceId,
	conversation,
	conversationTitles,
	workspaceSummary,
	runningTools,
	taskRuns,
	toolDurations = {},
	turnProgress,
	turnMeta,
	todoState,
	optimisticMessage,
	memoryEntries,
	memoryCount,
	stats,
	providerBalance,
	modelOptions,
	visionFallback,
	loadingModels,
	configuring,
	sending,
	streaming = false,
	dispatching = false,
	queuedFollowUp,
	appMode,
	slashCommands = [],
	onSelectConversation,
	onOpenProject,
	onNewProjectSession,
	onNewConversation,
	onForkConversation,
	onOpenSettings,
	onSend,
	onRetry,
	onDispatch,
	onSteer,
	onFollowUp,
	onAbort,
	onRenameConversation,
	onExportConversation,
	onDeleteConversation,
	onRemoveProject,
	onRemember,
	onCreateTaskFromChat,
	onModelChange,
	onThinkingLevelChange,
	onAppModeChange,
	onNavigate,
	sidebarOpen,
	onToggleSidebar,
	onCollapseSidebar,
	gitStatus,
	gitLoading,
	onRefreshGit,
	onOpenGit,
	extraDataSlot,
	prefillDraft,
	activeView,
	customContent,
	onOpenShortcuts,
	onSwitchWorkspace,
	userProfile,
	pendingUiRequest,
	respondingUiRequest,
	onRespondUiRequest,
	defaultChatViewMode,
}: {
	projectInstances: AgentInstance[];
	chatInstances: AgentInstance[];
	selectedInstanceId?: string;
	conversation?: ConversationSnapshot;
	conversationTitles: Record<string, string>;
	workspaceSummary?: WorkspaceSummary;
	runningTools: RunningTool[];
	taskRuns?: TaskRun[];
	toolDurations?: Record<string, number>;
	turnProgress?: TurnProgress;
	turnMeta?: string;
	todoState?: TodoState;
	optimisticMessage?: ConversationMessage;
	memoryEntries: string[];
	memoryCount: number;
	stats?: ConversationStats;
	providerBalance?: { currency: string; totalBalance: number } | null;
	modelOptions: ConversationModelOption[];
	visionFallback?: VisionFallbackConfig;
	loadingModels: boolean;
	configuring: boolean;
	sending: boolean;
	streaming?: boolean;
	dispatching?: boolean;
	/**
	 * A 追问 that the daemon answered with `status: "queued"` (D4b): it is parked
	 * behind the running turn and will be sent when that turn settles. Absent =
	 * nothing parked. The daemon owns the queue; this is only what it told us.
	 */
	queuedFollowUp?: { position?: number; durable?: boolean; uncertain?: boolean };
	appMode: AppMode;
	slashCommands: string[];
	sidebarOpen?: boolean;
	onSelectConversation(instanceId: string): void;
	onOpenProject(instanceId: string): void;
	onNewProjectSession(workspace: string): void;
	onNewConversation(): void;
	onForkConversation?(input: {
		upToEntryId?: string;
		excludeTarget?: boolean;
		initialPrompt?: string;
		images?: ImageContent[];
	}): Promise<void> | void;
	onOpenSettings(): void;
	onSend(message: string, images: ImageContent[], documents: DocumentAttachment[]): Promise<void>;
	onRetry?(targetEntryId?: string): Promise<void> | void;
	onDispatch?(message: string, targets: { label: string; model: string }[]): Promise<void>;
	onSteer?(message: string, images: ImageContent[], documents: DocumentAttachment[]): Promise<void> | void;
	onFollowUp?(message: string, images: ImageContent[], documents: DocumentAttachment[]): Promise<void> | void;
	onAbort(): void;
	onRenameConversation?(instance?: AgentInstance): void;
	onExportConversation?(): void;
	onDeleteConversation?(instance?: AgentInstance): void;
	onRemoveProject?(target: DeleteProjectTarget): void;
	onRemember(text: string): Promise<void> | void;
	onCreateTaskFromChat(prompt: string): void;
	onModelChange(model: ConversationModelOption): void;
	onThinkingLevelChange(level: ThinkingLevel): void;
	onAppModeChange(mode: AppMode): void;
	onNavigate(view: ChatNavView): void;
	onToggleSidebar?(): void;
	onCollapseSidebar?(): void;
	gitStatus?: GitStatusResult | null;
	gitLoading?: boolean;
	onRefreshGit?: () => void;
	onOpenGit?: () => void;
	extraDataSlot?: ReactNode;
	prefillDraft?: { id: string; text: string; images?: string[] };
	activeView?: string;
	customContent?: ReactNode;
	onOpenShortcuts?: () => void;
	onSwitchWorkspace?: (cwd?: string) => void;
	userProfile?: { nickname?: string; avatarEmoji?: string; avatarUrl?: string; assistantName?: string };
	pendingUiRequest?: BlockingConversationUiRequest;
	respondingUiRequest?: boolean;
	onRespondUiRequest?: (response: ConversationUiResponse) => Promise<void>;
	defaultChatViewMode?: "stage" | "stream";
}) {
	const [supabaseUser, setSupabaseUser] = useState(() => supabase.getUser());

	useEffect(() => {
		const unsub = supabase.onAuthStateChange(setSupabaseUser);
		return () => unsub();
	}, []);

	const [safetyStatus, setSafetyStatus] = useState<SafetyStatus | null>(null);
	const [activeGoals, setActiveGoals] = useState<PersonalGoalRecord[]>([]);

	useEffect(() => {
		let active = true;
		desktopApi.getSafetyStatus().then((s) => {
			if (active && s) setSafetyStatus(s);
		}).catch(() => {});
		// `list_personal_goals` 返回 `{ goals }` 包装对象，不是裸数组。
		desktopApi.listPersonalGoals("active").then((res) => {
			if (active && Array.isArray(res?.goals)) setActiveGoals(res.goals);
		}).catch(() => {});
		return () => {
			active = false;
		};
	}, [selectedInstanceId]);

	// No placeholder goal: an unset goal is shown as "未设定目标", not as a
	// fabricated roadmap with fake progress.
	const activeGoal = activeGoals[0] ?? null;

	const userName = userProfile?.nickname?.trim() || "用户";
	const avatarInitial = (userProfile?.nickname?.trim() || "U").slice(0, 1).toUpperCase();

	const initialKey = selectedInstanceId ?? "__new_draft__";
	const [draft, setDraft] = useState(() => draftStore.getDraft(initialKey)?.text ?? "");
	const [quotedText, setQuotedText] = useState<string | null>(null);
	useEffect(() => {
		setQuotedText(null);
	}, [selectedInstanceId]);
	const [attachments, setAttachments] = useState<ImageAttachment[]>(
		() => draftStore.getDraft(initialKey)?.attachments ?? [],
	);
	const [documents, setDocuments] = useState<DocumentAttachment[]>(
		() => draftStore.getDraft(initialKey)?.documents ?? [],
	);
	const [referencedSessions, setReferencedSessions] = useState<ReferencedSessionAttachment[]>(
		() => draftStore.getDraft(initialKey)?.referencedSessions ?? [],
	);
	const activeInstanceIdRef = useRef(selectedInstanceId);
	const draftRef = useRef(draft);
	draftRef.current = draft;
	const attachmentsRef = useRef(attachments);
	attachmentsRef.current = attachments;
	const documentsRef = useRef(documents);
	documentsRef.current = documents;
	const referencedSessionsRef = useRef(referencedSessions);
	referencedSessionsRef.current = referencedSessions;
	const submissionRef = useRef<{ key: string } | undefined>(undefined);

	useEffect(() => {
		const prevKey = activeInstanceIdRef.current ?? "__new_draft__";
		const nextKey = selectedInstanceId ?? "__new_draft__";
		// Creating a conversation changes its key before the send promise settles.
		// Keep the in-flight composer intact so a failed first send remains retryable.
		if (prevKey === "__new_draft__" && nextKey !== prevKey && submissionRef.current?.key === prevKey) {
			submissionRef.current.key = nextKey;
			activeInstanceIdRef.current = selectedInstanceId;
			draftStore.setDraft(nextKey, {
				text: draftRef.current,
				attachments: attachmentsRef.current,
				documents: documentsRef.current,
				referencedSessions: referencedSessionsRef.current,
			});
			draftStore.clearDraft(prevKey);
			return;
		}
		if (prevKey !== nextKey) {
			const text = draftRef.current;
			const atts = attachmentsRef.current;
			const docs = documentsRef.current;
			const refs = referencedSessionsRef.current;
			if (text.trim() || atts.length > 0 || docs.length > 0 || refs.length > 0) {
				draftStore.setDraft(prevKey, {
					text,
					attachments: [...atts],
					documents: [...docs],
					referencedSessions: [...refs],
				});
			} else {
				draftStore.clearDraft(prevKey);
			}
		}
		activeInstanceIdRef.current = selectedInstanceId;

		const saved = draftStore.getDraft(nextKey);
		setDraft(saved?.text ?? "");
		setAttachments(saved?.attachments ?? []);
		setDocuments(saved?.documents ?? []);
		setReferencedSessions(saved?.referencedSessions ?? []);
		setAttachmentNotice(undefined);
	}, [selectedInstanceId]);

	useEffect(() => {
		return () => {
			const currentKey = activeInstanceIdRef.current ?? "__new_draft__";
			const text = draftRef.current;
			const atts = attachmentsRef.current;
			const docs = documentsRef.current;
			const refs = referencedSessionsRef.current;
			if (text.trim() || atts.length > 0 || docs.length > 0 || refs.length > 0) {
				draftStore.setDraft(currentKey, {
					text,
					attachments: [...atts],
					documents: [...docs],
					referencedSessions: [...refs],
				});
			} else {
				draftStore.clearDraft(currentKey);
			}
		};
	}, []);
	useEffect(() => {
		const key = selectedInstanceId ?? "__new_draft__";
		const timer = window.setTimeout(() => {
			if (draft.trim() || attachments.length > 0 || documents.length > 0 || referencedSessions.length > 0) {
				draftStore.setDraft(key, { text: draft, attachments, documents, referencedSessions });
			} else {
				draftStore.clearDraft(key);
			}
		}, 300);
		return () => window.clearTimeout(timer);
	}, [selectedInstanceId, draft, attachments, documents, referencedSessions]);

	const [livePreviewOpen, setLivePreviewOpen] = useState(false);
	const [livePreviewHtmlOverride, setLivePreviewHtmlOverride] = useState<string | undefined>(undefined);
	const [livePreviewUrlOverride, setLivePreviewUrlOverride] = useState<string | undefined>(undefined);
	const [livePreviewModeOverride, setLivePreviewModeOverride] = useState<"sandbox" | "url" | undefined>(undefined);
	const [livePreviewAutoRequest, setLivePreviewAutoRequest] = useState<{ entryFile: string; nonce: number } | undefined>(undefined);
	const [livePreviewRunning, setLivePreviewRunning] = useState(false);
	const [chatViewMode, setChatViewMode] = useState<"stage" | "stream">(() => {
		if (defaultChatViewMode) return defaultChatViewMode;
		if (typeof window === "undefined") return "stream";
		try {
			const saved = window.localStorage?.getItem("aether_chat_view_mode");
			if (saved === "stage" || saved === "stream") return saved;
		} catch {
			// ignore storage errors
		}
		return "stage";
	});
	const [justSteered, setJustSteered] = useState(false);
	const steerFlashTimerRef = useRef<number | undefined>(undefined);
	const switchChatViewMode = useCallback((next: "stage" | "stream") => {
		setChatViewMode(next);
		try {
			window.localStorage?.setItem("aether_chat_view_mode", next);
		} catch {
			// ignore storage errors
		}
	}, []);
	const flashSteered = useCallback(() => {
		setJustSteered(true);
		if (steerFlashTimerRef.current !== undefined && typeof window !== "undefined") {
			window.clearTimeout(steerFlashTimerRef.current);
		}
		if (typeof window !== "undefined") {
			steerFlashTimerRef.current = window.setTimeout(() => {
				setJustSteered(false);
				steerFlashTimerRef.current = undefined;
			}, 2600);
		}
	}, []);
	useEffect(() => {
		return () => {
			if (steerFlashTimerRef.current !== undefined && typeof window !== "undefined") {
				window.clearTimeout(steerFlashTimerRef.current);
			}
		};
	}, []);
	useEffect(() => {
		setLivePreviewHtmlOverride(undefined);
	}, [selectedInstanceId]);
	const [swarmCanvasOpen, setSwarmCanvasOpen] = useState(false);
	const dismissedSwarmSessionsRef = useRef<Set<string>>(new Set());
	const autoOpenedSwarmSessionsRef = useRef<Set<string>>(new Set());
	const [autoPilotOpen, setAutoPilotOpen] = useState(false);
	const [autoPilotPrompt, setAutoPilotPrompt] = useState("");
	const [autoPilotAutoStart, setAutoPilotAutoStart] = useState(false);
	const [activeAutoPilotTask, setActiveAutoPilotTask] = useState<AutoPilotTask | null>(null);

	useEffect(() => {
		const unsub = desktopApi.onAutoPilotEvent?.(({ task }) => {
			setActiveAutoPilotTask(task);
		});
		return () => {
			if (unsub) unsub();
		};
	}, []);

	const detectedLocalUrls = useMemo(() => {
		const found: string[] = [];
		const seen = new Set<string>();
		const msgs = conversation?.messages ?? [];
		const re = /https?:\/\/(?:localhost|127\.0\.0\.1):(\d{2,5})(?:\/[^\s"'<>)\]`]*)?/gi;
		for (let i = msgs.length - 1; i >= 0 && found.length < 4; i -= 1) {
			const msg = msgs[i];
			if (!msg) continue;
			const text = contentText(msg.content);
			for (const match of text.matchAll(re)) {
				const url = match[0].replace(/[.,;!?]+$/, "");
				if (!seen.has(url)) {
					seen.add(url);
					found.push(url);
					if (found.length >= 4) break;
				}
			}
		}
		return found;
	}, [conversation?.messages]);

	const detectedHtml = useMemo(() => {
		const msgs = conversation?.messages ?? [];
		for (let i = msgs.length - 1; i >= 0; i--) {
			const msg = msgs[i];
			if (msg?.role === "assistant") {
				const text = visibleMessageText(contentText(msg.content));
				const htmlMatch = text.match(/```(?:html|xml|svg)\s*([\s\S]*?)```/i);
				if (htmlMatch?.[1]) return htmlMatch[1];
				if (text.includes("<!DOCTYPE html>") || (text.includes("<html") && text.includes("</html>"))) {
					return text;
				}
			}
		}
		return undefined;
	}, [conversation?.messages]);

	useEffect(() => {
		if (prefillDraft) {
			if (prefillDraft.text) {
				setDraft(prefillDraft.text);
			}
			if (prefillDraft.images && prefillDraft.images.length > 0) {
				const imgAttachments: ImageAttachment[] = prefillDraft.images.map((img, idx) => {
					const match = /^data:(image\/[^;]+);base64,(.+)$/.exec(img);
					const mimeType = match ? match[1] : "image/png";
					const data = match ? match[2] : img;
					return {
						id: `screenshot-${Date.now()}-${idx + 1}`,
						type: "image",
						mimeType,
						data,
						name: `screenshot-${Date.now()}-${idx + 1}.png`,
					};
				});
				setAttachments(imgAttachments);
			}
			draftInput.current?.focus();
		}
	}, [prefillDraft]);
	const [attachmentNotice, setAttachmentNotice] = useState<string>();

	useEffect(() => {
		if (!attachmentNotice) return;
		const timer = setTimeout(() => {
			setAttachmentNotice(undefined);
		}, 4000);
		return () => clearTimeout(timer);
	}, [attachmentNotice]);

	const [profileMenuOpen, setProfileMenuOpen] = useState(false);
const [contextPickerOpen, setContextPickerOpen] = useState(false);
	const [modelMenuOpen, setModelMenuOpen] = useState(false);
	const [slashOpen, setSlashOpen] = useState(false);
	// 对话内多 agent 调度：@ 单个 / @所有人
	const [mentions, setMentions] = useState<{ label: string; model: string }[]>([]);
	const [mentionQuery, setMentionQuery] = useState<{ query: string; start: number } | null>(null);
	const [mentionIndex, setMentionIndex] = useState(0);

	useEffect(() => {
		if (!modelMenuOpen) return;
		window.dispatchEvent(new CustomEvent("aether:model-providers-changed"));
		const timer = setTimeout(() => {
			const container = document.querySelector(".model-popover .ui-command-list, .model-popover [cmdk-list]");
			const activeItem = container?.querySelector('[data-active-model="true"]') as HTMLElement | null;
			if (activeItem) {
				activeItem.scrollIntoView({ block: "center", behavior: "smooth" });
			}
		}, 60);
		return () => clearTimeout(timer);
	}, [modelMenuOpen]);
	const [slashIndex, setSlashIndex] = useState(0);
	const [showAllFiles, setShowAllFiles] = useState(false);
	const [collapsedProjects, setCollapsedProjects] = useState<Record<string, boolean>>({});
	const [expandedProjectSessions, setExpandedProjectSessions] = useState<
		Record<string, boolean>
	>({});
	const [showAllUngrouped, setShowAllUngrouped] = useState(false);
	const isWorking = Boolean(streaming || conversation?.state?.isStreaming || sending || dispatching || optimisticMessage || runningTools.length > 0);
	type BtwStep = { kind: "tool_start" | "tool_end" | "message"; title: string; detail?: string; isError?: boolean; at: number };
	type BtwRun = { id: string; task: string; status: "running" | "done" | "failed"; steps: BtwStep[]; streamText?: string; summary?: string; startedAt: number; expanded: boolean };
	const [btwRuns, setBtwRuns] = useState<BtwRun[]>([]);
	const [btwNow, setBtwNow] = useState(() => Date.now());
	type SubagentNode = { id: string; parentId: string | null; kind: "task" | "tool" | "message" | "step"; title: string; detail?: string; status: "running" | "done" | "failed"; isError?: boolean; at: number };
	type SubagentTask = { id: string; parentId: string | null; kind: "readonly" | "write" | "swarm"; title: string; status: "running" | "done" | "failed"; startedAt: number; finishedAt?: number; summary?: string; nodes: SubagentNode[] };
	const [subagentTasks, setSubagentTasks] = useState<SubagentTask[]>([]);
	type PlanStep = { title: string; status: "pending" | "in_progress" | "completed" };
	const [agentPlan, setAgentPlan] = useState<{ steps: PlanStep[]; explanation?: string; updatedAt: number } | null>(null);
	const activeSessionId = conversation?.state?.sessionId || conversation?.instance?.sessionId || selectedInstanceId;
	useEffect(() => {
		const handler = (raw: Event) => {
			const plan = (raw as CustomEvent).detail as { steps?: unknown; explanation?: unknown; updatedAt?: unknown } | undefined;
			if (!plan || !Array.isArray(plan.steps)) return;
			const steps = plan.steps.filter((step): step is PlanStep => Boolean(step && typeof step === "object" && typeof (step as { title?: unknown }).title === "string"));
			if (steps.length) setAgentPlan({ steps, explanation: typeof plan.explanation === "string" ? plan.explanation : undefined, updatedAt: typeof plan.updatedAt === "number" ? plan.updatedAt : Date.now() });
		};
		const settledHandler = (raw: Event) => {
			const detail = (raw as CustomEvent).detail as { sessionId?: unknown } | undefined;
			if (!detail) return;
			// Only dismiss the plan of the conversation that just settled; another session's
			// completion must not hide the plan the user is currently watching.
			if (typeof detail.sessionId === "string" && detail.sessionId && activeSessionId && detail.sessionId !== activeSessionId) return;
			setAgentPlan(null);
		};
		window.addEventListener("aether:plan-event", handler as EventListener);
		window.addEventListener("aether:turn-settled", settledHandler as EventListener);
		return () => {
			window.removeEventListener("aether:plan-event", handler as EventListener);
			window.removeEventListener("aether:turn-settled", settledHandler as EventListener);
		};
	}, [activeSessionId]);
	useEffect(() => {
		const handler = (raw: Event) => {
			const task = (raw as CustomEvent).detail as SubagentTask | undefined;
			if (!task || typeof task.id !== "string") return;
			setSubagentTasks((current) => [task, ...current.filter((item) => item.id !== task.id)].slice(0, 20));
		};
		window.addEventListener("aether:subagent-event", handler as EventListener);
		void desktopApi.listSubagents?.().then((res) => { if (Array.isArray(res?.tasks)) setSubagentTasks(res.tasks); }).catch(() => undefined);
		return () => window.removeEventListener("aether:subagent-event", handler as EventListener);
	}, []);
	useEffect(() => {
		if (!btwRuns.some((run) => run.status === "running")) return;
		const timer = setInterval(() => setBtwNow(Date.now()), 1_000);
		return () => clearInterval(timer);
	}, [btwRuns]);
	useEffect(() => {
		const handler = (raw: Event) => {
			const detail = (raw as CustomEvent).detail as { btwId?: unknown; phase?: unknown; step?: unknown; toolName?: unknown; isError?: unknown; text?: unknown; error?: unknown; detail?: unknown; delta?: unknown; at?: unknown } | undefined;
			if (!detail || typeof detail.btwId !== "string") return;
			const id = detail.btwId;
			const phase = typeof detail.phase === "string" ? detail.phase : "";
			setBtwRuns((current) => current.map((run) => {
				if (run.id !== id) return run;
				if (phase === "delta") {
					if (typeof detail.delta !== "string" || !detail.delta) return run;
					return { ...run, streamText: `${run.streamText ?? ""}${detail.delta}`.slice(-24000) };
				}
				if (phase === "thinking") return run;
				if (phase === "done") return { ...run, status: "done", streamText: "", summary: typeof detail.text === "string" ? detail.text : run.summary };
				if (phase === "failed") return { ...run, status: "failed", streamText: "", summary: typeof detail.error === "string" ? detail.error : "子代理失败" };
				if (phase !== "step") return run;
				const at = typeof detail.at === "number" ? detail.at : Date.now();
				const detailText = typeof detail.detail === "string" ? detail.detail : undefined;
				let step: BtwStep | undefined;
				if (detail.step === "tool_start" && typeof detail.toolName === "string") step = { kind: "tool_start", title: `调用 ${detail.toolName}`, detail: detailText, at };
				else if (detail.step === "tool_end" && typeof detail.toolName === "string") step = { kind: "tool_end", title: `${detail.toolName} ${detail.isError === true ? "失败" : "完成"}`, detail: detailText, isError: detail.isError === true, at };
				else if (detail.step === "message_end" && typeof detail.text === "string") step = { kind: "message", title: "子代理输出", detail: detail.text, at };
				if (!step) return run;
				return { ...run, streamText: "", steps: [...run.steps, step].slice(-60) };
			}));
		};
		window.addEventListener("aether:btw-event", handler as EventListener);
		return () => window.removeEventListener("aether:btw-event", handler as EventListener);
	}, []);
	const toggleProjectCollapsed = (
		cwd: string,
		collapsedNow: boolean,
		e: React.MouseEvent,
	) => {
		e.stopPropagation();
		setCollapsedProjects((prev) => ({ ...prev, [cwd]: !collapsedNow }));
	};
	const toggleProjectSessions = (cwd: string, e: React.MouseEvent) => {
		e.stopPropagation();
		setExpandedProjectSessions((prev) => ({ ...prev, [cwd]: !prev[cwd] }));
	};
	const [memoryQuery, setMemoryQuery] = useState("");
	const attachmentInput = useRef<HTMLInputElement>(null);
	const draftInput = useRef<HTMLTextAreaElement>(null);
	const {
		scrollRef: feedScroll,
		contentRef: chatView,
		showScrollToBottom,
		onScroll: handleFeedScroll,
		onWheel: handleFeedWheel,
		onKeyDown: handleFeedKeyDown,
		scrollToBottom,
	} = useChatScroll<HTMLElement>(`${activeView}:${selectedInstanceId ?? conversation?.instance.id ?? "new"}`);
	const [contextPanelOpen, setContextPanelOpen] = useState(() => {
		try {
			const saved = localStorage.getItem("aether.contextPanelOpen_v2");
			if (saved !== null) return saved === "true";
		} catch {}
		return true;
	});

	useEffect(() => {
		try {
			localStorage.setItem("aether.contextPanelOpen_v2", String(contextPanelOpen));
		} catch {}
	}, [contextPanelOpen]);

	useEffect(() => {
		const handleToggle = () => setContextPanelOpen((prev) => !prev);
		window.addEventListener("aether:toggle-context", handleToggle);
		return () => window.removeEventListener("aether:toggle-context", handleToggle);
	}, []);
	const instances = [...projectInstances, ...chatInstances];
	const selectedInstance = instances.find((instance) => instance.id === selectedInstanceId);
	const workspace = conversation?.instance.cwd ?? selectedInstance?.cwd;

	const spaces = useMemo(() => {
		const groups = new Map<string, AgentInstance[]>();
		for (const instance of projectInstances) {
			if (!instance.cwd) continue;
			const group = groups.get(instance.cwd) ?? [];
			group.push(instance);
			groups.set(instance.cwd, group);
		}
		return [...groups.entries()];
	}, [projectInstances]);

	const activeProjectCwd = useMemo(
		() =>
			spaces.find(([, spaceInstances]) =>
				spaceInstances.some((instance) => instance.id === selectedInstanceId),
			)?.[0],
		[spaces, selectedInstanceId],
	);

	// A session that already lives under a project must not appear a second
	// time in the list below it.
	const ungroupedChats = useMemo(() => {
		const projectSessionIds = new Set(projectInstances.map((instance) => instance.id));
		return chatInstances
			.filter((instance) => !projectSessionIds.has(instance.id))
			.sort((a, b) => {
				const at = Date.parse(a.lastSeenAt || a.createdAt || "") || 0;
				const bt = Date.parse(b.lastSeenAt || b.createdAt || "") || 0;
				return bt - at;
			});
	}, [chatInstances, projectInstances]);

	const visibleUngroupedChats = useMemo(() => {
		if (showAllUngrouped || ungroupedChats.length <= 5) return ungroupedChats;
		const visible = ungroupedChats.slice(0, 5);
		// Keep the conversation the user is reading visible even when it sits
		// past the five-item cap.
		const selectedIndex = ungroupedChats.findIndex(
			(instance) => instance.id === selectedInstanceId,
		);
		if (selectedIndex >= 5) {
			visible[visible.length - 1] = ungroupedChats[selectedIndex];
		}
		return visible;
	}, [ungroupedChats, showAllUngrouped, selectedInstanceId]);
	const title = conversation
		? instanceTitle(conversation.instance, conversationTitles[conversation.instance.id])
		: selectedInstance
			? instanceTitle(selectedInstance, conversationTitles[selectedInstance.id])
			: "新对话";
	const storedMessages = conversation?.messages ?? [];
	// 乐观消息只在日志尚未落盘时显示；重复投递的用户消息也只保留一条。
	const messages = collapseDuplicateUserTurns(
		withOptimisticMessage(storedMessages, optimisticMessage),
	);

	// 真实 swarm 面板：协调者会话 id 就是 swarm 的 id，只在面板打开时轮询 daemon
	const swarmSessionId = conversation?.state?.sessionId || conversation?.instance?.sessionId || selectedInstanceId;
	const swarmLive = useSwarmWorkflow(swarmSessionId, swarmCanvasOpen, { conversationActive: isWorking });
	const swarmWorkflow = swarmLive.workflow;
	// 复杂任务中 Agent 自主调用 swarm 拆分任务时，自动展开右侧 Swarm 泳道面板（尊重用户手动关闭）
	const hasSwarmActivity = useMemo(() => {
		if (runningTools.some((tool) => tool.toolName === "swarm")) return true;
		for (let i = storedMessages.length - 1; i >= Math.max(0, storedMessages.length - 12); i -= 1) {
			const msg = storedMessages[i];
			if (msg?.role !== "assistant" || !Array.isArray(msg.content)) continue;
			for (const block of msg.content) {
				if (!isToolCallBlock(block) || block.name !== "swarm") continue;
				const action = isRecord(block.arguments) ? block.arguments.action : undefined;
				if (action === "add" || action === "title") return true;
			}
		}
		return false;
	}, [runningTools, storedMessages]);
	useEffect(() => {
		if (!swarmSessionId || !hasSwarmActivity) return;
		if (dismissedSwarmSessionsRef.current.has(swarmSessionId)) return;
		if (autoOpenedSwarmSessionsRef.current.has(swarmSessionId)) return;
		autoOpenedSwarmSessionsRef.current.add(swarmSessionId);
		setContextPanelOpen(false);
		setSwarmCanvasOpen(true);
	}, [swarmSessionId, hasSwarmActivity]);
	// Last adopt/discard answer, pinned to its lane: a merge conflict must not scroll away.
	const [swarmWorktreeNotice, setSwarmWorktreeNotice] = useState<{ member: string; ok: boolean; text: string }>();

	const handleSafeAbort = useCallback(() => onAbort(), [onAbort]);

		const feedItems = useMemo(() => {
			const items: Array<
			| { kind: "user"; message: ConversationMessage; index: number }
			| {
					kind: "assistant";
					message: ConversationMessage;
					index: number;
					reasoning?: string;
					isLastAssistantMessage: boolean;
					isLatestAssistant: boolean;
			  }
			| { kind: "actions"; id: string; actions: ActionChainItem[]; reasoning: string[] }
		> = [];

		let currentActions: ActionChainItem[] = [];
		let currentReasoning: string[] = [];
		let activityStart: number | undefined;
		const seenActionIds = new Set<string>();

		const flushActions = () => {
			if (currentActions.length > 0 || currentReasoning.length > 0) {
				items.push({
					kind: "actions",
					// Keyed by the first action's id, not by the position in the
					// feed: `items.length` changes whenever a message is added,
					// which remounted the whole chain and made it blink.
					id: `actions-${activityStart ?? currentActions[0]?.id ?? items.length}`,
					reasoning: [...currentReasoning],
					actions: [...currentActions],
				});
				currentActions = [];
				currentReasoning = [];
				activityStart = undefined;
			}
		};

		let pendingRecalled: Array<{ type: string; key: string; value: string }> | undefined;

		messages.forEach((message, index) => {
			const customType = (message as any).customType || (message as any).details?.customType;
			if (customType === "aether-memory:snapshot" || (message as any).type === "custom_message") {
				const recalled = (message as any).details?.recalled;
				if (Array.isArray(recalled) && recalled.length > 0) {
					pendingRecalled = recalled;
				}
				return;
			}

			if (message.role === "user") {
				flushActions();
				items.push({ kind: "user", message, index });
				return;
			}

			if (message.role === "toolResult") {
				if (message.toolName === "update_plan") return;
				let match = currentActions.find((a) => a.output === undefined && (a.id === message.toolCallId || a.name === message.toolName || !a.name));
				if (!match && message.toolCallId) {
					// Search backwards in previously flushed actions items
					for (let i = items.length - 1; i >= 0; i--) {
						const it = items[i];
						if (it?.kind === "actions") {
							const prevMatch = it.actions.find((a) => a.output === undefined && (a.id === message.toolCallId || a.name === message.toolName));
							if (prevMatch) {
								match = prevMatch;
								break;
							}
						}
					}
				}
				const durationMs = message.toolCallId && toolDurations ? toolDurations[message.toolCallId] : undefined;
				if (match) {
					match.output = contentText(message.content);
					match.isError = Boolean(message.isError);
					if (durationMs !== undefined) match.durationMs = durationMs;
					const formatted = formatActionItem(match.name, match.args, match.output, match.isError, workspace);
					match.badge = formatted.badge;
					if (formatted.rawPath && !match.rawPath) match.rawPath = formatted.rawPath;
					if (message.toolCallId) seenActionIds.add(message.toolCallId);
				} else {
					const name = message.toolName || "tool";
					const outputText = contentText(message.content);
					const isError = Boolean(message.isError);
					const formatted = formatActionItem(name, undefined, outputText, isError, workspace);
					const id = message.toolCallId || `tr_${index}`;
					if (!seenActionIds.has(id)) {
						seenActionIds.add(id);
						const toolBlock: ToolCallBlock = {
							type: "toolCall",
							id,
							name,
							arguments: {},
						};
						currentActions.push({
							id,
							name,
							summary: name,
							iconName: toolCallIconName(toolBlock),
							output: outputText,
							isError,
							actionType: formatted.actionType,
							verb: formatted.verb,
							target: formatted.target,
							badge: formatted.badge,
							durationMs,
						});
					}
				}
				return;
			}

			if (message.role === "assistant") {
				const text = visibleMessageText(contentText(message.content));
				const reasoning = messageReasoning(message);
				const toolCallBlocks = Array.isArray(message.content)
					? (message.content.filter(isToolCallBlock) as ToolCallBlock[])
					: [];

				const isLastAssistantMessage =
					index === messages.length - 1 ||
					messages.slice(index + 1).every((m) => m.role !== "assistant");

				const messageWithRecalled: ConversationMessage =
					message.recalledMemories && message.recalledMemories.length > 0
						? message
						: pendingRecalled && pendingRecalled.length > 0
							? { ...message, recalledMemories: pendingRecalled }
							: message;
				pendingRecalled = undefined;

				// Keep internal reasoning and tool calls in one compact activity group.
				const hasVisibleAnswer = Boolean(text || contentImages(message.content).length || message.errorMessage);
				if (reasoning) {
					activityStart ??= index;
					currentReasoning.push(reasoning);
				}
				// 只有真的「有内容」的 assistant 消息才渲染成气泡。
				// 只带工具调用的中间消息由下面的 action chain 表达；空文本 + 空推理的
				// 消息如果也渲染，就只剩一个「AetherOS Personal Agent」空壳气泡。
				if (
					text ||
					contentImages(message.content).length > 0 ||
					message.errorMessage ||
					((message.recalledMemories?.length ?? 0) > 0 && hasVisibleAnswer)
				) {
					flushActions();
					items.push({
						kind: "assistant",
						message: messageWithRecalled,
						index,
						// Thinking is part of the answer, not a duplicate of the tool
						// chain: tool-using turns keep their reasoning block too.
						reasoning: undefined,
						isLastAssistantMessage,
						isLatestAssistant: isLastAssistantMessage && !isWorking,
					});
				}

				if (toolCallBlocks.length > 0) {
					activityStart ??= index;
					for (const tc of toolCallBlocks) {
						if (tc.name === "update_plan") continue;
						const actionId = tc.id || `tc_${index}_${currentActions.length}`;
						if (seenActionIds.has(actionId)) {
							continue;
						}
						seenActionIds.add(actionId);
						const args = (tc.arguments && typeof tc.arguments === "object" ? tc.arguments : {}) as Record<string, unknown>;
						const formatted = formatActionItem(tc.name, args, undefined, undefined, workspace);
						currentActions.push({
							id: actionId,
							name: tc.name,
							summary: toolCallSummary(tc),
							iconName: toolCallIconName(tc),
							args,
							actionType: formatted.actionType,
							verb: formatted.verb,
							target: formatted.target,
							rawPath: formatted.rawPath,
							badge: formatted.badge,
						});
					}
				}

			}
		});

		flushActions();
		return items;
	}, [messages, isWorking, runningTools, workspace]);

	const lastUserPrompt = useMemo(() => {
		for (let i = messages.length - 1; i >= 0; i--) {
			if (messages[i]?.role === "user") {
				return visibleMessageText(contentText(messages[i].content));
			}
		}
		return "";
	}, [messages]);

	const hasUserTurn = useMemo(
		() => messages.some((message) => message?.role === "user"),
		[messages],
	);
	const canRetryLastTurn = Boolean(onRetry ? hasUserTurn : lastUserPrompt);

	const lastActionsId = useMemo(() => {
		for (let i = feedItems.length - 1; i >= 0; i--) {
			const item = feedItems[i];
			if (item?.kind === "actions") {
				return item.id;
			}
		}
		return undefined;
	}, [feedItems]);

	const defaultOption = useMemo(
		() => modelOptions.find((m) => (m as { isDefault?: boolean }).isDefault) ?? modelOptions[0],
		[modelOptions],
	);

	const currentModel = useMemo(() => {
		if (conversation?.state?.model?.id) {
			const byExact = modelOptions.find(
				(model) =>
					model.provider.toLowerCase() === (conversation?.state?.model?.provider || "").toLowerCase() &&
					model.id === conversation?.state?.model?.id,
			);
			if (byExact) return byExact;
			const byId = modelOptions.find((model) => model.id === conversation?.state?.model?.id);
			if (byId) return byId;
		}
		return defaultOption;
	}, [modelOptions, conversation?.state?.model, defaultOption]);

	const usesVisionFallback =
		attachments.length > 0 &&
		currentModel?.supportsImages === false &&
		visionFallback?.enabled === true &&
		visionFallback.configured;
	const supportsThinking = modelSupportsReasoning(currentModel ?? conversation?.state?.model);
	const thinkingLevels = currentModel?.thinkingLevels ?? thinkingLevelsForModel({ reasoning: supportsThinking });
	const modelGroups = useMemo(() => {
		const currentProvider = (currentModel?.provider ?? conversation?.state?.model?.provider ?? "").toLowerCase();
		const currentId = currentModel?.id ?? conversation?.state?.model?.id ?? "";

		// Detect if a single provider hosts models from multiple families (e.g. 自建, custom, oneapi)
		const providerFamilyCounts = new Map<string, Set<string>>();
		for (const model of modelOptions) {
			const fam = inferModelFamily(model.id, model.name);
			const set = providerFamilyCounts.get(model.provider) ?? new Set();
			set.add(fam);
			providerFamilyCounts.set(model.provider, set);
		}

		const groups = new Map<string, ConversationModelOption[]>();
		for (const model of modelOptions) {
			const multiFamily = (providerFamilyCounts.get(model.provider)?.size ?? 0) > 1;
			const groupKey = multiFamily
				? `${model.provider} · ${inferModelFamily(model.id, model.name)}`
				: model.provider;
			const list = groups.get(groupKey) ?? [];
			list.push(model);
			groups.set(groupKey, list);
		}

		// Sort models within each group:
		// Active model first, then reasoning models, then natural alphabetized
		for (const [_, list] of groups.entries()) {
			list.sort((a, b) => {
				const aIsCurrent = a.provider.toLowerCase() === currentProvider && a.id === currentId;
				const bIsCurrent = b.provider.toLowerCase() === currentProvider && b.id === currentId;
				if (aIsCurrent && !bIsCurrent) return -1;
				if (!aIsCurrent && bIsCurrent) return 1;

				const aReasoning = modelSupportsReasoning(a);
				const bReasoning = modelSupportsReasoning(b);
				if (aReasoning !== bReasoning) return aReasoning ? -1 : 1;

				return (a.name || "").localeCompare(b.name || "", "zh-CN", { numeric: true, sensitivity: "base" });
			});
		}

		const entries = [...groups.entries()];

		entries.sort(([gA], [gB]) => {
			const lowerA = (gA || "").toLowerCase();
			const lowerB = (gB || "").toLowerCase();
			const aHasCurrent = lowerA.startsWith(currentProvider);
			const bHasCurrent = lowerB.startsWith(currentProvider);
			if (aHasCurrent && !bHasCurrent) return -1;
			if (!aHasCurrent && bHasCurrent) return 1;

			return (gA || "").localeCompare(gB || "", "zh-CN");
		});

		return entries;
	}, [modelOptions, currentModel, conversation?.state?.model]);
	const IGNORED_EXTENSIONS = useMemo(
		() =>
			new Set([
				".dmg", ".pkg", ".iso", ".zip", ".tar", ".gz", ".7z", ".rar",
				".exe", ".bin", ".app", ".dylib", ".so", ".a", ".mp4", ".mov",
				".avi", ".mkv", ".mp3", ".wav", ".flac", ".png", ".jpg", ".jpeg",
				".gif", ".webp", ".ico", ".pdf", ".woff", ".woff2", ".ttf", ".otf",
			]),
		[],
	);

	const relatedFiles = useMemo(() => {
		const raw = workspaceSummary?.files ?? [];
		return raw.filter((file) => {
			const name = file.split(/[\\/]/).pop() || "";
			if (name === ".DS_Store" || name === "Thumbs.db" || name.endsWith("history")) return false;
			if (name.startsWith(".") && !name.startsWith(".env")) return false;
			if (name === "package-lock.json" || name === "pnpm-lock.yaml" || name === "yarn.lock" || name === "bun.lockb") return false;
			const dotIndex = name.lastIndexOf(".");
			if (dotIndex !== -1 && IGNORED_EXTENSIONS.has(name.slice(dotIndex).toLowerCase())) return false;
			return true;
		});
	}, [workspaceSummary?.files, IGNORED_EXTENSIONS]);
	const visibleMemory = (Array.isArray(memoryEntries) ? memoryEntries : []).filter((entry) =>
		typeof entry === "string" && entry.toLowerCase().includes(memoryQuery.trim().toLowerCase()),
	);

	const modelId = conversation?.state?.model?.id || currentModel?.id || "";
	const rawCtx = currentModel?.contextWindow ?? conversation?.state?.model?.contextWindow;
	const rawMax = currentModel?.maxTokens ?? conversation?.state?.model?.maxTokens;

	const contextUsage = stats?.contextUsage;
	const contextTokens = contextUsage?.tokens ?? 0;

	const contextWindow =
		rawCtx && rawCtx > 0
			? rawCtx
			: contextUsage?.contextWindow && contextUsage.contextWindow > 128000
				? contextUsage.contextWindow
				: modelId.toLowerCase().includes("gemini")
					? 1048576
					: modelId.toLowerCase().includes("agnes")
						? 524288
						: modelId.toLowerCase().includes("deepseek") || modelId.toLowerCase().includes("qwen") || modelId.toLowerCase().includes("glm-5") || modelId.toLowerCase().includes("minimax") || modelId.toLowerCase().includes("claude-opus") || modelId.toLowerCase().includes("gpt-5") || modelId.toLowerCase().includes("k3")
							? 1000000
							: modelId.toLowerCase().includes("sensenova") || modelId.toLowerCase().includes("kimi")
								? 262144
								: modelId.toLowerCase().includes("claude")
									? 200000
									: (contextUsage?.contextWindow || 128000);

	const isLargeOutput =
		modelId.toLowerCase().includes("gemini") ||
		modelId.toLowerCase().includes("agnes") ||
		modelId.toLowerCase().includes("deepseek") ||
		modelId.toLowerCase().includes("sensenova") ||
		modelId.toLowerCase().includes("glm") ||
		modelId.toLowerCase().includes("qwen") ||
		modelId.toLowerCase().includes("kimi") ||
		modelId.toLowerCase().includes("k3") ||
		modelId.toLowerCase().includes("minimax");

	const maxTokens =
		rawMax && rawMax > 0
			? rawMax
			: isLargeOutput
				? 65536
				: modelId.toLowerCase().includes("claude")
					? 64000
					: 8192;

	const contextPercent =
		contextWindow > 0
			? Math.min(contextTokens / contextWindow, 1)
			: undefined;
	const cacheRead = stats?.tokens?.cacheRead ?? 0;
	const cacheWrite = stats?.tokens?.cacheWrite ?? 0;
	const cacheEligibleTokens = (stats?.tokens?.input ?? 0) + cacheRead;
	const cacheHitPercent = cacheEligibleTokens > 0 ? Math.round((cacheRead / cacheEligibleTokens) * 100) : undefined;
	const agentSlash = useMemo(
		() =>
			(Array.isArray(slashCommands) ? slashCommands : []).map((line) => {
				const parsed = parseCommand(line);
				return {
					id: `agent:${parsed.name}`,
					label: parsed.name.startsWith("/") ? parsed.name : `/${parsed.name}`,
					hint: parsed.description,
					insert: parsed.name.startsWith("/") ? `${parsed.name} ` : `/${parsed.name} `,
				};
			}),
		[slashCommands],
	);
	const slashQuery = draft.startsWith("/") ? draft.slice(1).trim().toLowerCase() : "";
	const localSlashItems = useMemo(
		() =>
			LOCAL_SLASH.map((item) => ({
				id: item.id,
				label: item.label,
				hint: item.hint,
				insert: `${item.label.split(" ")[0]} `,
			})),
		[],
	);
	const slashItems = useMemo(() => {
		const combined = [...localSlashItems, ...agentSlash];
		if (!slashQuery) return combined.slice(0, 30);
		return combined
			.filter(
				(item) =>
					item.label.toLowerCase().includes(slashQuery) ||
					item.hint.toLowerCase().includes(slashQuery) ||
					item.id.toLowerCase().includes(slashQuery),
			)
			.slice(0, 30);
	}, [agentSlash, localSlashItems, slashQuery]);

	useEffect(() => {
		setModelMenuOpen(false);
		setSlashOpen(false);
	}, [selectedInstanceId]);

	useEffect(() => {
		const open = draft.startsWith("/") && !draft.includes("\n");
		setSlashOpen(open);
		if (open) setSlashIndex(0);
	}, [draft]);

	async function addFiles(files: File[]): Promise<void> {
		if (files.length === 0) return;
		setAttachmentNotice(undefined);
		const incomingImages = files.filter((file) => SUPPORTED_IMAGE_TYPES.has(file.type));
		if (incomingImages.length > 0) {
			// Pi receives image blocks directly; reject only when the selected
			// model explicitly declares that it cannot process images.
			if (currentModel?.supportsImages === false) {
				setAttachmentNotice("当前模型不支持图片输入，请切换支持图片的模型。");
				return;
			}
		}
		const imageFiles = incomingImages;
		const documentFiles = files.filter((file) => !SUPPORTED_IMAGE_TYPES.has(file.type) && isDocumentFile(file));
		if (imageFiles.length + documentFiles.length !== files.length) {
			setAttachmentNotice("仅支持 PNG、JPEG、GIF、WebP、PDF、DOCX 和文本类文档");
		}
		const availableImages = MAX_IMAGE_ATTACHMENTS - attachments.length;
		const availableDocuments = MAX_DOCUMENT_ATTACHMENTS - documents.length;
		try {
			const preparedImages: ImageAttachment[] = [];
			let totalImageBytes = attachments.reduce((total, image) => total + image.data.length, 0);
			for (const file of imageFiles.slice(0, Math.max(0, availableImages))) {
				const image = await prepareImageAttachment(file);
				if (totalImageBytes + image.data.length > MAX_TOTAL_IMAGE_BASE64_BYTES) {
					throw new Error("图片总大小不能超过 12 MB");
				}
				totalImageBytes += image.data.length;
				preparedImages.push(image);
			}
			const preparedDocuments: DocumentAttachment[] = [];
	let totalDocumentBytes = documents.reduce((total, document) => total + utf8ByteLength(document.text), 0);
	for (const file of documentFiles.slice(0, Math.max(0, availableDocuments))) {
		const document = await prepareDocumentAttachment(file, desktopApi.extractDocumentText);
		if (totalDocumentBytes + utf8ByteLength(document.text) > MAX_TOTAL_DOCUMENT_TEXT_BYTES) {
			throw new Error("文档总大小不能超过 4 MB");
		}
		totalDocumentBytes += utf8ByteLength(document.text);
				preparedDocuments.push(document);
			}
			if (imageFiles.length > availableImages) {
				setAttachmentNotice(`每条消息最多附加 ${MAX_IMAGE_ATTACHMENTS} 张图片`);
			} else if (documentFiles.length > availableDocuments) {
				setAttachmentNotice(`每条消息最多附加 ${MAX_DOCUMENT_ATTACHMENTS} 个文档`);
			}
			if (preparedImages.length > 0) setAttachments((current) => [...current, ...preparedImages]);
			if (preparedDocuments.length > 0) setDocuments((current) => [...current, ...preparedDocuments]);
		} catch (caught) {
			setAttachmentNotice(caught instanceof Error ? caught.message : String(caught));
		}
	}

	function handlePaste(event: ClipboardEvent<HTMLTextAreaElement>): void {
		const files = Array.from(event.clipboardData.files);
		if (files.length === 0) return;
		event.preventDefault();
		void addFiles(files);
	}

	const referenceableSessions = useMemo(() => {
		const byId = new Map<string, AgentInstance>();
		for (const inst of [...chatInstances, ...projectInstances]) {
			if (!inst?.id || inst.id === selectedInstanceId) continue;
			if (!byId.has(inst.id)) byId.set(inst.id, inst);
		}
		return Array.from(byId.values())
			.sort((a, b) => (b.lastSeenAt || b.createdAt || "").localeCompare(a.lastSeenAt || a.createdAt || ""))
			.slice(0, 20);
	}, [chatInstances, projectInstances, selectedInstanceId]);

	function insertSessionReference(inst: AgentInstance): void {
		const title = instanceTitle(inst, conversationTitles[inst.id]);
		if (referencedSessions.some((s) => s.id === inst.id)) {
			setContextPickerOpen(false);
			draftInput.current?.focus();
			return;
		}
		if (referencedSessions.length >= MAX_REFERENCED_SESSIONS) {
			setAttachmentNotice(`每条消息最多引用 ${MAX_REFERENCED_SESSIONS} 个历史会话`);
			setContextPickerOpen(false);
			return;
		}
		const workspaceName = shortWorkspacePath(inst.cwd);
		setReferencedSessions((current) => [
			...current,
			{ id: inst.id, title, ...(workspaceName ? { workspaceName } : {}) },
		]);
		setAttachmentNotice(undefined);
		setContextPickerOpen(false);
		draftInput.current?.focus();
	}

	async function addWorkspaceFile(path: string): Promise<void> {
		if (!workspace) {
			setAttachmentNotice("请先选择一个工作区");
			return;
		}
		if (documents.some((document) => document.path === path)) {
			setContextPickerOpen(false);
			return;
		}
		if (documents.length >= MAX_DOCUMENT_ATTACHMENTS) {
			setAttachmentNotice(`每条消息最多附加 ${MAX_DOCUMENT_ATTACHMENTS} 个文档`);
			return;
		}
		try {
			const file = await desktopApi.readWorkspaceFile(workspace, path);
		const totalDocumentBytes = documents.reduce((total, document) => total + utf8ByteLength(document.text), 0);
		if (totalDocumentBytes + utf8ByteLength(file.text) > MAX_TOTAL_DOCUMENT_TEXT_BYTES) {
				throw new Error("文档总大小不能超过 4 MB");
			}
			setDocuments((current) => [
				...current,
				{
					id: crypto.randomUUID(),
					name: file.path.split(/[\\/]/).at(-1) ?? file.path,
					path: file.path,
					text: file.text,
				},
			]);
			setAttachmentNotice(undefined);
			setContextPickerOpen(false);
		} catch (caught) {
			setAttachmentNotice(caught instanceof Error ? caught.message : String(caught));
		}
	}

	async function selectProject(): Promise<void> {
		const selectedWorkspace = await desktopApi.selectWorkspace(workspace);
		if (selectedWorkspace) onNewProjectSession(selectedWorkspace);
	}

	async function handleLocalSlash(raw: string): Promise<boolean> {
		const message = raw.trim();
		const [cmd, ...argsArr] = message.split(/\s+/);
		const args = argsArr.join(" ").trim();
		const lowerCmd = cmd.toLowerCase();

		if (lowerCmd === "/clear" || lowerCmd === "/清屏" || lowerCmd === "/清空") {
			onNewConversation();
			setAttachmentNotice("已开启新会话");
			return true;
		}
		if (lowerCmd === "/compact" || lowerCmd === "/压缩") {
			setAttachmentNotice("正在压缩上下文并提炼结构化检查点…");
			if (conversation?.instance?.id) {
				desktopApi
					.compactConversation(conversation.instance.id, args || undefined)
					.then((reply) => {
						const result = reply as {
							status?: string;
							backend?: string;
							message?: string;
							userTurns?: number;
							summaryChars?: number;
							droppedUserTurns?: number;
						};
						if (result?.status === "compacted") {
							setAttachmentNotice(
								`已压缩：摘要 ${result.summaryChars ?? 0} 字，覆盖 ${result.droppedUserTurns ?? 0} 轮`,
							);
						} else if (result?.status === "nothing_to_compact") {
							setAttachmentNotice(`没有可压缩的历史（当前 ${result.userTurns ?? 0} 轮）`);
						} else if (result?.status === "superseded") {
							setAttachmentNotice(
								`已有更新的压缩摘要完成，已丢弃过期结果（覆盖 ${result.droppedUserTurns ?? 0} 轮）`,
							);
						} else if (result?.status === "unsupported") {
							setAttachmentNotice(
								result.message ?? `该底座不支持手动压缩（${result.backend ?? "unknown"}）`,
							);
						} else {
							setAttachmentNotice("压缩请求已提交");
						}
					})
					.catch((err) => {
						setAttachmentNotice(`压缩失败：${err instanceof Error ? err.message : String(err)}`);
					});
			}
			return true;
		}
		if (lowerCmd === "/model" || lowerCmd === "/模型") {
			if (args) {
				const match = modelOptions.find(
					(m) =>
						m.id.toLowerCase().includes(args.toLowerCase()) ||
						m.name.toLowerCase().includes(args.toLowerCase()) ||
						m.provider.toLowerCase().includes(args.toLowerCase()),
				);
				if (match) {
					onModelChange(match);
					setAttachmentNotice(`已切换模型为：${match.name} (${match.provider})`);
					return true;
				}
			}
			setModelMenuOpen(true);
			return true;
		}
		if (lowerCmd === "/thinking" || lowerCmd === "/思考") {
			const levels: ThinkingLevel[] = ["off", "low", "medium", "high"];
			const cur = conversation?.state.thinkingLevel ?? "off";
			if (args && (levels as string[]).includes(args.toLowerCase())) {
				const target = args.toLowerCase() as ThinkingLevel;
				onThinkingLevelChange(target);
				setAttachmentNotice(`思考强度已切换为：${target}`);
				return true;
			}
			const nextIdx = (levels.indexOf(cur as any) + 1) % levels.length;
			const nextLevel = levels[nextIdx];
			onThinkingLevelChange(nextLevel);
			setAttachmentNotice(`思考强度已切换为：${nextLevel}`);
			return true;
		}
		if (lowerCmd === "/fast" || lowerCmd === "/快速") {
			onThinkingLevelChange("off");
			setAttachmentNotice("已切换至快速模式（关闭深度思考）");
			return true;
		}
		if (lowerCmd === "/deep" || lowerCmd === "/深度") {
			onThinkingLevelChange("high");
			setAttachmentNotice("已切换至深度推理模式（Thinking: high）");
			return true;
		}
		if (lowerCmd === "/mode" || lowerCmd === "/模式") {
			if (args.includes("code") || args.includes("cwork") || args.includes("编程")) {
				onAppModeChange("code");
				setAttachmentNotice("已切换至 CWork 编程工作区模式");
				return true;
			}
			if (args.includes("personal") || args.includes("助理")) {
				onAppModeChange("personal");
				setAttachmentNotice("已切换至 Personal 助理模式");
				return true;
			}
			if (args.includes("chat") || args.includes("对话")) {
				onAppModeChange("chat");
				setAttachmentNotice("已切换至 Chat 对话模式");
				return true;
			}
			const nextMode = appMode === "chat" ? "personal" : appMode === "personal" ? "code" : "chat";
			onAppModeChange(nextMode);
			setAttachmentNotice(`已切换应用模式为：${nextMode.toUpperCase()}`);
			return true;
		}
		if (lowerCmd === "/rename" || lowerCmd === "/重命名") {
			if (args && conversation?.instance?.id) {
				desktopApi.renameConversation(conversation.instance.id, args).then(() => {
					setAttachmentNotice(`会话已重命名为：${args}`);
				}).catch(() => {});
				return true;
			}
			onRenameConversation?.(conversation?.instance ?? selectedInstance);
			return true;
		}
		if (lowerCmd === "/copy" || lowerCmd === "/复制") {
			const msgs = conversation?.messages ?? [];
			const lastAssistant = [...msgs].reverse().find((m) => m.role === "assistant");
			if (lastAssistant) {
				const txt = contentText(lastAssistant.content);
				navigator.clipboard.writeText(txt).catch(() => {});
				setAttachmentNotice("已复制最后一条回复内容");
			} else {
				setAttachmentNotice("暂无可复制的回复内容");
			}
			return true;
		}
		if (lowerCmd === "/stats" || lowerCmd === "/统计") {
			const inTokens = stats?.tokens?.input ?? 0;
			const outTokens = stats?.tokens?.output ?? 0;
			const cacheR = stats?.tokens?.cacheRead ?? 0;
			const toolsUsed = stats?.toolCalls ?? 0;
			setAttachmentNotice(`会话统计：输入 ${inTokens} | 输出 ${outTokens} | 缓存命中 ${cacheR} | 工具调用 ${toolsUsed} 次`);
			return true;
		}
		if (lowerCmd === "/export" || lowerCmd === "/导出") {
			onExportConversation?.();
			return true;
		}
		if (lowerCmd === "/new" || lowerCmd === "/新建") {
			onNewConversation();
			return true;
		}
		if (lowerCmd === "/btw" || lowerCmd === "/旁问") {
			if (!args) {
				setAttachmentNotice("用法：/btw 问题（只读旁问）或 /btw --write 任务（隔离 worktree 可写子代理）");
				return true;
			}
			const writeMatch = /^(?:--write|write)\s+([\s\S]+)$/i.exec(args);
			if (writeMatch) {
				const taskPrompt = writeMatch[1].trim();
				if (!workspace) { setAttachmentNotice("可写 /btw 需要当前会话有工作区"); return true; }
				if (!taskPrompt) { setAttachmentNotice("用法：/btw --write 要交给可写子代理的任务"); return true; }
				setAttachmentNotice(`可写 BTW 子代理已派发到隔离 worktree：${taskPrompt.slice(0, 80)}${taskPrompt.length > 80 ? "…" : ""}`);
				const subagentId = crypto.randomUUID();
				void desktopApi.startAutoPilotTask({ cwd: workspace, prompt: taskPrompt, subagentId })
					.then((task) => { setActiveAutoPilotTask(task); setAutoPilotOpen(true); })
					.catch((error) => setAttachmentNotice(`可写 BTW 子代理失败：${error instanceof Error ? error.message : String(error)}`));
				return true;
			}
			const btwId = crypto.randomUUID();
			setBtwNow(Date.now());
			setBtwRuns((current) => [{ id: btwId, task: args, status: "running" as const, steps: [] as BtwStep[], streamText: "", startedAt: Date.now(), expanded: true }, ...current].slice(0, 3));
			setAttachmentNotice(`BTW 子代理已启动：${args.slice(0, 80)}${args.length > 80 ? "…" : ""}`);
			void (async () => {
				try {
					const result = await desktopApi.spawnSubagent({
						goal: args,
						role: "BTW side agent",
						requestId: btwId,
						...(workspace ? { cwd: workspace } : {}),
						...(selectedInstanceId ? { sessionId: selectedInstanceId } : {}),
					});
					const summary = (result.summary ?? "").trim();
					if (!result.success || !summary) throw new Error(result.error ?? "子代理未返回结论");
					setBtwRuns((current) => current.map((run) => run.id === btwId ? { ...run, status: "done", summary } : run));
					const merged = `【BTW 子代理结果】\n任务：${args}\n\n${summary}`;
					if (isWorking && onSteer) {
						try { await onSteer(merged, [], []); return; } catch { /* foreground ended; fall through */ }
					}
					if (onFollowUp) {
						try { await onFollowUp(merged, [], []); return; } catch { /* queue full; fall through */ }
					}
					await onSend(merged, [], []);
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					setBtwRuns((current) => current.map((run) => run.id === btwId ? { ...run, status: "failed", summary: message } : run));
					setAttachmentNotice(`BTW 子代理失败：${message}`);
				}
			})();
			return true;
		}
		if (lowerCmd === "/help" || lowerCmd === "/帮助") {
			setAttachmentNotice("快捷命令：/清屏 /压缩 /模型 /思考 /快速 /深度 /模式 /重命名 /导出 /复制 /统计 /记住 /任务 /btw /能力 /技能 /mcp /市场 /运行时");
			return true;
		}
		if (lowerCmd === "/remember" || lowerCmd === "/记住") {
			if (!args) {
				setAttachmentNotice("用法：/记住 要记住的内容");
				return true;
			}
			await onRemember(args);
			setAttachmentNotice("已写入长期记忆库");
			return true;
		}
		if (lowerCmd === "/task" || lowerCmd === "/任务") {
			onCreateTaskFromChat(args || "定期检查并汇报工作区进展");
			return true;
		}
		if (lowerCmd === "/web" || lowerCmd === "/搜索") {
			if (args) {
				await onSend(`使用 web_search 搜索：${args}`, [], []);
			} else {
				setDraft("/搜索 ");
				draftInput.current?.focus();
			}
			return true;
		}
		if (lowerCmd === "/fetch" || lowerCmd === "/抓取") {
			if (args) {
				await onSend(`使用 web_fetch 抓取网页：${args}`, [], []);
			} else {
				setDraft("/抓取 ");
				draftInput.current?.focus();
			}
			return true;
		}
		if (lowerCmd === "/code" || lowerCmd === "/代码搜索") {
			if (args) {
				await onSend(`使用 code_search 检索代码：${args}`, [], []);
			} else {
				setDraft("/代码搜索 ");
				draftInput.current?.focus();
			}
			return true;
		}
		if (lowerCmd === "/kb" || lowerCmd === "/知识库") {
			if (args) {
				await onSend(`使用 kb_query 查询知识库：${args}`, [], []);
			} else {
				setDraft("/知识库 ");
				draftInput.current?.focus();
			}
			return true;
		}
		if (lowerCmd === "/browser" || lowerCmd === "/浏览器") {
			if (args) {
				await onSend(`使用 browser 工具访问：${args}`, [], []);
			} else {
				setDraft("/浏览器 ");
				draftInput.current?.focus();
			}
			return true;
		}
		if (lowerCmd === "/github" || lowerCmd === "/仓库") {
			if (args) {
				await onSend(`使用 github 工具查询：${args}`, [], []);
			} else {
				setDraft("/仓库 ");
				draftInput.current?.focus();
			}
			return true;
		}
		if (lowerCmd === "/skills" || lowerCmd === "/技能" || lowerCmd === "/mcp" || lowerCmd === "/market" || lowerCmd === "/市场" || lowerCmd === "/settings" || lowerCmd === "/设置") {
			onNavigate("capabilities");
			return true;
		}
		if (lowerCmd === "/git" || lowerCmd === "/版本管理" || lowerCmd === "/分支") {
			onNavigate("git");
			return true;
		}

		for (const item of LOCAL_SLASH) {
			const match = message.match(item.match);
			if (!match) continue;
			if (item.kind === "nav") {
				const navMap: Record<string, ChatNavView> = {
					memory: "memory",
					tasks: "tasks",
					capabilities: "capabilities",
					intelligence: "intelligence",
					daemon: "daemon",
					git: "git",
				};
				const target = navMap[item.id] || "capabilities";
				onNavigate(target);
				return true;
			}
		}
		return false;
	}

	function applySlashItem(item: { id: string; label: string; insert: string }): void {
		const local = LOCAL_SLASH.find((entry) => entry.id === item.id);
		if (local?.kind === "nav") {
			void handleLocalSlash(item.label);
			setDraft("");
			setSlashOpen(false);
			return;
		}
		if (
			local?.id === "clear" ||
			local?.id === "compact" ||
			local?.id === "export" ||
			local?.id === "new" ||
			local?.id === "model" ||
			local?.id === "thinking" ||
			local?.id === "fast" ||
			local?.id === "deep" ||
			local?.id === "mode" ||
			local?.id === "copy" ||
			local?.id === "stats" ||
			local?.id === "btw" ||
			local?.id === "help"
		) {
			void handleLocalSlash(item.label);
			setDraft("");
			setSlashOpen(false);
			return;
		}
		if (local?.id === "task") {
			onCreateTaskFromChat("");
			setDraft("");
			setSlashOpen(false);
			return;
		}
		if (local?.id === "rename") {
			setDraft("/重命名 ");
		} else if (local?.id === "remember") {
			setDraft("/记住 ");
		} else if (local?.id === "web") {
			setDraft("/搜索 ");
		} else if (local?.id === "fetch") {
			setDraft("/抓取 ");
		} else if (local?.id === "code") {
			setDraft("/代码搜索 ");
		} else if (local?.id === "kb") {
			setDraft("/知识库 ");
		} else if (local?.id === "browser") {
			setDraft("/浏览器 ");
		} else if (local?.id === "github") {
			setDraft("/仓库 ");
		} else {
			setDraft(item.insert);
		}
		setSlashOpen(false);
		draftInput.current?.focus();
	}

	const mentionCandidates = useMemo(
		() => buildMentionCandidates(modelOptions, mentionQuery?.query ?? ""),
		[mentionQuery, modelOptions],
	);

	const mentionSessionCandidates = useMemo(() => {
		if (!mentionQuery) return [];
		const q = mentionQuery.query.trim().toLowerCase();
		const filtered = referenceableSessions.filter((inst) => {
			if (referencedSessions.some((s) => s.id === inst.id)) return false;
			if (!q) return true;
			const title = instanceTitle(inst, conversationTitles[inst.id]).toLowerCase();
			const ws = shortWorkspacePath(inst.cwd).toLowerCase();
			return title.includes(q) || ws.includes(q) || inst.id.toLowerCase().includes(q);
		});
		return filtered.slice(0, q ? 6 : 4);
	}, [mentionQuery, referenceableSessions, referencedSessions, conversationTitles]);

	const inlineMentionItems = useMemo(
		() => [
			...mentionCandidates.map((candidate) => ({ kind: "model" as const, candidate })),
			...mentionSessionCandidates.map((instance) => ({ kind: "session" as const, instance })),
		],
		[mentionCandidates, mentionSessionCandidates],
	);

	const applyMention = (candidate: { label: string; model: string; all: boolean }): void => {
		const active = mentionQuery;
		if (!active) return;
		const label = candidate.all ? "所有人" : candidate.label;
		setDraft(`${draft.slice(0, active.start)}@${label} `);
		setMentionQuery(null);
		setMentionIndex(0);
		setMentions((previous) =>
			expandMentions(
				[...previous.map((item) => ({ ...item, all: false })), candidate],
				modelOptions,
			),
		);
		requestAnimationFrame(() => draftInput.current?.focus());
	};

	const applySessionMention = (inst: AgentInstance): void => {
		const active = mentionQuery;
		if (active) {
			setDraft(draft.slice(0, active.start).trimEnd());
		}
		setMentionQuery(null);
		setMentionIndex(0);
		insertSessionReference(inst);
		requestAnimationFrame(() => draftInput.current?.focus());
	};

	const sendComposer = async (
		sender: (message: string, images: ImageContent[], documents: DocumentAttachment[]) => Promise<void> | void,
	): Promise<void> => {
		if (submissionRef.current) return;
		const submitted = { text: draft, attachments, documents, referencedSessions };
		const baseOutgoing = quotedText ? formatQuotedMessage(quotedText, draft.trim()) : draft.trim();
		const outgoing = messageWithSessionRefs(baseOutgoing, referencedSessions);
		const submission = { key: selectedInstanceId ?? "__new_draft__" };
		submissionRef.current = submission;
		draftStore.setDraft(submission.key, submitted);
		try {
			await sender(outgoing, attachments, documents);
			const isCurrent = (activeInstanceIdRef.current ?? "__new_draft__") === submission.key;
			const unchanged = draftRef.current === submitted.text &&
				attachmentsRef.current === submitted.attachments &&
				documentsRef.current === submitted.documents &&
				referencedSessionsRef.current === submitted.referencedSessions;
			// A late completion must not erase edits or another conversation's draft.
			if (isCurrent && unchanged) {
				draftRef.current = "";
				attachmentsRef.current = [];
				documentsRef.current = [];
				referencedSessionsRef.current = [];
				setDraft("");
				setQuotedText(null);
				setAttachments([]);
				setDocuments([]);
				setReferencedSessions([]);
				setAttachmentNotice(undefined);
				draftStore.clearDraft(submission.key);
			} else if (!isCurrent) {
				const saved = draftStore.getDraft(submission.key);
				if (saved?.text === submitted.text &&
					JSON.stringify(saved.attachments) === JSON.stringify(submitted.attachments) &&
					JSON.stringify(saved.documents) === JSON.stringify(submitted.documents) &&
					JSON.stringify(saved.referencedSessions ?? []) === JSON.stringify(submitted.referencedSessions)) {
					draftStore.clearDraft(submission.key);
				}
			}
		} catch (caught) {
			if ((activeInstanceIdRef.current ?? "__new_draft__") === submission.key) {
				setAttachmentNotice(`发送失败，草稿已保留：${caught instanceof Error ? caught.message : String(caught)}`);
			}
		} finally {
			submissionRef.current = undefined;
		}
	};

	const submit = async (): Promise<void> => {
		const message = draft.trim();
		if ((!message && !quotedText && attachments.length === 0 && documents.length === 0 && referencedSessions.length === 0) || isWorking) return;
		const activeKey = selectedInstanceId ?? "__new_draft__";
		// @ 了 agent：这条消息不进单 agent 的 turn，而是分发给被 @ 的模型，
		// 它们的回答由 daemon 写回本对话的会话日志。
		if (mentions.length > 0) {
			if (!selectedInstanceId) {
				setAttachmentNotice("先选择或新建一个对话，再 @ agent。");
				return;
			}
			const targets = mentions;
			if (!onDispatch) {
				setAttachmentNotice("当前界面不支持 Agent 调度。");
				return;
			}
			setDraft("");
			setMentions([]);
			setMentionQuery(null);
			draftStore.clearDraft(activeKey);
			try {
				await onDispatch(message, targets);
			} catch (caught) {
				setDraft(message);
				const reason = caught instanceof Error ? caught.message : String(caught);
				setAttachmentNotice(reason.includes("已停止") ? `调度已停止，草稿已保留：${reason}` : `调度失败，草稿已保留：${reason}`);
			}
			return;
		}
		if (message.startsWith("/") && attachments.length === 0 && documents.length === 0 && referencedSessions.length === 0 && (await handleLocalSlash(message))) {
			draftStore.clearDraft(activeKey);
			setDraft("");
			setSlashOpen(false);
			return;
		}

		(document.activeElement as HTMLElement)?.blur();
		draftInput.current?.focus();
		scrollToBottom();
		await sendComposer(onSend);
	};

	const submitSteer = async (): Promise<void> => {
		const message = draft.trim();
		if (!message && attachments.length === 0 && documents.length === 0 && referencedSessions.length === 0) return;
		// Slash commands are still commands while a turn is running; /btw must spawn
		// its side agent instead of being injected as a steer message.
		if (message.startsWith("/") && attachments.length === 0 && documents.length === 0 && referencedSessions.length === 0 && (await handleLocalSlash(message))) {
			draftStore.clearDraft(selectedInstanceId ?? "__new_draft__");
			setDraft("");
			setSlashOpen(false);
			return;
		}
		scrollToBottom();
		await sendComposer(onSteer ?? onSend);
		flashSteered();
	};

	const quickSteerPrompt = useCallback((prompt: string): void => {
		const clean = prompt.trim();
		if (!clean) return;
		flashSteered();
		void Promise.resolve((onSteer ?? onSend)(clean, [], [])).catch(() => undefined);
	}, [onSteer, onSend, flashSteered]);

	const submitFollowUp = async (): Promise<void> => {
		const message = draft.trim();
		if (!message && attachments.length === 0 && documents.length === 0 && referencedSessions.length === 0) return;
		if (message.startsWith("/") && attachments.length === 0 && documents.length === 0 && referencedSessions.length === 0 && (await handleLocalSlash(message))) {
			draftStore.clearDraft(selectedInstanceId ?? "__new_draft__");
			setDraft("");
			setSlashOpen(false);
			return;
		}
		await sendComposer(onFollowUp ?? onSend);
	};

	/** Stop the running turn, wait for the daemon to settle, then send this draft as a new turn. */
	const submitStopAndSend = async (): Promise<void> => {
		const message = draft.trim();
		if ((!message && attachments.length === 0 && documents.length === 0) || !selectedInstanceId) return;
		try {
			await desktopApi.abortConversation(selectedInstanceId, "stop_then_send");
			// Abort is asynchronous on the daemon side; give the turn state one beat to settle.
			await new Promise((resolve) => setTimeout(resolve, 250));
			await sendComposer(onSend);
		} catch (error) {
			setAttachmentNotice(`停止并发送失败：${error instanceof Error ? error.message : String(error)}`);
		}
	};

	// App.sendMessage reports failures in its own state and rethrows so the
	// composer can preserve its draft; these fire-and-forget actions must not
	// turn that intentional rethrow into a window-level unhandled rejection.
	const sendFromMessageAction = useCallback((message: string, images: ImageContent[] = []): void => {
		sendMessageAction(onSend, message, images);
	}, [onSend]);

	const retryFromMessageAction = useCallback((targetEntryId?: string): void => {
		if (onRetry) {
			void Promise.resolve(onRetry(targetEntryId)).catch(() => undefined);
			return;
		}
		if (lastUserPrompt) sendFromMessageAction(lastUserPrompt);
	}, [onRetry, lastUserPrompt, sendFromMessageAction]);

	const stageScenes = useMemo(
		() => buildStageScenes(feedItems, stableMessageKey, lastActionsId),
		[feedItems, lastActionsId],
	);
	const [stageSceneIdx, setStageSceneIdx] = useState<number>(() => Math.max(0, stageScenes.length - 1));
	const [stageVoiceEnabled, setStageVoiceEnabled] = useState(false);

	// Pillar 1: In-conversation search (⌘F) & per-conversation bookmarks
	const [chatSearchOpen, setChatSearchOpen] = useState(false);
	const [chatSearchQuery, setChatSearchQuery] = useState("");
	const [chatSearchIdx, setChatSearchIdx] = useState(0);
	const chatSearchInputRef = useRef<HTMLInputElement | null>(null);
	const [bookmarkedKeys, setBookmarkedKeys] = useState<string[]>(() => loadBookmarkedKeys(selectedInstanceId));
	const [bookmarkFilterOnly, setBookmarkFilterOnly] = useState(false);

	useEffect(() => {
		setBookmarkedKeys(loadBookmarkedKeys(selectedInstanceId));
		setBookmarkFilterOnly(false);
		setChatSearchOpen(false);
		setChatSearchQuery("");
		setChatSearchIdx(0);
	}, [selectedInstanceId]);

	const toggleMessageBookmark = useCallback(
		(bookmarkKey: string) => {
			setBookmarkedKeys((prev) => {
				const next = toggleBookmarkedKey(prev, bookmarkKey);
				saveBookmarkedKeys(selectedInstanceId, next);
				if (next.length === 0) setBookmarkFilterOnly(false);
				return next;
			});
		},
		[selectedInstanceId],
	);

	const bookmarkedSceneIds = useMemo(() => {
		const set = new Set<string>();
		if (bookmarkedKeys.length === 0) return set;
		const keySet = new Set(bookmarkedKeys);
		for (const scene of stageScenes) {
			if (
				keySet.has(scene.id) ||
				(scene.assistantItem?.key && keySet.has(scene.assistantItem.key)) ||
				(scene.assistantItem?.message.entryId && keySet.has(scene.assistantItem.message.entryId))
			) {
				set.add(scene.id);
			}
		}
		return set;
	}, [stageScenes, bookmarkedKeys]);

	const chatSearchMatches = useMemo(
		() => (chatSearchOpen ? searchStageScenes(stageScenes, chatSearchQuery) : []),
		[chatSearchOpen, stageScenes, chatSearchQuery],
	);
	const safeSearchIdx = chatSearchMatches.length > 0 ? Math.min(chatSearchIdx, chatSearchMatches.length - 1) : 0;
	const activeSearchMatch = chatSearchMatches[safeSearchIdx];

	const jumpToSearchMatch = useCallback(
		(match: ChatSearchMatch | undefined) => {
			if (!match) return;
			if (chatViewMode === "stage") {
				setStageSceneIdx(match.sceneIndex);
				return;
			}
			const root = feedScroll.current;
			if (!root || !match.messageKey) return;
			const target = root.querySelector<HTMLElement>(
				`[data-turn-key="${CSS.escape(match.messageKey)}"], [data-msg-key="${CSS.escape(match.messageKey)}"]`,
			);
			if (target) {
				target.scrollIntoView({ behavior: "smooth", block: "center" });
				target.classList.remove("mw-search-flash");
				void target.offsetWidth;
				target.classList.add("mw-search-flash");
			}
		},
		[chatViewMode],
	);

	useEffect(() => {
		if (!chatSearchOpen || !activeSearchMatch) return;
		jumpToSearchMatch(activeSearchMatch);
	}, [chatSearchOpen, activeSearchMatch, jumpToSearchMatch]);

	useEffect(() => {
		if (typeof window === "undefined" || customContent) return;
		const onKeyDown = (e: globalThis.KeyboardEvent) => {
			if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "f") {
				e.preventDefault();
				setChatSearchOpen(true);
				window.setTimeout(() => chatSearchInputRef.current?.focus(), 20);
			} else if (e.key === "Escape" && chatSearchOpen) {
				setChatSearchOpen(false);
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [customContent, chatSearchOpen]);

	const stepSearchMatch = useCallback(
		(delta: number) => {
			if (chatSearchMatches.length === 0) return;
			setChatSearchIdx((prev) => (prev + delta + chatSearchMatches.length) % chatSearchMatches.length);
		},
		[chatSearchMatches.length],
	);

	const triggerForkConversation = useCallback(
		(input: { upToEntryId?: string; excludeTarget?: boolean; initialPrompt?: string; images?: ImageContent[] }) => {
			if (!onForkConversation) return;
			void Promise.resolve(onForkConversation(input)).catch(() => undefined);
		},
		[onForkConversation],
	);

	const prevStageSessionRef = useRef<string | undefined>(selectedInstanceId);
	const prevStageSceneCountRef = useRef<number>(stageScenes.length);
	useEffect(() => {
		if (prevStageSessionRef.current !== selectedInstanceId || prevStageSceneCountRef.current !== stageScenes.length) {
			setStageSceneIdx(Math.max(0, stageScenes.length - 1));
			prevStageSessionRef.current = selectedInstanceId;
			prevStageSceneCountRef.current = stageScenes.length;
		} else if (stageSceneIdx >= stageScenes.length) {
			setStageSceneIdx(Math.max(0, stageScenes.length - 1));
		}
	}, [selectedInstanceId, stageScenes.length, stageSceneIdx]);
	const clampedStageSceneIdx = Math.min(Math.max(0, stageSceneIdx), Math.max(0, stageScenes.length - 1));

	const userTurnEntries = useMemo<TurnNavEntry[]>(() => {
		const entries: TurnNavEntry[] = [];
		let turnNumber = 0;
		for (const item of feedItems) {
			if (item.kind !== "user") continue;
			turnNumber += 1;
			const raw = visibleMessageText(contentText(item.message.content)).replace(/\s+/g, " ").trim();
			const preview = raw ? (raw.length > 34 ? `${raw.slice(0, 33)}…` : raw) : "[附件消息]";
			entries.push({
				key: stableMessageKey(item.message, item.index),
				turnNumber,
				preview,
			});
		}
		return entries;
	}, [feedItems]);

	const messageInteractionValue = useMemo<MessageInteractionContextValue>(() => ({
		onSendPrompt: (text: string) => {
			const clean = text.trim();
			if (!clean) return;
			if (isWorking) {
				if (onFollowUp) {
					void Promise.resolve(onFollowUp(clean, [], [])).catch(() => undefined);
				} else {
					setDraft(clean);
					draftInput.current?.focus();
				}
				return;
			}
			sendFromMessageAction(clean);
		},
		onPrefillPrompt: (text: string) => {
			setDraft(text);
			draftInput.current?.focus();
		},
		onQuoteText: (text: string) => {
			const snippet = buildQuotedSnippet(text);
			if (!snippet) return;
			setQuotedText(snippet);
			draftInput.current?.focus();
		},
		onOpenHtmlPreview: (html: string) => {
			setLivePreviewHtmlOverride(html);
			setLivePreviewModeOverride("sandbox");
			setLivePreviewOpen(true);
		},
		onOpenPreviewUrl: (url: string) => {
			setLivePreviewUrlOverride(url);
			setLivePreviewModeOverride("url");
			setLivePreviewOpen(true);
		},
		onPreviewWorkspaceFile: (filePath: string) => {
			const cleanFile = filePath.replace(/\\/g, "/").trim();
			const cleanCwd = (workspace ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
			const rel = cleanCwd && cleanFile.startsWith(`${cleanCwd}/`)
				? cleanFile.slice(cleanCwd.length + 1)
				: cleanFile.replace(/^\.\//, "");
			setLivePreviewUrlOverride(undefined);
			setLivePreviewAutoRequest({ entryFile: rel || "index.html", nonce: Date.now() });
			setLivePreviewModeOverride("url");
			setLivePreviewOpen(true);
		},
		onRememberText: (text: string) => {
			void Promise.resolve(onRemember(text)).catch(() => undefined);
		},
	}), [isWorking, onFollowUp, sendFromMessageAction, onRemember, workspace]);

		const shouldShowInspector = contextPanelOpen && supportsContextInspector(activeView);
		const mainNavigationAvailable = supportsMainNavigation(activeView);
		const mainNavigationOpen = mainNavigationAvailable && sidebarOpen !== false;

		return (
			<div
				className={`reference-workspace personal-assistant-theme ${!mainNavigationOpen ? "left-collapsed" : ""} ${!shouldShowInspector && !swarmCanvasOpen ? "context-collapsed" : ""} ${swarmCanvasOpen ? "swarm-docked" : ""} ${isWorking ? "agent-executing" : ""}`}
			>

				<aside id="workspace-sidebar" className="pa-sidebar" inert={!mainNavigationOpen} aria-hidden={!mainNavigationOpen}>
					{/* macOS: spacer under the NATIVE traffic lights (titleBarStyle Overlay
					    renders the real controls); never draw fake ones here. */}
					{isMacOS && <div className="pa-window-controls" aria-hidden="true" />}

				{/* Brand Header */}
                {onToggleSidebar && (
                    <button type="button" className="pa-sidebar-collapse-button"
                        title={`收起侧边栏 (${formatShortcut("⌘B")})`} aria-label="收起侧边栏"
                        aria-expanded={true} aria-controls="workspace-sidebar" onClick={onToggleSidebar}>
                        <PanelLeftClose size={16} />
                    </button>
                )}
				<div className="pa-brand-header" onClick={() => onNavigate("today")}>
					<div className="pa-brand-icon">
						<img src="./aetheros-icon.png" alt="AetherOS" className="aether-brand-mark" width={22} height={22} />
					</div>
					<div className="pa-brand-text">
						<span className="pa-brand-title">AetherOS</span>
						<span className="pa-brand-subtitle">个人助理</span>
					</div>
				</div>

				{/* Primary Navigation */}
<nav className="pa-nav-group">
{(["today", "chat", "goals", "projects", "memory", "activity", "tasks", "agent"] as const).map((view) => {
const labels = { today: "今日", chat: "对话", goals: "目标", projects: "项目", memory: "记忆", activity: "活动", tasks: "定时任务", agent: "智能体" };
const icons = { today: Home, chat: MessageSquare, goals: Target, projects: Folder, memory: BrainCircuit, activity: Clock3, tasks: ListTodo, agent: Shield };
const Icon = icons[view];
const selected = activeView === view || (view === "activity" && activeView === "git");
return (
<button
key={view}
type="button"
className={`pa-nav-item ${selected ? "active" : ""}`}
aria-current={selected ? "page" : undefined}
onClick={() => onNavigate(view === "activity" && activeView === "git" ? "activity" : view)}
>
<Icon size={16} />
<span>{labels[view]}</span>
</button>
);
})}
</nav>
{/* Scrollable Project and Conversation Sections */}
				<div className="pa-sidebar-scroll">
					{/* 1. Projects Section (项目工程) */}
					<div className="pa-sidebar-section">
						<div className="pa-section-header">
							<span className="pa-section-title">项目工程 ({spaces.length})</span>
							<button
								type="button"
								className="pa-section-action-btn"
								title="选择或打开其他项目工程"
								aria-label="选择或打开其他项目工程"
								onClick={() => void selectProject()}
							>
								<FolderPlus size={13} />
							</button>
						</div>
						<div className="pa-project-list">
							{spaces.map(([cwd, spaceInstances]) => {
								const isProjectActive = spaceInstances.some((instance) => instance.id === selectedInstanceId);
								// Explicit toggle wins; otherwise only the active
								// project starts open, so nine projects do not all
								// dump their sessions into the sidebar at once.
								const isCollapsed = collapsedProjects[cwd] ?? cwd !== activeProjectCwd;
								let visibleSessions = spaceInstances;
								if (!expandedProjectSessions[cwd] && spaceInstances.length > 3) {
									visibleSessions = spaceInstances.slice(0, 3);
									// Never hide the session the user is actually
									// looking at just because it sorts past the cap.
									const selectedIndex = spaceInstances.findIndex(
										(instance) => instance.id === selectedInstanceId,
									);
									if (selectedIndex >= 3) {
										visibleSessions = [
											...spaceInstances.slice(0, 2),
											spaceInstances[selectedIndex],
										];
									}
								}
								const hiddenSessions = spaceInstances.length - visibleSessions.length;
								const projectName = cwd.split(/[\\/]/).filter(Boolean).at(-1) ?? cwd;
								return (
									<div className={`pa-project-group ${isProjectActive ? "project-active" : ""}`} key={cwd}>
										<div className="pa-project-row">
											<button
												type="button"
												className="pa-project-toggle-btn"
												title={isCollapsed ? "展开项目会话" : "收起项目会话"}
												onClick={(e) => toggleProjectCollapsed(cwd, isCollapsed, e)}
											>
												{isCollapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
											</button>
											<div
												className="pa-project-meta"
												title={cwd}
												onClick={() => {
													const targetInstance =
														spaceInstances.find((instance) => instance.id === selectedInstanceId) ??
														spaceInstances[0];
													if (targetInstance) onOpenProject(targetInstance.id);
												}}
											>
												<Folder size={13} className="pa-project-folder-icon" />
												<span className="pa-project-name">{projectName}</span>
											</div>
											<div className="pa-project-row-actions">
												{onRemoveProject && (
													<button
														type="button"
														className="pa-project-remove-btn"
														title="移除项目"
														aria-label={`移除项目 ${projectName}`}
														onClick={(e) => {
															e.stopPropagation();
															onRemoveProject?.({
																cwd,
																projectName,
																sessionCount: spaceInstances.length,
																instances: spaceInstances,
															});
														}}
													>
														<Trash2 size={11} />
													</button>
												)}
												<button
													type="button"
													className="pa-project-add-session-btn"
													title="新建此项目会话"
													onClick={(e) => {
														e.stopPropagation();
														onNewProjectSession(cwd);
													}}
												>
													<Plus size={11} />
												</button>
											</div>
										</div>

										{!isCollapsed && (
											<div className="pa-project-sessions">
												{visibleSessions.map((instance) => {
													const isSelected = instance.id === selectedInstanceId;
													const sessionTitle = instanceTitle(instance, conversationTitles[instance.id]);
													return (
														<div
															key={instance.id}
															className={`pa-project-session-item ${isSelected ? "active" : ""}`}
															onClick={() => {
																if (instance.id === selectedInstanceId) scrollToBottom();
																onOpenProject(instance.id);
															}}
														>
															<div className="pa-session-item-left">
																<MessageSquare size={12} className="pa-session-icon" />
																{isSelected && <span className="pa-active-dot" />}
																<span title={sessionTitle}>{sessionTitle}</span>
															</div>
															<div className="pa-recent-actions">
																<button
																	type="button"
																	className="pa-item-action-btn"
																	title="重命名"
																	onClick={(e) => {
																		e.stopPropagation();
																		onRenameConversation?.(instance);
																	}}
																>
																	<Pencil size={11} />
																</button>
																<button
																	type="button"
																	className="pa-item-action-btn danger"
																	title="删除"
																	onClick={(e) => {
																		e.stopPropagation();
																		onDeleteConversation?.(instance);
																	}}
																>
																	<Trash2 size={11} />
																</button>
															</div>
														</div>
													);
												})}
												{spaceInstances.length > 3 && (
													<button
														type="button"
														className="pa-project-more"
														onClick={(e) => toggleProjectSessions(cwd, e)}
													>
														{expandedProjectSessions[cwd]
															? "收起"
															: `还有 ${spaceInstances.length - 3} 条`}
													</button>
												)}
											</div>
										)}
									</div>
								);
							})}
							{spaces.length === 0 && (
								<div className="pa-empty-hint">暂无项目</div>
							)}
						</div>
					</div>

					{/* 2. Conversations that do not belong to a project */}
					<div className="pa-sidebar-section">
						<div className="pa-section-header">
							<span className="pa-section-title">未归类会话 ({ungroupedChats.length})</span>
							<button
								type="button"
								className="pa-section-action-btn"
								title="新建通用会话"
								aria-label="新建通用会话"
								onClick={() => {
									onNewConversation();
									draftInput.current?.focus();
								}}
							>
								<Plus size={13} />
							</button>
						</div>
						<div className="pa-recent-list">
							{visibleUngroupedChats.map((instance) => {
								const isSelected = instance.id === selectedInstanceId;
								const titleText = instanceTitle(instance, conversationTitles[instance.id]);
								return (
									<div
										key={instance.id}
										className={`pa-recent-item ${isSelected ? "active" : ""}`}
										onClick={() => {
											if (instance.id === selectedInstanceId) {
												scrollToBottom();
											}
											onSelectConversation(instance.id);
										}}
									>
										<div className="pa-recent-item-left">
											<MessageSquare size={12} className="pa-session-icon" />
											{isSelected && <span className="pa-active-dot" />}
											<span title={titleText}>{titleText}</span>
										</div>
										<div className="pa-recent-actions">
											<button
												type="button"
												className="pa-item-action-btn"
												title="重命名"
												onClick={(e) => {
													e.stopPropagation();
													onRenameConversation?.(instance);
												}}
											>
												<Pencil size={11} />
											</button>
											<button
												type="button"
												className="pa-item-action-btn danger"
												title="删除"
												onClick={(e) => {
													e.stopPropagation();
													onDeleteConversation?.(instance);
												}}
											>
												<Trash2 size={11} />
											</button>
										</div>
									</div>
								);
							})}
							{ungroupedChats.length === 0 && (
								<div className="pa-empty-hint">暂无未归类会话</div>
							)}
						</div>
						{ungroupedChats.length > 5 && (
							<button
								type="button"
								className="pa-project-more"
								onClick={() => setShowAllUngrouped((value) => !value)}
							>
								{showAllUngrouped
									? "收起"
									: `显示全部 ${ungroupedChats.length} 条`}
							</button>
						)}
					</div>
				</div>

				{/* User Profile Footer */}
				<Popover open={profileMenuOpen} onOpenChange={setProfileMenuOpen}>
					<PopoverTrigger asChild>
						<div className="pa-profile-footer" title="点击打开个人画像与系统设置">
							<div className="pa-profile-left">
								<div className="pa-profile-avatar">
									{userProfile?.avatarUrl ? (
										<img src={userProfile.avatarUrl} alt={userName} />
									) : (
										<span>{userProfile?.avatarEmoji ?? avatarInitial}</span>
									)}
								</div>
								<span className="pa-profile-name">{userName}</span>
							</div>
							<ChevronRight size={14} color="var(--text-tertiary)" />
						</div>
					</PopoverTrigger>
					<PopoverContent className="today-os-profile-popover" side="top" align="start">
						<div className="today-os-profile-popover-header">
							<div className="today-os-popover-avatar">
								{userProfile?.avatarUrl ? (
									<img src={userProfile.avatarUrl} alt={userName} />
								) : (
									<span>{userProfile?.avatarEmoji ?? avatarInitial}</span>
								)}
							</div>
							<div>
								<div className="today-os-popover-name">{userName}</div>
								<div className="today-os-popover-desc">AetherOS 个人助理</div>
							</div>
						</div>
						<div className="today-os-profile-popover-divider" />
						<button
							type="button"
							className="today-os-popover-item"
							onClick={() => { setProfileMenuOpen(false); onOpenSettings(); }}
						>
							<Settings size={14} />
							<span>系统与模型设置</span>
						</button>
						<button
							type="button"
							className="today-os-popover-item"
							onClick={() => { setProfileMenuOpen(false); onNavigate("memory"); }}
						>
							<BookOpen size={14} />
							<span>长期记忆中枢</span>
						</button>
					</PopoverContent>
				</Popover>
				</aside>

				<main className="reference-main">
					{customContent ? (
						<>
							{mainNavigationAvailable && (
								<WorkspacePanelControls
									sidebarOpen={sidebarOpen}
									onToggleSidebar={onToggleSidebar}
									inspectorAvailable={supportsContextInspector(activeView)}
									inspectorOpen={shouldShowInspector}
									onToggleInspector={() => {
										// The rail holds one panel at a time: asking for the inspector dismisses the board.
										setSwarmCanvasOpen(false);
										setContextPanelOpen((open) => !open);
									}}
								/>
							)}
							<div className="reference-custom-container">
								<ErrorBoundary fallbackView={() => onNavigate?.("chat")}>
									{customContent}
								</ErrorBoundary>
							</div>
						</>
					) : (
						<>
							<header className="pa-unified-chat-header">
								<div className="pa-unified-header-left">
									{mainNavigationAvailable && sidebarOpen === false && Boolean(onToggleSidebar) && (
										<button
											type="button"
											className="pa-header-icon-btn"
											title={`展开侧边栏 (${formatShortcut("⌘B")})`}
											aria-label="展开侧边栏"
											aria-expanded={false}
											aria-controls="workspace-sidebar"
											onClick={onToggleSidebar}
										>
											<PanelLeftOpen size={15} />
										</button>
									)}
								</div>

								<div className="pa-unified-header-center">
									{chatViewMode === "stage" && stageScenes.length > 0 && (
										<LivingStageFilmstrip
											scenes={stageScenes}
											selectedSceneIdx={clampedStageSceneIdx}
											onSelectScene={setStageSceneIdx}
											voiceEnabled={stageVoiceEnabled}
											onToggleVoice={() => setStageVoiceEnabled((v) => !v)}
											embedded
											showVoiceToggle={false}
											bookmarkedSceneIds={bookmarkedSceneIds}
											bookmarkFilterOnly={bookmarkFilterOnly}
											onToggleBookmarkFilter={() => setBookmarkFilterOnly((v) => !v)}
										/>
									)}
								</div>

								<div className="pa-unified-header-right">
									<div className="ls-mode-switch" role="tablist" aria-label="对话呈现模式">
										<button
											type="button"
											role="tab"
											aria-selected={chatViewMode === "stage"}
											className={chatViewMode === "stage" ? "active" : ""}
											onClick={() => switchChatViewMode("stage")}
											title="舞台模式：分镜聚焦"
										>
											<Sparkles size={11} />
											<span>舞台</span>
										</button>
										<button
											type="button"
											role="tab"
											aria-selected={chatViewMode === "stream"}
											className={chatViewMode === "stream" ? "active" : ""}
											onClick={() => switchChatViewMode("stream")}
											title="记录模式：完整对话流"
										>
											<Layers size={11} />
											<span>记录</span>
										</button>
									</div>

									<span className="pa-header-divider" aria-hidden="true" />

									{stageScenes.length > 0 && (
										<button
											type="button"
											className={`pa-header-icon-btn${chatSearchOpen ? " active" : ""}`}
											onClick={() => {
												setChatSearchOpen((open) => {
													const next = !open;
													if (next) window.setTimeout(() => chatSearchInputRef.current?.focus(), 20);
													return next;
												});
											}}
											title={`在当前会话中搜索 (${formatShortcut("⌘F")})`}
											aria-label="在当前会话中搜索"
											aria-pressed={chatSearchOpen}
										>
											<Search size={14} />
										</button>
									)}

									<button
										type="button"
										className={`pa-header-icon-btn${livePreviewOpen ? " active" : ""}`}
										onClick={() => {
											setLivePreviewModeOverride(undefined);
											setLivePreviewOpen((open) => !open);
										}}
										title={livePreviewOpen ? "收起项目在线预览" : "打开项目在线实时预览（支持热刷新与公网分享）"}
										aria-label="项目在线预览"
										aria-pressed={livePreviewOpen}
									>
										<Globe size={14} />
										{livePreviewRunning && <span className="pa-header-live-dot" aria-hidden="true" />}
									</button>

									{chatViewMode === "stage" && stageScenes.length > 0 && (
										<button
											type="button"
											className={`pa-header-icon-btn${stageVoiceEnabled ? " active" : ""}`}
											onClick={() => setStageVoiceEnabled((v) => !v)}
											title={stageVoiceEnabled ? "关闭语音旁白" : "开启语音旁白"}
											aria-label={stageVoiceEnabled ? "关闭语音旁白" : "开启语音旁白"}
											aria-pressed={stageVoiceEnabled}
										>
											{stageVoiceEnabled ? <Volume2 size={15} /> : <VolumeX size={15} />}
										</button>
									)}

									<button
										type="button"
										className="pa-header-icon-btn"
										title="桌面伴侣 (⌥Space)"
										aria-label="桌面伴侣 (⌥Space)"
										onClick={() => {
											const aether = (window as unknown as { aether?: { invoke?: (ch: string, args?: unknown) => Promise<unknown> } }).aether;
											void aether?.invoke?.("set_pet_expanded", { expanded: true });
										}}
									>
										<Bot size={15} />
									</button>

									{mainNavigationAvailable && supportsContextInspector(activeView) && (
										<button
											type="button"
											className={`pa-header-icon-btn${shouldShowInspector ? " active" : ""}`}
											title={shouldShowInspector ? "收起右侧栏" : "展开右侧栏"}
											aria-label={shouldShowInspector ? "收起右侧栏" : "展开右侧栏"}
											aria-expanded={shouldShowInspector}
											aria-controls="workspace-context-inspector"
											onClick={() => {
												// The rail holds one panel at a time: asking for the inspector dismisses the board.
												setSwarmCanvasOpen(false);
												setContextPanelOpen((open) => !open);
											}}
										>
											<PanelRight size={15} />
										</button>
									)}
								</div>
							</header>
<div className="workspace-preview-split-container">
<MessageInteractionContext.Provider value={messageInteractionValue}>
<div className="workspace-preview-chat-pane">
{chatSearchOpen && (
	<div className="pa-chat-search-bar" role="search" aria-label="会话内搜索">
		<Search size={13} className="pa-chat-search-icon" aria-hidden="true" />
		<input
			ref={chatSearchInputRef}
			type="text"
			className="pa-chat-search-input"
			value={chatSearchQuery}
			placeholder="在当前会话中搜索关键词… (Enter 下一处)"
			onChange={(e) => {
				setChatSearchQuery(e.target.value);
				setChatSearchIdx(0);
			}}
			onKeyDown={(e) => {
				if (e.key === "Escape") {
					e.preventDefault();
					setChatSearchOpen(false);
				} else if (e.key === "Enter" && !e.nativeEvent.isComposing) {
					e.preventDefault();
					stepSearchMatch(e.shiftKey ? -1 : 1);
				}
			}}
		/>
		{chatSearchQuery.trim() && (
			<span className="pa-chat-search-count">
				{chatSearchMatches.length > 0
					? `${safeSearchIdx + 1}/${chatSearchMatches.length} · 第${String(activeSearchMatch!.sceneNumber).padStart(2, "0")}幕`
					: "无匹配"}
			</span>
		)}
		<button
			type="button"
			className="pa-chat-search-btn"
			disabled={chatSearchMatches.length === 0}
			onClick={() => stepSearchMatch(-1)}
			title="上一处匹配 (Shift+Enter)"
			aria-label="上一处匹配"
		>
			<ArrowUp size={12} />
		</button>
		<button
			type="button"
			className="pa-chat-search-btn"
			disabled={chatSearchMatches.length === 0}
			onClick={() => stepSearchMatch(1)}
			title="下一处匹配 (Enter)"
			aria-label="下一处匹配"
		>
			<ArrowDown size={12} />
		</button>
		<button
			type="button"
			className="pa-chat-search-btn"
			onClick={() => setChatSearchOpen(false)}
			title="关闭搜索 (Esc)"
			aria-label="关闭搜索"
		>
			<X size={13} />
		</button>
		{activeSearchMatch && (
			<div className="pa-chat-search-snippet">
				<span>{activeSearchMatch.before}</span>
				<mark>{activeSearchMatch.match}</mark>
				<span>{activeSearchMatch.after}</span>
			</div>
		)}
	</div>
)}
<section className={`reference-feed ${chatViewMode === "stage" ? "is-stage-mode" : ""}`} ref={feedScroll} onScroll={handleFeedScroll} onWheel={handleFeedWheel} onKeyDown={handleFeedKeyDown} tabIndex={0}>
							<div className={`reference-chat-view ${chatViewMode === "stage" ? "is-stage-view" : ""}`} ref={chatView}>
						<TodoPanel state={todoState} />
						{chatViewMode === "stage" ? (
							<LivingStageView
								scenes={stageScenes}
								selectedSceneIdx={clampedStageSceneIdx}
								onSelectScene={setStageSceneIdx}
								voiceEnabled={stageVoiceEnabled}
								onToggleVoice={() => setStageVoiceEnabled((v) => !v)}
								hideFilmstrip
								isWorking={isWorking}
								runningTools={runningTools}
								turnProgress={turnProgress}
								turnMeta={turnMeta}
								todoState={todoState}
								workspace={workspace}
								gitStatus={gitStatus}
								activeGoal={activeGoal}
								assistantName={userProfile?.assistantName?.trim() || "Sakurana"}
								canRetryLastTurn={canRetryLastTurn}
								justSteered={justSteered}
								pendingUiRequest={pendingUiRequest}
								respondingUiRequest={respondingUiRequest}
								onRespondUiRequest={onRespondUiRequest}
								onRetryMessage={retryFromMessageAction}
								onRefreshGit={onRefreshGit}
								onPickStarter={(prompt, sendNow) => {
									if (sendNow) sendFromMessageAction(prompt);
									else {
										setDraft(prompt);
										draftInput.current?.focus();
									}
								}}
								renderUserSceneRow={(scene) =>
									scene.userItem ? (
										<MemoUserMessageRow
											key={scene.userItem.key}
											turnKey={scene.userItem.key}
											message={scene.userItem.message}
											isOptimistic={scene.userItem.message === optimisticMessage}
											sending={sending}
											onResend={sendFromMessageAction}
											onForkFromHere={
												onForkConversation && scene.userItem.message.entryId
													? (editedText, imgs) =>
														triggerForkConversation({
															upToEntryId: scene.userItem?.message.entryId,
															excludeTarget: Boolean(editedText !== undefined),
															initialPrompt: editedText,
															images: imgs,
														})
													: undefined
											}
										/>
									) : null
								}
								renderAssistantActions={(text, scene) => {
									const msg = scene.assistantItem?.message;
									const bookmarkKey = scene.id;
									const userTs = scene.userItem?.message.timestamp;
									const asstTs = msg?.timestamp;
									const durationMs =
										typeof userTs === "number" && typeof asstTs === "number" && asstTs > userTs && asstTs - userTs < 600_000
											? asstTs - userTs
											: undefined;
									return (
										<AssistantMessageActions
											text={text}
											title={scene.title}
											assistantName={userProfile?.assistantName?.trim() || "Sakurana"}
											modelLabel={currentModel?.name ?? conversation?.state?.model?.id}
											timestamp={asstTs}
											durationMs={durationMs}
											usage={msg?.usage}
											bookmarked={bookmarkedKeys.includes(bookmarkKey)}
											onToggleBookmark={() => toggleMessageBookmark(bookmarkKey)}
											onRemember={() => onRemember(text)}
											onCreateTask={() => onCreateTaskFromChat(text)}
											onFork={
												onForkConversation && msg?.entryId
													? () => triggerForkConversation({ upToEntryId: msg.entryId })
													: undefined
											}
											onRetry={
												scene.assistantItem?.isLatestAssistant && canRetryLastTurn
													? () => retryFromMessageAction(scene.assistantItem?.message.entryId)
													: undefined
											}
											onQuote={(rawQuote) => {
												const snippet = buildQuotedSnippet(rawQuote);
												if (!snippet) return;
												setQuotedText(snippet);
												draftInput.current?.focus();
											}}
										/>
									);
								}}
							/>
						) : (
						<>
						{feedItems.length === 0 && (
							<EmptyConversationWorkbench
								gitStatus={gitStatus}
								activeGoal={activeGoal}
								onPickStarter={(prompt, sendNow) => {
									if (sendNow) {
										sendFromMessageAction(prompt);
									} else {
										setDraft(prompt);
										draftInput.current?.focus();
									}
								}}
							/>
						)}
						{feedItems.map((item, feedIndex) => {
							const key = item.kind === "actions" ? item.id : stableMessageKey(item.message, item.index);
							const renderItem = () => {
							if (item.kind === "user") {
								const turnKey = stableMessageKey(item.message, item.index);
								return (
									<MemoUserMessageRow
										key={turnKey}
										turnKey={turnKey}
										message={item.message}
										isOptimistic={item.message === optimisticMessage}
										sending={sending}
										onResend={sendFromMessageAction}
										onForkFromHere={
											onForkConversation && item.message.entryId
												? (editedText, imgs) =>
													triggerForkConversation({
														upToEntryId: item.message.entryId,
														excludeTarget: Boolean(editedText !== undefined),
														initialPrompt: editedText,
														images: imgs,
													})
												: undefined
										}
									/>
								);
							}

							if (item.kind === "actions") {
								const isLastActions = item.id === lastActionsId;
								const isLatestActions = isLastActions && feedItems[feedItems.length - 1]?.kind === "actions";
								const activityLabels = Array.from(new Set(item.actions.map(action =>
									action.iconName === "terminal" ? "运行命令" : action.iconName === "file" ? "处理文件" : action.iconName === "search" ? "搜索内容" : "调用工具"
								))).join("、");
								return (
									<div className="reference-message-row actions" key={item.id}>
										<div className="reference-activity-chain-wrap">
											<ExecutionGroupDetails
												isLive={isWorking && isLatestActions}
												summary={
													<>
														<Search size={13} />
														<span>
															{isWorking && isLatestActions ? "正在处理" : item.actions.length > 0 ? `已${activityLabels}` : "思考过程"}
															{item.actions.some(action => action.isError) ? " · 有失败" : ""}
														</span>
														<ChevronDown size={12} />
													</>
												}
											>
											{item.reasoning.length > 0 && (
												<ReasoningBlock
													reasoning={item.reasoning.join("\n\n")}
													isWorking={isWorking && isLatestActions}
												/>
											)}
											
											{(item.actions.length > 0 || (isLatestActions && isWorking && runningTools.length > 0)) && (
												<AgentActionChain
													defaultOpen
													actions={item.actions}
													runningTools={isLatestActions && isWorking ? runningTools : []}
													isWorking={isWorking && isLastActions}
													workspaceCwd={workspace}
												/>
											)}
											</ExecutionGroupDetails>
											{item.actions.length > 0 && (
												<TurnChangedFilesDrawer
													actions={item.actions}
													workspaceCwd={workspace}
													isGitRepo={gitStatus?.isRepo}
													onRefreshGit={onRefreshGit}
												/>
											)}
										</div>
									</div>
								);
							}

							if (item.kind === "assistant") {
								const text = visibleMessageText(contentText(item.message.content));
								const msgKey = stableMessageKey(item.message, item.index);
								const matchedScene = stageScenes.find((s) => s.assistantItem?.key === msgKey);
								const bookmarkKey = matchedScene?.id ?? item.message.entryId ?? msgKey;
								const userTs = matchedScene?.userItem?.message.timestamp;
								const asstTs = item.message.timestamp;
								const durationMs =
									typeof userTs === "number" && typeof asstTs === "number" && asstTs > userTs && asstTs - userTs < 600_000
										? asstTs - userTs
										: undefined;
								return (
									<div className="reference-message-row assistant" key={msgKey} data-msg-key={msgKey}>
										<div
											className={`reference-assistant-card ${item.message === optimisticMessage ? "pending" : ""}`}
										>
											
											{item.message.recalledMemories && item.message.recalledMemories.length > 0 && (
												<div className="reference-memory-recall-row">
													<span
														className="reference-memory-recall-badge"
														title={`本轮命中 ${item.message.recalledMemories.length} 条记忆：\n${item.message.recalledMemories
															.map((m) => `• [${m.type}] ${m.key}: ${m.value}`)
															.join("\n")}`}
													>
														<BrainCircuit size={12} />
														<span>命中 {item.message.recalledMemories.length} 条记忆</span>
														<span className="recall-keys">
															({item.message.recalledMemories.map((m) => m.key).slice(0, 3).join(", ")}
															{item.message.recalledMemories.length > 3 ? "…" : ""})
														</span>
													</span>
												</div>
											)}
											{item.reasoning && (
												<ReasoningBlock
													reasoning={item.reasoning}
													isWorking={isWorking && item.isLastAssistantMessage}
												/>
											)}
											{text ? (
												<div className="reference-assistant-message">
													<MarkdownText text={text} streaming={isWorking && item.isLastAssistantMessage} />
												</div>
											) : isWorking && item.isLastAssistantMessage && !item.message.errorMessage ? (
												<div data-notchset className="mb-1" aria-label="AetherOS 正在组织回复">
													<TextShimmer className="text-[13px]">正在组织回复…</TextShimmer>
												</div>
											) : !isWorking && item.reasoning && !item.message.errorMessage && toolCalls(item.message).length === 0 ? (
												<div className="reference-thinking-only-notice">
													<span>💭 模型已完成深度思考推演（上方已展开），未附加最终总结正文。</span>
													{item.isLatestAssistant && canRetryLastTurn && (
														<button
															type="button"
															className="reference-inline-retry-btn"
															onClick={() => retryFromMessageAction(item.message.entryId)}
															title="重新生成"
														>
															<RotateCcw size={11} />
															<span>重试</span>
														</button>
													)}
												</div>
											) : null}
											{contentImages(item.message.content).length > 0 && (
												<MessageImages images={contentImages(item.message.content)} />
											)}
											{item.message.errorMessage && (
												/abort|已停止|cancelled/i.test(item.message.errorMessage) ? (
													<div className="reference-aborted-notice">
														<span className="aborted-dot" />
														<span>生成已终止</span>
														{item.isLatestAssistant && canRetryLastTurn && !isWorking && (
															<button
																type="button"
																className="reference-inline-retry-btn"
																onClick={() => retryFromMessageAction(item.message.entryId)}
																title="重新生成当前回复"
															>
																<RotateCcw size={11} />
																<span>重试</span>
															</button>
														)}
													</div>
												) : (
													<div className="reference-error-box">
														<div className="reference-error-text">{formatAgentError(item.message.errorMessage)}</div>
														{item.isLatestAssistant && canRetryLastTurn && !isWorking && (
															<button
																type="button"
																className="reference-error-retry-btn"
																onClick={() => retryFromMessageAction(item.message.entryId)}
																title="重新生成当前回复"
															>
																<RotateCcw size={11} />
																<span>重试</span>
															</button>
														)}
													</div>
												)
											)}
											{text && (
												<div className="reference-assistant-footer">
													<AssistantMessageActions
														text={text}
														title={matchedScene?.title}
														assistantName={userProfile?.assistantName?.trim() || "Sakurana"}
														modelLabel={currentModel?.name ?? conversation?.state?.model?.id}
														timestamp={asstTs}
														durationMs={durationMs}
														usage={item.message.usage}
														bookmarked={bookmarkedKeys.includes(bookmarkKey)}
														onToggleBookmark={() => toggleMessageBookmark(bookmarkKey)}
														onRemember={() => onRemember(text)}
														onCreateTask={() => onCreateTaskFromChat(text)}
														onFork={
															onForkConversation && item.message.entryId
																? () => triggerForkConversation({ upToEntryId: item.message.entryId })
																: undefined
														}
														onRetry={
															item.isLatestAssistant && canRetryLastTurn
																? () => retryFromMessageAction(item.message.entryId)
																: undefined
														}
														onQuote={(quoteText) => {
															const snippet = buildQuotedSnippet(quoteText);
															if (!snippet) return;
															setQuotedText(snippet);
															draftInput.current?.focus();
														}}
													/>
												</div>
											)}
											{item.isLatestAssistant && !isWorking && text && !item.message.errorMessage && (
												<AssistantWorkbenchFooter
													message={item.message}
													text={text}
													lastUserPrompt={lastUserPrompt}
													todoState={todoState}
												/>
											)}
										</div>
									</div>
								);
							}

							return null;
						};
							return <DeferredMessage key={key} eager={feedItems.length < 60 || feedIndex >= feedItems.length - 8 || chatSearchOpen}>{renderItem}</DeferredMessage>;
						})}
						{runningTools.length > 0 &&
							!(feedItems.length > 0 && feedItems[feedItems.length - 1].kind === "actions") && (
								<div className="reference-activity-chain-wrap">
									<AgentActionChain
										defaultOpen
										actions={[]}
										runningTools={runningTools}
										isWorking={isWorking}
										workspaceCwd={workspace}
									/>
								</div>
							)}
						<TurnProgressRow progress={turnProgress} isWorking={isWorking} />
						{pendingUiRequest && onRespondUiRequest && (
							<InlineUiRequestCard
								key={pendingUiRequest.id}
								request={pendingUiRequest}
								busy={Boolean(respondingUiRequest)}
								onRespond={onRespondUiRequest}
							/>
						)}
						{!isWorking && turnMeta && (
							<div className="turn-meta" role="status">{turnMeta}</div>
						)}
						{isWorking && runningTools.length === 0 && !turnProgress && (
							<div className="reference-streaming-indicator" aria-label="AetherOS 正在回复">
								<span />
								<span />
								<span />
							</div>
						)}
						</>
						)}
						<div
														className="reference-bottom-anchor"
							style={{ height: 1, width: "100%", pointerEvents: "none" }}
						/>
					</div>
				</section>
				{chatViewMode === "stream" && (
					<ConversationMinimapRail turns={userTurnEntries} feedRef={feedScroll} />
				)}
				<MessageSelectionToolbar
					feedRef={feedScroll}
					onAskSelection={(selectedText, followUp) => {
						const snippet = buildQuotedSnippet(selectedText);
						if (!snippet) return;
						const question = followUp?.trim() || "请展开解释这段内容。";
						const fullPrompt = formatQuotedMessage(snippet, question);
						messageInteractionValue.onSendPrompt?.(fullPrompt);
					}}
					onQuoteSelection={(selectedText) => {
						const snippet = buildQuotedSnippet(selectedText);
						if (!snippet) return;
						setQuotedText(snippet);
						draftInput.current?.focus();
					}}
					onRememberSelection={(selectedText) => {
						void Promise.resolve(onRemember(selectedText)).catch(() => undefined);
					}}
				/>
				<footer className="reference-composer-shelf">
					{showScrollToBottom && (
						<button
							type="button"
							className="reference-scroll-to-bottom"
							title="回到最新消息"
							aria-label="回到最新消息"
							onClick={scrollToBottom}
						>
							<ArrowDown size={16} />
							{isWorking && <span className="scroll-pulse-dot" />}
						</button>
					)}
					{(appMode === "code" || conversation?.instance.mode === "code") &&
						activeAutoPilotTask &&
						activeAutoPilotTask.status !== "merged" &&
						activeAutoPilotTask.status !== "discarded" && (
							<div
								className="code-autopilot-active-bar"
								onClick={() => setAutoPilotOpen(true)}
								title="点击查看 Auto-Pilot 执行流水线、终端日志与变更 Diff"
							>
								<div className="code-autopilot-active-left">
									<Zap size={14} className="text-blue-500 animate-pulse" />
									<span className="code-autopilot-title">
										无人值守任务: {activeAutoPilotTask.prompt.slice(0, 32)}
									</span>
									<span className={`code-autopilot-status-badge status-${activeAutoPilotTask.status}`}>
										{activeAutoPilotTask.status === "ready_for_review"
											? activeAutoPilotTask.discoveredIssues && activeAutoPilotTask.discoveredIssues.length > 0
												? `⚠️ 发现 ${activeAutoPilotTask.discoveredIssues.length} 项问题 (待处理)`
												: "✅ 全维 0 错误完全解决 (交付就绪)"
											: activeAutoPilotTask.status === "testing"
												? "🔍 全维问题雷达扫描中 (编译/测试/构建)"
												: activeAutoPilotTask.status === "diagnosing"
													? `🔄 持续排查与自愈中 (第 ${activeAutoPilotTask.currentIteration}/${activeAutoPilotTask.maxIterations} 轮)...`
													: "⚡ 正在编码实施与自测"}
									</span>
								</div>
								<button type="button" className="code-autopilot-open-btn">
									查看流水线 / 日志 / Diff ➔
								</button>
							</div>
						)}
					{queuedFollowUp && (
						<QueuedFollowUpNotice
							position={queuedFollowUp.position}
							durable={queuedFollowUp.durable}
							uncertain={queuedFollowUp.uncertain}
						/>
					)}
					{isWorking && (
						<div className={`ls-live-interrupt-bar ${justSteered ? "is-steered" : ""}`} role="region" aria-label="实时共在插话栏">
							<span className="ls-live-interrupt-label">
								<span className="ls-live-dot" aria-hidden="true" />
								<span>{justSteered ? "已插话，马上按新方向转向…" : "正在共在 · 不用等完，随时插嘴改方向"}</span>
							</span>
							<div className="ls-live-interrupt-chips">
								<button
									type="button"
									className="ls-interrupt-chip"
									onClick={() => quickSteerPrompt("先停一下，直接给我目前的核心结论和建议。")}
								>
									⚡ 先说结论
								</button>
								<button
									type="button"
									className="ls-interrupt-chip"
									onClick={() => quickSteerPrompt("回答尽量精简，分 3 点讲核心就行。")}
								>
									✂️ 精简一点
								</button>
								<button
									type="button"
									className="ls-interrupt-chip"
									onClick={() => {
										setDraft("先别看这块了，换个方向：");
										draftInput.current?.focus();
									}}
								>
									🔄 换个方向
								</button>
							</div>
						</div>
					)}
					{agentPlan && (
						<div className="agent-plan-panel" role="status" aria-label="当前任务计划">
							<div className="agent-plan-head">
								<span>任务计划</span>
								<span className="agent-plan-progress">{agentPlan.steps.filter((step) => step.status === "completed").length}/{agentPlan.steps.length}</span>
								<button type="button" className="btw-run-close" aria-label="关闭任务计划" onClick={() => setAgentPlan(null)}><X size={12} /></button>
							</div>
							{agentPlan.explanation && <div className="agent-plan-note">{agentPlan.explanation}</div>}
							<ol className="agent-plan-steps">
								{agentPlan.steps.map((step, index) => (
									<li key={`${index}-${step.title}`} className={`is-${step.status}`}>
										<span className="agent-plan-mark">{step.status === "completed" ? "✓" : step.status === "in_progress" ? "▸" : "○"}</span>
										<span className="agent-plan-index">{index + 1}.</span>
										<span>{step.title}</span>
									</li>
								))}
							</ol>
						</div>
					)}
					{/* Read-only research agents are noise in the chat: their work already appears as tool
					    results, and /btw has its own transcript panel. Only live writable/swarm agents get a tree. */}
					{subagentTasks.filter((task) => task.status === "running" && task.kind !== "readonly").length > 0 && (
						<div className="subagent-tree-panel" role="status" aria-label="子代理任务">
							<div className="subagent-tree-head">
								<span>子代理运行中</span>
								<span className="subagent-tree-count">{subagentTasks.filter((task) => task.status === "running" && task.kind !== "readonly").length} 个任务 · 实时进度</span>
							</div>
							{subagentTasks.filter((task) => task.status === "running" && task.kind !== "readonly").map((task) => {
								const nodes = task.nodes.filter((node) => node.kind !== "task");
								const visibleNodes = nodes.slice(-4);
								return (
									<div className={`subagent-task is-${task.status}`} key={task.id}>
										<div className="subagent-task-head">
											<span className="subagent-task-dot" />
											<span className="subagent-task-kind">{task.kind === "write" ? "可写" : task.kind === "swarm" ? "泳道" : "只读"}</span>
											<span className="subagent-task-title" title={task.title}>{task.title}</span>
											<span className="subagent-task-status">运行中</span>
										</div>
										{nodes.length > 0 && (
											<ul className="subagent-task-nodes" aria-label="最近步骤">
												{visibleNodes.map((node) => (
													<li key={node.id} className={`is-${node.kind}${node.isError ? " is-error" : ""}`} title={node.detail ?? undefined}>
														<span className="subagent-node-title">{node.title}</span>
													</li>
												))}
											</ul>
										)}
									</div>
								);
							})}
						</div>
					)}
					{btwRuns.length > 0 && (
						<div className="btw-panel" role="status" aria-label="BTW 子代理进度">
							{btwRuns.map((run) => {
								const elapsed = Math.max(0, Math.round(((run.status === "running" ? btwNow : Date.now()) - run.startedAt) / 1000));
								return (
									<div className={`btw-run is-${run.status}${run.expanded ? " is-expanded" : ""}`} key={run.id}>
										<div className="btw-run-head">
											<span className="btw-run-dot" />
											<strong>BTW</strong>
											<span className="btw-run-task" title={run.task}>{run.task}</span>
											<span className="btw-run-status">{elapsed}s · {run.status === "running" ? "运行中" : run.status === "done" ? "已完成" : "失败"}</span>
											{run.status === "running" && (
												<button type="button" className="btw-run-action" onClick={() => { void desktopApi.cancelSubagent(run.id).catch(() => undefined); }}>
													停止
												</button>
											)}
											<button type="button" className="btw-run-action" onClick={() => setBtwRuns((current) => current.map((item) => item.id === run.id ? { ...item, expanded: !item.expanded } : item))}>
												{run.expanded ? "收起" : "展开"}
											</button>
											<button type="button" className="btw-run-close" aria-label="关闭 BTW 进度" onClick={() => setBtwRuns((current) => current.filter((item) => item.id !== run.id))}>
												<X size={12} />
											</button>
										</div>
										{run.expanded && (
											<div className="btw-transcript">
												{run.steps.length === 0 ? (
													<span className="btw-run-hint">子代理启动中…</span>
												) : run.steps.map((step, index) => (
													<div className={`btw-step is-${step.kind}${step.isError ? " is-error" : ""}`} key={`${run.id}-${index}`}>
														<span className="btw-step-title">{step.title}</span>
														{step.detail && <pre className="btw-step-detail">{step.detail}</pre>}
													</div>
												))}
												{run.streamText ? (
													<div className="btw-step is-message is-streaming">
														<span className="btw-step-title">正在输出…</span>
														<pre className="btw-step-detail">{run.streamText}</pre>
													</div>
												) : null}
											</div>
										)}
										{run.status === "done" && run.summary && (
											<details className="btw-summary">
												<summary>最终结果（已并回当前对话）</summary>
												<pre>{run.summary}</pre>
											</details>
										)}
										{run.status === "failed" && run.summary && <span className="btw-run-hint is-error">{run.summary}</span>}
									</div>
								);
							})}
						</div>
					)}
					<div className={`reference-composer ${isWorking ? "is-live-steer" : ""}`}>
					{quotedText && (
						<div className="reference-quote-bar" role="region" aria-label="引用内容">
							<Quote size={13} className="reference-quote-icon" />
							<span className="reference-quote-text" title={quotedText}>{quotedText}</span>
							<button
								type="button"
								className="reference-quote-dismiss"
								title="取消引用"
								aria-label="取消引用"
								onClick={() => setQuotedText(null)}
							>
								<X size={13} />
							</button>
						</div>
					)}
					{(attachments.length > 0 || documents.length > 0 || referencedSessions.length > 0) && (
						<div className="reference-attachment-list" aria-label="已附加内容">
							{referencedSessions.map((session) => (
								<div
									className="reference-attachment-chip document"
									key={`ref-sess-${session.id}`}
									title={`引用历史会话：${session.title}（发送前将自动先读取该会话历史）`}
								>
									<MessageSquare size={13} />
									<span>历史会话：{session.title}</span>
									<button
										type="button"
										title={`移除引用 ${session.title}`}
										aria-label={`移除引用 ${session.title}`}
										onClick={() =>
											setReferencedSessions((current) =>
												current.filter((item) => item.id !== session.id),
											)
										}
									>
										<X size={12} />
									</button>
								</div>
							))}
							{attachments.map((attachment) => (
								<div className="reference-attachment-chip image" key={attachment.id}>
									<img src={`data:${attachment.mimeType};base64,${attachment.data}`} alt="" />
									<span>{attachment.name}</span>
									<button
										type="button"
										title={`移除 ${attachment.name}`}
										aria-label={`移除 ${attachment.name}`}
										onClick={() =>
											setAttachments((current) => current.filter((item) => item.id !== attachment.id))
										}
									>
										<X size={12} />
									</button>
								</div>
							))}
							{documents.map((document) => (
								<div
									className="reference-attachment-chip document"
									key={document.id}
									title={document.path ?? document.name}
								>
									{document.path ? <AtSign size={13} /> : <FileText size={13} />}
									<span>{document.path ?? document.name}</span>
									<button
										type="button"
										title={`移除 ${document.name}`}
										aria-label={`移除 ${document.name}`}
										onClick={() =>
											setDocuments((current) => current.filter((item) => item.id !== document.id))
										}
									>
										<X size={12} />
									</button>
								</div>
							))}
						</div>
					)}
					{mentionQuery && inlineMentionItems.length > 0 && (
						<div className="reference-mention-menu" role="listbox" aria-label="选择 agent 或历史会话">
							{inlineMentionItems.map((item, index) =>
								item.kind === "model" ? (
									<button
										type="button"
										key={`model:${item.candidate.model}`}
										className={index === mentionIndex ? "active" : ""}
										onMouseEnter={() => setMentionIndex(index)}
										onClick={() => applyMention(item.candidate)}
									>
										<span>{item.candidate.all ? "@所有人" : `@${item.candidate.label}`}</span>
										<em>{item.candidate.all ? `全部 ${modelOptions.length} 个模型` : item.candidate.model}</em>
									</button>
								) : (
									<button
										type="button"
										key={`session:${item.instance.id}`}
										className={index === mentionIndex ? "active" : ""}
										onMouseEnter={() => setMentionIndex(index)}
										onClick={() => applySessionMention(item.instance)}
									>
										<span>💬 {instanceTitle(item.instance, conversationTitles[item.instance.id])}</span>
										<em>历史会话</em>
									</button>
								),
							)}
						</div>
					)}
					{slashOpen && slashItems.length > 0 && (
						<div className="reference-slash-menu" role="listbox" aria-label="斜杠命令">
							{slashItems.map((item, index) => (
								<button
									type="button"
									key={item.id}
									className={index === slashIndex ? "active" : ""}
									onMouseEnter={() => setSlashIndex(index)}
									onClick={() => applySlashItem(item)}
								>
									<code>{item.label}</code>
									<span>{item.hint}</span>
								</button>
							))}
							</div>
						)}
						<ComposerPredictions
							threadId={conversation?.instance.id === selectedInstanceId ? selectedInstanceId : undefined}
							sessionId={conversation?.instance.id === selectedInstanceId ? (conversation?.state?.sessionId || conversation?.instance.sessionId) : undefined}
							messages={storedMessages}
							provider={conversation?.state?.model?.provider || currentModel?.provider}
							modelId={conversation?.state?.model?.id || currentModel?.id}
							draft={draft}
							blocked={isWorking || attachments.length > 0 || documents.length > 0 || referencedSessions.length > 0 || slashOpen || activeView !== "chat"}
							onAccept={(text) => { setDraft(text); draftInput.current?.focus(); }}
						>
						<textarea
							ref={draftInput}
							placeholder={isWorking ? "随时插嘴改方向（回车直接插话，Shift+回车换行）…" : referencedSessions.length > 0 ? "已引用历史会话（发送时将自动先读取内容），可直接发送或补充你的问题…" : "有什么可以帮你的吗？"}
						rows={1}
						value={draft ?? ""}
						onChange={(event) => {
							const value = event.target.value;
							setDraft(value);
							// 行尾的 @xxx 触发 agent / 历史会话选择菜单（中文名也认）。
							const match = /(^|\s)@([^\s@]*)$/.exec(value);
							if (match && (modelOptions.length > 0 || referenceableSessions.length > 0)) {
								setMentionQuery({ query: match[2], start: value.length - match[2].length - 1 });
								setMentionIndex(0);
							} else if (mentionQuery) {
								setMentionQuery(null);
							}
						}}
						onPaste={handlePaste}
						onKeyDown={(event) => {
							if (mentionQuery && inlineMentionItems.length > 0) {
								if (event.key === "ArrowDown") {
									event.preventDefault();
									setMentionIndex((current) => (current + 1) % inlineMentionItems.length);
									return;
								}
								if (event.key === "ArrowUp") {
									event.preventDefault();
									setMentionIndex((current) => (current - 1 + inlineMentionItems.length) % inlineMentionItems.length);
									return;
								}
								if (event.key === "Enter" || event.key === "Tab") {
									event.preventDefault();
									const picked = inlineMentionItems[mentionIndex] ?? inlineMentionItems[0];
									if (picked) {
										if (picked.kind === "model") applyMention(picked.candidate);
										else applySessionMention(picked.instance);
									}
									return;
								}
								if (event.key === "Escape") {
									event.preventDefault();
									event.stopPropagation();
									setMentionQuery(null);
									return;
								}
							}
							if (slashOpen && slashItems.length > 0) {
								if (event.key === "ArrowDown") {
									event.preventDefault();
									setSlashIndex((current) => (current + 1) % slashItems.length);
									return;
								}
								if (event.key === "ArrowUp") {
									event.preventDefault();
									setSlashIndex((current) => (current - 1 + slashItems.length) % slashItems.length);
									return;
								}
								if (
									event.key === "Tab" ||
									(event.key === "Enter" && !event.metaKey && !event.ctrlKey && !event.altKey)
								) {
									event.preventDefault();
									applySlashItem(slashItems[slashIndex] ?? slashItems[0]);
									return;
								}
								if (event.key === "Escape") {
									event.preventDefault();
									event.stopPropagation();
									setSlashOpen(false);
										return;
									}
								}
								if (event.key === "Enter") {
									if (event.nativeEvent.isComposing) {
										return;
									}
									// While working, plain Enter (without Shift) interrupts/steers immediately!
									if (isWorking && !event.shiftKey && (draft.trim() || attachments.length > 0 || documents.length > 0 || referencedSessions.length > 0)) {
										event.preventDefault();
										void submitSteer().catch(() => undefined);
										return;
									}
									// ⌘/Ctrl+Enter send; plain Enter is newline when idle.
									const isSend = Boolean(event.metaKey || event.ctrlKey);
									if (isSend) {
										event.preventDefault();
										if (isWorking && (draft.trim() || attachments.length > 0 || documents.length > 0 || referencedSessions.length > 0)) {
											if (event.altKey) {
												void submitStopAndSend().catch(() => undefined);
											} else if (event.shiftKey) {
												void submitFollowUp().catch(() => undefined);
											} else {
												void submitSteer().catch(() => undefined);
											}
										} else {
											void submit().catch(() => undefined);
										}
									}
								}
							}}
						/>
						</ComposerPredictions>
						{attachmentNotice && <p className="reference-attachment-notice">{attachmentNotice}</p>}
						{usesVisionFallback && (
							<p className="reference-attachment-vision">
							<ImageIcon size={12} /> 将由 GLM-4.6V-Flash 解析图片
						</p>
					)}
					<div className="reference-composer-toolbar today-os-dock-tools-row">
						<div className="reference-composer-primary today-os-dock-tools-left">
							<input
								ref={attachmentInput}
								type="file"
								accept="image/png,image/jpeg,image/gif,image/webp,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,.pdf,.docx,.txt,.md,.csv,.json,.yaml,.yml,.xml,.html,.css,.js,.jsx,.mjs,.ts,.tsx,.py,.go,.java,.c,.cc,.cpp,.h,.sql,.sh,.toml,.svg"
								multiple
								hidden
								onChange={(event) => {
									void addFiles([...(event.target.files ?? [])]);
									event.target.value = "";
								}}
							/>
							{(referenceableSessions.length > 0 || (workspace && relatedFiles.length > 0)) && (
								<Popover open={contextPickerOpen} onOpenChange={setContextPickerOpen}>
									<PopoverTrigger asChild>
										<button
											type="button"
											className="today-os-icon-btn"
											title="引用历史会话或工作区文件 (@)"
											aria-label="引用历史会话或工作区文件"
										>
											@
										</button>
									</PopoverTrigger>
									<PopoverContent className="reference-file-picker" side="top" align="start">
										<Command label="引用历史会话或工作区文件" loop>
											<CommandInput placeholder="搜索历史会话或项目文件…" />
											<CommandList>
												<CommandEmpty>没有匹配的历史会话或文件</CommandEmpty>
												{referenceableSessions.length > 0 && (
													<CommandGroup heading="历史会话（跨会话读取）">
														{referenceableSessions.map((inst) => {
															const title = instanceTitle(inst, conversationTitles[inst.id]);
															const ws = shortWorkspacePath(inst.cwd);
															const dateStr = (inst.lastSeenAt || inst.createdAt || "").slice(5, 10);
															return (
																<CommandItem
																	key={`sess:${inst.id}`}
																	value={`session ${title} ${ws} ${inst.id}`}
																	onSelect={() => insertSessionReference(inst)}
																>
																	<MessageSquare size={14} />
																	<span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
																		{title}
																	</span>
																	<small style={{ opacity: 0.55, fontSize: "10.5px", flexShrink: 0 }}>
																		{dateStr || ws}
																	</small>
																</CommandItem>
															);
														})}
													</CommandGroup>
												)}
												{workspace && relatedFiles.length > 0 && (
													<CommandGroup heading="工作区文件">
														{relatedFiles.map((path) => (
															<CommandItem
																key={path}
																value={path}
																onSelect={() => void addWorkspaceFile(path)}
															>
																<FileText size={14} />
																<span>{path}</span>
															</CommandItem>
														))}
													</CommandGroup>
												)}
											</CommandList>
										</Command>
									</PopoverContent>
								</Popover>
							)}
							<button
								type="button"
								className="today-os-icon-btn"
								title="附加图片或文档"
								aria-label="附加图片或文档"
								onClick={() => attachmentInput.current?.click()}
							>
								<Paperclip size={14} />
							</button>
							<button
								type="button"
								className="today-os-icon-btn"
								title="多智能体协同泳道"
								aria-label="多智能体协同泳道"
								aria-pressed={swarmCanvasOpen}
								onClick={() =>
									setSwarmCanvasOpen((open) => {
										const next = !open;
										if (swarmSessionId) {
											if (next) dismissedSwarmSessionsRef.current.delete(swarmSessionId);
											else dismissedSwarmSessionsRef.current.add(swarmSessionId);
										}
										if (next) setContextPanelOpen(false);
										return next;
									})
								}
							>
								<Users size={14} />
							</button>
							<Popover open={modelMenuOpen} onOpenChange={setModelMenuOpen}>
								<PopoverTrigger asChild>
									<div className="today-os-dock-model-pill" style={{ cursor: "pointer" }}>
										<Zap size={11} color="var(--accent)" />
										<span>
											{shortModelName(
												currentModel?.name ??
													conversation?.state?.model?.name ??
													conversation?.state?.model?.id ??
													defaultOption?.name ??
													"Model",
											)}
										</span>
										{supportsThinking && conversation?.state?.thinkingLevel && conversation.state.thinkingLevel !== "off" && (
											<span style={{ fontSize: "10px", color: "#fb923c" }}>
												· {THINKING_SHORT_ZH[conversation.state.thinkingLevel] ?? conversation.state.thinkingLevel}
											</span>
										)}
										<span style={{ opacity: 0.6 }}>∨</span>
									</div>
								</PopoverTrigger>
								<PopoverContent className="model-popover model-popover-wide" side="top" align="start">
									{supportsThinking && (
										<div className="model-popover-section">
											<span className="model-popover-label">思考强度</span>
											<div className="thinking-row">
												{thinkingLevels.map((level) => (
													<button
														type="button"
														key={level}
														className={
															(conversation?.state?.thinkingLevel ?? getHighestThinkingLevel(currentModel)) === level
																? "active"
																: ""
														}
														disabled={configuring || loadingModels || !currentModel}
														onClick={() => {
															setModelMenuOpen(false);
															onThinkingLevelChange(level);
														}}
													>
														{THINKING_SHORT_ZH[level] ?? level}
													</button>
												))}
											</div>
										</div>
									)}
									<div className="model-popover-section">
										<span className="model-popover-label">模型</span>
										<Command label="选择模型" loop>
											<CommandInput placeholder="搜索模型" />
											<CommandList>
												<CommandEmpty>没有匹配的模型</CommandEmpty>
												{modelGroups.map(([provider, models]) => (
													<CommandGroup heading={provider} key={provider}>
														{models.map((model) => {
															const isCurrent =
																model.provider.toLowerCase() ===
																	(currentModel?.provider ?? conversation?.state?.model?.provider ?? "").toLowerCase() &&
																model.id === (currentModel?.id ?? conversation?.state?.model?.id);
															return (
																<CommandItem
																	value={`${model.provider}/${model.id} ${model.name}`}
																	keywords={[model.name, model.provider, model.id]}
																	key={`${model.provider}/${model.id}`}
																	data-active-model={isCurrent ? "true" : undefined}
																	className={`ui-command-item ${isCurrent ? "model-item-current active" : ""}`}
																	onSelect={() => {
																		setModelMenuOpen(false);
																		onModelChange(model);
																	}}
																	onClick={() => {
																		setModelMenuOpen(false);
																		onModelChange(model);
																	}}
																>
																	<span className="model-option-main">
																		<div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
																			<strong>{model.name}</strong>
																			{modelSupportsReasoning(model) && (
																				<span style={{ fontSize: "10px", padding: "1px 5px", borderRadius: "4px", background: "var(--accent-soft)", color: "var(--accent-primary)", fontWeight: 600 }}>
																					🧠 思考
																				</span>
																			)}
																			{model.contextWindow ? (
																				<span style={{ fontSize: "10px", opacity: 0.65 }}>
																					{formatModelContext(model.contextWindow)}
																				</span>
																			) : null}
																		</div>
																		<small>{model.id}</small>
																	</span>
																	{model.supportsImages && (
																		<span className="model-option-vision" title="支持图片输入">
																			<ImageIcon size={13} />
																		</span>
																	)}
																	{isCurrent && <Check size={14} className="model-current-check" />}
																</CommandItem>
															);
														})}
													</CommandGroup>
												))}
											</CommandList>
										</Command>
									</div>
								</PopoverContent>
							</Popover>
							{gitStatus?.isRepo && (
								<div
									className="today-os-dock-model-pill"
									style={{ cursor: "pointer" }}
									title={`当前 Git 分支：${gitStatus.branch} (${gitStatus.files?.length ?? 0} 个变动)`}
									onClick={onOpenGit || (() => onNavigate("git"))}
								>
									<GitBranch size={11} color="#38bdf8" />
									<span>{gitStatus.branch}</span>
									{Boolean(gitStatus.files?.length) && (
										<span style={{ color: "#fb923c" }}>· {gitStatus.files.length}</span>
									)}
								</div>
							)}
						</div>

						<div className="today-os-dock-tools-right">
							{isWorking ? (
								<>
									{draft.trim() || attachments.length > 0 || documents.length > 0 || referencedSessions.length > 0 ? (
										<>
											<button
												type="button"
												className="today-os-agent-action-pill"
												style={{ cursor: "pointer", color: "var(--accent)", borderColor: "var(--accent-border)" }}
												title={`实时干预 Agent (${formatShortcut("⌘Enter")})`}
												onClick={() => void submitSteer()}
											>
												<Sparkles size={11} color="var(--accent)" />
												<span>干预</span>
											</button>
											<button
												type="button"
												className="today-os-agent-action-pill"
												style={{ cursor: "pointer" }}
												title={`排队至下一轮 (${formatShortcut("⇧⌘Enter")})`}
												onClick={() => void submitFollowUp()}
											>
												<Clock3 size={11} />
												<span>排队</span>
											</button>
											<button
												type="button"
												className="today-os-agent-action-pill"
												style={{ cursor: "pointer", color: "var(--danger)", borderColor: "color-mix(in srgb, var(--danger) 35%, transparent)" }}
												title="停止当前回合，并把这条消息作为新回合发送"
												onClick={() => void submitStopAndSend()}
											>
												<Square size={11} />
												<span>停止并发送</span>
											</button>
										</>
									) : null}
									<button
										type="button"
										tabIndex={-1}
										className="today-os-send-arrow-btn stop"
										style={{ background: "#ef4444", boxShadow: "0 2px 8px rgba(239, 68, 68, 0.4)" }}
										title="停止生成"
										aria-label="停止生成"
										onClick={handleSafeAbort}
									>
										<Square size={13} fill="#fff" />
									</button>
								</>
							) : (
								<>
									<button
										type="button"
										className="today-os-send-arrow-btn"
										title={`发送消息 (${formatShortcut("⌘Enter")})`}
										aria-label="发送消息"
										disabled={!draft.trim() && attachments.length === 0 && documents.length === 0 && referencedSessions.length === 0}
										onClick={() => void submit()}
									>
										<ArrowUp size={15} />
									</button>
								</>
							)}
						</div>
					</div>
					{extraDataSlot && <div className="today-os-dock-custom-slot">{extraDataSlot}</div>}
				</div>
			</footer>
					</div>
					{livePreviewOpen && (
						<Suspense fallback={<div className="live-preview-panel surface-loading-fallback">正在加载预览工作台…</div>}>
							<LivePreviewPanel
								isOpen={livePreviewOpen}
								workspaceCwd={workspace}
								defaultHtml={livePreviewHtmlOverride ?? detectedHtml}
								defaultUrl={livePreviewUrlOverride}
								detectedLocalUrls={detectedLocalUrls}
								initialMode={livePreviewModeOverride}
								autoStartRequest={livePreviewAutoRequest}
								onClose={() => {
									setLivePreviewOpen(false);
									setLivePreviewHtmlOverride(undefined);
									setLivePreviewUrlOverride(undefined);
									setLivePreviewModeOverride(undefined);
									setLivePreviewAutoRequest(undefined);
								}}
								onInspectElement={(info) => {
									setDraft((prev) => `${prev ? prev + " " : ""}[针对元素: <${info.selector}>${info.text ? ` "${info.text}"` : ""}] `);
									draftInput.current?.focus();
								}}
								onSendErrorToAi={(promptText) => sendFromMessageAction(promptText)}
								onCaptureScreenshot={(shot) => {
									const stamp = Date.now();
									const attachment: ImageAttachment = {
										id: `preview-shot-${stamp}`,
										type: "image",
										mimeType: shot.mimeType,
										data: shot.data,
										name: `preview-${stamp}.jpg`,
									};
									setAttachments((current) => [...current.slice(-(MAX_IMAGE_ATTACHMENTS - 1)), attachment]);
									draftInput.current?.focus();
								}}
								onPreviewStateChange={(st) => setLivePreviewRunning(st?.status === "running")}
							/>
						</Suspense>
					)}
					</MessageInteractionContext.Provider>
					{autoPilotOpen && (
						<Suspense fallback={null}>
							<AutoPilotModal
								workspaceCwd={workspace}
								initialPrompt={autoPilotPrompt}
								autoStart={autoPilotAutoStart}
								onClose={() => {
									setAutoPilotOpen(false);
									setAutoPilotAutoStart(false);
									setAutoPilotPrompt("");
								}}
							/>
						</Suspense>
					)}
				</div>
					</>
				)}
			</main>

			{swarmCanvasOpen ? (
				<Suspense fallback={<div className="surface-loading-fallback">正在加载协同泳道…</div>}>
					<SwarmCanvas
						workflow={swarmWorkflow}
						isOpen={swarmCanvasOpen}
						onClose={() => {
							if (swarmSessionId) dismissedSwarmSessionsRef.current.add(swarmSessionId);
							setSwarmCanvasOpen(false);
						}}
						onAssignTask={(member) => {
							setDraft((prev) => `${prev ? prev + " " : ""}@${member.role}: `);
							draftInput.current?.focus();
						}}
						onStopMember={(member) => {
							// Stopping one lane is a swarm op; the board and the rest of the roster stay put.
							if (!swarmSessionId) return;
							void desktopApi.swarmKill(swarmSessionId, member.name).then(() => swarmLive.refresh()).catch((error: unknown) => {
								console.warn("swarm_kill failed:", error);
							});
						}}
						worktrees={swarmLive.worktrees}
						worktreeNotice={swarmWorktreeNotice}
						onAdoptMember={(member) => {
							// Adopting is a merge into the checkout the lane branched from: keep the
							// daemon's answer on the lane so a conflict is visibly a conflict.
							if (!swarmSessionId) return;
							void desktopApi.swarmAdopt(swarmSessionId, member.name)
								.then((result) => {
									setSwarmWorktreeNotice({ member: member.name, ok: result.ok, text: result.message });
									swarmLive.refresh();
								})
								.catch((error: unknown) => {
									setSwarmWorktreeNotice({ member: member.name, ok: false, text: error instanceof Error ? error.message : String(error) });
								});
						}}
						onDiscardMember={(member) => {
							if (!swarmSessionId) return;
							void desktopApi.swarmDiscard(swarmSessionId, member.name)
								.then((result) => {
									setSwarmWorktreeNotice({ member: member.name, ok: result.ok, text: result.message });
									swarmLive.refresh();
								})
								.catch((error: unknown) => {
									setSwarmWorktreeNotice({ member: member.name, ok: false, text: error instanceof Error ? error.message : String(error) });
								});
						}}
					/>
				</Suspense>
			) : shouldShowInspector ? (
				<ContextInspector
					target={{
						kind: "conversation",
						goalTitle: activeGoal?.title,
						projectName: projectNameFromWorkspace(workspace),
					}}
					safetyStatus={safetyStatus}
					workspace={workspace}
					memories={visibleMemory.slice(0, 3)}
					goalProgress={
						activeGoal
							? Math.round(
									Math.max(0, Math.min(1, activeGoal.progress)) * 100,
								)
							: undefined
					}
					goalDescription={activeGoal?.description ?? undefined}
					onClose={() => setContextPanelOpen(false)}
					onNavigate={onNavigate}
				/>
			) : null}
		</div>
	);
}

const MemoUserMessageRow = memo(function MemoUserMessageRow({
	turnKey,
	message,
	isOptimistic,
	sending,
	onResend,
	onForkFromHere,
}: {
	turnKey?: string;
	message: ConversationMessage;
	isOptimistic: boolean;
	sending: boolean;
	onResend: (text: string, images: ImageContent[]) => void;
	onForkFromHere?: (editedText?: string, images?: ImageContent[]) => void;
}) {
	const text = visibleMessageText(contentText(message.content));
	const images = contentImages(message.content);
	const [editing, setEditing] = useState(false);
	const [editDraft, setEditDraft] = useState(text);
	const isEphemeral = text.includes("Ephemeral Subagent Directive") || text.startsWith("【Ephemeral");
	let directiveRole = "";
	let directiveObjective = "";
	if (isEphemeral) {
		const roleMatch = text.match(/(?:Role|角色)[:：]\s*([^\n\r]+)/i);
		const objMatch = text.match(/(?:Objective|目标)[:：]\s*([^\n\r.]+)/i);
		directiveRole = roleMatch ? roleMatch[1].trim() : "独立评审员";
		directiveObjective = objMatch ? objMatch[1].trim() : "执行独立后台子任务";
	}

	const startEditing = () => {
		setEditDraft(text);
		setEditing(true);
	};

	const commitEdit = () => {
		const trimmed = editDraft.trim();
		if (!trimmed && images.length === 0) return;
		setEditing(false);
		onResend(trimmed, images);
	};

	const commitEditAsBranch = () => {
		const trimmed = editDraft.trim();
		if (!trimmed && images.length === 0) return;
		setEditing(false);
		if (onForkFromHere) onForkFromHere(trimmed, images);
		else onResend(trimmed, images);
	};

	return (
		<div className="reference-message-row user" data-turn-key={turnKey}>
			<div className="reference-user-bubble-wrapper">
				{isEphemeral ? (
					<div className="reference-user-card ephemeral-directive-card">
						<div className="ephemeral-directive-header">
							<span className="ephemeral-directive-tag">🤖 后台自主子智能体指令</span>
							{directiveRole && <span className="ephemeral-directive-role">{directiveRole}</span>}
						</div>
						<div className="ephemeral-directive-objective">
							<strong>核心任务：</strong>{directiveObjective}
						</div>
						<details className="ephemeral-directive-details">
							<summary>查看详细提示词规范</summary>
							<div className="ephemeral-directive-content">{text}</div>
						</details>
					</div>
				) : editing ? (
					<div className="reference-user-card mw-user-editing-card">
						<textarea
							className="mw-user-edit-textarea"
							rows={Math.min(8, Math.max(2, editDraft.split("\n").length + 1))}
							autoFocus
							value={editDraft}
							onChange={(e) => setEditDraft(e.target.value)}
							onKeyDown={(e) => {
								if (e.key === "Escape") {
									e.preventDefault();
									setEditing(false);
								} else if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) {
									e.preventDefault();
									if (onForkFromHere) commitEditAsBranch();
									else commitEdit();
								}
							}}
						/>
						<div className="mw-user-edit-actions">
							<span className="mw-user-edit-hint">{formatShortcut("⌘Enter")} {onForkFromHere ? "分叉重跑" : "发送"} · Esc 取消</span>
							<div className="mw-user-edit-btns">
								<button
									type="button"
									className="mw-mini-btn"
									onClick={() => setEditing(false)}
								>
									取消
								</button>
								{onForkFromHere ? (
									<>
										<button
											type="button"
											className="mw-mini-btn"
											disabled={sending || (!editDraft.trim() && images.length === 0)}
											onClick={commitEdit}
											title="保留当前对话并在末尾追加发送"
										>
											<Send size={11} />
											<span>追加发送</span>
										</button>
										<button
											type="button"
											className="mw-primary-btn"
											disabled={sending || (!editDraft.trim() && images.length === 0)}
											onClick={commitEditAsBranch}
											title="从此轮之前分叉新建平行会话并用修改后的提示词重跑"
										>
											<GitBranch size={11} />
											<span>分叉重跑</span>
										</button>
									</>
								) : (
									<button
										type="button"
										className="mw-primary-btn"
										disabled={sending || (!editDraft.trim() && images.length === 0)}
										onClick={commitEdit}
									>
										<Send size={11} />
										<span>发送修改</span>
									</button>
								)}
							</div>
						</div>
					</div>
				) : (
					<div
						className={`reference-user-card ${isOptimistic ? "pending" : ""} ${!text && images.length > 0 ? "image-only" : ""}`}
					>
						{text && <p>{text}</p>}
						{hasVisionContext(message.content) && (
							<span className="reference-vision-badge">
								<ImageIcon size={12} /> GLM-4.6V 视觉解析
							</span>
						)}
						{images.length > 0 && <MessageImages images={images} />}
						<MessageDocuments content={message.content} pending={isOptimistic} />
					</div>
				)}
				{(text || images.length > 0) && !isEphemeral && !editing && (
					<UserMessageActions
						text={text}
						onEdit={text ? startEditing : undefined}
						onResend={() => onResend(text, images)}
						onFork={onForkFromHere ? () => onForkFromHere() : undefined}
						resendDisabled={sending || isOptimistic}
					/>
				)}
			</div>
		</div>
	);
});

const UserMessageActions = memo(function UserMessageActions({
	text,
	onEdit,
	onResend,
	onFork,
	resendDisabled = false,
}: {
	text: string;
	onEdit?(): void;
	onResend?(): void;
	onFork?(): void;
	resendDisabled?: boolean;
}) {
	const [copied, setCopied] = useState(false);
	const handleCopy = () => {
		if (!text) return;
		void navigator.clipboard.writeText(text).then(() => {
			setCopied(true);
			setTimeout(() => setCopied(false), 1500);
		});
	};
	return (
		<div className="reference-user-actions" role="toolbar" aria-label="用户消息操作">
			{text && (
				<button
					type="button"
					className={`ref-action-btn ${copied ? "copied" : ""}`}
					title={copied ? "已复制" : "复制"}
					aria-label={copied ? "已复制" : "复制"}
					onClick={handleCopy}
				>
					{copied ? <Check size={12} /> : <Copy size={12} />}
					{copied && <span className="ref-action-text">已复制</span>}
				</button>
			)}
			{onResend && (
				<button
					type="button"
					className="ref-action-btn"
					title="重新发送"
					aria-label="重新发送"
					disabled={resendDisabled}
					onClick={onResend}
				>
					<RefreshCw size={12} />
					<span className="ref-action-text">重新发送</span>
				</button>
			)}
			{onEdit && (
				<button
					type="button"
					className="ref-action-btn"
					title="编辑并重发或分叉重跑"
					aria-label="编辑并重发"
					disabled={resendDisabled}
					onClick={onEdit}
				>
					<Pencil size={12} />
					<span className="ref-action-text">编辑</span>
				</button>
			)}
			{onFork && (
				<button
					type="button"
					className="ref-action-btn"
					title="从此节点分叉新会话"
					aria-label="从此节点分叉新会话"
					disabled={resendDisabled}
					onClick={onFork}
				>
					<GitBranch size={12} />
					<span className="ref-action-text">分叉</span>
				</button>
			)}
		</div>
	);
});

const AssistantMessageActions = memo(function AssistantMessageActions({
	text,
	title,
	assistantName,
	modelLabel,
	timestamp,
	durationMs,
	usage,
	bookmarked = false,
	onToggleBookmark,
	onRemember,
	onCreateTask,
	onFork,
	onRetry,
	onQuote,
}: {
	text: string;
	title?: string;
	assistantName?: string;
	modelLabel?: string;
	timestamp?: number;
	durationMs?: number;
	usage?: ConversationMessage["usage"];
	bookmarked?: boolean;
	onToggleBookmark?(): void;
	onRemember?(): void;
	onCreateTask?(): void;
	onFork?(): void;
	onRetry?(): void;
	onQuote?(text: string): void;
}) {
	const [copied, setCopied] = useState(false);
	const [remembered, setRemembered] = useState(false);
	const [exportOpen, setExportOpen] = useState(false);
	const [exportingPng, setExportingPng] = useState(false);

	const handleCopy = () => {
		void navigator.clipboard.writeText(text).then(() => {
			setCopied(true);
			setTimeout(() => setCopied(false), 1500);
		});
	};

	const handleRemember = () => {
		if (!onRemember) return;
		onRemember();
		setRemembered(true);
		setTimeout(() => setRemembered(false), 1800);
	};

	const totalTokens = usage ? (usage.input ?? 0) + (usage.output ?? 0) + (usage.cacheRead ?? 0) : 0;
	const totalCost = usage?.cost?.total ?? 0;
	const telemetryParts: string[] = [];
	if (durationMs && durationMs >= 100) telemetryParts.push(formatDuration(durationMs));
	if (totalTokens > 0) telemetryParts.push(`${fmtTokens(totalTokens)} tok`);
	if (totalCost > 0.0001) telemetryParts.push(fmtCost(totalCost));
	const telemetryTooltip = usage
		? `输入 ${fmtTokens(usage.input ?? 0)} · 输出 ${fmtTokens(usage.output ?? 0)}${
				usage.cacheRead ? ` · 缓存命中 ${fmtTokens(usage.cacheRead)}` : ""
			}${totalCost > 0 ? ` · 费用 ${fmtCost(totalCost)}` : ""}`
		: undefined;

	return (
		<div className="reference-assistant-actions" role="toolbar" aria-label="消息操作">
			<button
				type="button"
				className={`ref-action-btn ${copied ? "copied" : ""}`}
				title={copied ? "已复制" : "复制 Markdown"}
				aria-label={copied ? "已复制" : "复制 Markdown"}
				onClick={handleCopy}
			>
				{copied ? <Check size={12} /> : <Copy size={12} />}
				{copied && <span className="ref-action-text">已复制</span>}
			</button>
			{onQuote && (
				<button
					type="button"
					className="ref-action-btn"
					title="引用回复"
					aria-label="引用回复"
					onClick={() => onQuote(text)}
				>
					<Quote size={12} />
				</button>
			)}
			{onRemember && (
				<button
					type="button"
					className={`ref-action-btn ${remembered ? "saved" : ""}`}
					title={remembered ? "已存入长期记忆" : "存入长期记忆"}
					aria-label={remembered ? "已存入长期记忆" : "存入长期记忆"}
					onClick={handleRemember}
				>
					{remembered ? <Check size={12} /> : <BrainCircuit size={12} />}
					{remembered && <span className="ref-action-text">已记住</span>}
				</button>
			)}
			{onToggleBookmark && (
				<button
					type="button"
					className={`ref-action-btn ${bookmarked ? "bookmarked" : ""}`}
					title={bookmarked ? "取消收藏" : "收藏此幕（可在顶部分镜筛选）"}
					aria-label={bookmarked ? "取消收藏" : "收藏此幕"}
					aria-pressed={bookmarked}
					onClick={onToggleBookmark}
				>
					<Bookmark size={12} />
				</button>
			)}
			{onCreateTask && (
				<button
					type="button"
					className="ref-action-btn"
					title="转为待办 / 定时任务"
					aria-label="转为待办任务"
					onClick={onCreateTask}
				>
					<ListTodo size={12} />
				</button>
			)}
			{onFork && (
				<button
					type="button"
					className="ref-action-btn"
					title="从本条回复后分叉新会话"
					aria-label="从本条回复后分叉新会话"
					onClick={onFork}
				>
					<GitBranch size={12} />
				</button>
			)}
			<Popover open={exportOpen} onOpenChange={setExportOpen}>
				<PopoverTrigger asChild>
					<button
						type="button"
						className="ref-action-btn"
						title="导出本条回复（Markdown / 卡片长图）"
						aria-label="导出本条回复"
					>
						<Download size={12} />
					</button>
				</PopoverTrigger>
				<PopoverContent className="ref-export-popover" side="top" align="start" sideOffset={6}>
					<button
						type="button"
						className="ref-export-item"
						onClick={() => {
							setExportOpen(false);
							exportMessageAsMarkdown(text, { title, assistantName, model: modelLabel, timestamp });
						}}
					>
						<FileText size={13} />
						<span>导出 Markdown (.md)</span>
					</button>
					<button
						type="button"
						className="ref-export-item"
						disabled={exportingPng}
						onClick={() => {
							setExportingPng(true);
							void exportMessageAsCardPng(text, { title, assistantName, model: modelLabel, timestamp })
								.finally(() => {
									setExportingPng(false);
									setExportOpen(false);
								});
						}}
					>
						<ImageIcon size={13} />
						<span>{exportingPng ? "正在生成长图…" : "导出卡片长图 (.png)"}</span>
					</button>
				</PopoverContent>
			</Popover>
			{onRetry && (
				<button
					type="button"
					className="ref-action-btn"
					title="重新生成"
					aria-label="重新生成"
					onClick={onRetry}
				>
					<RefreshCw size={12} />
				</button>
			)}
			{telemetryParts.length > 0 && (
				<span className="ref-turn-telemetry" title={telemetryTooltip}>
					{telemetryParts.join(" · ")}
				</span>
			)}
		</div>
	);
});

function ReferenceContextCard({ title, children }: { title: string; children: ReactNode }) {
	return (
		<section className="reference-context-card">
			<h2>{title}</h2>
			{children}
		</section>
	);
}

function renderFileIcon(basename: string) {
	const ext = basename.includes(".") ? `.${basename.split(".").pop()!.toLowerCase()}` : "";
	if ([".ts", ".tsx", ".js", ".jsx", ".py", ".go", ".c", ".cpp", ".swift", ".java", ".vue"].includes(ext)) {
		return <FileCode size={13} className="ref-file-icon code" />;
	}
	if ([".json", ".yaml", ".yml", ".toml"].includes(ext)) {
		return <FileJson size={13} className="ref-file-icon config" />;
	}
	if ([".md", ".txt", ".rst"].includes(ext)) {
		return <FileText size={13} className="ref-file-icon doc" />;
	}
	return <FileText size={13} className="ref-file-icon generic" />;
}
