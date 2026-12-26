import { existsSync } from "node:fs";
import type { Browser, Page } from "playwright-core";
import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

export function createBrowserTools(): { tools: ToolDefinition[]; dispose(): Promise<void> } {
	let browser: Browser | undefined;
	let page: Page | undefined;
	async function currentPage() {
		if (page && !page.isClosed()) return page;
		const executablePath = process.env.AETHER_BROWSER_PATH ?? [
			"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
			"/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
			"/usr/bin/google-chrome", "/usr/bin/chromium",
		].find(existsSync);
		if (!executablePath) throw new Error("Install Google Chrome or set AETHER_BROWSER_PATH to a Chromium executable");
		// Lazy-load playwright-core only when the browser tool is actually invoked; importing it
		// eagerly on every chat turn added ~500ms of module parsing even for text-only turns.
		// The kernel may ship without it (optional capability dependency): say so instead of ENOENT.
		const { chromium } = await import("playwright-core").catch(() => {
			throw new Error("Browser support is not installed in this kernel (playwright-core was excluded to save ~23 MiB). Install a kernel built with AETHER_KERNEL_WITH_CAPABILITY_DEPS=1 to enable it.");
		});
		browser = await chromium.launch({ executablePath, headless: true });
		page = await browser.newPage();
		page.setDefaultTimeout(15_000);
		return page;
	}
	const schema = Type.Object({
		action: Type.Union([Type.Literal("open"), Type.Literal("read"), Type.Literal("click"), Type.Literal("fill"), Type.Literal("back"), Type.Literal("screenshot")]),
		url: Type.Optional(Type.String()), selector: Type.Optional(Type.String()), text: Type.Optional(Type.String()),
	});
	const tool: ToolDefinition<typeof schema> = {
		name: "browser", label: "Browser", description: "Browse interactive websites in a Chromium session. Open HTTPS URLs, read page text and links, click or fill CSS selectors, go back, or take screenshots. Session lasts for this agent turn.", parameters: schema,
		execute: async (_id, args, signal) => {
			signal?.throwIfAborted();
			const target = await currentPage();
			if (args.action === "open") {
				const url = new URL(args.url ?? "");
				if (url.protocol !== "https:") throw new Error("Browser requires an HTTPS URL");
				await target.goto(url.href, { waitUntil: "domcontentloaded" });
			}
			if (args.action === "click") await target.locator(args.selector ?? "").first().click();
			if (args.action === "fill") await target.locator(args.selector ?? "").first().fill(args.text ?? "");
			if (args.action === "back") await target.goBack({ waitUntil: "domcontentloaded" });
			signal?.throwIfAborted();
			if (args.action === "screenshot") return { content: [{ type: "image", data: (await target.screenshot()).toString("base64"), mimeType: "image/png" }], details: undefined };
			const text = (await target.locator("body").innerText()).slice(0, 20_000);
			const links = await target.locator("a[href]").evaluateAll((elements) => elements.slice(0, 60).map((element) => ({ text: element.textContent?.trim(), url: (element as HTMLAnchorElement).href })));
			const controls = await target.locator("input,textarea,select,button").evaluateAll((elements) => elements.slice(0, 80).map((element) => ({ tag: element.tagName, id: element.id, name: element.getAttribute("name"), type: element.getAttribute("type"), label: element.getAttribute("aria-label") ?? element.textContent?.trim().slice(0, 100) })));
			return { content: [{ type: "text", text: JSON.stringify({ url: target.url(), title: await target.title(), text, links, controls }) }], details: undefined };
		},
	};
	return { tools: [tool], dispose: async () => { await browser?.close(); } };
}
