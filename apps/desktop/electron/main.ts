import { listenForOAuthCallback } from "./oauth-loopback.js";
import { app, BrowserWindow, clipboard, desktopCapturer, dialog, globalShortcut, ipcMain, Menu, nativeTheme, Notification, powerMonitor, screen, shell, systemPreferences, type IpcMainEvent } from "electron";
import { execFile as execFileCallback, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { connect, type Socket } from "node:net";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { unlink, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { cpus, freemem, loadavg, totalmem } from "node:os";
import { statfs } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import mammoth from "mammoth";
import { createDaemonSupervisor } from "./daemon-supervisor.js";
import { WindowChannelRegistry } from "./ipc-listeners.js";
import {
	KERNEL_PROTOCOL_VERSION,
	getKernelRuntimeInfo,
	installKernelFromZip,
	kernelRuntimeRoot,
	resolveKernelRuntime,
	rollbackHotKernel,
	writeActiveDaemonRecord,
	type KernelUpdateProgress,
	type ResolvedKernel,
} from "./kernel-runtime.js";
import {
	buildInstantProactiveNudge,
	createMacAmbientCapturer,
	createMacSocialNotificationObserver,
	extractClipboardUrl,
	isSensitiveSnapshot,
	ProactivePreferenceLearner,
	ProactiveTriggerDetector,
	startDownloadsProactiveWatcher,
	type DesktopAmbientSnapshot,
	type ProactiveNudgeRecord,
	type ProactivePreferenceState,
	type ProactiveTriggerCandidate,
	type TerminalTaskDoneSignal,
} from "./proactive-observer.js";
import { createMacAppInspector } from "./mac-app-inspector.js";
import { createMacVisionOcr } from "./vision-ocr.js";

const execFileAsync = promisify(execFileCallback);

// Guard against EPIPE when launched with a closed/truncated stdout/stderr pipe.
process.stdout?.on("error", () => {});
process.stderr?.on("error", () => {});

// On macOS, run the floating Desktop Pet in its own isolated UIElement/Accessory Electron process.
// Because macOS WindowServer activates applications per-process (and rejects NSWindowStyleMaskNonactivatingPanel
// on Electron's NSWindow-based panel subclass), isolating the pet into its own process guarantees that
// clicking, double-clicking, dragging, expanding, typing in, or closing the pet can NEVER activate the
// main AetherOS process, raise mainWindowRef, or swoosh Spaces back to the main window.
const PET_COMPANION_ARG = "--aether-pet-companion";
const IS_PET_COMPANION_PROCESS = process.platform === "darwin" && process.argv.includes(PET_COMPANION_ARG);
const USE_ISOLATED_MAC_PET_PROCESS = process.platform === "darwin" && !IS_PET_COMPANION_PROCESS;
const SHARED_USER_DATA_DIR = IS_PET_COMPANION_PROCESS && process.env.AETHER_SHARED_USER_DATA
	? process.env.AETHER_SHARED_USER_DATA
	: app.getPath("userData");

if (IS_PET_COMPANION_PROCESS) {
	app.setPath("userData", join(SHARED_USER_DATA_DIR, "pet-companion-profile"));
	app.dock?.hide();
}

type MainToPetMessage =
	| { type: "daemon_status"; status: "connected" | "reconnecting" | "disconnected" }
	| { type: "main_focus"; focused: boolean }
	| { type: "select_conversation"; instanceId: string }
	| { type: "theme_sync"; mode: "dark" | "light" }
	| { type: "set_pet_expanded"; expanded: boolean; preserveAmbient?: boolean }
	| { type: "toggle_pet_expanded" }
	| { type: "shutdown" };

type PetToMainMessage =
	| { type: "pet_ready"; expanded: boolean }
	| { type: "pet_expanded_changed"; expanded: boolean }
	| { type: "open_main_from_pet"; instanceId?: string }
	| { type: "select_conversation"; instanceId: string }
	| { type: "pet_hidden" };

const DEBUG_DAEMON_EVENTS = process.env.AETHER_DEBUG_EVENTS === "1";
/** Opt-in tracing: a dropped event stream must be diagnosable instead of guessed at. */
function traceDaemonEvent(...parts: unknown[]): void {
	if (!DEBUG_DAEMON_EVENTS) return;
	try {
		appendFileSync("/tmp/aether-events.log", `${new Date().toISOString()} ${parts.map((part) => String(part)).join(" ")}\n`);
	} catch { /* tracing must never break the app */ }
}

const eventChannels = new Set([
	"aether:conversation-event", "aether:refresh-data", "aether:speech-event", "aether:daemon-restart-deferred",
	"aether:daemon-status", "aether:navigate", "aether:select-conversation", "aether:new-conversation",
	"aether:composer-prefill", "aether:send-message", "aether:autopilot-event", "aether:runtime-update-progress",
	"aether:oauth-callback", "aether:island-state", "aether:pet-state", "aether:theme-sync",
]);
const listeners = new WindowChannelRegistry();
const registeredListenerSenders = new Set<number>();
const conversationSockets = new Map<string, Socket>();
/** Last per-session event sequence seen by this process, used to resume after a reconnect. */
const conversationLastSeq = new Map<string, number>();
const subscriptionAcks = new Map<string, Promise<boolean>>();
let globalStreamTimer: NodeJS.Timeout | undefined;
const pendingJevConfirmations = new Map<string, { instanceId: string; event: Record<string, unknown> }>();
let mainWindowRef: BrowserWindow | undefined;
let petWindowRef: BrowserWindow | undefined;
let petCompanionChild: ChildProcess | undefined;
let petExpanded = false;
let petPendingExpandOnReady = false;
let mainWindowFocused = false;
let petReturnTarget: { appName: string; bundleId?: string } | null = null;
let lastActiveSessionId: string | undefined;
// Sessions owned by the pet window: perception threads (throwaway) and its own
// companion chat. They must never claim the user's active conversation, so reading or
// writing them leaves the main window's selection and restore point untouched.
const nonUserSessionIds = new Set<string>();
let lastPetBroadcastKey = "";
let lastSocialPollAt = 0;

function isMainWindowFocused(): boolean {
	if (IS_PET_COMPANION_PROCESS) return mainWindowFocused;
	return Boolean(mainWindowRef && !mainWindowRef.isDestroyed() && mainWindowRef.isFocused());
}

function sendToMainProcess(message: PetToMainMessage): void {
	if (!IS_PET_COMPANION_PROCESS || typeof process.send !== "function" || !process.connected) return;
	try {
		process.send(message);
	} catch { /* parent IPC channel closing */ }
}

function sendToPetCompanion(message: MainToPetMessage): boolean {
	if (!USE_ISOLATED_MAC_PET_PROCESS) return false;
	const child = petCompanionChild;
	if (!child || child.exitCode !== null || child.killed || !child.connected) return false;
	try {
		child.send(message);
		return true;
	} catch {
		return false;
	}
}

type ProactiveNudgePayload = ProactiveNudgeRecord;

function isRealSessionId(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0 && value.trim() !== "*";
}

const CLIPBOARD_IMAGE_FORMAT_RE = /^image\/|^public\.(?:png|tiff|jpeg|heic|webp|bmp)/i;
const CLIPBOARD_RAW_IMAGE_FORMATS = ["public.png", "image/png", "public.jpeg", "image/jpeg", "public.tiff", "image/tiff"] as const;

/**
 * Lightweight zero-decode clipboard image fingerprinting.
 * Avoids decoding full Retina screenshots into ~20MB raw bitmaps on every poll tick.
 */
function readClipboardImageFingerprint(): { hasImage: boolean; imageKey?: string } {
	try {
		const formats = clipboard.availableFormats();
		if (!formats.some((fmt) => CLIPBOARD_IMAGE_FORMAT_RE.test(fmt))) {
			return { hasImage: false };
		}
		for (const fmt of CLIPBOARD_RAW_IMAGE_FORMATS) {
			try {
				const buf = clipboard.readBuffer(fmt);
				if (buf && buf.length > 0) {
					const head = buf.subarray(0, 1024);
					const tail = buf.length > 1024 ? buf.subarray(Math.max(1024, buf.length - 1024)) : Buffer.alloc(0);
					const hash = createHash("sha1")
						.update(`${fmt}:${buf.length}:`)
						.update(head)
						.update(tail)
						.digest("hex")
						.slice(0, 14);
					return { hasImage: true, imageKey: hash };
				}
			} catch {
				// Try next format
			}
		}
		const img = clipboard.readImage();
		if (img.isEmpty()) return { hasImage: false };
		const size = img.getSize();
		const thumb = img.resize({ width: 16, height: 16 }).toBitmap();
		const hash = createHash("sha1").update(`${size.width}x${size.height}:`).update(thumb).digest("hex").slice(0, 14);
		return { hasImage: true, imageKey: hash };
	} catch {
		return { hasImage: false };
	}
}

let macAppInspector: ReturnType<typeof createMacAppInspector> | undefined;

const ambientCapturer = createMacAmbientCapturer({
	getAppName: () => app.getName(),
	readClipboardText: () => clipboard.readText(),
	readClipboardImageKey: () => readClipboardImageFingerprint(),
	inspectForegroundApp: () => macAppInspector?.inspect() ?? Promise.resolve(null),
	onTerminalTaskDone: (task: TerminalTaskDoneSignal, context: DesktopAmbientSnapshot) => {
		if (petExpanded || !petWindowRef || petWindowRef.isDestroyed()) return;
		const candidate = proactiveDetector.observeTerminalTaskDone(task, context);
		if (candidate) {
			void evaluateAndPresentProactive(candidate);
		}
	},
});

const proactiveDetector = new ProactiveTriggerDetector({ browserDwellMs: 8_000, appDwellMs: 10_000, passiveCooldownMs: 45_000 });
let preferenceLearner = new ProactivePreferenceLearner();
let visionOcr: ReturnType<typeof createMacVisionOcr> | undefined;
let visualPerceptionEnabled = true;
let currentProactiveNudge: ProactiveNudgePayload | null = null;
let proactiveTimer: NodeJS.Timeout | undefined;
let proactiveClipTimer: NodeJS.Timeout | undefined;
let proactiveDownloadsStop: (() => void) | undefined;
let proactivePollInFlight = false;
let proactiveObserverActive = false;
let proactiveSystemPaused = false;
let proactiveUnchangedTicks = 0;
let lastAmbientFingerprint = "";
let lastForegroundSyncFingerprint = "";
let lastForegroundSyncAt = 0;
let proactivePowerHooksBound = false;
let proactiveEvalSeq = 0;
let lastObservedClipboardKey = "";
let lastRadarSummary = "";

function readProactivePreferenceStats(): ProactivePreferenceState {
	try {
		const path = join(SHARED_USER_DATA_DIR, "proactive-prefs-stats.json");
		if (!existsSync(path)) return {};
		const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as ProactivePreferenceState) : {};
	} catch {
		return {};
	}
}

function saveProactivePreferenceStats(): void {
	try {
		const path = join(SHARED_USER_DATA_DIR, "proactive-prefs-stats.json");
		writeFileSync(path, `${JSON.stringify(preferenceLearner.exportState(), null, 2)}\n`, "utf8");
	} catch { /* ignore */ }
}

function isScreenPermissionGranted(): boolean {
	if (process.platform !== "darwin") return true;
	try {
		return systemPreferences.getMediaAccessStatus("screen") === "granted";
	} catch {
		return false;
	}
}

function isAccessibilityTrustedSafe(): boolean {
	if (process.platform !== "darwin") return false;
	try {
		return systemPreferences.isTrustedAccessibilityClient(false);
	} catch {
		return false;
	}
}

async function activateExternalMacApp(
	target: { appName?: string; bundleId?: string },
	options: { mode?: "open" | "restore" } = {},
): Promise<boolean> {
	if (process.platform !== "darwin") return false;
	const safeArg = (value?: string): string => {
		const trimmed = (value ?? "").trim();
		if (!trimmed || trimmed.length > 160 || trimmed.startsWith("-") || /[\x00-\x1f\x7f]/.test(trimmed)) return "";
		return trimmed;
	};
	const bundleId = safeArg(target.bundleId);
	const appName = safeArg(target.appName);
	if (!bundleId && !appName) return false;
	if (bundleId === "com.aetheros.desktop" || /^(AetherOS|Electron)$/i.test(appName)) return false;

	// When restoring focus after closing/dismissing the floating pet, prefer System Events frontmost
	// activation so we never send a kAEReopenApplication event that could unminimize windows or jump Spaces.
	if (options.mode === "restore") {
		const esc = (value: string) => value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
		const restoreScript = bundleId
			? `tell application "System Events" to set frontmost of first application process whose bundle identifier is "${esc(bundleId)}" to true`
			: `tell application "System Events" to set frontmost of first application process whose name is "${esc(appName)}" to true`;
		try {
			await execFileAsync("osascript", ["-e", restoreScript], { timeout: 1_200 });
			return true;
		} catch {
			// Fall back to /usr/bin/open below when System Events automation is unavailable
		}
	}

	if (bundleId) {
		try {
			await execFileAsync("/usr/bin/open", ["-b", bundleId], { timeout: 2_500 });
			return true;
		} catch {
			// Fall back to app name below
		}
	}
	if (appName) {
		try {
			await execFileAsync("/usr/bin/open", ["-a", appName], { timeout: 2_500 });
			return true;
		} catch {
			return false;
		}
	}
	return false;
}

/** Capture ONLY the top-right macOS Notification Center banner zone and run local Apple Vision OCR. */
async function captureTopRightNotificationBannerOcr(): Promise<string> {
	if (!visionOcr || !visualPerceptionEnabled || !isScreenPermissionGranted()) return "";
	try {
		const sources = await desktopCapturer.getSources({
			types: ["screen"],
			thumbnailSize: { width: 1440, height: 900 },
		});
		const primaryId = String(screen.getPrimaryDisplay().id);
		const picked = sources.find((s) => s.display_id === primaryId) ?? sources[0];
		const thumb = picked?.thumbnail;
		if (!thumb || thumb.isEmpty()) return "";
		const size = thumb.getSize();
		const cropW = Math.min(460, Math.max(240, Math.round(size.width * 0.34)));
		const cropH = Math.min(240, Math.max(140, Math.round(size.height * 0.28)));
		const cropX = Math.max(0, size.width - cropW);
		const cropY = Math.min(24, Math.max(0, size.height - cropH));
		const bannerCrop = thumb.crop({ x: cropX, y: cropY, width: cropW, height: cropH });
		if (bannerCrop.isEmpty()) return "";
		return await visionOcr.recognizeImageBuffer(bannerCrop.toJPEG(80));
	} catch {
		return "";
	}
}

const socialNotificationObserver = createMacSocialNotificationObserver({
	isAccessibilityTrusted: isAccessibilityTrustedSafe,
	captureBannerOcr: captureTopRightNotificationBannerOcr,
});

const SPA_AUTH_OCR_HOST_RE = /^https?:\/\/(?:localhost|127\.|192\.168\.|10\.|linear\.app|notion\.so|feishu\.cn|[^/]+\.feishu\.cn|larksuite\.com|figma\.com|mail\.google\.com|github\.com)/i;

async function captureOcrForCandidate(candidate: ProactiveTriggerCandidate): Promise<string> {
	if (!visionOcr) return "";
	if (isSensitiveSnapshot(candidate.context)) return "";

	// Clipboard screenshot OCR requires ZERO macOS Screen Recording permission!
	if (candidate.triggerKind === "clipboard_image") {
		try {
			const img = clipboard.readImage();
			if (img.isEmpty()) return "";
			return await visionOcr.recognizeImageBuffer(img.toJPEG(78));
		} catch {
			return "";
		}
	}

	// Passive silent zero-flicker screen OCR only when user allowed visual perception AND macOS Screen Recording is already granted
	if (!visualPerceptionEnabled || !isScreenPermissionGranted()) return "";
	const shouldPeekScreen =
		candidate.triggerKind === "app_context_enter"
		|| candidate.triggerKind === "context_bounce"
		|| candidate.triggerKind === "manual_scan"
		|| candidate.triggerKind === "app_modal_alert"
		|| candidate.triggerKind === "terminal_task_done"
		|| (candidate.triggerKind === "selection_spotlight" && candidate.selectionKind === "error")
		|| (candidate.triggerKind === "browser_dwell"
			&& (!candidate.context.browserUrl || SPA_AUTH_OCR_HOST_RE.test(candidate.context.browserUrl)));
	if (!shouldPeekScreen) return "";

	try {
		const winBounds = candidate.context.appState?.windowBounds;
		const targetDisplay = winBounds
			? screen.getDisplayMatching(winBounds)
			: screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
		const sources = await desktopCapturer.getSources({
			types: ["screen"],
			thumbnailSize: { width: 1600, height: 1000 },
		});
		const displayId = String(targetDisplay.id);
		const picked = sources.find((s) => s.display_id === displayId) ?? sources[0];
		const thumb = picked?.thumbnail;
		if (!thumb || thumb.isEmpty()) return "";

		// Precision single-window crop: isolate ONLY the active foreground window so Stage Manager
		// side thumbnails, desktop icons, and unrelated windows never pollute Vision OCR!
		let targetImage = thumb;
		if (winBounds && targetDisplay.bounds.width > 0 && targetDisplay.bounds.height > 0) {
			const thumbSize = thumb.getSize();
			const scaleX = thumbSize.width / targetDisplay.bounds.width;
			const scaleY = thumbSize.height / targetDisplay.bounds.height;
			const rawX = Math.round((winBounds.x - targetDisplay.bounds.x) * scaleX);
			const rawY = Math.round((winBounds.y - targetDisplay.bounds.y) * scaleY);
			const rawW = Math.round(winBounds.width * scaleX);
			const rawH = Math.round(winBounds.height * scaleY);
			const x = Math.max(0, Math.min(thumbSize.width - 1, rawX));
			const y = Math.max(0, Math.min(thumbSize.height - 1, rawY));
			const width = Math.max(0, Math.min(thumbSize.width - x, rawW - Math.max(0, -rawX)));
			const height = Math.max(0, Math.min(thumbSize.height - y, rawH - Math.max(0, -rawY)));
			if (width >= 120 && height >= 80) {
				const cropped = thumb.crop({ x, y, width, height });
				if (!cropped.isEmpty()) targetImage = cropped;
			} else {
				return "";
			}
		}

		return await visionOcr.recognizeImageBuffer(targetImage.toJPEG(78));
	} catch {
		return "";
	}
}

function formatRadarLabel(snap: DesktopAmbientSnapshot | undefined): string {
	if (!snap || snap.isSelf) return "";
	if (snap.appState?.summary) return snap.appState.summary;
	if (snap.isBrowser) {
		const title = (snap.browserTitle || snap.windowTitle || "").trim();
		const short = title.length > 22 ? `${title.slice(0, 21)}…` : title;
		return short ? `🌐 ${snap.appName} · ${short}` : `🌐 ${snap.appName}`;
	}
	const win = snap.windowTitle.trim();
	const short = win.length > 20 ? `${win.slice(0, 19)}…` : win;
	return short ? `🖥️ ${snap.appName} · ${short}` : `🖥️ ${snap.appName}`;
}

function syncForegroundStateToDaemon(snap: DesktopAmbientSnapshot): void {
	if (daemonStatus !== "connected") return;
	if (!snap || snap.isSelf || !snap.appName) return;
	if (isSensitiveSnapshot(snap)) {
		lastForegroundSyncFingerprint = "";
		void requestDaemon("app", { op: { name: "desktop_update_foreground_context", context: null } }, 3_000).catch(() => undefined);
		return;
	}
	const st = snap.appState;
	const fp = [
		snap.bundleId ?? snap.appName,
		snap.windowTitle.slice(0, 80),
		snap.browserUrl?.slice(0, 120) ?? "",
		st?.activity ?? "",
		st?.inputState ?? "",
		st?.flowProtection ?? "",
		st?.documentPath ?? "",
		st?.selectedText ? `${st.selectedText.length}:${st.selectedText.slice(0, 40)}` : "",
		st?.modalAlertText ? st.modalAlertText.slice(0, 48) : "",
		st?.terminalCommand ?? "",
		st?.terminalCwd ?? "",
	].join("|");
	const now = Date.now();
	if (fp === lastForegroundSyncFingerprint && now - lastForegroundSyncAt < 25_000) return;
	if (now - lastForegroundSyncAt < 1_800 && fp !== lastForegroundSyncFingerprint) {
		// Allow immediate sync on high-signal changes (selection, modal, terminal, app/document switch), throttle minor typing ticks
		const prevApp = lastForegroundSyncFingerprint.split("|")[0];
		const curApp = fp.split("|")[0];
		if (prevApp === curApp && !st?.selectedText && !st?.modalAlertText && !st?.terminalCommand) return;
	}
	lastForegroundSyncFingerprint = fp;
	lastForegroundSyncAt = now;
	void requestDaemon("app", {
		op: { name: "desktop_update_foreground_context", context: {
			appName: snap.appName, bundleId: snap.bundleId, windowTitle: snap.windowTitle,
			browserUrl: snap.browserUrl, browserTitle: snap.browserTitle, capturedAt: snap.capturedAt,
			isSelf: snap.isSelf, appState: st,
		} },
	}, 3_000).catch(() => { lastForegroundSyncFingerprint = ""; });
}

function broadcastProactiveMeta(extra: Record<string, unknown> = {}): void {
	broadcast("aether:pet-state", {
		proactiveEnabled: proactiveDetector.isEnabled(),
		proactiveSnoozeUntil: proactiveDetector.getSnoozeUntil(),
		visualPerceptionEnabled,
		screenPermissionGranted: isScreenPermissionGranted(),
		ambientRadar: lastRadarSummary,
		...extra,
	});
}

function presentProactiveNudgeNow(nudge: ProactiveNudgePayload, context: DesktopAmbientSnapshot): void {
	currentProactiveNudge = nudge;
	if (!petExpanded) {
		syncPetWindowGeometry();
	}
	broadcastProactiveMeta({
		ambientPose: nudge.pose,
		label: nudge.headline,
		murmur: nudge.whisper,
		proactiveNudge: nudge,
		ambientContext: context,
	});
}

async function evaluateAndPresentProactive(
	candidate: ProactiveTriggerCandidate,
	options: { manual?: boolean } = {},
): Promise<{ shouldNudge: boolean; nudge?: ProactiveNudgePayload; reason?: string }> {
	const manual = options.manual === true;
	const flow = candidate.context.appState?.flowProtection;
	if (!manual && flow && flow !== "normal") return { shouldNudge: false, reason: "flow_protected" };
	if (!manual) {
		if (!petWindowRef || petWindowRef.isDestroyed()) return { shouldNudge: false, reason: "no_pet_window" };
		if (petExpanded) return { shouldNudge: false, reason: "already_expanded" };
		// Respect adaptive preference damping for repeatedly dismissed passive apps/sites
		if (candidate.priority === "passive" && preferenceLearner.shouldSuppressPassive(candidate.triggerKind, candidate.context)) {
			return { shouldNudge: false, reason: "learned_suppression" };
		}
	}

	const evalSeq = ++proactiveEvalSeq;

	// Enrich copied URL triggers with the user's learned open-in-browser vs analyze-with-agent habit
	const enrichedCandidate: ProactiveTriggerCandidate =
		candidate.triggerKind === "clipboard_url" && !candidate.urlIntentBias
			? {
					...candidate,
					urlIntentBias: preferenceLearner.getPreferredUrlIntent(extractClipboardUrl(candidate.context.clipboardText)),
				}
			: candidate;

	// Phase 1 (0ms latency): Immediately pop a sharp local instant nudge so Sakurana reacts sub-second!
	const instantNudge = !manual && enrichedCandidate.triggerKind !== "selection_spotlight"
		? buildInstantProactiveNudge(enrichedCandidate) : null;
	if (instantNudge) {
		proactiveDetector.markNudgeDelivered(enrichedCandidate);
		presentProactiveNudgeNow(instantNudge, enrichedCandidate.context);
	}

	// Phase 2 (non-blocking background): Run fast local Apple Vision OCR + Pi SDK deep pre-solving!
	if (daemonStatus !== "connected") {
		if (instantNudge && currentProactiveNudge?.id === instantNudge.id) {
			const settled: ProactiveNudgePayload = { ...instantNudge, refining: false };
			currentProactiveNudge = settled;
			broadcastProactiveMeta({ proactiveNudge: settled });
			return { shouldNudge: true, nudge: settled };
		}
		return { shouldNudge: false, reason: "daemon_offline" };
	}

	try {
		const screenOcrText = await captureOcrForCandidate(enrichedCandidate);
		if (evalSeq !== proactiveEvalSeq) {
			return { shouldNudge: false, reason: "superseded" };
		}
		const enrichedContext: DesktopAmbientSnapshot = screenOcrText
			? { ...enrichedCandidate.context, screenOcrText }
			: enrichedCandidate.context;

		const res = await requestDaemon(
			"app",
			{
				op: {
					name: "proactive_evaluate",
					triggerKind: enrichedCandidate.triggerKind,
					manual,
					dwellSec: enrichedCandidate.dwellSec,
					bounceCount: enrichedCandidate.bounceCount,
					recentTrail: enrichedCandidate.recentTrail,
					episodicStory: proactiveDetector.getEpisodicStory(),
					userPreferenceHint: preferenceLearner.summarizeForPrompt(),
					urlIntentBias: enrichedCandidate.urlIntentBias,
					selectionText: enrichedCandidate.selectionText,
					selectionKind: enrichedCandidate.selectionKind,
					modalAlertText: enrichedCandidate.modalAlertText,
					terminalTask: enrichedCandidate.terminalTask,
					downloadFile: enrichedCandidate.downloadFile,
					systemAlert: enrichedCandidate.systemAlert,
					socialNotification: enrichedCandidate.socialNotification,
					context: enrichedContext,
				},
			},
			9_500,
		) as { shouldNudge?: boolean; nudge?: ProactiveNudgePayload; reason?: string } | undefined;

		if (evalSeq !== proactiveEvalSeq) {
			return { shouldNudge: false, reason: "superseded" };
		}

		if (!manual) {
			const live = ambientCapturer.getLastExternal();
			if (live?.appState?.flowProtection && live.appState.flowProtection !== "normal") {
				if (instantNudge && currentProactiveNudge?.id === instantNudge.id) clearActiveProactiveNudge({ id: instantNudge.id, autoExpired: true, silent: true });
				return { shouldNudge: false, reason: "flow_protected" };
			}
			if (enrichedCandidate.selectionText && live?.appState?.selectedText !== enrichedCandidate.selectionText) return { shouldNudge: false, reason: "selection_changed" };
		}

		if (instantNudge) {
			if (petExpanded || !currentProactiveNudge || currentProactiveNudge.id !== instantNudge.id) {
				return { shouldNudge: false, reason: "state_changed" };
			}
			if (res?.shouldNudge && res.nudge) {
				const upgraded: ProactiveNudgePayload = {
					...res.nudge,
					id: instantNudge.id,
					createdAt: instantNudge.createdAt,
					expiresAt: Math.max(instantNudge.expiresAt, Date.now() + 22_000),
					refining: false,
					ambientContext: enrichedContext,
				};
				presentProactiveNudgeNow(upgraded, enrichedContext);
				return { shouldNudge: true, nudge: upgraded };
			}
			if (res && res.shouldNudge === false && !(enrichedCandidate.triggerKind === "social_notification" && res.reason === "busy") && (enrichedCandidate.priority === "passive" || enrichedCandidate.triggerKind === "social_notification")) {
				clearActiveProactiveNudge({ id: instantNudge.id, autoExpired: true });
				return { shouldNudge: false, reason: res.reason ?? "ai_declined_passive" };
			}
			const settled: ProactiveNudgePayload = { ...instantNudge, refining: false };
			currentProactiveNudge = settled;
			broadcastProactiveMeta({ proactiveNudge: settled });
			return { shouldNudge: true, nudge: settled };
		}

		if (!res?.shouldNudge || !res.nudge) {
			return { shouldNudge: false, reason: res?.reason ?? "declined" };
		}
		const enriched: ProactiveNudgePayload = {
			...res.nudge,
			refining: false,
			ambientContext: enrichedContext,
		};
		if (!manual) {
			const live = ambientCapturer.getLastExternal();
			if (live?.appState?.flowProtection && live.appState.flowProtection !== "normal") return { shouldNudge: false, reason: "flow_protected" };
			if (live?.bundleId && enrichedContext.bundleId && live.bundleId !== enrichedContext.bundleId) return { shouldNudge: false, reason: "foreground_changed" };
			proactiveDetector.markNudgeDelivered(enrichedCandidate);
		}
		presentProactiveNudgeNow(enriched, enrichedContext);
		return { shouldNudge: true, nudge: enriched };
	} catch (error) {
		console.error(`[proactive] evaluate failed: ${error instanceof Error ? error.message : String(error)}`);
		if (instantNudge && currentProactiveNudge?.id === instantNudge.id) {
			const settled: ProactiveNudgePayload = { ...instantNudge, refining: false };
			currentProactiveNudge = settled;
			broadcastProactiveMeta({ proactiveNudge: settled });
			return { shouldNudge: true, nudge: settled };
		}
		return { shouldNudge: false, reason: "ipc_error" };
	}
}

function clearActiveProactiveNudge(
	opts: { id?: string; accepted?: boolean; autoExpired?: boolean; silent?: boolean; skipFocusRestore?: boolean } = {},
): boolean {
	if (opts.id && currentProactiveNudge && currentProactiveNudge.id !== opts.id) {
		return false;
	}
	const prevNudge = currentProactiveNudge;
	const hadNudge = prevNudge !== null;
	currentProactiveNudge = null;
	if (prevNudge && !opts.silent) {
		if (opts.accepted) {
			preferenceLearner.record(prevNudge.triggerKind, "accepted", prevNudge.ambientContext);
			saveProactivePreferenceStats();
		} else if (!opts.autoExpired || ["browser_dwell", "app_context_enter", "context_bounce"].includes(prevNudge.triggerKind)) {
			proactiveDetector.markUserDismissed();
			preferenceLearner.record(prevNudge.triggerKind, "dismissed", prevNudge.ambientContext);
			saveProactivePreferenceStats();
		}
	}
	if (!petExpanded) {
		syncPetWindowGeometry();
		// When the user explicitly clicks X / snooze on a floating nudge while working in another app,
		// hand focus smoothly back to their external app without ever touching mainWindowRef.
		if (process.platform === "darwin" && !opts.autoExpired && !opts.skipFocusRestore && !isMainWindowFocused()) {
			const ext = prevNudge?.ambientContext && !prevNudge.ambientContext.isSelf
				? prevNudge.ambientContext
				: ambientCapturer.getLastExternal();
			if (ext && !ext.isSelf) {
				void activateExternalMacApp({ appName: ext.appName, bundleId: ext.bundleId }, { mode: "restore" });
			}
		}
	}
	broadcastProactiveMeta({ proactiveNudge: null });
	return hadNudge;
}

function readQuickClipboardKey(): string {
	const quickClip = (() => {
		try { return clipboard.readText().trim().slice(0, 120); } catch { return ""; }
	})();
	const quickImg = readClipboardImageFingerprint();
	return `${quickClip.length}:${quickClip.slice(0, 48)}:${quickImg.imageKey ?? ""}`;
}

function getSystemIdleSecondsSafe(): number {
	try {
		return powerMonitor.getSystemIdleTime();
	} catch {
		return 0;
	}
}

function nextProactiveDelayMs(): number {
	if (proactiveSystemPaused) return 15_000;
	const idleSec = getSystemIdleSecondsSafe();
	if (idleSec >= 30) return 15_000;
	if (isMainWindowFocused()) {
		return 4_500;
	}
	if (proactiveUnchangedTicks >= 5) return 6_500;
	if (proactiveUnchangedTicks >= 2) return 3_500;
	return 1_800;
}

function scheduleNextProactiveTick(delayMs?: number): void {
	if (!proactiveObserverActive) return;
	if (proactiveTimer) clearTimeout(proactiveTimer);
	proactiveTimer = setTimeout(() => {
		proactiveTimer = undefined;
		void runProactiveObserverTick().finally(() => {
			scheduleNextProactiveTick();
		});
	}, delayMs ?? nextProactiveDelayMs());
	proactiveTimer.unref();
}

async function runProactiveObserverTick(opts: { fastClipboard?: boolean } = {}): Promise<void> {
	if (proactivePollInFlight) return;
	if (!petWindowRef || petWindowRef.isDestroyed()) return;
	if (proactiveSystemPaused && !opts.fastClipboard) return;
	// Skip expensive osascript subprocesses while the user is away from keyboard/mouse
	if (!opts.fastClipboard && getSystemIdleSecondsSafe() >= 30) return;
	// While the user is actively focused inside AetherOS itself, skip osascript polling completely
	if (!opts.fastClipboard && isMainWindowFocused()) {
		proactiveUnchangedTicks = Math.min(proactiveUnchangedTicks + 1, 10);
		return;
	}
	proactivePollInFlight = true;
	try {
		const snap = await ambientCapturer.capture();
		const st = snap.appState;
		const fp = [
			snap.appName,
			snap.windowTitle,
			snap.browserUrl ?? "",
			snap.clipboardText?.slice(0, 48) ?? "",
			snap.clipboardImageKey ?? "",
			st?.documentPath ?? "",
			st?.selectedText ? `${st.selectedText.length}:${st.selectedText.slice(0, 32)}` : "",
			st?.modalAlertText?.slice(0, 32) ?? "",
			st?.terminalCommand ?? "",
			st?.flowProtection ?? "",
		].join("|");
		if (fp === lastAmbientFingerprint) {
			proactiveUnchangedTicks = st?.selectedText ? Math.min(proactiveUnchangedTicks + 1, 2) : Math.min(proactiveUnchangedTicks + 1, 10);
		} else {
			lastAmbientFingerprint = fp;
			proactiveUnchangedTicks = 0;
		}
		syncForegroundStateToDaemon(snap);

		const nextRadar = formatRadarLabel(ambientCapturer.getLastExternal() ?? snap);
		const radarChanged = nextRadar !== lastRadarSummary;
		if (radarChanged) {
			lastRadarSummary = nextRadar;
			const quietShield = st?.flowProtection && st.flowProtection !== "normal";
			// Immediate subtle life reaction on normal foreground switches (silent when Flow Shield is active!)
			if (!petExpanded && !currentProactiveNudge && !snap.isSelf && !quietShield && nextRadar && proactiveDetector.isEnabled() && Date.now() >= proactiveDetector.getSnoozeUntil()) {
				broadcastProactiveMeta({
					ambientPose: snap.isBrowser || st?.category === "docs" ? "reading" : st?.modalAlertText ? "surprised" : "thinking",
					murmur: `留意到 ${nextRadar}`,
					ambientContext: snap,
				});
			} else {
				broadcastProactiveMeta({ ...(!snap.isSelf ? { ambientContext: snap } : {}) });
			}
		}

		// Observe state transitions even while expanded, but only fire unsolicited nudges when collapsed
		const candidate = proactiveDetector.observe(snap);
		if (candidate && !petExpanded) {
			// High-priority explicit user actions (clipboard/download) preempt any active passive nudge immediately!
			if (!currentProactiveNudge || candidate.priority !== "passive" || opts.fastClipboard) {
				void evaluateAndPresentProactive(candidate);
			}
		} else if (
			!candidate
			&& !petExpanded
			&& !opts.fastClipboard
			&& proactiveDetector.isEnabled()
			&& Date.now() >= proactiveDetector.getSnoozeUntil()
			&& Date.now() - lastSocialPollAt >= 3_500
		) {
			lastSocialPollAt = Date.now();
			const socialSignal = await socialNotificationObserver.poll();
			if (socialSignal) {
				const socialCandidate = proactiveDetector.observeSocialNotification(socialSignal, snap);
				if (socialCandidate && (!currentProactiveNudge || socialCandidate.priority === "high")) {
					void evaluateAndPresentProactive(socialCandidate);
				}
			}
		}
	} catch {
		// Keep background observer resilient
	} finally {
		proactivePollInFlight = false;
	}
}

function bindProactivePowerHooks(): void {
	if (proactivePowerHooksBound) return;
	proactivePowerHooksBound = true;
	const pause = () => {
		proactiveSystemPaused = true;
	};
	const resume = () => {
		proactiveSystemPaused = false;
		proactiveUnchangedTicks = 0;
		if (proactiveObserverActive) scheduleNextProactiveTick(1_500);
	};
	try {
		powerMonitor.on("suspend", pause);
		powerMonitor.on("lock-screen", pause);
		powerMonitor.on("resume", resume);
		powerMonitor.on("unlock-screen", resume);
	} catch {
		// Best-effort powerMonitor hooks
	}
}

function startProactiveObserver(): void {
	bindProactivePowerHooks();
	proactiveObserverActive = true;
	if (!proactiveClipTimer) {
		lastObservedClipboardKey = readQuickClipboardKey();
		// Low-overhead 1.2s zero-decode clipboard watch (pauses when locked or idle >= 60s)
		proactiveClipTimer = setInterval(() => {
			if (proactiveSystemPaused || petExpanded || !petWindowRef || petWindowRef.isDestroyed()) return;
			if (getSystemIdleSecondsSafe() >= 60) return;
			const nextKey = readQuickClipboardKey();
			if (nextKey !== lastObservedClipboardKey) {
				lastObservedClipboardKey = nextKey;
				proactiveUnchangedTicks = 0;
				void runProactiveObserverTick({ fastClipboard: true });
			}
		}, 1_200);
		proactiveClipTimer.unref();
	}
	if (!proactiveTimer) {
		// Adaptive ambient observer: 2.5s active -> 5s/8s steady -> 15s idle, 0 osascript while focused in AetherOS
		void ambientCapturer.capture().then((snap) => {
			proactiveDetector.seedBaseline(snap);
			lastRadarSummary = formatRadarLabel(snap);
			lastObservedClipboardKey = readQuickClipboardKey();
		}).catch(() => {});
		// Seed initial social app unread badge counts silently so pre-existing unread counts never spam on launch
		void socialNotificationObserver.poll().catch(() => {});
		scheduleNextProactiveTick(2_500);
	}
	if (!proactiveDownloadsStop) {
		proactiveDownloadsStop = startDownloadsProactiveWatcher((file) => {
			if (petExpanded || !petWindowRef || petWindowRef.isDestroyed()) return;
			const context = ambientCapturer.getLastForCompanion() ?? {
				capturedAt: Date.now(),
				appName: app.getName(),
				windowTitle: "",
				isBrowser: false,
				isSelf: true,
				clipboardHasImage: false,
			};
			const candidate = proactiveDetector.observeDownload(file, context);
			if (candidate) {
				void evaluateAndPresentProactive(candidate);
			}
		});
	}
}

function stopProactiveObserver(): void {
	proactiveObserverActive = false;
	lastForegroundSyncFingerprint = "";
	if (daemonStatus === "connected") {
		void requestDaemon("app", { op: { name: "desktop_update_foreground_context", context: null } }, 1_000).catch(() => undefined);
	}
	if (proactiveClipTimer) {
		clearInterval(proactiveClipTimer);
		proactiveClipTimer = undefined;
	}
	if (proactiveTimer) {
		clearTimeout(proactiveTimer);
		proactiveTimer = undefined;
	}
	if (proactiveDownloadsStop) {
		proactiveDownloadsStop();
		proactiveDownloadsStop = undefined;
	}
}

async function captureAmbientScreen(): Promise<{ mimeType: string; data: string; previewUrl: string } | { error: string; permissionDenied?: boolean }> {
	const hadPet = Boolean(petWindowRef && !petWindowRef.isDestroyed());
	try {
		if (hadPet) {
			petWindowRef!.setOpacity(0);
			await new Promise((r) => setTimeout(r, 60));
		}
		const sources = await desktopCapturer.getSources({
			types: ["screen"],
			thumbnailSize: { width: 1440, height: 900 },
		});
		const activeBounds = ambientCapturer.getLastExternal()?.appState?.windowBounds;
		const activeDisplay = activeBounds
			? screen.getDisplayMatching(activeBounds)
			: screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
		const picked = sources.find((source) => source.display_id === String(activeDisplay.id)) ?? sources[0];
		const image = picked?.thumbnail;
		if (!image || image.isEmpty()) {
			return {
				error: "未能截取屏幕画面，请在「系统设置 → 隐私与安全性 → 屏幕与系统音频录制」中允许 AetherOS。",
				permissionDenied: true,
			};
		}
		const jpeg = image.toJPEG(78);
		const data = jpeg.toString("base64");
		return {
			mimeType: "image/jpeg",
			data,
			previewUrl: `data:image/jpeg;base64,${data}`,
		};
	} catch (caught) {
		const msg = caught instanceof Error ? caught.message : String(caught);
		return {
			error: /permission|denied|not authorized/i.test(msg)
				? "请在「系统设置 → 隐私与安全性 → 屏幕与系统音频录制」中允许 AetherOS 截屏。"
				: `截屏失败：${msg}`,
			permissionDenied: /permission|denied|not authorized/i.test(msg),
		};
	} finally {
		if (hadPet && petWindowRef && !petWindowRef.isDestroyed()) {
			petWindowRef.setOpacity(1);
		}
	}
}
let daemon: ChildProcess | undefined;
/** Children this process terminated on purpose; their exit is not a crash. */
const retiringChildren = new WeakSet<ChildProcess>();
let daemonStatus: "connected" | "reconnecting" | "disconnected" = "disconnected";
let daemonReady: Promise<void> = Promise.resolve();
let daemonSupervisor: ReturnType<typeof createDaemonSupervisor>;
let activeKernel: ResolvedKernel | undefined;
const failedHotReleaseIds = new Set<string>();
const activeConversationSubscriptions = new Set<string>();

function daemonDataDir(): string {
	return process.env.AETHER_DIR ?? join(app.getPath("home"), ".aether");
}

function builtInKernelDir(): string {
	return join(process.resourcesPath, "node-daemon");
}

function workspaceKernelDir(): string {
	return resolve(__dirname, "../../node-daemon");
}

function broadcast(channel: string, payload: unknown): void {
	if (!eventChannels.has(channel)) return;
	let delivered = 0;
	for (const window of BrowserWindow.getAllWindows()) {
		if (listeners.has(window.webContents.id, channel)) {
			window.webContents.send("aether:event", { channel, payload });
			delivered += 1;
		}
	}
	if (channel === "aether:conversation-event") {
		traceDaemonEvent("broadcast", "windows", BrowserWindow.getAllWindows().length, "delivered", delivered, "listeners", listeners.summary());
	}
}

function setDaemonStatus(next: "connected" | "reconnecting" | "disconnected"): void {
	daemonStatus = next;
	broadcast("aether:daemon-status", daemonStatus);
	sendToPetCompanion({ type: "daemon_status", status: daemonStatus });
	if (next === "connected") {
		ensureGlobalEventStream();
		for (const sessionId of activeConversationSubscriptions) {
			if (!conversationSockets.has(sessionId)) subscribeConversation(sessionId);
		}
		if (isRealSessionId(lastActiveSessionId) && !conversationSockets.has(lastActiveSessionId)) {
			subscribeConversation(lastActiveSessionId);
		}
		if (!globalStreamTimer) {
			globalStreamTimer = setInterval(ensureGlobalEventStream, 20_000);
			globalStreamTimer.unref();
		}
	}
}

/**
 * The "*" subscription carries every global daemon event: Jev approvals, notifications,
 * autopilot updates and the home digest. It is opened once per daemon, so a single failed
 * connect (socket not ready yet, daemon restart) used to disable that stream for the rest of
 * the session while per-conversation streams kept working. Re-open it whenever it is missing.
 */
function ensureGlobalEventStream(): void {
	if (daemonStatus !== "connected") return;
	const existing = conversationSockets.get("*");
	if (existing && !existing.destroyed && existing.readyState === "open") return;
	if (existing) {
		conversationSockets.delete("*");
		existing.destroy();
	}
	subscribeConversation("*");
}

function daemonSocketPath(): string {
	return process.env.AETHER_SOCKET_PATH ?? join(SHARED_USER_DATA_DIR, "aether-node.sock");
}

async function connectPetToExistingDaemon(): Promise<void> {
	for (let attempt = 0; attempt < 200; attempt++) {
		try {
			await requestDaemon("health", {}, 2_000);
			setDaemonStatus("connected");
			subscribeConversation("*");
			return;
		} catch {
			await new Promise((resolvePromise) => setTimeout(resolvePromise, 150));
		}
	}
}

async function requestDaemon(type: string, fields: Record<string, unknown> = {}, timeoutMs = 30_000): Promise<unknown> {
	return await new Promise((resolvePromise, reject) => {
		const id = randomUUID();
		const socket: Socket = connect(daemonSocketPath());
		let buffer = "";
		const timer = setTimeout(() => { socket.destroy(); reject(new Error("daemon request timed out")); }, timeoutMs);
		socket.setEncoding("utf8");
		socket.on("connect", () => socket.write(`${JSON.stringify({ type, id, ...fields })}\n`));
		socket.on("data", (chunk: string) => {
			buffer += chunk;
			for (;;) {
				const newline = buffer.indexOf("\n");
				if (newline < 0) break;
				const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
				try {
					const message = JSON.parse(line) as { type?: string; id?: string; ok?: boolean; data?: unknown; error?: string; sessionId?: string; seq?: number; event?: unknown };
					if (message.type === "event") {
						if (typeof message.seq === "number" && message.sessionId) conversationLastSeq.set(message.sessionId, message.seq);
						broadcast("aether:conversation-event", { instanceId: message.sessionId, event: message.event });
						continue;
					}
					if (message.id !== id) continue;
					clearTimeout(timer); socket.end();
					if (!message.ok) reject(new Error(message.error ?? "daemon request failed")); else resolvePromise(message.data);
				} catch (error) { clearTimeout(timer); socket.destroy(); reject(error); }
			}
		});
		socket.on("error", (error) => { clearTimeout(timer); reject(error); });
	});
}

function subscribeConversation(sessionId: string): Promise<boolean> {
	if (sessionId !== "*" && isRealSessionId(sessionId)) {
		activeConversationSubscriptions.delete(sessionId);
		activeConversationSubscriptions.add(sessionId);
		while (activeConversationSubscriptions.size > 16) {
			const oldest = activeConversationSubscriptions.values().next().value;
			if (!oldest) break;
			activeConversationSubscriptions.delete(oldest);
		}
	}
	if (IS_PET_COMPANION_PROCESS && sessionId !== "*") {
		for (const [id, socket] of conversationSockets) {
			if (id === "*" || id === sessionId) continue;
			conversationSockets.delete(id);
			subscriptionAcks.delete(id);
			socket.destroy();
		}
	}
	const existing = conversationSockets.get(sessionId);
	if (existing && !existing.destroyed) {
		return subscriptionAcks.get(sessionId) ?? Promise.resolve(existing.readyState === "open");
	}
	if (existing) conversationSockets.delete(sessionId);
	const socket = connect(daemonSocketPath());
	conversationSockets.set(sessionId, socket);
	const subscribeId = randomUUID();
	let buffer = "";
	socket.setEncoding("utf8");
	let settleAck: (ok: boolean) => void = () => undefined;
	const ackPromise = new Promise<boolean>((resolve) => {
		let settled = false;
		const finish = (ok: boolean) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (subscriptionAcks.get(sessionId) === ackPromise) subscriptionAcks.delete(sessionId);
			resolve(ok);
		};
		const timer = setTimeout(() => finish(false), 1_500);
		timer.unref?.();
		settleAck = finish;
	});
	subscriptionAcks.set(sessionId, ackPromise);
	socket.on("connect", () => {
		// "*" is a multiplexed stream: its frames carry per-session seqs, so it has no cursor of its own.
		const sinceSeq = sessionId === "*" ? undefined : conversationLastSeq.get(sessionId);
		socket.write(`${JSON.stringify({ type: "subscribe", id: subscribeId, sessionId, ...(sinceSeq !== undefined ? { sinceSeq } : {}) })}\n`);
	});
	socket.on("data", (chunk: string) => {
		buffer += chunk;
		for (;;) {
			const newline = buffer.indexOf("\n");
			if (newline < 0) break;
			const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
			try {
				const message = JSON.parse(line) as { type?: string; id?: string; ok?: boolean; sessionId?: string; seq?: number; event?: unknown };
				if (message.type === "response" && message.id === subscribeId) {
					settleAck(message.ok !== false);
					continue;
				}
				if (message.type === "event") {
					traceDaemonEvent("frame", message.sessionId, (message.event as { type?: string } | undefined)?.type);
					if (typeof message.seq === "number" && message.sessionId) conversationLastSeq.set(message.sessionId, message.seq);
					if (isRealSessionId(message.sessionId)) lastActiveSessionId = message.sessionId;
					const conversationEvent = message.event && typeof message.event === "object"
						? message.event as Record<string, unknown>
						: undefined;
					if (conversationEvent?.type === "jev_confirmation_requested" && typeof conversationEvent.requestId === "string") {
						pendingJevConfirmations.set(conversationEvent.requestId, { instanceId: message.sessionId ?? "", event: conversationEvent });
					} else if (conversationEvent?.type === "jev_confirmation_resolved" && typeof conversationEvent.requestId === "string") {
						pendingJevConfirmations.delete(conversationEvent.requestId);
					}
					broadcast("aether:conversation-event", { instanceId: message.sessionId, event: message.event });
					forwardPetStateFromEvent(message.event, message.sessionId);
					const event = message.event as Record<string, unknown> | undefined;
					if (sessionId === "*" && event?.type === "autopilot_task_updated" && event.task) {
						broadcast("aether:autopilot-event", { task: event.task });
					}
					if (sessionId === "*" && event?.topic === "world.observation.changed" && !petExpanded && petWindowRef && !petWindowRef.isDestroyed()) {
						const payload = event.payload && typeof event.payload === "object" ? (event.payload as Record<string, unknown>) : undefined;
						const attrs = payload?.attributes && typeof payload.attributes === "object" ? (payload.attributes as Record<string, unknown>) : undefined;
						const source = typeof payload?.source === "string" ? payload.source : "";
						if (source === "system-memory-sensor" && typeof attrs?.freePercent === "number" && attrs.freePercent < 15) {
							const top = Array.isArray(attrs.topProcesses) ? (attrs.topProcesses as Array<{ name?: string; rssMb?: number }>).slice(0, 2) : [];
							const topStr = top.map((p) => `${p.name ?? ""} ${p.rssMb ? `${Math.round(p.rssMb)}MB` : ""}`.trim()).filter(Boolean).join("、");
							const ctx = ambientCapturer.getLastForCompanion() ?? { capturedAt: Date.now(), appName: app.getName(), windowTitle: "", isBrowser: false, isSelf: true, clipboardHasImage: false };
							const cand = proactiveDetector.observeSystemAlert({
								kind: "memory",
								summary: `Mac 可用内存只剩 ${Math.round(attrs.freePercent)}%${topStr ? `（${topStr} 占用最高）` : ""}，要我做个安全释放诊断吗？`,
								detail: `当前 macOS 可用内存仅剩 ${Math.round(attrs.freePercent)}%${topStr ? `（占用最高：${topStr}）` : ""}。请帮我检查当前内存占用并给出安全可释放的建议。`,
							}, ctx);
							if (cand) void evaluateAndPresentProactive(cand);
						} else if (source === "system-battery-sensor" && attrs?.hasBattery === true && attrs?.charging === false && typeof attrs?.percent === "number" && attrs.percent <= 15) {
							const ctx = ambientCapturer.getLastForCompanion() ?? { capturedAt: Date.now(), appName: app.getName(), windowTitle: "", isBrowser: false, isSelf: true, clipboardHasImage: false };
							const cand = proactiveDetector.observeSystemAlert({
								kind: "battery",
								summary: `Mac 电量只剩 ${Math.round(attrs.percent)}% 且未插电，要我顺手检查高耗电进程吗？`,
								detail: `当前 Mac 电量仅剩 ${Math.round(attrs.percent)}% 且未接电源，请帮我快速检查当前耗电/CPU 最高的进程，给出省电建议。`,
							}, ctx);
							if (cand) void evaluateAndPresentProactive(cand);
						}
					}
					if (!IS_PET_COMPANION_PROCESS && sessionId === "*" && (event?.type === "desktop_notification" || event?.type === "jev_confirmation_requested")) {
						void showDesktopNotification(String(event.title ?? "AetherOS 等待审批"), String(event.message ?? event.prompt ?? "请打开应用处理"), () => {
							const window = mainWindowRef && !mainWindowRef.isDestroyed() ? mainWindowRef : BrowserWindow.getAllWindows()[0];
							if (window) { window.restore(); window.show(); window.focus(); }
							else createWindow();
							broadcast("aether:navigate", { view: event.taskId ? "tasks" : "chat" });
							if (!event.taskId) broadcast("aether:select-conversation", message.sessionId);
						}).catch((error) => console.error("Desktop notification failed", error));
					}
				}
			} catch { /* ignore malformed daemon event frames */ }
		}
	});
	// A dropped event socket used to fail silently: approvals and stream updates then
	// only arrived through polling, or not at all. Re-subscribe with a short backoff
	// while the daemon is believed healthy.
	let retries = 0;
	const cleanup = () => {
		settleAck(false);
		if (conversationSockets.get(sessionId) !== socket) return;
		conversationSockets.delete(sessionId);
		// The renderer keeps polling at the slow cadence while it believes the stream is live.
		broadcast("aether:conversation-event", { instanceId: sessionId, event: { type: "stream_closed" } });
		if (daemonStatus !== "connected" || retries >= 20) return;
		retries += 1;
		const timer = setTimeout(() => {
			if (daemonStatus === "connected" && !conversationSockets.has(sessionId)) subscribeConversation(sessionId);
		}, 500 * retries);
		timer.unref?.();
	};
	socket.on("error", cleanup);
	socket.on("close", cleanup);
	return ackPromise;
}

