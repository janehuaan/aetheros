import { randomUUID } from "node:crypto";
import { mkdir, stat } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { platform } from "node:os";
import { join, resolve } from "node:path";
import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { dataDir } from "../paths.js";
import { execFileBounded } from "../bounded-io.js";
import { authorizeAction, claimActionAuthorizationExecutable, digestActionArguments, updateActionAuthorization } from "../authorization-ops.js";

export const GUI_TOOL_INFOS = [
	{
		name: "gui_screenshot",
		label: "Capture a screenshot",
		description:
			"Capture the current screen, a window, or a region to a PNG file and return the saved path plus the display scale factor. Screenshots are in backing-store pixels; divide pixel coordinates by screenScale before passing them to gui_click, which uses logical points. Use it to see what is on screen before or after GUI actions.",
		promptSnippet: "Capture a screenshot of the current screen",
	},
	{
		name: "gui_click",
		label: "Click at screen coordinates",
		description:
			"Click the mouse at logical screen coordinates (not screenshot pixels). Supports left and double clicks on the frontmost application UI.",
		promptSnippet: "Click the mouse at screen coordinates",
	},
	{
		name: "gui_type",
		label: "Type text into the focused application",
		description:
			"Type text into the currently focused application via keyboard events. Newlines are sent as Return key presses.",
		promptSnippet: "Type text into the focused application",
	},
	{
		name: "gui_key",
		label: "Press a key",
		description:
			"Press a named key (return, tab, escape, up, down, left, right, space, delete, home, end, f1-f12) or a single character, with optional modifiers (command, option, control, shift).",
		promptSnippet: "Press a named key with optional modifiers",
	},
] as const;

const KEY_CODES: Record<string, number> = {
	return: 36,
	tab: 48,
	escape: 53,
	space: 49,
	delete: 51,
	forwarddelete: 117,
	up: 126,
	down: 125,
	left: 123,
	right: 124,
	home: 115,
	end: 119,
	pageup: 116,
	pagedown: 121,
	f1: 122,
	f2: 120,
	f3: 99,
	f4: 118,
	f5: 96,
	f6: 97,
	f7: 98,
	f8: 100,
	f9: 101,
	f10: 109,
	f11: 103,
	f12: 111,
};

const MODIFIERS = new Set(["command", "option", "control", "shift"]);

/** Build the AppleScript `click at` body for a screen point; coordinates must be non-negative integers. */
export function buildClickScript(x: number, y: number, button: "left" | "double" = "left"): string {
	if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0) {
		throw new Error("Click coordinates must be non-negative integers");
	}
	const click = `click at {${x}, ${y}}`;
	if (button === "double") {
		return [
			'tell application "System Events"',
			`\t${click}`,
			"\tdelay 0.08",
			`\t${click}`,
			"end tell",
		].join("\n");
	}
	return `tell application "System Events"\n\t${click}\nend tell`;
}

/**
 * Build the AppleScript that types text into the focused application. The text
 * arrives as `osascript`'s first argument, so quotes, backslashes, and non-ASCII
 * content need no escaping, and each newline becomes a Return key press.
 */
export function buildKeystrokeScript(): string {
	return [
		"on run argv",
		"\tset typedText to item 1 of argv",
		"\tset previousDelimiters to AppleScript's text item delimiters",
		"\tset AppleScript's text item delimiters to linefeed",
		"\tset typedSegments to text items of typedText",
		"\tset AppleScript's text item delimiters to previousDelimiters",
		'\ttell application "System Events"',
		"\t\trepeat with segmentIndex from 1 to count of typedSegments",
		"\t\t\tif segmentIndex > 1 then key code 36",
		"\t\t\tset segmentText to item segmentIndex of typedSegments",
		'\t\t\tif segmentText is not "" then keystroke segmentText',
		"\t\tend repeat",
		"\tend tell",
		"end run",
	].join("\n");
}

