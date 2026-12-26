import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { DeferredMessage } from "./deferred-message";

afterEach(() => vi.unstubAllGlobals());

it("defers old message renderers while showing recent and searchable messages", () => {
	vi.stubGlobal("IntersectionObserver", class {});
	const old = vi.fn(() => "old widget");
	const recent = vi.fn(() => "recent reply");
	const tree = renderToStaticMarkup(createElement("div", null,
		createElement(DeferredMessage, { eager: false, children: old }),
		createElement(DeferredMessage, { eager: true, children: recent }),
	));
	expect(old).not.toHaveBeenCalled();
	expect(recent).toHaveBeenCalledOnce();
	expect(tree).toContain("recent reply");
	expect(tree).not.toContain("old widget");
	const searched = renderToStaticMarkup(createElement(DeferredMessage, { eager: true, children: old }));
	expect(searched).toContain("old widget");
});

it("stops reserving a placeholder once a row has been rendered", () => {
	// In the app the placeholder is what the row shows before it scrolls into view. Once rendered,
	// the intrinsic size must be dropped: keeping it makes the row flip between 240px and its true
	// height every time it leaves and re-enters the skip window, which reads as the thread bouncing.
	vi.stubGlobal("IntersectionObserver", class {});
	// After rendering, the real content owns the height: keeping the intrinsic size would make the
	// row flip between 240px and its true height every time it scrolls in and out.
	const rendered = renderToStaticMarkup(createElement(DeferredMessage, { eager: true, children: () => "shown widget" }));
	expect(rendered).toContain("shown widget");
	expect(rendered).not.toContain("content-visibility");
	expect(rendered).not.toContain("min-height");
});