async function showDesktopNotification(title: string, body: string, onClick?: () => void): Promise<boolean> {
	if (!Notification.isSupported()) return false;
	const settings = await requestDaemon("app", { op: { name: "get_app_settings" } }) as Record<string, unknown>;
	if (settings.desktopNotifications === false) return false;
	const notification = new Notification({ title, body });
	if (onClick) notification.on("click", onClick);
	notification.show();
	return true;
}

async function startDaemon(allowHotRollback = true): Promise<void> {
	const dataDir = daemonDataDir();
	const packaged = app.isPackaged;
	const kernel = resolveKernelRuntime({
		dataDir,
		isPackaged: packaged,
		builtInDir: builtInKernelDir(),
		workspaceDir: workspaceKernelDir(),
		envOverrideDir: process.env.AETHER_DAEMON_RUNTIME_DIR || process.env.AETHER_KERNEL_DIR,
		forceHotRuntime: process.env.AETHER_USE_HOT_RUNTIME === "1",
		failedReleaseIds: failedHotReleaseIds,
	});
	const daemonEntry = kernel.entryPath;
	if (!existsSync(daemonEntry)) throw new Error(`Node daemon entry not found: ${daemonEntry}`);
	const runtime = packaged ? process.execPath : (process.env.NODE_BINARY ?? "node");
	const executable = runtime;
	// A forced Electron quit can leave a Unix socket inode after its daemon exits.
	// Reuse a live endpoint; remove only an endpoint that refuses connections.
	if (existsSync(daemonSocketPath())) {
		const reachable = await new Promise<boolean>((resolvePromise) => {
			const probe = connect(daemonSocketPath());
			const timer = setTimeout(() => { probe.destroy(); resolvePromise(false); }, 500);
			probe.once("connect", () => { clearTimeout(timer); probe.destroy(); resolvePromise(true); });
			probe.once("error", (error: NodeJS.ErrnoException) => {
				clearTimeout(timer);
				resolvePromise(error.code !== "ECONNREFUSED" && error.code !== "ENOENT");
			});
		});
		if (reachable) {
			const health = await requestDaemon("health") as Record<string, unknown> | undefined;
			activeKernel = kernel;
			await writeActiveDaemonRecord(dataDir, {
				pid: typeof health?.pid === "number" ? health.pid : undefined,
				socketPath: daemonSocketPath(),
				runtimePath: typeof health?.runtimePath === "string" ? health.runtimePath : kernel.runtimeDir,
				version: typeof health?.version === "string" ? health.version : (kernel.manifest?.version ?? app.getVersion()),
				source: kernel.source,
				releaseId: kernel.releaseId,
				updatedAt: new Date().toISOString(),
			}).catch(() => undefined);
			setDaemonStatus("connected");
			subscribeConversation("*");
			return;
		}
		await unlink(daemonSocketPath()).catch((error: NodeJS.ErrnoException) => {
			if (error.code !== "ENOENT") throw error;
		});
	}
	console.log(`[node-daemon] launching (${kernel.source}) from ${daemonEntry}`);
	const child = spawn(executable, [daemonEntry], {
		env: {
			...process.env,
			...(packaged ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
			AETHER_DIR: dataDir,
			AETHER_SOCKET_PATH: daemonSocketPath(),
			AETHER_RUNTIME_SOURCE: kernel.source,
			AETHER_RUNTIME_DIR: kernel.runtimeDir,
		},
		stdio: "inherit", windowsHide: true,
	});
	daemon = child;
	let startupPhase = true;
	child.on("error", (error) => console.error(`[node-daemon] failed to spawn: ${error.message}`));
	child.on("exit", (code) => {
		console.error(`[node-daemon] exited with code ${code}`);
		if (daemon === child) daemon = undefined;
		for (const socket of conversationSockets.values()) socket.destroy();
		conversationSockets.clear();
		// While an attempt is still starting, the start path owns the retry: it is already about to
		// retry or roll back. Notifying here as well would double every backoff step.
		if (startupPhase) return;
		// A retry that intentionally terminated its own previous child must not look like a crash.
		if (retiringChildren.has(child)) {
			if (daemon === child) daemon = undefined;
			return;
		}
		setDaemonStatus(daemonSupervisor?.isDesiredRunning() ? "reconnecting" : "disconnected");
		daemonSupervisor?.notifyUnexpectedExit();
	});
	// First launch initializes the SQLite schema and can take several seconds on
	// an existing database. Keep retrying through that cold-start work instead
	// of reporting a false daemon failure after only five seconds.
	for (let attempt = 0; attempt < 300; attempt++) {
		try {
			const health = await requestDaemon("health") as Record<string, unknown> | undefined;
			if (
				kernel.source === "hot-update"
				&& typeof health?.protocolVersion === "number"
				&& health.protocolVersion !== KERNEL_PROTOCOL_VERSION
			) {
				console.error(
					`[kernel-runtime] live protocol mismatch (kernel=${health.protocolVersion}, desktop=${KERNEL_PROTOCOL_VERSION}); rejecting hot-update.`,
				);
				break;
			}
			startupPhase = false;
			activeKernel = kernel;
			await writeActiveDaemonRecord(dataDir, {
				pid: child.pid ?? (typeof health?.pid === "number" ? health.pid : undefined),
				socketPath: daemonSocketPath(),
				runtimePath: typeof health?.runtimePath === "string" ? health.runtimePath : kernel.runtimeDir,
				version: typeof health?.version === "string" ? health.version : (kernel.manifest?.version ?? app.getVersion()),
				source: kernel.source,
				releaseId: kernel.releaseId,
				updatedAt: new Date().toISOString(),
			}).catch(() => undefined);
			setDaemonStatus("connected");
			subscribeConversation("*");
			return;
		} catch {
			if (child.exitCode !== null) break;
			await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
		}
	}
	if (child.exitCode === null) {
		// The next attempt must not inherit a still-listening socket: bind fails while the old
		// process holds it, so the supervisor would retry forever against a process nobody stopped.
		// Escalate and wait, but never block the caller longer than the startup budget allows.
			retiringChildren.add(child);
		const exited = new Promise<void>((resolvePromise) => {
			if (child.exitCode !== null) return resolvePromise();
			child.once("exit", () => resolvePromise());
		});
		try { child.kill("SIGTERM"); } catch { /* already gone */ }
		const terminated = await Promise.race([
			exited.then(() => true),
			new Promise<boolean>((resolvePromise) => setTimeout(() => resolvePromise(false), 3_000)),
		]);
		if (!terminated) {
			console.error("[node-daemon] did not exit after SIGTERM; sending SIGKILL before retrying");
			try { child.kill("SIGKILL"); } catch { /* already gone */ }
			await Promise.race([exited, new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 2_000))]);
		}
	}
	// Mark the startup finished only after the child is gone, so its exit handler does not also
	// schedule a restart and double every retry.
	startupPhase = false;
	if (daemon === child) daemon = undefined;

	if (allowHotRollback && kernel.source === "hot-update") {
		if (kernel.releaseId) failedHotReleaseIds.add(kernel.releaseId);
		console.error(`[kernel-runtime] hot-updated kernel (${kernel.releaseId ?? kernel.runtimeDir}) failed to start; rolling back automatically.`);
		const rollback = await rollbackHotKernel(kernelRuntimeRoot(dataDir), { toBuiltIn: false }).catch(() => ({ success: false as const }));
		console.error(`[kernel-runtime] automatic rollback result: ${JSON.stringify(rollback)}`);
		return startDaemon(false);
	}

	setDaemonStatus("disconnected");
	throw new Error("Node daemon did not become healthy");
}

