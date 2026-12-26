/**
 * AetherOS Desktop Theme Manager
 *
 * Two axes:
 *   - mode:    system / light / dark (persisted as "aether-theme").
 *   - surface: clear / fog — the Soft Ambient frosted material. Fog is a
 *     light-mode material: in dark mode the attribute is stripped but the
 *     preference is kept, so toggling back to light restores it
 *     (persisted as "aether-surface").
 *
 * The app used to ship eight curated colour "flavors"; those are gone.
 * Fixed default flavor attributes are still written so the existing
 * stylesheet keeps its default look.
 */

import { useEffect, useState } from "react";
import { desktopApi } from "../api";

export type ThemeMode = "system" | "dark" | "light";
export type SurfaceName = "clear" | "fog";

export const THEME_MODE_STORAGE_KEY = "aether-theme";
export const THEME_SURFACE_STORAGE_KEY = "aether-surface";
export const THEME_CHANGED_EVENT = "aether:theme-changed";

/** CSS still keys its default palette off this attribute; keep it fixed. */
export function defaultFlavorForMode(mode: "dark" | "light"): "dark-default" | "light-default" {
	return mode === "dark" ? "dark-default" : "light-default";
}

/**
 * Native flavor string sent with set_native_theme. "fog" asks the electron
 * shell for native under-window vibrancy (macOS) / acrylic (Windows) while
 * the renderer paints the Soft Ambient material.
 */
export function surfaceFlavorFor(mode: "dark" | "light", surface: SurfaceName): string {
	if (mode === "light" && surface === "fog") return "fog";
	return defaultFlavorForMode(mode);
}

export interface ThemeConfig {
	mode: ThemeMode;
	surface?: SurfaceName;
}

/**
 * Resolves the effective mode ('dark' or 'light') based on the current mode and OS preference.
 */
export function resolveEffectiveMode(mode: ThemeMode): "dark" | "light" {
	if (mode === "dark") return "dark";
	if (mode === "system" && typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: dark)").matches) return "dark";
	return "light";
}

function readStoredSurface(): SurfaceName {
	if (typeof window === "undefined") return "clear";
	try {
		return window.localStorage.getItem(THEME_SURFACE_STORAGE_KEY) === "fog" ? "fog" : "clear";
	} catch {
		return "clear";
	}
}

/**
 * Reads current theme configuration from storage or defaults.
 */
export function getStoredThemeConfig(): ThemeConfig {
	if (typeof window === "undefined") {
		return { mode: "light" };
	}

	let mode: ThemeMode = "light";
	const rawMode = window.localStorage.getItem(THEME_MODE_STORAGE_KEY);
	if (rawMode === "system" || rawMode === "dark" || rawMode === "light") {
		mode = rawMode;
	}

	return { mode, surface: readStoredSurface() };
}

/**
 * Applies the theme attributes to the HTML document element and syncs with the native shell.
 * Surface preference is preserved when the caller passes only a mode.
 */
export function applyTheme(config: ThemeConfig): void {
	if (typeof document === "undefined") return;

	const effectiveMode = resolveEffectiveMode(config.mode);
	const surface: SurfaceName = config.surface ?? readStoredSurface();
	const html = document.documentElement;

	// Fog is a light-mode material; dark always renders the clear surface.
	const effectiveSurface: SurfaceName = effectiveMode === "light" ? surface : "clear";

	const modeChanged = html.getAttribute("data-theme") !== effectiveMode;
	const surfaceChanged = (html.getAttribute("data-surface") ?? null) !== (effectiveSurface === "fog" ? "fog" : null);
	if (!modeChanged && !surfaceChanged) {
		return;
	}

	// 1. Set DOM attributes
	html.setAttribute("data-theme", effectiveMode);
	if (effectiveSurface === "fog") html.setAttribute("data-surface", "fog");
	else html.removeAttribute("data-surface");
	if (effectiveMode === "dark") {
		html.classList.add("dark");
		html.classList.remove("light");
	} else {
		html.classList.add("light");
		html.classList.remove("dark");
	}

	// 2. Persist to localStorage
	try {
		window.localStorage.setItem(THEME_MODE_STORAGE_KEY, config.mode);
		window.localStorage.setItem(THEME_SURFACE_STORAGE_KEY, surface);
	} catch {}

	// 3. Dispatch DOM event
	try {
		window.dispatchEvent(
			new CustomEvent(THEME_CHANGED_EVENT, {
				detail: { mode: config.mode, effectiveMode, surface: effectiveSurface },
			}),
		);
	} catch {}
}

/**
 * Sets new theme configuration, applies it, persists to backend settings,
 * and informs the native shell (which owns vibrancy / acrylic).
 */
