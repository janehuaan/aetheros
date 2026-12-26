import { describe, expect, it, beforeEach, vi } from "vitest";
import {
	getStoredThemeConfig,
	setThemeConfig,
	toggleThemeMode,
	resolveEffectiveMode,
	defaultFlavorForMode,
	surfaceFlavorFor,
	THEME_MODE_STORAGE_KEY,
	THEME_SURFACE_STORAGE_KEY,
} from "./theme-manager";

describe("ThemeManager", () => {
	let store: Record<string, string> = {};
	let domAttrs: Record<string, string> = {};
	let classList = new Set<string>();

	beforeEach(() => {
		store = {};
		domAttrs = {};
		classList = new Set<string>();

		const mockLocalStorage = {
			getItem: vi.fn((key: string) => store[key] ?? null),
			setItem: vi.fn((key: string, val: string) => {
				store[key] = val;
			}),
			removeItem: vi.fn((key: string) => {
				delete store[key];
			}),
			clear: vi.fn(() => {
				store = {};
			}),
		};

		const mockElement = {
			setAttribute: vi.fn((name: string, value: string) => {
				domAttrs[name] = value;
			}),
			getAttribute: vi.fn((name: string) => domAttrs[name] ?? null),
			removeAttribute: vi.fn((name: string) => {
				delete domAttrs[name];
			}),
			classList: {
				add: vi.fn((cls: string) => classList.add(cls)),
				remove: vi.fn((cls: string) => classList.delete(cls)),
				contains: vi.fn((cls: string) => classList.has(cls)),
			},
		};

		vi.stubGlobal("localStorage", mockLocalStorage);
		vi.stubGlobal("window", {
			localStorage: mockLocalStorage,
			matchMedia: vi.fn(() => ({ matches: true, addEventListener: vi.fn() })),
			dispatchEvent: vi.fn(),
			addEventListener: vi.fn(),
			removeEventListener: vi.fn(),
		});
		vi.stubGlobal("document", {
			documentElement: mockElement,
		});
	});

	it("resolves dark and light modes directly", () => {
		expect(resolveEffectiveMode("dark")).toBe("dark");
		expect(resolveEffectiveMode("light")).toBe("light");
	});

	it("keeps the fixed default flavor attribute per mode", () => {
		expect(defaultFlavorForMode("dark")).toBe("dark-default");
		expect(defaultFlavorForMode("light")).toBe("light-default");
	});

	it("initializes with light mode and clear surface by default when storage is empty", () => {
		expect(getStoredThemeConfig()).toEqual({ mode: "light", surface: "clear" });
	});

	it("applies the dark theme to the DOM root and persists the mode", () => {
		setThemeConfig({ mode: "dark" });

		expect(domAttrs["data-theme"]).toBe("dark");
		expect(classList.has("dark")).toBe(true);
		expect(classList.has("light")).toBe(false);
		expect(store[THEME_MODE_STORAGE_KEY]).toBe("dark");
	});

	it("switches back to light with the light default flavor", () => {
		setThemeConfig({ mode: "dark" });
		setThemeConfig({ mode: "light" });

		expect(domAttrs["data-theme"]).toBe("light");
		expect(classList.has("light")).toBe(true);
		expect(classList.has("dark")).toBe(false);
	});

	it("toggleThemeMode cleanly toggles between dark and light", () => {
		setThemeConfig({ mode: "dark" });
		toggleThemeMode();
		expect(domAttrs["data-theme"]).toBe("light");

		toggleThemeMode();
		expect(domAttrs["data-theme"]).toBe("dark");
	});

	it("follows the system preference when mode is system", () => {
		// matchMedia in this fixture always reports dark.
		setThemeConfig({ mode: "system" });
		expect(domAttrs["data-theme"]).toBe("dark");
		expect(store[THEME_MODE_STORAGE_KEY]).toBe("system");
	});

	it("sends the fog flavor only for light mode with fog surface", () => {
		expect(surfaceFlavorFor("light", "fog")).toBe("fog");
		expect(surfaceFlavorFor("dark", "fog")).toBe("dark-default");
		expect(surfaceFlavorFor("light", "clear")).toBe("light-default");
	});

	it("applies and persists the fog surface in light mode", () => {
		setThemeConfig({ mode: "light", surface: "fog" });

		expect(domAttrs["data-theme"]).toBe("light");
		expect(domAttrs["data-surface"]).toBe("fog");
		expect(store[THEME_SURFACE_STORAGE_KEY]).toBe("fog");
	});

	it("strips the fog attribute in dark mode but keeps the preference", () => {
		setThemeConfig({ mode: "light", surface: "fog" });
		setThemeConfig({ mode: "dark", surface: "fog" });

		expect(domAttrs["data-surface"]).toBeUndefined();
		// Preference survives so light mode restores it.
		expect(store[THEME_SURFACE_STORAGE_KEY]).toBe("fog");

		setThemeConfig({ mode: "light", surface: "fog" });
		expect(domAttrs["data-surface"]).toBe("fog");
	});

	it("clearing the surface removes the fog attribute", () => {
		setThemeConfig({ mode: "light", surface: "fog" });
		setThemeConfig({ mode: "light", surface: "clear" });

		expect(domAttrs["data-surface"]).toBeUndefined();
		expect(store[THEME_SURFACE_STORAGE_KEY]).toBe("clear");
	});
});