daemonSupervisor = createDaemonSupervisor(() => startDaemon(true), (error) => {
	console.error(`[node-daemon] start attempt failed: ${error instanceof Error ? error.message : String(error)}`);
});

async function stopDaemon(): Promise<void> {
	daemonSupervisor.stop();
	if (daemonStatus !== "connected" && (!daemon || daemon.exitCode !== null)) {
		if (daemonStatus !== "disconnected") {
			setDaemonStatus("disconnected");
		}
		return;
	}
	const child = daemon;
	try { await requestDaemon("shutdown", {}, 5_000); } catch { /* A daemon may already be exiting. */ }
	if (child && child.exitCode === null) {
		await Promise.race([
			new Promise<void>((resolvePromise) => child.once("exit", () => resolvePromise())),
			new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 3_000)),
		]);
		if (child.exitCode === null) child.kill("SIGTERM");
	}
	for (const socket of conversationSockets.values()) socket.destroy();
	conversationSockets.clear();
	daemon = undefined;
	setDaemonStatus("disconnected");
}

const READING_TOOL_RE = /read|search|grep|find|list|view|glob|fetch|web|browse|inspect|outline|status|diff|log/i;

function forwardPetStateFromEvent(rawEvent: unknown, instanceId?: string): void {
	if (!petWindowRef || petWindowRef.isDestroyed()) return;
	if (!rawEvent || typeof rawEvent !== "object") return;
	const event = rawEvent as Record<string, unknown>;
	const type = typeof event.type === "string" ? event.type : "";
	let status: "idle" | "greeting" | "thinking" | "reading" | "working" | "done" | "surprised" | "sleepy" | undefined;
	let label: string | undefined;
	let murmur: string | undefined;
	if (type === "turn_start" || type === "agent_start") {
		status = "thinking";
		label = "正在思考…";
	} else if (type === "message_update") {
		const am = event.assistantMessageEvent as Record<string, unknown> | undefined;
		const amType = typeof am?.type === "string" ? am.type : "";
		if (amType === "thinking_start" || amType === "thinking_delta" || amType === "reasoning_start" || amType === "reasoning_delta") {
			status = "thinking";
			label = "深度思考中…";
		} else if (amType === "text_start" || amType === "text_delta") {
			status = "working";
			label = "回复中…";
		} else if (amType === "toolcall_start" || amType === "toolcall_delta") {
			const toolName = typeof am?.toolName === "string" ? am.toolName : "";
			if (toolName && READING_TOOL_RE.test(toolName)) {
				status = "reading";
				label = `查阅 ${toolName}`;
			} else {
				status = "working";
				label = toolName ? `准备 ${toolName}` : "准备工具…";
			}
		}
	} else if (type === "tool_execution_start") {
		const toolName = typeof event.toolName === "string" ? event.toolName : "";
		const args = event.args && typeof event.args === "object" ? (event.args as Record<string, unknown>) : undefined;
		const target = typeof args?.path === "string" ? args.path.split("/").at(-1) : typeof args?.query === "string" ? args.query : typeof args?.command === "string" ? args.command.slice(0, 32) : "";
		if (toolName && READING_TOOL_RE.test(toolName)) {
			status = "reading";
			label = `查阅 ${target || toolName}`;
			murmur = target ? `正在翻看 ${target}…` : `正在用 ${toolName} 查线索…`;
		} else {
			status = "working";
			label = toolName ? `执行 ${target || toolName}` : "执行工具中…";
			murmur = target ? `正在处理 ${target}…` : "正在动手执行…";
		}
	} else if (type === "jev_confirmation_requested" || type === "extension_ui_request") {
		const blockedKind = event.blockedKind === "permission" || event.blockedKind === "auth" || event.blockedKind === "question"
			? event.blockedKind
			: type === "jev_confirmation_requested" || event.method === "confirm"
				? "permission"
				: "question";
		status = blockedKind === "question" ? "greeting" : "surprised";
		label = blockedKind === "permission"
			? "等你授权哦！"
			: blockedKind === "auth"
				? "需要登录认证"
				: "等你选一下～";
		murmur = typeof event.title === "string"
			? event.title
			: blockedKind === "permission"
				? "有个操作需要你授权确认～"
				: blockedKind === "auth"
					? "请完成账号登录认证～"
					: "有件事想听听你的决定～";
	} else if (type === "provider_retry_status") {
		if (event.recovered === true) {
			status = "working";
			label = "连接已恢复";
			murmur = "限流已恢复，继续回复中…";
		} else {
			status = "thinking";
			const code = typeof event.status === "number" ? event.status : 429;
			label = code === 429 ? "模型限流重试中" : "网关自动重试中";
			murmur = typeof event.message === "string" ? event.message : `触发 ${code}，正在自动重试…`;
		}
	} else if (type === "pi_runtime_diagnostics") {
		const list = Array.isArray(event.diagnostics) ? (event.diagnostics as Array<{ type?: string; message?: string }>) : [];
		const firstWarn = list.find((d) => (d.type === "error" || d.type === "warning") && typeof d.message === "string");
		if (firstWarn?.message) {
			status = "surprised";
			label = firstWarn.type === "error" ? "运行时诊断提醒" : "模型/扩展提示";
			murmur = firstWarn.message.slice(0, 60);
		}
	} else if (type === "send_error" || type === "error" || type === "pi_error") {
		status = "surprised";
		label = "遇到一点小状况";
	} else if (type === "agent_end") {
		status = "thinking";
		label = "收尾整理中";
		murmur = "正在整理结果准备收尾…";
	} else if (
		type === "agent_settled" ||
		(type === "turn_end" && ["succeeded", "failed", "cancelled", "interrupted"].includes(String(event.status)))
	) {
		const failed = event.status === "error" || event.status === "failed" || event.status === "aborted" || event.status === "interrupted";
		status = failed ? "surprised" : "done";
		label = failed ? "已中断" : "搞定啦";
		murmur = failed ? "刚才中断了，随时告诉我怎么继续～" : "搞定啦，点我看看结果～";
	}
	if (!status) return;
	const key = `${status}:${label ?? ""}:${murmur ?? ""}`;
	if (key === lastPetBroadcastKey && status !== "done" && status !== "surprised") return;
	lastPetBroadcastKey = key;
	broadcast("aether:pet-state", { status, label, ...(murmur ? { murmur } : {}), ...(isRealSessionId(instanceId) ? { instanceId } : {}) });
}