export function setThemeConfig(patch: Partial<ThemeConfig>): ThemeConfig {
	const current = getStoredThemeConfig();
	const nextConfig: ThemeConfig = { mode: patch.mode ?? current.mode, surface: patch.surface ?? current.surface };

	applyTheme(nextConfig);

	const effectiveMode = resolveEffectiveMode(nextConfig.mode);
	const flavor = surfaceFlavorFor(effectiveMode, nextConfig.surface ?? "clear");

	// Persist to localStorage
	try {
		window.localStorage.setItem(THEME_MODE_STORAGE_KEY, nextConfig.mode);
		window.localStorage.setItem(THEME_SURFACE_STORAGE_KEY, nextConfig.surface ?? "clear");
	} catch {}

	// Persist to backend settings & broadcast across windows
	try {
		if (desktopApi?.updateAppSettings) {
			desktopApi.updateAppSettings({ theme: nextConfig.mode, themeFlavor: flavor }).catch(() => {});
		}
		if (desktopApi?.setNativeTheme) {
			desktopApi.setNativeTheme(nextConfig.mode, flavor).catch(() => {});
		}
	} catch {}

	return nextConfig;
}

/**
 * Toggles between Dark and Light mode.
 */
export function toggleThemeMode(): ThemeConfig {
	const current = getStoredThemeConfig();
	const effective = resolveEffectiveMode(current.mode);
	const nextMode: ThemeMode = effective === "dark" ? "light" : "dark";
	return setThemeConfig({ mode: nextMode });
}

let initialized = false;

if (typeof window !== "undefined") {
	(window as unknown as { __aetherTheme?: unknown }).__aetherTheme = {
		setThemeConfig,
		getStoredThemeConfig,
		toggleThemeMode,
	};
}

/**
 * Initializes the theme system: applies current theme and listens to OS appearance changes.
 */
export function initTheme(): void {
	if (initialized || typeof window === "undefined") return;
	initialized = true;

	const config = getStoredThemeConfig();
	applyTheme(config);

	// Tell the native shell which material to use (vibrancy / acrylic live in
	// the electron main process, not the renderer).
	try {
		const effectiveMode = resolveEffectiveMode(config.mode);
		desktopApi.setNativeTheme?.(effectiveMode, surfaceFlavorFor(effectiveMode, config.surface ?? "clear")).catch(() => {});
	} catch {}

	// Listen to OS appearance changes if in system mode
	if (typeof window !== "undefined" && window.matchMedia) {
		const mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
		const handler = () => {
			const current = getStoredThemeConfig();
			if (current.mode === "system") {
				applyTheme(current);
				try {
					const effective = resolveEffectiveMode(current.mode);
					desktopApi.setNativeTheme?.(effective, surfaceFlavorFor(effective, current.surface ?? "clear")).catch(() => {});
				} catch {}
			}
		};

		if (mediaQuery.addEventListener) {
			mediaQuery.addEventListener("change", handler);
		} else {
			mediaQuery.addListener?.(handler);
		}
	}

	// Follow theme changes made in the other window. The island is a separate
	// webview that never mounts the theme hook, so initTheme() owns this.
	const handleStorage = (e: StorageEvent) => {
		if (e.key === THEME_MODE_STORAGE_KEY || e.key === THEME_SURFACE_STORAGE_KEY) {
			applyTheme(getStoredThemeConfig());
		}
	};
	window.addEventListener("storage", handleStorage);

	desktopApi.onThemeSync?.((payload) => {
		const mode = typeof payload === "string" ? payload : payload?.mode;
		if (mode === "dark" || mode === "light" || mode === "system") applyTheme({ mode });
	});

	// In desktop environment, align theme settings from app_settings.json on startup
	try {
		if (desktopApi?.getAppSettings) {
			desktopApi.getAppSettings().then((settings) => {
				if (settings?.theme) {
					applyTheme({ mode: (settings.theme as ThemeMode) || "system" });
				}
			}).catch(() => {});
		}
	} catch {}
}

/**
 * React hook for consuming and updating the theme.
 */
export function useTheme() {
	const [theme, setTheme] = useState<ThemeConfig>(getStoredThemeConfig);
	const [effectiveMode, setEffectiveMode] = useState<"dark" | "light">(() =>
		resolveEffectiveMode(getStoredThemeConfig().mode),
	);

	useEffect(() => {
		const handleThemeChanged = (event: Event) => {
			const custom = event as CustomEvent<{
				mode: ThemeMode;
				effectiveMode: "dark" | "light";
				surface?: SurfaceName;
			}>;
			if (custom.detail) {
				setTheme({ mode: custom.detail.mode, surface: custom.detail.surface });
				setEffectiveMode(custom.detail.effectiveMode);
			} else {
				const current = getStoredThemeConfig();
				setTheme(current);
				setEffectiveMode(resolveEffectiveMode(current.mode));
			}
		};

		// Cross-window synchronization lives in initTheme(); this hook only mirrors
		// the resulting DOM event into React state.
		window.addEventListener(THEME_CHANGED_EVENT, handleThemeChanged);

		return () => {
			window.removeEventListener(THEME_CHANGED_EVENT, handleThemeChanged);
		};
	}, []);

	const setMode = (mode: ThemeMode) => setThemeConfig({ mode });
	const setSurface = (surface: SurfaceName) => setThemeConfig({ surface });
	const toggle = () => toggleThemeMode();

	return {
		mode: theme.mode,
		effectiveMode,
		surface: theme.surface ?? "clear",
		setMode,
		setSurface,
		toggle,
	};
}