/** Build the `key code` script for a named key with optional modifiers; throws on unknown keys. */
export function buildKeyScript(key: string, modifiers: string[] = []): string {
	const normalized = key.trim().toLowerCase();
	const code = KEY_CODES[normalized];
	if (code === undefined) {
		throw new Error(`Unsupported key: ${key}`);
	}
	const modClause = modifiers.length ? ` using {${modifiers.map((m) => `${m} down`).join(", ")}}` : "";
	return `tell application "System Events"\n\tkey code ${code}${modClause}\nend tell`;
}

/** Build `screencapture` argv for a full-screen, region, or window capture. */
export function buildScreencaptureArgs(params: { region?: { x: number; y: number; width: number; height: number }; windowId?: number; outPath: string }): string[] {
	if (params.windowId !== undefined && (!Number.isInteger(params.windowId) || params.windowId < 1)) {
		throw new Error("windowId must be a positive integer");
	}
	const args: string[] = ["-x"];
	if (params.windowId !== undefined) {
		args.push(`-l${params.windowId}`);
	}
	if (params.region) {
		const { x, y, width, height } = params.region;
		args.push(`-R${x},${y},${width},${height}`);
	}
	args.push(params.outPath);
	return args;
}

function macosOnlyError() {
	return {
		content: [{ type: "text" as const, text: "This tool is only available on macOS." }],
		details: undefined,
		isError: true,
	};
}

/**
 * Point coordinates follow the System Events / CGEvent logical space, while screencapture produces
 * backing-store pixels; on a 2x Retina display a screenshot pixel fed back as a click coordinate
 * lands at half the intended position.
 */
export function screenScalePercent(scale: number): number {
	const percent = Math.round(scale * 100);
	if (!Number.isFinite(percent) || percent < 100) throw new Error(`Unsupported screen scale factor: ${scale}`);
	return percent;
}

/** Turn the integer percent reported by the scale script back into a scale factor, falling back to 1. */
export function parseScreenScale(stdout: string): number {
	const percent = Number.parseInt(stdout.trim(), 10);
	return Number.isFinite(percent) && percent >= 100 ? percent / 100 : 1;
}

/** Build the AppleScript that reports the primary display's backing scale factor as an integer percent. */
export function buildScreenScaleScript(): string {
	return [
		'set pixelSize to do shell script "system_profiler SPDisplaysDataType 2>/dev/null | awk \'/Resolution/ {print $2; exit}\'"',
		"if pixelSize is \"\" then return \"100\"",
		'set pixelWidth to (do shell script "echo " & quoted form of pixelSize & " | cut -dx -f1") as integer',
		'tell application "Finder"',
		"\tset logicalWidth to item 3 of (get bounds of window of desktop)",
		"end tell",
		"if logicalWidth is 0 then return \"100\"",
		"return (((pixelWidth + (logicalWidth div 2)) div logicalWidth) * 100) as integer as text",
	].join("\n");
}

/** Scale a captured PNG and everything measured on it back into click coordinates in one step. */
export function toPointCoordinates(pixelX: number, pixelY: number, scale: number): { x: number; y: number } {
	if (!Number.isFinite(scale) || scale <= 0) throw new Error(`Unsupported screen scale factor: ${scale}`);
	return { x: Math.round(pixelX / scale), y: Math.round(pixelY / scale) };
}

export function buildOsascriptArgs(script: string, text?: string): string[] {
	return text === undefined ? ["-e", script] : ["-e", script, text];
}