function readPetPrefs(): { enabled: boolean; proactiveEnabled: boolean; visualPerceptionEnabled: boolean } {
	try {
		const prefPath = join(SHARED_USER_DATA_DIR, "pet-prefs.json");
		if (!existsSync(prefPath)) return { enabled: true, proactiveEnabled: true, visualPerceptionEnabled: true };
		const parsed = JSON.parse(readFileSync(prefPath, "utf8")) as { enabled?: boolean; proactiveEnabled?: boolean; visualPerceptionEnabled?: boolean };
		return {
			enabled: parsed.enabled !== false,
			proactiveEnabled: parsed.proactiveEnabled !== false,
			visualPerceptionEnabled: parsed.visualPerceptionEnabled !== false,
		};
	} catch {
		return { enabled: true, proactiveEnabled: true, visualPerceptionEnabled: true };
	}
}

function writePetPrefs(patch: { enabled?: boolean; proactiveEnabled?: boolean; visualPerceptionEnabled?: boolean }): void {
	try {
		const current = readPetPrefs();
		const next = { ...current, ...patch };
		const prefPath = join(SHARED_USER_DATA_DIR, "pet-prefs.json");
		writeFileSync(prefPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
	} catch { /* ignore preference write error */ }
}

function writePetEnabledPref(enabled: boolean): void {
	writePetPrefs({ enabled });
}

const PET_COMPACT_W = 210;
const PET_COMPACT_H = 264;
const PET_NUDGE_W = 356;
const PET_NUDGE_H = 408;
const PET_NUDGE_RICH_W = 386;
const PET_NUDGE_RICH_H = 486;
const PET_EXPANDED_W = 468;
const PET_EXPANDED_H = 548;

function syncPetWindowGeometry(): void {
	if (!petWindowRef || petWindowRef.isDestroyed()) return;
	const hasRichNudge = Boolean(
		currentProactiveNudge && ((currentProactiveNudge.bullets?.length ?? 0) > 0 || Boolean(currentProactiveNudge.copyText || currentProactiveNudge.saveMemoryText)),
	);
	const targetW = petExpanded ? PET_EXPANDED_W : currentProactiveNudge ? (hasRichNudge ? PET_NUDGE_RICH_W : PET_NUDGE_W) : PET_COMPACT_W;
	const targetH = petExpanded ? PET_EXPANDED_H : currentProactiveNudge ? (hasRichNudge ? PET_NUDGE_RICH_H : PET_NUDGE_H) : PET_COMPACT_H;
	const bounds = petWindowRef.getBounds();
	const display = screen.getDisplayMatching(bounds);
	const wa = display.workArea;
	// Keep bottom-right anchor pinned so Sakurana never shifts when switching Compact <-> Nudge <-> Expanded!
	const anchorRight = bounds.x + bounds.width;
	const anchorBottom = bounds.y + bounds.height;
	const nextX = Math.max(wa.x + 12, Math.min(wa.x + wa.width - targetW - 12, anchorRight - targetW));
	const nextY = Math.max(wa.y + 12, Math.min(wa.y + wa.height - targetH - 12, anchorBottom - targetH));

	petWindowRef.setFocusable(petExpanded);
	petWindowRef.setBounds({ x: Math.round(nextX), y: Math.round(nextY), width: targetW, height: targetH }, false);
	if (petExpanded) {
		petWindowRef.show();
		petWindowRef.focus();
	} else {
		// Show floating bubble / compact pet WITHOUT activating or raising mainWindowRef!
		// Never call petWindowRef.blur() on macOS: Electron's NativeWindowMac::Focus(false) calls
		// orderOut + orderBack, which hides the pet and hands focus away unpredictably.
		petWindowRef.showInactive();
	}
}

async function setPetExpanded(expanded: boolean, options: { preserveAmbient?: boolean } = {}): Promise<boolean> {
	if (USE_ISOLATED_MAC_PET_PROCESS) {
		if (expanded) {
			if (!isPetActive()) {
				writePetEnabledPref(true);
				startIsolatedPetCompanion({ expandOnReady: true });
			} else {
				sendToPetCompanion({ type: "set_pet_expanded", expanded: true, preserveAmbient: options.preserveAmbient === true });
			}
			petExpanded = true;
			return true;
		}
		petExpanded = false;
		sendToPetCompanion({ type: "set_pet_expanded", expanded: false });
		return false;
	}

	// Capture frontmost macOS app, browser tab URL, and clipboard BEFORE focusing the pet window!
	const mainWasFocused = isMainWindowFocused();
	const ambientContext = expanded
		? (options.preserveAmbient
				? (currentProactiveNudge?.ambientContext ?? ambientCapturer.getLastForCompanion())
				: await ambientCapturer.captureForCompanion())
		: undefined;

	if (expanded) {
		if (mainWasFocused) {
			petReturnTarget = null;
		} else {
			const ext = ambientContext && !ambientContext.isSelf ? ambientContext : ambientCapturer.getLastExternal();
			petReturnTarget = ext && !ext.isSelf
				? { appName: ext.appName, ...(ext.bundleId ? { bundleId: ext.bundleId } : {}) }
				: null;
		}
	}

	if (expanded && (!petWindowRef || petWindowRef.isDestroyed())) {
		writePetEnabledPref(true);
		createPetWindow();
	}
	if (!petWindowRef || petWindowRef.isDestroyed()) {
		petExpanded = false;
		petReturnTarget = null;
		return false;
	}
	if (expanded && currentProactiveNudge) {
		currentProactiveNudge = null;
	}
	petExpanded = expanded;
	syncPetWindowGeometry();

	if (!expanded) {
		const fallbackExt = !isMainWindowFocused() ? ambientCapturer.getLastExternal() : undefined;
		const returnTo = petReturnTarget ?? (fallbackExt && !fallbackExt.isSelf
			? { appName: fallbackExt.appName, ...(fallbackExt.bundleId ? { bundleId: fallbackExt.bundleId } : {}) }
			: null);
		petReturnTarget = null;
		if (process.platform === "darwin" && returnTo) {
			// Return focus directly back to the external app the user was working in without touching mainWindowRef!
			void activateExternalMacApp(returnTo, { mode: "restore" });
		} else if (process.platform !== "darwin" && petWindowRef && !petWindowRef.isDestroyed() && petWindowRef.isFocused()) {
			petWindowRef.blur();
		}
	}

	sendToMainProcess({ type: "pet_expanded_changed", expanded: petExpanded });
	broadcastProactiveMeta({
		expanded: petExpanded,
		proactiveNudge: currentProactiveNudge,
		...(isRealSessionId(lastActiveSessionId) ? { instanceId: lastActiveSessionId } : {}),
		...(ambientContext ? { ambientContext } : {}),
	});
	return petExpanded;
}

function createPetWindow(): BrowserWindow {
	if (petWindowRef && !petWindowRef.isDestroyed()) {
		petWindowRef.showInactive();
		startProactiveObserver();
		return petWindowRef;
	}
	const isMac = process.platform === "darwin";
	const { workArea } = screen.getPrimaryDisplay();
	const width = PET_COMPACT_W;
	const height = PET_COMPACT_H;
	petExpanded = false;
	petReturnTarget = null;
	currentProactiveNudge = null;
	const pet = new BrowserWindow({
		width,
		height,
		x: Math.round(workArea.x + workArea.width - width - 20),
		y: Math.round(workArea.y + workArea.height - height - 18),
		show: false,
		transparent: true,
		frame: false,
		hasShadow: false,
		resizable: false,
		maximizable: false,
		minimizable: false,
		fullscreenable: false,
		alwaysOnTop: true,
		skipTaskbar: true,
		focusable: false,
		acceptFirstMouse: true,
		backgroundColor: "#00000000",
		webPreferences: {
			preload: join(__dirname, "preload.cjs"),
			contextIsolation: true,
			nodeIntegration: false,
			sandbox: true,
			spellcheck: false,
		},
	});
	if (isMac || process.platform === "win32") pet.setIgnoreMouseEvents(true, { forward: true });
	pet.webContents.setWindowOpenHandler(({ url }) => {
		if (/^https?:\/\//i.test(url)) void shell.openExternal(url).catch(() => undefined);
		return { action: "deny" };
	});
	if (isMac) {
		pet.setVisibleOnAllWorkspaces(true, {
			visibleOnFullScreen: true,
			skipTransformProcessType: IS_PET_COMPANION_PROCESS,
		});
		pet.setAlwaysOnTop(true, "floating");
	}
	pet.once("ready-to-show", () => {
		if (!pet.isDestroyed() && !petExpanded) {
			pet.showInactive();
		}
	});
	pet.webContents.on("did-finish-load", () => {
		if (!pet.isDestroyed() && !pet.isVisible() && !petExpanded) {
			pet.showInactive();
		}
		broadcastProactiveMeta({
			expanded: petExpanded,
			proactiveNudge: currentProactiveNudge,
			...(isRealSessionId(lastActiveSessionId) ? { instanceId: lastActiveSessionId } : {}),
		});
	});
	pet.on("closed", () => {
		if (petWindowRef === pet) {
			petWindowRef = undefined;
			petExpanded = false;
			currentProactiveNudge = null;
			stopProactiveObserver();
		}
	});
	if (app.isPackaged) {
		void pet.loadFile(join(__dirname, "../dist/index.html"), { search: "?window=pet" });
	} else {
		void pet.loadURL("http://127.0.0.1:5180/?window=pet");
	}
	petWindowRef = pet;
	startProactiveObserver();
	return pet;
}

function hidePetWindow(): void {
	petExpanded = false;
	currentProactiveNudge = null;
	stopProactiveObserver();
	if (petWindowRef && !petWindowRef.isDestroyed()) {
		petWindowRef.close();
		petWindowRef = undefined;
	}
}

function isPetActive(): boolean {
	if (USE_ISOLATED_MAC_PET_PROCESS) {
		return Boolean(petCompanionChild && petCompanionChild.exitCode === null && !petCompanionChild.killed);
	}
	return Boolean(petWindowRef && !petWindowRef.isDestroyed());
}

function focusOrCreateMainWindow(instanceId?: string): void {
	petReturnTarget = null;
	if (isRealSessionId(instanceId)) {
		lastActiveSessionId = instanceId;
	}
	const window = mainWindowRef && !mainWindowRef.isDestroyed() ? mainWindowRef : undefined;
	if (window) {
		if (window.isMinimized()) window.restore();
		window.show();
		if (process.platform === "darwin") app.focus({ steal: true });
		window.focus();
	} else {
		if (process.platform === "darwin") app.focus({ steal: true });
		createWindow();
	}
	if (isRealSessionId(instanceId)) {
		broadcast("aether:select-conversation", instanceId);
	}
}

function startIsolatedPetCompanion(opts: { expandOnReady?: boolean } = {}): boolean {
	if (!USE_ISOLATED_MAC_PET_PROCESS) {
		createPetWindow();
		if (opts.expandOnReady) void setPetExpanded(true);
		return true;
	}
	if (petCompanionChild && petCompanionChild.exitCode === null && !petCompanionChild.killed) {
		if (opts.expandOnReady) sendToPetCompanion({ type: "set_pet_expanded", expanded: true });
		return true;
	}
	if (opts.expandOnReady) petPendingExpandOnReady = true;
	const spawnArgs = app.isPackaged
		? [PET_COMPANION_ARG]
		: [...process.argv.slice(1).filter((arg) => arg !== PET_COMPANION_ARG), PET_COMPANION_ARG];
	const env: NodeJS.ProcessEnv = {
		...process.env,
		AETHER_SHARED_USER_DATA: SHARED_USER_DATA_DIR,
		AETHER_SOCKET_PATH: daemonSocketPath(),
	};
	delete env.ELECTRON_RUN_AS_NODE;
	const child = spawn(process.execPath, spawnArgs, {
		env,
		stdio: ["ignore", "inherit", "inherit", "ipc"],
	});
	petCompanionChild = child;
	child.on("message", (raw: unknown) => {
		if (!raw || typeof raw !== "object") return;
		const msg = raw as PetToMainMessage;
		if (msg.type === "pet_ready") {
			petExpanded = Boolean(msg.expanded);
			sendToPetCompanion({ type: "daemon_status", status: daemonStatus });
			sendToPetCompanion({ type: "main_focus", focused: isMainWindowFocused() });
			sendToPetCompanion({ type: "theme_sync", mode: nativeTheme.shouldUseDarkColors ? "dark" : "light" });
			if (isRealSessionId(lastActiveSessionId)) {
				sendToPetCompanion({ type: "select_conversation", instanceId: lastActiveSessionId });
			}
			if (petPendingExpandOnReady) {
				petPendingExpandOnReady = false;
				sendToPetCompanion({ type: "set_pet_expanded", expanded: true });
			}
		} else if (msg.type === "pet_expanded_changed") {
			petExpanded = Boolean(msg.expanded);
		} else if (msg.type === "open_main_from_pet") {
			focusOrCreateMainWindow(msg.instanceId);
		} else if (msg.type === "select_conversation" && isRealSessionId(msg.instanceId)) {
			lastActiveSessionId = msg.instanceId;
			if (daemonStatus === "connected") subscribeConversation(msg.instanceId);
			broadcast("aether:select-conversation", msg.instanceId);
		} else if (msg.type === "pet_hidden") {
			writePetEnabledPref(false);
			stopIsolatedPetCompanion();
		}
	});
	child.on("error", (error) => {
		console.error(`[pet-companion] failed to spawn: ${error.message}`);
	});
	child.on("exit", () => {
		if (petCompanionChild === child) {
			petCompanionChild = undefined;
			petExpanded = false;
			petPendingExpandOnReady = false;
		}
	});
	return true;
}

function stopIsolatedPetCompanion(): void {
	petExpanded = false;
	petPendingExpandOnReady = false;
	const child = petCompanionChild;
	petCompanionChild = undefined;
	if (!child || child.exitCode !== null) return;
	try {
		if (child.connected) {
			child.send({ type: "shutdown" } satisfies MainToPetMessage);
			child.disconnect();
		}
	} catch { /* ignore */ }
	const killer = setTimeout(() => {
		if (child.exitCode === null) {
			try { child.kill("SIGTERM"); } catch { /* ignore */ }
		}
	}, 1_500);
	killer.unref();
}

function bindPetCompanionProcessIpc(): void {
	if (!IS_PET_COMPANION_PROCESS) return;
	process.on("disconnect", () => {
		stopProactiveObserver();
		app.exit(0);
	});
	process.on("message", (raw: unknown) => {
		if (!raw || typeof raw !== "object") return;
		const msg = raw as MainToPetMessage;
		if (msg.type === "daemon_status") {
			daemonStatus = msg.status;
			broadcast("aether:daemon-status", daemonStatus);
			if (msg.status === "connected") {
				subscribeConversation("*");
				if (isRealSessionId(lastActiveSessionId)) subscribeConversation(lastActiveSessionId);
			} else {
				for (const socket of conversationSockets.values()) socket.destroy();
				conversationSockets.clear();
			}
		} else if (msg.type === "main_focus") {
			mainWindowFocused = Boolean(msg.focused);
		} else if (msg.type === "select_conversation" && isRealSessionId(msg.instanceId)) {
			lastActiveSessionId = msg.instanceId;
			if (daemonStatus === "connected") subscribeConversation(msg.instanceId);
			broadcast("aether:select-conversation", msg.instanceId);
		} else if (msg.type === "theme_sync") {
			nativeTheme.themeSource = msg.mode;
			broadcast("aether:theme-sync", msg.mode);
		} else if (msg.type === "set_pet_expanded") {
			void setPetExpanded(Boolean(msg.expanded), { preserveAmbient: msg.preserveAmbient === true });
		} else if (msg.type === "toggle_pet_expanded") {
			void setPetExpanded(!petExpanded);
		} else if (msg.type === "shutdown") {
			hidePetWindow();
			app.exit(0);
		}
	});
}

/**
 * Soft Ambient surface ("fog"): the renderer paints translucent frosted
 * panels and asks the shell (via the set_native_theme flavor field) for the
 * matching native material — under-window vibrancy on macOS, acrylic on
 * Windows. Any other flavor renders the classic opaque shell.
 */
let nativeSurfaceFlavor = "light-default";

function applyNativeSurface(win: BrowserWindow): void {
	// The pet window is a frameless, transparent, always-on-top sprite floating
	// over the desktop. Native materials (vibrancy) and an opaque background
	// color would paint a solid box over the wallpaper — the companion process
	// only ever hosts that one window, so it opts out of the native surface
	// entirely and keeps its glass look in renderer CSS.
	if (IS_PET_COMPANION_PROCESS) return;
	if (process.platform === "darwin") {
		win.setVibrancy(nativeSurfaceFlavor === "fog" ? "under-window" : null);
	} else if (process.platform === "win32") {
		try {
			win.setBackgroundMaterial(nativeSurfaceFlavor === "fog" ? "acrylic" : "auto");
		} catch { // Older Windows builds without acrylic support keep the opaque shell.
		}
	}
	const isDark = nativeTheme.shouldUseDarkColors;
	win.setBackgroundColor(nativeSurfaceFlavor === "fog" ? (isDark ? "#14000000" : "#01ffffff") : isDark ? "#0d0f12" : "#ffffff");
}

function createWindow(): void {
	const isMac = process.platform === "darwin";
	const mainWindow = new BrowserWindow({
		width: 1440,
		height: 960,
		minWidth: 900,
		minHeight: 640,
		backgroundColor: nativeTheme.shouldUseDarkColors ? "#0d0f12" : "#ffffff",
		...(isMac
			? {
				titleBarStyle: "hiddenInset" as const,
				trafficLightPosition: { x: 14, y: 12 },
				...(nativeSurfaceFlavor === "fog" ? { vibrancy: "under-window" as const, transparent: false } : {}),
			}
			: {}),
		webPreferences: { preload: join(__dirname, "preload.cjs"), contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false },
	});
	applyNativeSurface(mainWindow);
	mainWindowRef = mainWindow;
	const syncMainFocus = (focused: boolean) => {
		mainWindowFocused = focused;
		sendToPetCompanion({ type: "main_focus", focused });
	};
	mainWindow.on("focus", () => syncMainFocus(true));
	mainWindow.on("blur", () => syncMainFocus(false));
	mainWindow.on("hide", () => syncMainFocus(false));
	mainWindow.on("minimize", () => syncMainFocus(false));
	mainWindow.on("closed", () => {
		if (mainWindowRef === mainWindow) {
			mainWindowRef = undefined;
			syncMainFocus(false);
		}
	});
	if (app.isPackaged) void mainWindow.loadFile(join(__dirname, "../dist/index.html"));
	else void mainWindow.loadURL("http://127.0.0.1:5180");
}

ipcMain.handle("aether:invoke", async (event, channel: string, args?: unknown) => {
	const input = args && typeof args === "object" ? args as Record<string, unknown> : {};
	if (channel === "listen_oauth_callback") {
		if (!mainWindowRef || mainWindowRef.isDestroyed() || mainWindowRef.webContents !== event.sender) return false;
		if (typeof input.state !== "string") throw new Error("Missing OAuth state");
		const sender = event.sender;
		await listenForOAuthCallback(input.state, (hash) => {
			if (!sender.isDestroyed()) sender.send("aether:event", { channel: "aether:oauth-callback", payload: { hash } });
		});
		return true;
	}
	if (channel === "pet_renderer_ready") {
		if (petWindowRef?.isDestroyed() !== false || petWindowRef.webContents !== event.sender) return false;
		broadcastProactiveMeta({
			expanded: petExpanded,
			proactiveNudge: currentProactiveNudge,
			...(isRealSessionId(lastActiveSessionId) ? { instanceId: lastActiveSessionId } : {}),
		});
		sendToMainProcess({ type: "pet_ready", expanded: petExpanded });
		return true;
	}
	if (channel === "set_pet_mouse_passthrough") {
		if (petWindowRef?.isDestroyed() !== false || petWindowRef.webContents !== event.sender) return false;
		if (process.platform !== "darwin" && process.platform !== "win32") return false;
		const ignore = input.ignore === true;
		petWindowRef.setIgnoreMouseEvents(ignore, ignore ? { forward: true } : undefined);
		return true;
	}
	if (channel === "capture_preview_region") {
		const rawX = Number(input.x ?? 0);
		const rawY = Number(input.y ?? 0);
		const rawW = Number(input.width ?? 0);
		const rawH = Number(input.height ?? 0);
		if (!Number.isFinite(rawW) || !Number.isFinite(rawH) || rawW < 20 || rawH < 20) {
			throw new Error("预览区域尺寸无效，无法截图");
		}
		const rect = {
			x: Math.max(0, Math.round(rawX)),
			y: Math.max(0, Math.round(rawY)),
			width: Math.min(4096, Math.round(rawW)),
			height: Math.min(4096, Math.round(rawH)),
		};
		let image = await event.sender.capturePage(rect);
		if (image.isEmpty()) throw new Error("未能截取预览画面");
		const size = image.getSize();
		if (size.width > 1440) {
			image = image.resize({ width: 1440 });
		}
		const jpeg = image.toJPEG(82);
		const finalSize = image.getSize();
		return {
			mimeType: "image/jpeg",
			data: jpeg.toString("base64"),
			width: finalSize.width,
			height: finalSize.height,
		};
	}
	if (channel === "start_daemon") {
		daemonReady = daemonReady.catch(() => undefined).then(() => daemonSupervisor.start());
		await daemonReady;
		return true;
	}
	if (channel === "stop_daemon") { await stopDaemon(); return true; }
	if (channel === "restart_daemon") {
		daemonReady = daemonReady.catch(() => undefined).then(async () => {
			await stopDaemon();
			await daemonSupervisor.start();
		});
		await daemonReady;
		return true;
	}
	await daemonReady;
	const sessionId = typeof input.instanceId === "string" ? input.instanceId : typeof input.sessionId === "string" ? input.sessionId : "";
	const appOp = (name: string, extra: Record<string, unknown> = {}, timeoutMs = 30_000) => requestDaemon("app", { op: { name, ...input, ...extra } }, timeoutMs);
	const rpc = (type: string, extra: Record<string, unknown> = {}) => {
		if (!sessionId) throw new Error(`${channel} requires instanceId`);
		return requestDaemon("rpc", { sessionId, command: { type, ...extra } });
	};
	switch (channel) {
		case "get_snapshot": return appOp("get_snapshot", { includeStopped: input.includeStopped === true });
		case "get_conversation": {
			if (!isRealSessionId(sessionId)) throw new Error("get_conversation requires a valid instanceId");
			// Reading a pet-owned session is not the user selecting a chat.
			if (!nonUserSessionIds.has(sessionId)) {
				lastActiveSessionId = sessionId;
				if (USE_ISOLATED_MAC_PET_PROCESS) sendToPetCompanion({ type: "select_conversation", instanceId: sessionId });
			}
			const result = await appOp("get_conversation");
			subscribeConversation(sessionId);
			return result;
		}
		case "watch_conversation_stream":
			if (!sessionId) throw new Error("watch_conversation_stream requires instanceId");
			return await subscribeConversation(sessionId);
		case "stop_conversation_stream":
			if (!sessionId) throw new Error("stop_conversation_stream requires instanceId");
			subscriptionAcks.delete(sessionId);
			conversationSockets.get(sessionId)?.destroy();
			return true;
		case "watch_conversation":
			if (!sessionId) throw new Error("watch_conversation requires instanceId");
			return appOp("watch_conversation", { instanceId: sessionId });
		case "conversation_dispatch":
			return appOp("conversation_dispatch");
		case "superagent_submit": return appOp("superagent_submit", {}, 70_000);
		case "list_tasks": return appOp("list_tasks");
		case "prune_stopped_instances": return appOp("prune_stopped_instances");
		case "get_today_briefing": return appOp("get_today_briefing");
		case "execute_action_card": return appOp("execute_action_card", {}, 11 * 60 * 1000);
		case "execute_through_gateway": return appOp("execute_through_gateway", {}, 70_000);
		case "list_superagent_notifications": return appOp("list_superagent_notifications");
		case "ack_superagent_notification": return appOp("ack_superagent_notification");
		case "list_superagent_tickets": return appOp("list_superagent_tickets");
		case "list_superagent_evaluations": return appOp("list_superagent_evaluations");
		case "superagent_review_evaluation": return appOp("superagent_review_evaluation");
		case "superagent_promote_evaluation": return appOp("superagent_promote_evaluation");
		case "superagent_manage_input": return appOp("superagent_manage_input");
		case "superagent_follow_up": return appOp("superagent_follow_up");
		case "swarm_status": return appOp("swarm_status");
		case "swarm_snapshot": return appOp("swarm_snapshot");
		case "swarm_add": return appOp("swarm_add", {}, 70_000);
		case "swarm_kill": return appOp("swarm_kill");
		case "swarm_post": return appOp("swarm_post");
		case "swarm_read": return appOp("swarm_read");
		case "start_autopilot_task": return appOp("start_autopilot_task");
		case "get_autopilot_status": return appOp("get_autopilot_status");
		case "merge_autopilot_task": return appOp("merge_autopilot_task");
		case "discard_autopilot_task": return appOp("discard_autopilot_task");
		case "continue_autopilot_task": return appOp("continue_autopilot_task");
		case "superagent_close_ticket": return appOp("superagent_close_ticket");
		case "stop_superagent_ticket": return appOp("stop_superagent_ticket");
		case "create_task": return appOp("create_task");
		case "set_task_paused": return appOp("set_task_paused");
		case "delete_task": {
			const result = await appOp("delete_task") as { deleted?: boolean };
			return result.deleted === true;
		}
		case "step_runs": return appOp("step_runs");
		case "resolve_task_step_review": return appOp("resolve_task_step_review");
		case "run_task": return appOp("run_task");
		case "resume_task_run": return appOp("resume_task_run");
		case "cancel_run": return appOp("cancel_run");
		case "read_run_log": {
			const result = await appOp("read_run_log") as { text?: string };
			return result.text ?? "";
		}
		case "list_personal_goals": return appOp("list_personal_goals");
		case "upsert_personal_goal": return appOp("upsert_personal_goal");
		case "update_personal_goal_progress": return appOp("update_personal_goal_progress");
		case "delete_personal_goal": return appOp("delete_personal_goal");
		case "list_personal_memories": return appOp("list_personal_memories");
		case "upsert_personal_memory": return appOp("upsert_personal_memory");
		case "delete_personal_memory": return appOp("delete_personal_memory");
		case "get_memory_graph": return appOp("get_memory_graph");
		case "delete_memory_edge": return appOp("delete_memory_edge");
		case "run_memory_sleep_consolidation": return appOp("run_memory_sleep_consolidation");
		case "record_proactive_habit_memory": return appOp("record_proactive_habit_memory");
		case "prune_synthesized_skills": return appOp("prune_synthesized_skills");
		case "delete_memory_skill": return appOp("delete_memory_skill");
		case "get_conversation_models": return appOp("get_conversation_models");
		case "get_provider_auth_status": return appOp("get_provider_auth_status");
		case "provider_login": return appOp("provider_login");
		case "provider_logout": return appOp("provider_logout");
		case "get_conversation_commands": return appOp("get_conversation_commands");
		case "spawn_subagent": {
			const requested = typeof input.timeout_secs === "number" && Number.isFinite(input.timeout_secs) && input.timeout_secs > 0 ? Math.trunc(input.timeout_secs * 1000) : 30 * 60 * 1000;
			return appOp("spawn_subagent", {}, Math.min(requested, 60 * 60 * 1000));
		}
		case "list_intelligence_runs": return appOp("list_intelligence_runs");
		case "read_intelligence_run": return appOp("read_intelligence_run");
		case "harness_experiments": return appOp("harness_experiments");
		case "harness_experiment": return appOp("harness_experiment");
		case "harness_evolve_readonly": return appOp("harness_evolve_readonly", {}, 11 * 60 * 1000);
		case "harness_accept": return appOp("harness_accept");
		case "harness_benchmark_run": return appOp("harness_benchmark_run", {}, 30 * 60 * 1000);
		case "harness_official_tasks": return appOp("harness_official_tasks");
		case "harness_official_run": return appOp("harness_official_run", {}, 3 * 60 * 60 * 1000);
		case "get_session_events": return appOp("get_session_events");
		case "get_conversation_capabilities": return appOp("get_conversation_capabilities");
		case "get_mcp_config": return appOp("get_mcp_config");
		case "list_mcp_servers": return appOp("list_mcp_servers");
		case "connect_remote_app": {
			// Remote MCP apps register their own client (DCR), so one click is enough.
			const started = await appOp("connect_remote_app", {}, 60_000) as { status?: string; authorizeUrl?: string };
			let opened = false;
			let openError: string | undefined;
			if (started?.status === "redirect" && typeof started.authorizeUrl === "string") {
				try {
					await shell.openExternal(started.authorizeUrl);
					opened = true;
				} catch (error) {
					openError = error instanceof Error ? error.message : String(error);
				}
			}
			return { ...started, opened, ...(openError ? { openError } : {}) };
		}
		case "open_external_url": {
			// Only web links: this channel exists so the UI can retry a blocked consent page.
			const url = typeof input.url === "string" ? input.url : "";
			if (!/^https?:\/\//i.test(url)) throw new Error("只允许打开 http(s) 链接");
			await shell.openExternal(url);
			return true;
		}
		case "home_digest": return appOp("home_digest", {}, 40_000);
		case "list_pending_ui_requests": return appOp("list_pending_ui_requests", {}, 10_000);
		case "list_pending_approvals": return appOp("list_pending_approvals", {}, 10_000);
		case "home_digest_watch": return appOp("home_digest_watch", {}, 45_000);
		case "home_digest_unwatch": return appOp("home_digest_unwatch", {}, 5_000);
		case "list_app_catalog": return appOp("list_app_catalog");
		case "save_app_credentials": return appOp("save_app_credentials");
		case "save_app_mailbox": return appOp("save_app_mailbox");
		case "save_app_token": return appOp("save_app_token");
		case "app_authorization_status": return appOp("app_authorization_status");
		case "disconnect_app": return appOp("disconnect_app");
		case "authorize_app": {
			// The consent page opens in the user's browser; the daemon owns the loopback
			// listener, exchanges the code, and mounts the resulting MCP entry.
			const started = await appOp("begin_app_authorization", { appId: input.appId }) as { authorizeUrl?: string };
			if (typeof started?.authorizeUrl === "string") await shell.openExternal(started.authorizeUrl).catch(() => undefined);
			return started;
		}
		case "save_mcp_config": return appOp("save_mcp_config");
		case "upsert_mcp_server": return appOp("upsert_mcp_server");
		case "delete_mcp_server": return appOp("delete_mcp_server");
		case "toggle_mcp_server": return appOp("toggle_mcp_server");
		case "test_mcp_server": return appOp("test_mcp_server", {}, 45_000);
		case "authorize_mcp_server": {
			// Remote MCP servers authorize through the MCP OAuth flow; the consent page opens
			// in the browser and the daemon's loopback listener finishes the exchange.
			const started = await appOp("authorize_mcp_server", {}, 60_000) as { status?: string; authorizeUrl?: string };
			if (started?.status === "redirect" && typeof started.authorizeUrl === "string") {
				await shell.openExternal(started.authorizeUrl).catch(() => undefined);
			}
			return started;
		}
		case "mcp_authorization_status": return appOp("mcp_authorization_status");
		case "clear_mcp_authorization": return appOp("clear_mcp_authorization");
		case "reload_conversation_capabilities": return appOp("reload_conversation_capabilities");
		case "get_model_providers": return appOp("get_model_providers");
		case "save_model_provider": return appOp("save_model_provider");
		case "delete_model_provider": return appOp("delete_model_provider");
		case "set_conversation_model": return appOp("set_conversation_model");
		case "set_conversation_thinking_level": return appOp("set_conversation_thinking_level");
		case "configure_vision_fallback": return appOp("configure_vision_fallback");
		case "get_available_models": return appOp("get_available_models");
		case "get_model_catalog": return appOp("get_model_catalog");
		case "get_conversation_stats": return appOp("get_conversation_stats");
		case "get_provider_balance": return appOp("get_provider_balance");
		case "classify_user_reaction": return appOp("classify_user_reaction");
		case "evaluate_decision": return appOp("evaluate_decision");
		case "rollback_preference": return appOp("rollback_preference");
		case "jev_status": return appOp("jev_status");
		case "clear_remembered_tool_approvals": return appOp("clear_remembered_tool_approvals");
		case "jev_route": return appOp("jev_route");
		case "jev_check_command": return appOp("jev_check_command");
		case "jev_process_output": return appOp("jev_process_output");
		case "jev_evaluate_task": return appOp("jev_evaluate_task");
		case "jev_clear_blocks": return appOp("jev_clear_blocks");
		case "jev_dreamer_status": return appOp("jev_dreamer_status");
		case "jev_respond_confirmation": return appOp("jev_respond_confirmation");
		case "jev_pending_confirmations": return appOp("jev_pending_confirmations");
		case "jev_trigger_dreaming": return appOp("jev_trigger_dreaming");
		case "lan_status": return appOp("lan_status");
		case "lan_set_enabled": return appOp("lan_set_enabled");
		case "lan_begin_pairing": return appOp("lan_begin_pairing");
		case "lan_revoke_devices": return appOp("lan_revoke_devices");
		case "get_session_todo": return appOp("get_session_todo");
		case "restore_memory_revision": return appOp("restore_memory_revision");
		case "memory_governance": return appOp("memory_governance");
		case "set_memory_access": return appOp("set_memory_access");
		case "memory_revision_history": return appOp("memory_revision_history");
		case "get_app_settings": return appOp("get_app_settings");
		case "update_app_settings": return appOp("update_app_settings");
		case "setup_status": return appOp("setup_status");
		case "get_user_profile": return appOp("get_user_profile");
		case "save_user_profile": return appOp("save_user_profile");
		case "list_action_cards": return appOp("list_action_cards");
		case "dismiss_action_card": return appOp("dismiss_action_card");
		case "get_vision_fallback": return appOp("get_vision_fallback");
		case "get_vision_fallback_models": return appOp("get_vision_fallback_models");
		case "default_workspace": return appOp("default_workspace");
		case "get_workspace_summary": return appOp("get_workspace_summary");
		case "git_status": return appOp("git_status");
		case "git_diff": return appOp("git_diff");
		case "git_stage": return appOp("git_stage");
		case "git_unstage": return appOp("git_unstage");
		case "git_discard": return appOp("git_discard");
		case "git_commit": return appOp("git_commit");
		case "git_branches": return appOp("git_branches");
		case "git_checkout": return appOp("git_checkout");
		case "git_sync": return appOp("git_sync");
		case "git_init": return appOp("git_init");
		case "git_resolve_conflict": return appOp("git_resolve_conflict");
		case "apply_diff_hunks": return appOp("apply_diff_hunks");
		case "search_code_symbols": return appOp("search_code_symbols");
		case "get_symbol_references": return appOp("get_symbol_references");
		case "ping_model_provider": return appOp("ping_model_provider");
		case "fetch_provider_remote_models": return appOp("fetch_provider_remote_models");
		case "probe_model_capabilities": return appOp("probe_model_capabilities");
		case "batch_probe_provider_models": return appOp("batch_probe_provider_models");
		case "read_workspace_file": return appOp("read_workspace_file");
		case "preview_detect": return appOp("preview_detect");
		case "preview_status": return appOp("preview_status");
		case "preview_start": return appOp("preview_start");
		case "preview_stop": return appOp("preview_stop");
		case "preview_tunnel_start": return appOp("preview_tunnel_start");
		case "preview_tunnel_stop": return appOp("preview_tunnel_stop");
		case "extract_document_text": {
			if (typeof input.name !== "string" || typeof input.data !== "string") throw new Error("extract_document_text requires name and data");
			const encoded = input.data.includes(";base64,") ? input.data.slice(input.data.indexOf(";base64,") + 8) : input.data;
			const bytes = Buffer.from(encoded, "base64");
			if (!bytes.length || bytes.length > 10 * 1024 * 1024) throw new Error("Document must be between 1 byte and 10 MB");
			const extension = input.name.toLowerCase().split(".").pop() ?? "";
			let text = "";
			if (extension === "docx") {
				const result = await mammoth.extractRawText({ buffer: bytes });
				text = result.value;
			} else if (extension === "html" || extension === "htm") {
				text = bytes.toString("utf8").replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ").replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"");
			} else if (extension === "rtf") {
				text = bytes.toString("utf8").replace(/\\'[0-9a-f]{2}/gi, " ").replace(/\\[a-z]+-?\d* ?/gi, " ").replace(/[{}]/g, " ");
			} else if (extension === "pdf") {
				const parsed = spawn("pdftotext", ["-", "-"], { stdio: ["pipe", "pipe", "ignore"] });
				const chunks: Buffer[] = [];
				parsed.stdout?.on("data", (chunk: Buffer) => chunks.push(chunk));
				await new Promise<void>((resolvePromise) => { parsed.on("close", () => resolvePromise()); parsed.stdin?.end(bytes); });
				text = Buffer.concat(chunks).toString("utf8").trim();
				if (!text && process.platform === "darwin") {
					const path = join(tmpdir(), `aether-doc-${randomUUID()}.pdf`);
					await writeFile(path, bytes, { mode: 0o600 });
					try {
						const swift = spawn("swift", ["-e", 'import Foundation; import PDFKit; if let d = PDFDocument(url: URL(fileURLWithPath: CommandLine.arguments[1])) { print(d.string ?? "") }', path], { stdio: ["ignore", "pipe", "ignore"] });
						const swiftChunks: Buffer[] = [];
						swift.stdout?.on("data", (chunk: Buffer) => swiftChunks.push(chunk));
						await new Promise<void>((resolvePromise) => swift.on("close", () => resolvePromise()));
						text = Buffer.concat(swiftChunks).toString("utf8").trim();
					} finally { await unlink(path).catch(() => undefined); }
				}
			} else {
				text = bytes.toString("utf8");
				if (text.includes("\0")) throw new Error(`Unsupported document format: .${extension}`);
			}
			return { text: text.trim() };
		}
		case "select_workspace": {
			const options = {
				properties: ["openDirectory", "createDirectory"] as ("openDirectory" | "createDirectory")[],
				...(typeof input.defaultPath === "string" ? { defaultPath: input.defaultPath } : {}),
			};
			const parent = BrowserWindow.getFocusedWindow();
			const result = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options);
			return result.canceled ? null : result.filePaths[0] ?? null;
		}
		case "stop_instance": {
			if (!sessionId) throw new Error("stop_instance requires instanceId");
			return requestDaemon("stop_session", { sessionId }).then(() => true);
		}
		case "open_file_in_editor": {
			if (typeof input.filePath !== "string") throw new Error("open_file_in_editor requires filePath");
			const baseDir = resolve(typeof input.cwd === "string" && input.cwd.trim() ? input.cwd : app.getPath("home"));
			const cleaned = input.filePath.trim().replace(/#L?\d+(?:-L?\d+)?$/i, "").replace(/^\.\//, "");
			let filePath = resolve(baseDir, cleaned);
			if (!existsSync(filePath) && !cleaned.startsWith("/")) {
				const baseName = basename(baseDir);
				const normalized = cleaned.replace(/\\/g, "/");
				if (baseName && normalized.startsWith(`${baseName}/`)) {
					const alt = resolve(baseDir, normalized.slice(baseName.length + 1));
					if (existsSync(alt)) filePath = alt;
				}
			}
			if (!existsSync(filePath)) {
				return { success: false, error: `未找到文件：${cleaned}` };
			}
			const error = await shell.openPath(filePath);
			return { success: !error, ...(error ? { error } : {}) };
		}
		case "open_external": {
			if (typeof input.url !== "string") throw new Error("open_external requires url");
			const url = new URL(input.url);
			if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("unsupported external URL scheme");
			await shell.openExternal(url.toString());
			return true;
		}
		case "focus_main_window":
		case "open_main_from_island":
		case "open_main_from_pet": {
			const targetSessionId = typeof input.instanceId === "string" && isRealSessionId(input.instanceId)
				? input.instanceId
				: isRealSessionId(lastActiveSessionId)
					? lastActiveSessionId
					: undefined;
			if (IS_PET_COMPANION_PROCESS) {
				sendToMainProcess({ type: "open_main_from_pet", ...(targetSessionId ? { instanceId: targetSessionId } : {}) });
				return true;
			}
			petReturnTarget = null;
			const window = mainWindowRef && !mainWindowRef.isDestroyed() ? mainWindowRef : undefined;
			if (window) {
				if (window.isMinimized()) window.restore();
				window.show();
				if (process.platform === "darwin") app.focus({ steal: true });
				window.focus();
				if (targetSessionId) broadcast("aether:select-conversation", targetSessionId);
				return true;
			}
			if (process.platform === "darwin") app.focus({ steal: true });
			createWindow();
			return true;
		}
		case "show_pet_window":
			writePetEnabledPref(true);
			if (USE_ISOLATED_MAC_PET_PROCESS) startIsolatedPetCompanion();
			else createPetWindow();
			return true;
		case "hide_pet_window":
			writePetEnabledPref(false);
			if (USE_ISOLATED_MAC_PET_PROCESS) stopIsolatedPetCompanion();
			else hidePetWindow();
			return false;
		case "toggle_pet_window": {
			const next = !isPetActive();
			writePetEnabledPref(next);
			if (USE_ISOLATED_MAC_PET_PROCESS) {
				if (next) startIsolatedPetCompanion();
				else stopIsolatedPetCompanion();
			} else {
				if (next) createPetWindow();
				else hidePetWindow();
			}
			return next;
		}
		case "get_pet_window_state":
			return isPetActive();
		case "set_pet_expanded":
			return await setPetExpanded(Boolean(input.expanded), { preserveAmbient: input.preserveAmbient === true });
		case "toggle_pet_expanded":
			if (USE_ISOLATED_MAC_PET_PROCESS) {
				if (!isPetActive()) {
					writePetEnabledPref(true);
					startIsolatedPetCompanion({ expandOnReady: true });
					petExpanded = true;
					return true;
				}
				sendToPetCompanion({ type: "toggle_pet_expanded" });
				petExpanded = !petExpanded;
				return petExpanded;
			}
			return await setPetExpanded(!petExpanded);
		case "pet_release_keyboard_focus": {
			// Pointer left the expanded mini window: give the keyboard back to the app the user
			// moved on to, so stray keystrokes keep their target instead of closing the card.
			if (process.platform !== "darwin" || !petExpanded || isMainWindowFocused()) return false;
			const ext = ambientCapturer.getLastExternal();
			const target = petReturnTarget ?? (ext && !ext.isSelf ? { appName: ext.appName, bundleId: ext.bundleId } : null);
			if (!target || !target.appName) return false;
			return await activateExternalMacApp({ appName: target.appName, bundleId: target.bundleId }, { mode: "restore" });
		}
		case "restore_pet_external_focus": {
			if (process.platform === "darwin" && !petExpanded && !isMainWindowFocused()) {
				const ext = ambientCapturer.getLastExternal();
				if (ext && !ext.isSelf) {
					void activateExternalMacApp({ appName: ext.appName, bundleId: ext.bundleId }, { mode: "restore" });
				}
			}
			return true;
		}
		case "open_macos_privacy_pane": {
			if (process.platform !== "darwin") return false;
			const pane = typeof input.pane === "string" ? input.pane : "accessibility";
			const paneUrl =
				pane === "screen"
					? "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
					: pane === "automation"
						? "x-apple.systempreferences:com.apple.preference.security?Privacy_Automation"
						: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility";
			await shell.openExternal(paneUrl);
			return true;
		}
		case "get_pet_companion_context":
			return {
				expanded: petExpanded,
				activeSessionId: isRealSessionId(lastActiveSessionId) ? lastActiveSessionId : null,
				ambientContext: ambientCapturer.getLastForCompanion() ?? null,
				proactiveEnabled: proactiveDetector.isEnabled(),
				proactiveSnoozeUntil: proactiveDetector.getSnoozeUntil(),
				visualPerceptionEnabled,
				screenPermissionGranted: isScreenPermissionGranted(),
				proactiveNudge: currentProactiveNudge,
				ambientRadar: lastRadarSummary,
			};
		case "get_pet_ambient_context":
			return input.refresh
				? await ambientCapturer.captureForCompanion({ forceRetryPermissions: true })
				: (ambientCapturer.getLastForCompanion() ?? await ambientCapturer.captureForCompanion());
		case "get_proactive_status":
			return {
				enabled: proactiveDetector.isEnabled(),
				snoozeUntil: proactiveDetector.getSnoozeUntil(),
				visualPerceptionEnabled,
				screenPermissionGranted: isScreenPermissionGranted(),
				currentNudge: currentProactiveNudge,
				ambientRadar: lastRadarSummary,
			};
		case "set_visual_perception_enabled": {
			visualPerceptionEnabled = Boolean(input.enabled);
			writePetPrefs({ visualPerceptionEnabled });
			broadcastProactiveMeta();
			return { visualPerceptionEnabled, screenPermissionGranted: isScreenPermissionGranted() };
		}
		case "copy_proactive_text": {
			const text = typeof input.text === "string" ? input.text : "";
			if (!text) return false;
			// Mark our own clipboard write FIRST so the 350ms watcher never self-triggers!
			proactiveDetector.acknowledgeOwnClipboardWrite(text);
			clipboard.writeText(text);
			lastObservedClipboardKey = readQuickClipboardKey();
			if (currentProactiveNudge) {
				preferenceLearner.record(currentProactiveNudge.triggerKind, "accepted", currentProactiveNudge.ambientContext);
				saveProactivePreferenceStats();
			}
			return true;
		}
		case "record_proactive_feedback": {
			const triggerKind = typeof input.triggerKind === "string" ? input.triggerKind : currentProactiveNudge?.triggerKind;
			const outcome = input.outcome === "dismissed" ? "dismissed" : "accepted";
			if (triggerKind) {
				preferenceLearner.record(triggerKind, outcome, currentProactiveNudge?.ambientContext);
			}
			if (input.urlIntent === "open_url" || input.urlIntent === "agent_prompt") {
				const url = typeof input.url === "string"
					? input.url
					: extractClipboardUrl(currentProactiveNudge?.ambientContext?.clipboardText);
				preferenceLearner.recordUrlIntent(input.urlIntent, url);
			}
			saveProactivePreferenceStats();
			return true;
		}
		case "execute_proactive_native_action": {
			const kind = typeof input.kind === "string" ? input.kind : "";
			const triggerKind = typeof input.triggerKind === "string" ? input.triggerKind : currentProactiveNudge?.triggerKind;
			const nudgeId = typeof input.nudgeId === "string" ? input.nudgeId : undefined;
			if (kind === "open_url") {
				const rawUrl = typeof input.url === "string" ? input.url.trim() : "";
				const cleanUrl = extractClipboardUrl(rawUrl);
				if (!cleanUrl) return { ok: false, error: "无效的链接地址" };
				await shell.openExternal(cleanUrl);
				preferenceLearner.recordUrlIntent("open_url", cleanUrl);
				if (triggerKind) preferenceLearner.record(triggerKind, "accepted", currentProactiveNudge?.ambientContext);
				saveProactivePreferenceStats();
				if (petExpanded) {
					petReturnTarget = null;
					petExpanded = false;
					syncPetWindowGeometry();
					sendToMainProcess({ type: "pet_expanded_changed", expanded: false });
					broadcastProactiveMeta({ expanded: false, proactiveNudge: null });
				} else {
					clearActiveProactiveNudge({ id: nudgeId, accepted: true, silent: true, skipFocusRestore: true });
				}
				return { ok: true, kind: "open_url", url: cleanUrl };
			}
			if (kind === "activate_app") {
				const appName = typeof input.appName === "string" ? input.appName.trim() : "";
				const bundleId = typeof input.bundleId === "string" ? input.bundleId.trim() : "";
				const activated = await activateExternalMacApp({ appName, bundleId }, { mode: "open" });
				if (triggerKind) preferenceLearner.record(triggerKind, "accepted", currentProactiveNudge?.ambientContext);
				saveProactivePreferenceStats();
				if (petExpanded) {
					petReturnTarget = null;
					petExpanded = false;
					syncPetWindowGeometry();
					sendToMainProcess({ type: "pet_expanded_changed", expanded: false });
					broadcastProactiveMeta({ expanded: false, proactiveNudge: null });
				} else {
					clearActiveProactiveNudge({ id: nudgeId, accepted: true, silent: true, skipFocusRestore: true });
				}
				return { ok: activated, kind: "activate_app", appName, bundleId };
			}
			return { ok: false, error: "unsupported_native_action" };
		}
		case "set_proactive_enabled": {
			const enabled = Boolean(input.enabled);
			proactiveDetector.setEnabled(enabled);
			if (enabled) proactiveDetector.snooze(0);
			writePetPrefs({ proactiveEnabled: enabled });
			if (!enabled) clearActiveProactiveNudge({ silent: true });
			else broadcastProactiveMeta();
			return { enabled: proactiveDetector.isEnabled(), snoozeUntil: proactiveDetector.getSnoozeUntil() };
		}
		case "snooze_proactive": {
			const minutes = typeof input.minutes === "number" && Number.isFinite(input.minutes) ? input.minutes : 30;
			const until = proactiveDetector.snooze(minutes);
			if (minutes > 0) clearActiveProactiveNudge({ silent: true });
			else broadcastProactiveMeta();
			return { snoozeUntil: until };
		}
		case "dismiss_proactive_nudge":
			return clearActiveProactiveNudge({
				...(typeof input.id === "string" ? { id: input.id } : {}),
				accepted: input.accepted === true,
				autoExpired: input.autoExpired === true,
			});
		case "trigger_proactive_now": {
			const snap = await ambientCapturer.captureForCompanion({ forceRetryPermissions: input.forceRetryPermissions === true });
			return await evaluateAndPresentProactive(
				{
					triggerKind: "manual_scan",
					fingerprint: `manual:${Date.now()}`,
					priority: "high",
					recentTrail: proactiveDetector.getRecentTrail(),
					context: snap,
				},
				{ manual: true },
			);
		}
		case "capture_ambient_screen":
			return await captureAmbientScreen();
		case "read_clipboard_image": {
			const img = clipboard.readImage();
			if (img.isEmpty()) return null;
			const jpeg = img.toJPEG(80);
			const data = jpeg.toString("base64");
			return { mimeType: "image/jpeg", data, previewUrl: `data:image/jpeg;base64,${data}` };
		}
		case "move_pet_window": {
			if (petWindowRef && !petWindowRef.isDestroyed()) {
				const dx = typeof input.dx === "number" && Number.isFinite(input.dx) ? Math.round(input.dx) : 0;
				const dy = typeof input.dy === "number" && Number.isFinite(input.dy) ? Math.round(input.dy) : 0;
				if (dx !== 0 || dy !== 0) {
					const [x, y] = petWindowRef.getPosition();
					petWindowRef.setPosition(x + dx, y + dy, false);
				}
			}
			return true;
		}
		case "show_pet_context_menu": {
			if (petWindowRef && !petWindowRef.isDestroyed()) {
				const isSnoozed = proactiveDetector.getSnoozeUntil() > Date.now();
				const menu = Menu.buildFromTemplate([
					{
						label: petExpanded ? "收起桌面伴侣 (⌥Space)" : "唤醒桌面伴侣对话 (⌥Space)",
						click: () => {
							void setPetExpanded(!petExpanded);
						},
					},
					{
						label: "⚡ 立即主动洞察当前桌面",
						click: () => {
							void ambientCapturer.captureForCompanion({ forceRetryPermissions: true }).then((snap) =>
								evaluateAndPresentProactive(
									{
										triggerKind: "manual_scan",
										fingerprint: `manual:${Date.now()}`,
										priority: "high",
										recentTrail: proactiveDetector.getRecentTrail(),
										context: snap,
									},
									{ manual: true },
								),
							);
						},
					},
					{ type: "separator" },
					{
						label: "主动式 AI 感知",
						type: "checkbox",
						checked: proactiveDetector.isEnabled(),
						click: (item) => {
							proactiveDetector.setEnabled(item.checked);
							if (item.checked) proactiveDetector.snooze(0);
							writePetPrefs({ proactiveEnabled: item.checked });
							if (!item.checked) clearActiveProactiveNudge({ accepted: false });
							else broadcastProactiveMeta();
						},
					},
					{
						label: "👁️ 本地视觉读屏感知（Apple Vision OCR）",
						type: "checkbox",
						checked: visualPerceptionEnabled,
						click: (item) => {
							visualPerceptionEnabled = item.checked;
							writePetPrefs({ visualPerceptionEnabled });
							broadcastProactiveMeta();
						},
					},
					{
						label: isSnoozed ? "解除专注静默" : "专注静默 30 分钟",
						click: () => {
							proactiveDetector.snooze(isSnoozed ? 0 : 30);
							if (!isSnoozed) clearActiveProactiveNudge({ accepted: false });
							else broadcastProactiveMeta();
						},
					},
					{ type: "separator" },
					{
						label: "打开 AetherOS 主舞台",
						click: () => {
							if (IS_PET_COMPANION_PROCESS) {
								sendToMainProcess({
									type: "open_main_from_pet",
									...(isRealSessionId(lastActiveSessionId) ? { instanceId: lastActiveSessionId } : {}),
								});
								return;
							}
							focusOrCreateMainWindow(lastActiveSessionId);
						},
					},
					{ type: "separator" },
					{
						label: "隐藏桌宠",
						click: () => {
							writePetEnabledPref(false);
							if (IS_PET_COMPANION_PROCESS) {
								sendToMainProcess({ type: "pet_hidden" });
								hidePetWindow();
								app.exit(0);
								return;
							}
							hidePetWindow();
						},
					},
				]);
				menu.popup({ window: petWindowRef });
			}
			return true;
		}
		case "set_island_expanded":
		case "toggle_island_window":
		case "show_island_window":
		case "hide_island_window":
			return false;
		case "set_native_theme": {
			const mode = input.theme === "dark" || input.theme === "light" ? input.theme : "system";
			nativeTheme.themeSource = mode;
			if (typeof input.flavor === "string" && /^[a-z0-9-]{1,40}$/i.test(input.flavor)) {
				nativeSurfaceFlavor = input.flavor;
				for (const win of BrowserWindow.getAllWindows()) {
					if (!win.isDestroyed()) applyNativeSurface(win);
				}
			}
			const resolved = nativeTheme.shouldUseDarkColors ? "dark" : "light";
			broadcast("aether:theme-sync", resolved);
			sendToPetCompanion({ type: "theme_sync", mode: resolved });
			return true;
		}
		case "system_get_telemetry": {
			const totalBytes = totalmem(); const freeBytes = freemem();
			const memory = { totalGb: totalBytes / 1024 ** 3, freeGb: freeBytes / 1024 ** 3, usedGb: (totalBytes - freeBytes) / 1024 ** 3, usagePercent: (1 - freeBytes / totalBytes) * 100 };
			let disk: { totalGb: number; freeGb: number; usedGb: number; usagePercent: number } | undefined;
			try { const info = await statfs(app.getPath("home"), { bigint: true }); const total = Number(info.blocks * info.bsize); const free = Number(info.bavail * info.bsize); disk = { totalGb: total / 1024 ** 3, freeGb: free / 1024 ** 3, usedGb: (total - free) / 1024 ** 3, usagePercent: total ? (1 - free / total) * 100 : 0 }; } catch { /* Disk telemetry is optional. */ }
			return { cpu: { model: cpus()[0]?.model ?? "Unknown CPU", cores: cpus().length, loadAvg: loadavg() }, memory, ...(disk ? { disk } : {}) };
		}
		case "system_list_ports": {
			const result = spawnSync("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN"], { encoding: "utf8", timeout: 5000, maxBuffer: 2 * 1024 * 1024 });
			if (result.error || result.status !== 0) return [];
			const rows = result.stdout.trim().split(/\r?\n/).slice(1).flatMap((line) => {
				const parts = line.trim().split(/\s+/); const port = /:(\d+)\s+\(LISTEN\)/.exec(line)?.[1];
				if (!port || (typeof input.port === "number" && Number(port) !== input.port)) return [];
				return [{ command: parts[0] ?? "", pid: Number(parts[1] ?? 0), user: parts[2] ?? "", node: parts[8] ?? "", port: Number(port) }];
			});
			return rows;
		}
		case "system_kill_port": {
			const port = Number(input.port);
			if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid port");
			const result = spawnSync("lsof", ["-tiTCP:" + port, "-sTCP:LISTEN"], { encoding: "utf8", timeout: 5000 });
			const killed: number[] = [];
			for (const rawPid of (result.stdout ?? "").split(/\s+/)) { const pid = Number(rawPid); if (!Number.isInteger(pid) || pid < 2 || pid === process.pid) continue; try { process.kill(pid, "SIGTERM"); killed.push(pid); } catch { /* Process exited between lookup and signal. */ } }
			return { success: true, killed };
		}
		case "system_manage_clipboard": {
			if (input.action === "read") { const text = clipboard.readText(); return { text, hasImage: !clipboard.readImage().isEmpty(), length: text.length }; }
			if (input.action === "write" && typeof input.text === "string") { clipboard.writeText(input.text); return { ok: true, length: input.text.length }; }
			throw new Error("Clipboard action must be read or write with text");
		}
		case "system_get_active_app": {
			if (process.platform === "darwin") {
				const script = 'tell application "System Events"\nset frontApp to first application process whose frontmost is true\nset appName to name of frontApp\nset winTitle to ""\ntry\nset winTitle to name of front window of frontApp\nend try\nreturn appName & "|||" & winTitle\nend tell';
				const result = spawnSync("osascript", ["-e", script], { encoding: "utf8", timeout: 5000 });
				const [name, title] = (result.stdout ?? "").trim().split("|||");
				if (result.status === 0) return { name: name || "Finder", title: title || "" };
			}
			const window = BrowserWindow.getFocusedWindow();
			return { name: app.getName(), title: window?.getTitle() ?? "" };
		}
		case "system_capture_screen": {
			let image;
			if (input.target === "window") image = await (BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0])?.webContents.capturePage();
			else {
				const sources = await desktopCapturer.getSources({ types: ["screen"], thumbnailSize: { width: 2560, height: 1600 } });
				image = sources[0]?.thumbnail;
			}
			if (!image || image.isEmpty()) throw new Error("No screen image is available");
			const buffer = image.toPNG();
			const path = typeof input.savePath === "string" && input.savePath.trim() ? resolve(input.savePath) : join(app.getPath("temp"), `aether-screen-${Date.now()}.png`);
			await writeFile(path, buffer, { mode: 0o600 });
			return { path, dataUrl: image.toDataURL() };
		}
		case "toggle_hud_window": {
			const window = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
			if (!window) return false;
			if (window.isVisible()) window.hide(); else { window.show(); window.focus(); }
			return true;
		}
		case "notify_task_completed": {
			const settings = await requestDaemon("app", { op: { name: "get_app_settings" } }) as Record<string, unknown>;
			const threshold = Math.max(0, Number(settings.notificationThresholdSec ?? 5)) * 1000;
			if (input.force !== true && Number(input.durationMs ?? 0) < threshold) return false;
			return showDesktopNotification(typeof input.title === "string" ? input.title : "AetherOS", typeof input.message === "string" ? input.message : "任务已完成", () => {
				const window = BrowserWindow.getAllWindows().find((candidate) => !candidate.isDestroyed());
				if (!window) { createWindow(); return; }
				if (window.isMinimized()) window.restore();
				window.show();
				window.focus();
			});
		}
		case "save_media": {
			let bytes: Buffer;
			if (typeof input.data === "string" && input.data) {
				const encoded = input.data.includes(";base64,") ? input.data.slice(input.data.indexOf(";base64,") + 8) : input.data;
				bytes = Buffer.from(encoded, "base64");
			} else if (typeof input.url === "string") {
				const url = new URL(input.url);
				if (url.protocol !== "https:") throw new Error("Only HTTPS media URLs can be saved");
				const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
				if (!response.ok) throw new Error(`Media download failed: HTTP ${response.status}`);
				const array = await response.arrayBuffer();
				if (array.byteLength > 100 * 1024 * 1024) throw new Error("Media exceeds the 100 MB save limit");
				bytes = Buffer.from(array);
			} else throw new Error("save_media requires data or an HTTPS URL");
			if (!bytes.length) throw new Error("Media data is empty");
			const requestedName = typeof input.filename === "string" ? basename(input.filename) : "";
			const fallbackExt = typeof input.mimeType === "string" && input.mimeType.includes("png") ? ".png" : typeof input.mimeType === "string" && input.mimeType.includes("jpeg") ? ".jpg" : ".bin";
			const defaultPath = join(app.getPath("downloads"), requestedName || `aether-media-${Date.now()}${fallbackExt}`);
			const chosen = await dialog.showSaveDialog({ defaultPath });
			if (chosen.canceled || !chosen.filePath) return undefined;
			await writeFile(chosen.filePath, bytes, { mode: 0o600 });
			return chosen.filePath;
		}
		case "runtime_get_info": {
			const liveHealth = await requestDaemon("health", {}, 2_000).catch(() => undefined) as Record<string, unknown> | undefined;
			return getKernelRuntimeInfo({
				dataDir: daemonDataDir(),
				isPackaged: app.isPackaged,
				builtInDir: builtInKernelDir(),
				workspaceDir: workspaceKernelDir(),
				appVersion: app.getVersion(),
				envOverrideDir: process.env.AETHER_DAEMON_RUNTIME_DIR || process.env.AETHER_KERNEL_DIR,
				forceHotRuntime: process.env.AETHER_USE_HOT_RUNTIME === "1",
				activeKernel,
				liveHealth,
			});
		}
		case "runtime_check_update": {
			const liveHealth = await requestDaemon("health", {}, 2_000).catch(() => undefined) as Record<string, unknown> | undefined;
			const info = getKernelRuntimeInfo({
				dataDir: daemonDataDir(),
				isPackaged: app.isPackaged,
				builtInDir: builtInKernelDir(),
				workspaceDir: workspaceKernelDir(),
				appVersion: app.getVersion(),
				envOverrideDir: process.env.AETHER_DAEMON_RUNTIME_DIR || process.env.AETHER_KERNEL_DIR,
				forceHotRuntime: process.env.AETHER_USE_HOT_RUNTIME === "1",
				activeKernel,
				liveHealth,
			});
			return { hasUpdate: false, currentVersion: info.currentVersion };
		}
		case "runtime_download_apply":
			return { success: false, error: "当前版本暂未启用在线拉取，请使用本地离线包安装 (.zip) 或运行 yarn kernel:update" };
		case "runtime_install_local": {
			const zipPath = typeof input.zipPath === "string" ? input.zipPath.trim() : "";
			if (!zipPath) return { success: false, error: "请先选择本地内核更新包 (.zip)" };
			const emitProgress = (progress: KernelUpdateProgress) => {
				broadcast("aether:runtime-update-progress", progress);
			};
			const installed = await installKernelFromZip({
				zipPath,
				dataDir: daemonDataDir(),
				builtInDir: app.isPackaged ? builtInKernelDir() : workspaceKernelDir(),
				onProgress: emitProgress,
			});
			if (!installed.success || !installed.releaseId) {
				const error = installed.error ?? "本地内核包安装失败";
				emitProgress({ stage: "error", percent: 100, message: error });
				return { success: false, error };
			}
			failedHotReleaseIds.delete(installed.releaseId);
			emitProgress({ stage: "restarting", percent: 85, message: "正在平滑重启内核进程..." });
			try {
				daemonReady = daemonReady.catch(() => undefined).then(async () => {
					await stopDaemon();
					await daemonSupervisor.start();
				});
				await daemonReady;
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				emitProgress({ stage: "error", percent: 100, message: `重启内核失败: ${message}` });
				return { success: false, error: message };
			}
			if (failedHotReleaseIds.has(installed.releaseId)) {
				const error = "新内核启动失败，已自动回滚至稳定版本";
				emitProgress({ stage: "error", percent: 100, message: error });
				return { success: false, error };
			}
			emitProgress({ stage: "completed", percent: 100, message: `本地内核包已生效 (v${installed.version})！` });
			return { success: true, version: installed.version };
		}
		case "runtime_rollback": {
			const emitProgress = (progress: KernelUpdateProgress) => {
				broadcast("aether:runtime-update-progress", progress);
			};
			emitProgress({ stage: "restarting", percent: 50, message: "正在回滚至客户端内置内核并重启..." });
			const rollback = await rollbackHotKernel(kernelRuntimeRoot(daemonDataDir()), { toBuiltIn: true });
			if (!rollback.success) {
				const error = rollback.error ?? "回滚失败";
				emitProgress({ stage: "error", percent: 100, message: error });
				return { success: false, error };
			}
			try {
				daemonReady = daemonReady.catch(() => undefined).then(async () => {
					await stopDaemon();
					await daemonSupervisor.start();
				});
				await daemonReady;
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				emitProgress({ stage: "error", percent: 100, message: `回滚后重启失败: ${message}` });
				return { success: false, error: message };
			}
			emitProgress({ stage: "completed", percent: 100, message: "已成功回滚至客户端内置内核！" });
			return { success: true };
		}
		case "runtime_select_zip_file": {
			const result = await dialog.showOpenDialog({ properties: ["openFile"], filters: [{ name: "Zip archive", extensions: ["zip"] }] });
			return result.canceled ? null : result.filePaths[0] ?? null;
		}
		case "get_media_capabilities":
		case "get_video":
		case "get_tech_feed":
			return appOp(channel);
		case "generate_image":
		case "create_video":
			return appOp(channel, {}, 180_000);
		case "start_speech_recognition":
		case "stop_speech_recognition":
			return false;
		case "cloud_set_auth": return appOp("cloud_set_auth", {}, 180_000);
		case "cloud_clear_auth": return appOp("cloud_clear_auth");
		case "cloud_set_passphrase": return appOp("cloud_set_passphrase");
		case "cloud_clear_passphrase": return appOp("cloud_clear_passphrase");
		case "cloud_register_project": return appOp("cloud_register_project");
		case "cloud_sync_now": return appOp("cloud_sync_now", {}, 180_000);
		case "cloud_status": return appOp("cloud_status");
		case "get_safety_status": return appOp("get_safety_status");
		case "security_records":
		case "revoke_capability_grant":
		case "world_record_observation":
		case "world_get_entity":
		case "world_get_workspace_state":
		case "world_list_workspace_summaries":
		case "world_get_live_snapshot":
		case "world_list_observations":
		case "world_retention_list_policies":
		case "world_retention_upsert_policy":
		case "world_retention_delete_policy":
		case "world_link_identity":
		case "world_revoke_identity_link":
		case "list_runtime_events":
		case "runtime_trigger_list_rules":
		case "runtime_trigger_upsert_rule":
		case "runtime_trigger_delete_rule":
		case "list_gateway_executions":
			return appOp(channel);
		case "predict_next_message": return appOp("predict_next_message", input, 20_000);
		case "list_memory_index": {
			const result = await appOp("list_memory", { scope: input.scope === "global" ? "global" : "project" }) as { entries?: Array<Record<string, unknown>> };
			return (result.entries ?? []).map((entry) => {
				const type = typeof entry.type === "string" ? entry.type : "context";
				const key = typeof entry.key === "string" ? entry.key : "";
				const value = typeof entry.value === "string" ? entry.value : "";
				return `[${type}] ${key}: ${value}`;
			});
		}
		case "memory_meta": return appOp("memory_meta");
		case "get_memory_hub": return appOp("get_memory_hub");
		case "list_archived_memory": return appOp("list_archived_memory");
		case "maintain_memory": return appOp("maintain_memory");
		case "save_memory_handbook": return appOp("save_memory_handbook");
		case "trigger_memory_consolidation": return appOp("trigger_memory_consolidation");
		case "write_memory_entry": {
			const result = await appOp("write_memory_entry", { type: input.memoryType }) as { ok?: boolean };
			return result.ok === true;
		}
		case "delete_memory_entry": {
			const result = await appOp("delete_memory_entry", { type: input.memoryType }) as { deleted?: boolean };
			return result.deleted === true;
		}
		case "restore_archived_memory": return appOp("restore_archived_memory");
		case "install_conversation_package": return appOp("install_conversation_package", {}, 5 * 60_000);
		case "remove_conversation_package": return appOp("remove_conversation_package", {}, 5 * 60_000);
		case "set_package_enabled": return appOp("set_package_enabled");
		case "set_extension_enabled": return appOp("set_extension_enabled");
		case "install_skill": return appOp("install_skill");
		case "remove_skill": return appOp("remove_skill");
		case "read_skill_content": return appOp("read_skill_content");
		case "set_skill_enabled": return appOp("set_skill_enabled");
		case "import_skill_from_url": return appOp("import_skill_from_url", {}, 60_000);
		case "fetch_marketplace_repo": return appOp("fetch_marketplace_repo", {}, 30_000);
		case "get_marketplace_repos": return appOp("get_marketplace_repos");
		case "save_marketplace_repos": return appOp("save_marketplace_repos");
		case "compact_conversation": return appOp("compact_conversation");
		case "respond_conversation_ui": return appOp("respond_conversation_ui");
		case "create_conversation": {
			// Strict workspace isolation:
			// - Project sessions (`mode === "code"`) MUST specify an explicit project directory.
			// - General chats (`mode !== "code"`) ALWAYS live in the dedicated neutral chat workspace
			//   (`~/.aether/workspace`), never inheriting or modifying an unrelated user project.
			const isCodeMode = input.mode === "code";
			const requestedCwd = typeof input.cwd === "string" && input.cwd.trim() ? input.cwd.trim() : undefined;
			const cwd = isCodeMode
				? requestedCwd
				: await appOp("default_chat_workspace");
			if (typeof cwd !== "string" || !cwd.trim()) {
				throw new Error(isCodeMode ? "项目会话必须指定明确的项目目录" : "无法初始化默认对话工作目录");
			}
			const created = await requestDaemon("create_session", {
				cwd,
				mode: isCodeMode ? "code" : "chat",
				...(typeof input.label === "string" ? { name: input.label } : {}),
				...(typeof input.inMemory === "boolean" ? { inMemory: input.inMemory } : {}),
				...(input.ephemeral === true ? { ephemeral: true } : {}),
			}) as { sessionId?: string; session?: Record<string, unknown> };
			const id = created?.sessionId;
			if (!id) throw new Error("Node daemon created a session without an ID");
			// Ephemeral sessions are excluded from `list_sessions`, so the daemon returns
			// the created row directly; only persistent sessions can be looked up there.
			const session = created?.session
				?? (await requestDaemon("list_sessions") as { sessions?: Array<Record<string, unknown>> }).sessions?.find((row) => row.sessionId === id);
			if (!session) throw new Error("Node daemon did not return the created session");
			if (input.ephemeral === true || input.pet === true) nonUserSessionIds.add(id);
			return { id, sessionId: id, status: "stopped", mode: input.mode === "code" ? "code" : "work", cwd: session.cwd, label: session.name, createdAt: session.createdAt, lastSeenAt: session.updatedAt };
		}
		case "rename_conversation":
			if (!sessionId || typeof input.name !== "string") throw new Error("rename_conversation requires instanceId and name");
			await requestDaemon("rename_session", { sessionId, name: input.name });
			return { id: sessionId, sessionId, status: "stopped", mode: "work", label: input.name };
		case "fork_conversation": {
			const sourceSessionId = typeof input.sourceInstanceId === "string" && input.sourceInstanceId.trim()
				? input.sourceInstanceId.trim()
				: sessionId;
			if (!sourceSessionId) throw new Error("fork_conversation requires sourceInstanceId");
			const forked = await requestDaemon("fork_session", {
				sourceSessionId,
				...(typeof input.upToEntryId === "string" && input.upToEntryId.trim() ? { upToEntryId: input.upToEntryId.trim() } : {}),
				...(input.excludeTarget === true ? { excludeTarget: true } : {}),
				...(typeof input.name === "string" && input.name.trim() ? { name: input.name.trim() } : {}),
			}) as { sessionId?: string; session?: Record<string, unknown>; copiedEntries?: number };
			const id = forked?.sessionId;
			const session = forked?.session;
			if (!id || !session) throw new Error("Node daemon failed to fork conversation");
			return {
				id,
				sessionId: id,
				status: "stopped",
				mode: session.mode === "code" ? "code" : "work",
				cwd: session.cwd,
				label: session.name,
				createdAt: session.createdAt,
				lastSeenAt: session.updatedAt,
				copiedEntries: forked.copiedEntries ?? 0,
			};
		}
		case "set_conversation_workspace":
			if (!sessionId || typeof input.cwd !== "string") throw new Error("set_conversation_workspace requires instanceId and cwd");
			await requestDaemon("update_session_workspace", { sessionId, cwd: input.cwd });
			return { ok: true, cwd: input.cwd };
		case "delete_conversation":
			if (!sessionId) throw new Error("delete_conversation requires instanceId");
			subscriptionAcks.delete(sessionId);
			conversationSockets.get(sessionId)?.destroy();
			nonUserSessionIds.delete(sessionId);
			return requestDaemon("delete_session", { sessionId }).then(() => true);
		case "send_message":
			if (typeof input.message !== "string") throw new Error("send_message requires message");
			if (isRealSessionId(sessionId)) {
				// A perception session answers the pet bubble; it must not hijack the
				// user's active conversation or the selected chat in the main window.
				if (!nonUserSessionIds.has(sessionId)) {
					lastActiveSessionId = sessionId;
					if (USE_ISOLATED_MAC_PET_PROCESS) sendToPetCompanion({ type: "select_conversation", instanceId: sessionId });
				}
				await subscribeConversation(sessionId);
			}
			return rpc("prompt", {
				message: input.message,
				...(Array.isArray(input.images) ? { images: input.images } : {}),
				...(typeof input.submissionId === "string" ? { submissionId: input.submissionId } : {}),
				...(typeof input.sessionName === "string" && input.sessionName.trim() ? { sessionName: input.sessionName.trim() } : {}),
				...(input.whenBusy === "queue" || input.whenBusy === "steer" ? { whenBusy: input.whenBusy } : {}),
			});
		case "retry_last_turn":
			if (isRealSessionId(sessionId)) {
				await subscribeConversation(sessionId);
			}
			return rpc("retry", {
				...(typeof input.submissionId === "string" ? { submissionId: input.submissionId } : {}),
				...(typeof input.targetEntryId === "string" ? { targetEntryId: input.targetEntryId } : {}),
			});
		case "abort_conversation": {
			const result = await rpc("abort", { ...(typeof input.reason === "string" ? { reason: input.reason } : {}) });
			return (result as { aborted?: boolean })?.aborted === true;
		}
		case "steer_conversation":
			if (typeof input.message !== "string") throw new Error("steer_conversation requires message");
			return rpc("steer", { message: input.message, ...(Array.isArray(input.images) ? { images: input.images } : {}) });
		case "follow_up_conversation":
			if (typeof input.message !== "string") throw new Error("follow_up_conversation requires message");
			return rpc("follow_up", { message: input.message, ...(Array.isArray(input.images) ? { images: input.images } : {}) });
		case "task_run_events": return appOp("task_run_events");
		case "set_global_kill_switch": return appOp("set_global_kill_switch");
		case "swarm_adopt": return appOp("swarm_adopt");
		case "swarm_discard": return appOp("swarm_discard");
		case "swarm_activity": return appOp("swarm_activity");
		case "swarm_worktrees": return appOp("swarm_worktrees");
		case "swarm_adoptions": return appOp("swarm_adoptions");
		case "list_superagent_worker_profiles": return appOp("list_superagent_worker_profiles");
		case "save_superagent_worker_profiles": return appOp("save_superagent_worker_profiles");
		default: throw new Error(`unsupported desktop channel: ${channel} (not implemented by Node daemon)`);
	}
});
ipcMain.on("aether:listen", (event: IpcMainEvent, channel: string) => {
	if (!eventChannels.has(channel)) return;
	const senderId = event.sender.id;
	if (!registeredListenerSenders.has(senderId)) {
		registeredListenerSenders.add(senderId);
		event.sender.once("destroyed", () => {
			registeredListenerSenders.delete(senderId);
			listeners.clearSender(senderId);
		});
	}
	listeners.add(senderId, channel);
	if (channel === "aether:conversation-event" && !IS_PET_COMPANION_PROCESS) {
		// The daemon can deliver a pending approval before React has registered its
		// listener. Keep it in the main process and replay it directly when the
		// renderer subscribes; reconnecting the global socket here races the daemon's
		// per-socket delivery bookkeeping and can lose the replay.
		for (const pending of pendingJevConfirmations.values()) {
			event.sender.send("aether:event", { channel, payload: pending });
		}
	}
	if (channel === "aether:daemon-status") {
		event.sender.send("aether:event", { channel, payload: daemonStatus });
	} else if (channel === "aether:theme-sync") {
		event.sender.send("aether:event", { channel, payload: nativeTheme.shouldUseDarkColors ? "dark" : "light" });
	}
});
ipcMain.on("aether:unlisten", (event: IpcMainEvent, channel: string) => {
	listeners.remove(event.sender.id, channel);
});
ipcMain.on("aether:emit", (_event, channel: string, payload: unknown) => {
	if (channel === "aether:select-conversation") {
		const selected = typeof payload === "string" ? payload : (payload as { instanceId?: string } | null)?.instanceId;
		if (isRealSessionId(selected)) {
			lastActiveSessionId = selected;
			if (IS_PET_COMPANION_PROCESS) sendToMainProcess({ type: "select_conversation", instanceId: selected });
			else if (USE_ISOLATED_MAC_PET_PROCESS) sendToPetCompanion({ type: "select_conversation", instanceId: selected });
		}
		broadcast(channel, payload);
	}
});

app.commandLine.appendSwitch("disable-background-networking");
app.commandLine.appendSwitch("disable-component-update");
app.commandLine.appendSwitch("disable-domain-reliability");
app.commandLine.appendSwitch("disable-sync");
app.commandLine.appendSwitch("js-flags", "--max-old-space-size=512");

app.whenReady().then(() => {
	const petPrefs = readPetPrefs();
	if (IS_PET_COMPANION_PROCESS) {
		proactiveDetector.setEnabled(petPrefs.proactiveEnabled);
		visualPerceptionEnabled = petPrefs.visualPerceptionEnabled;
		preferenceLearner = new ProactivePreferenceLearner(readProactivePreferenceStats());
		macAppInspector = createMacAppInspector(SHARED_USER_DATA_DIR);
		macAppInspector.warmUp();
		visionOcr = createMacVisionOcr(SHARED_USER_DATA_DIR);
		visionOcr.warmUp();
		bindPetCompanionProcessIpc();
		createPetWindow();
		void connectPetToExistingDaemon();
		return;
	}

	createWindow();
	if (USE_ISOLATED_MAC_PET_PROCESS) {
		if (petPrefs.enabled) {
			startIsolatedPetCompanion();
		}
	} else {
		proactiveDetector.setEnabled(petPrefs.proactiveEnabled);
		visualPerceptionEnabled = petPrefs.visualPerceptionEnabled;
		preferenceLearner = new ProactivePreferenceLearner(readProactivePreferenceStats());
		macAppInspector = createMacAppInspector(SHARED_USER_DATA_DIR);
		macAppInspector.warmUp();
		visionOcr = createMacVisionOcr(SHARED_USER_DATA_DIR);
		visionOcr.warmUp();
		if (petPrefs.enabled) {
			createPetWindow();
		}
	}

	const triggerShortcutToggle = () => {
		if (USE_ISOLATED_MAC_PET_PROCESS) {
			if (!isPetActive()) {
				writePetEnabledPref(true);
				startIsolatedPetCompanion({ expandOnReady: true });
			} else {
				sendToPetCompanion({ type: "toggle_pet_expanded" });
			}
			return;
		}
		void setPetExpanded(!petExpanded);
	};
	try {
		const summoned = globalShortcut.register("Alt+Space", triggerShortcutToggle);
		if (!summoned) {
			globalShortcut.register("CommandOrControl+Shift+A", triggerShortcutToggle);
		}
	} catch {
		// Global shortcut registration is best-effort
	}
	daemonReady = daemonSupervisor.start();
	void daemonReady.catch((error: unknown) => {
		console.error(`Could not start Node daemon: ${String(error)}`);
	});
	app.on("activate", () => {
		if (!mainWindowRef || mainWindowRef.isDestroyed()) createWindow();
		else { mainWindowRef.show(); mainWindowRef.focus(); }
	});
});
app.on("will-quit", () => {
	if (!IS_PET_COMPANION_PROCESS) {
		try { globalShortcut.unregisterAll(); } catch { /* ignore */ }
	}
});
app.on("before-quit", () => {
	hidePetWindow();
	if (!IS_PET_COMPANION_PROCESS) {
		stopIsolatedPetCompanion();
	}
});
app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit(); });
app.on("before-quit", () => {
	for (const socket of conversationSockets.values()) socket.destroy();
	conversationSockets.clear();
	if (!IS_PET_COMPANION_PROCESS) {
		daemonSupervisor.stop();
		daemon?.kill("SIGTERM");
	}
});
