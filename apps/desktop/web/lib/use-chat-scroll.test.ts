import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => ({
	effects: [] as Array<() => void | (() => void)>,
	showButton: false,
}));
vi.mock("react", () => ({
	useRef: (current: unknown) => ({ current }),
	useState: (initial: boolean) => [initial, (value: boolean) => { harness.showButton = value; }],
	useCallback: (callback: unknown) => callback,
	useLayoutEffect: (effect: () => void | (() => void)) => { harness.effects.push(effect); },
}));
import { useChatScroll } from "./use-chat-scroll";

let resize: () => void;
let frames: Map<number, FrameRequestCallback>;
let nextFrame: number;
let cleanup: (() => void) | void;

beforeEach(() => {
	harness.effects = [];
	harness.showButton = false;
	frames = new Map();
	nextFrame = 0;
	vi.stubGlobal("ResizeObserver", class {
		constructor(callback: () => void) { resize = callback; }
		observe() {}
		disconnect() {}
	});
	vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { frames.set(++nextFrame, callback); return nextFrame; });
	vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
	vi.stubGlobal("matchMedia", () => ({ matches: false }));
});
afterEach(() => { cleanup?.(); vi.unstubAllGlobals(); });

function mount() {
	const hook = useChatScroll<HTMLElement>("fixture");
	let top = 0;
	const viewport = {
		scrollHeight: 1000, clientHeight: 400,
		get scrollTop() { return top; },
		set scrollTop(value: number) { top = Math.min(value, this.scrollHeight - this.clientHeight); },
		scrollTo: vi.fn(({ top: value }: ScrollToOptions) => { viewport.scrollTop = value ?? 0; }),
	};
	hook.scrollRef.current = viewport as unknown as HTMLElement;
	hook.contentRef.current = {} as HTMLDivElement;
	cleanup = harness.effects[0]();
	return { hook, viewport };
}
function flush() {
	const pending = [...frames.values()];
	frames.clear();
	pending.forEach((callback) => callback(0));
}

describe("message scroll ownership", () => {
	it("coalesces content and viewport resizes into one follow operation", () => {
		const { viewport } = mount();
		expect(viewport.scrollTop).toBe(600);
		viewport.scrollHeight += 300;
		resize(); resize(); resize();
		expect(frames.size).toBe(1);
		flush();
		expect(viewport.scrollTop).toBe(900);
	});

	it("preserves the reading position after a wheel gesture and resumes on explicit return", () => {
		const { hook, viewport } = mount();
		resize();
		hook.onWheel({ deltaY: -100 } as never);
		viewport.scrollTop = 200;
		hook.onScroll();
		viewport.scrollHeight += 300;
		flush();
		expect(viewport.scrollTop).toBe(200);
		expect(harness.showButton).toBe(true);
		hook.scrollToBottom();
		expect(viewport.scrollTop).toBe(900);
		viewport.scrollHeight += 50;
		resize(); flush();
		expect(viewport.scrollTop).toBe(950);
	});

	it("respects keyboard navigation and scrollbar dragging", () => {
		const { hook, viewport } = mount();
		hook.onKeyDown({ key: "PageUp" } as never);
		viewport.scrollHeight += 300;
		resize(); flush();
		expect(viewport.scrollTop).toBe(600);
		hook.scrollToBottom();
		viewport.scrollTop = 100;
		hook.onScroll();
		viewport.scrollHeight += 100;
		resize(); flush();
		expect(viewport.scrollTop).toBe(100);
	});

	it("coalesces repeated pin requests into one write per frame", () => {
		const { hook, viewport } = mount();
		// Streamed text grows the content many times per second; each growth may ask to re-pin.
		viewport.scrollHeight += 100;
		hook.stickToBottom();
		viewport.scrollHeight += 100;
		hook.stickToBottom();
		viewport.scrollHeight += 100;
		hook.stickToBottom();
		// Nothing is written before the frame; three requests collapse into one.
		expect(viewport.scrollTop).toBe(600);
		expect(frames.size).toBe(1);
		flush();
		// The single write lands on the final height rather than an intermediate one.
		expect(viewport.scrollTop).toBe(900);
	});

	it("does not pin while the reader has scrolled away", () => {
		const { hook, viewport } = mount();
		hook.onWheel({ deltaY: -100 } as never);
		viewport.scrollTop = 200;
		viewport.scrollHeight += 300;
		hook.stickToBottom();
		flush();
		// A pin request must respect the follow state and not schedule a frame at all.
		expect(viewport.scrollTop).toBe(200);
		expect(frames.size).toBe(0);
	});

	it("cancels a pending follow when the conversation unmounts", () => {
		mount(); resize();
		expect(frames.size).toBe(1);
		cleanup?.(); cleanup = undefined;
		expect(frames.size).toBe(0);
	});
});