export function createGuiTools(
	cwd: string,
	mandateId: string | (() => string),
): ToolDefinition[] {
	const resolveMandateId = typeof mandateId === "function" ? mandateId : () => mandateId;
	const resourcePath = () => {
		try {
			return realpathSync.native(cwd);
		} catch {
			return resolve(cwd);
		}
	};
	const readScreenScale = async (signal?: AbortSignal): Promise<number> => {
		try {
			const { stdout } = await execFileBounded("/usr/bin/osascript", ["-e", buildScreenScaleScript()], { timeout: 5000, ...(signal ? { signal } : {}) });
			return parseScreenScale(stdout);
		} catch {
			return 1;
		}
	};

	const screenshotParams = Type.Object({
		region: Type.Optional(Type.Object({
			x: Type.Integer({ minimum: 0 }),
			y: Type.Integer({ minimum: 0 }),
			width: Type.Integer({ minimum: 1, maximum: 10000 }),
			height: Type.Integer({ minimum: 1, maximum: 10000 }),
		})),
		windowId: Type.Optional(Type.Integer({ minimum: 1 })),
	});
	const guiScreenshot: ToolDefinition<typeof screenshotParams> = {
		...GUI_TOOL_INFOS[0],
		parameters: screenshotParams,
		execute: async (_callId, params, signal) => {
			if (platform() !== "darwin") return macosOnlyError();
			signal?.throwIfAborted();
			const authorization = authorizeAction({
				mandateId: resolveMandateId(),
				capability: "system.screen.capture",
				action: "tool:gui_screenshot",
				resource: resourcePath(),
				argumentsDigest: digestActionArguments(JSON.stringify(params ?? {})),
			});
			if (!authorization.allowed) {
				return { content: [{ type: "text", text: `Screenshot denied: ${authorization.reason}` }], details: undefined, isError: true };
			}
			try {
				updateActionAuthorization(authorization.authorizationId, "authorized", "Screen capture grant accepted");
				claimActionAuthorizationExecutable(authorization.authorizationId);
				const dir = join(dataDir, "gui", "screenshots");
				await mkdir(dir, { recursive: true });
				const outPath = join(dir, `screenshot-${Date.now()}-${randomUUID().slice(0, 8)}.png`);
				const args = buildScreencaptureArgs({
					outPath,
					...(params.region ? { region: params.region } : {}),
					...(params.windowId !== undefined ? { windowId: params.windowId } : {}),
				});
				await execFileBounded("/usr/sbin/screencapture", args, { timeout: 8000, signal });
				const info = await stat(outPath);
				const screenScale = await readScreenScale(signal);
				updateActionAuthorization(authorization.authorizationId, "succeeded", `Captured screenshot to ${outPath}`);
				return {
					content: [{ type: "text", text: JSON.stringify({ captured: true, path: outPath, bytes: info.size, screenScale }, null, 2) }],
					details: undefined,
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				updateActionAuthorization(authorization.authorizationId, "failed", message);
				return { content: [{ type: "text", text: message }], details: undefined, isError: true };
			}
		},
	};

	const clickParams = Type.Object({
		x: Type.Integer({ minimum: 0, maximum: 20000 }),
		y: Type.Integer({ minimum: 0, maximum: 20000 }),
		button: Type.Optional(Type.Union([Type.Literal("left"), Type.Literal("double")])),
	});
	const guiClick: ToolDefinition<typeof clickParams> = {
		...GUI_TOOL_INFOS[1],
		parameters: clickParams,
		execute: async (_callId, params, signal) => {
			if (platform() !== "darwin") return macosOnlyError();
			signal?.throwIfAborted();
			const authorization = authorizeAction({
				mandateId: resolveMandateId(),
				capability: "system.ui.control",
				action: "tool:gui_click",
				resource: resourcePath(),
				argumentsDigest: digestActionArguments(JSON.stringify(params ?? {})),
			});
			if (!authorization.allowed) {
				return { content: [{ type: "text", text: `Click denied: ${authorization.reason}` }], details: undefined, isError: true };
			}
			try {
				updateActionAuthorization(authorization.authorizationId, "authorized", "UI control grant accepted");
				claimActionAuthorizationExecutable(authorization.authorizationId);
				const script = buildClickScript(params.x, params.y, params.button ?? "left");
				await execFileBounded("/usr/bin/osascript", ["-e", script], { timeout: 5000, signal });
				updateActionAuthorization(authorization.authorizationId, "succeeded", `Clicked at (${params.x}, ${params.y})`);
				return {
					content: [{ type: "text", text: JSON.stringify({ clicked: true, x: params.x, y: params.y, button: params.button ?? "left" }, null, 2) }],
					details: undefined,
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				updateActionAuthorization(authorization.authorizationId, "failed", message);
				return { content: [{ type: "text", text: message }], details: undefined, isError: true };
			}
		},
	};

	const typeParams = Type.Object({
		text: Type.String({ minLength: 1, maxLength: 2000 }),
	});
	const guiType: ToolDefinition<typeof typeParams> = {
		...GUI_TOOL_INFOS[2],
		parameters: typeParams,
		execute: async (_callId, params, signal) => {
			if (platform() !== "darwin") return macosOnlyError();
			signal?.throwIfAborted();
			const authorization = authorizeAction({
				mandateId: resolveMandateId(),
				capability: "system.ui.control",
				action: "tool:gui_type",
				resource: resourcePath(),
				argumentsDigest: digestActionArguments(JSON.stringify(params ?? {})),
			});
			if (!authorization.allowed) {
				return { content: [{ type: "text", text: `Type denied: ${authorization.reason}` }], details: undefined, isError: true };
			}
			try {
				updateActionAuthorization(authorization.authorizationId, "authorized", "UI control grant accepted");
				claimActionAuthorizationExecutable(authorization.authorizationId);
				await execFileBounded("/usr/bin/osascript", buildOsascriptArgs(buildKeystrokeScript(), params.text), { timeout: 10000, signal });
				updateActionAuthorization(authorization.authorizationId, "succeeded", `Typed ${params.text.length} characters`);
				return {
					content: [{ type: "text", text: JSON.stringify({ typed: true, characters: params.text.length }, null, 2) }],
					details: undefined,
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				updateActionAuthorization(authorization.authorizationId, "failed", message);
				return { content: [{ type: "text", text: message }], details: undefined, isError: true };
			}
		},
	};

	const keyParams = Type.Object({
		key: Type.String({ minLength: 1, maxLength: 32 }),
		modifiers: Type.Optional(Type.Array(Type.Union([
			Type.Literal("command"),
			Type.Literal("option"),
			Type.Literal("control"),
			Type.Literal("shift"),
		]))),
	});
	const guiKey: ToolDefinition<typeof keyParams> = {
		...GUI_TOOL_INFOS[3],
		parameters: keyParams,
		execute: async (_callId, params, signal) => {
			if (platform() !== "darwin") return macosOnlyError();
			signal?.throwIfAborted();
			const authorization = authorizeAction({
				mandateId: resolveMandateId(),
				capability: "system.ui.control",
				action: "tool:gui_key",
				resource: resourcePath(),
				argumentsDigest: digestActionArguments(JSON.stringify(params ?? {})),
			});
			if (!authorization.allowed) {
				return { content: [{ type: "text", text: `Key press denied: ${authorization.reason}` }], details: undefined, isError: true };
			}
			try {
				const script = buildKeyScript(params.key, params.modifiers ?? []);
				updateActionAuthorization(authorization.authorizationId, "authorized", "UI control grant accepted");
				claimActionAuthorizationExecutable(authorization.authorizationId);
				await execFileBounded("/usr/bin/osascript", ["-e", script], { timeout: 5000, signal });
				updateActionAuthorization(authorization.authorizationId, "succeeded", `Pressed ${params.key}`);
				return {
					content: [{ type: "text", text: JSON.stringify({ pressed: true, key: params.key }, null, 2) }],
					details: undefined,
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				updateActionAuthorization(authorization.authorizationId, "failed", message);
				return { content: [{ type: "text", text: message }], details: undefined, isError: true };
			}
		},
	};

	return [guiScreenshot, guiClick, guiType, guiKey];
}
