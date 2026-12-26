import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("../../../styles/personal-assistant.css", import.meta.url), "utf8");
function rule(selector: string): string {
  const start = css.indexOf(`${selector} {`);
  expect(start).toBeGreaterThanOrEqual(0);
  return css.slice(start, css.indexOf("}", start) + 1);
}

describe("personal-assistant sidebar layout", () => {
  it("removes the left track with and without the inspector", () => {
    expect(rule(".reference-workspace.personal-assistant-theme.left-collapsed")).toContain("grid-template-columns: 0px minmax(0, 1fr) 280px !important");
    expect(rule(".reference-workspace.personal-assistant-theme.left-collapsed.context-collapsed")).toContain("grid-template-columns: 0px minmax(0, 1fr) 0px !important");
  });
  it("hides the fixed-width sidebar so it cannot cover or intercept main content", () => {
    const collapsed = rule(".personal-assistant-theme.left-collapsed > .pa-sidebar");
    expect(collapsed).toContain("visibility: hidden !important");
    expect(collapsed).toContain("pointer-events: none");
  });
  it("reserves a separate restore row rather than placing it over page headings", () => {
    const bar = rule(".pa-sidebar-restore-bar");
    expect(bar).toContain("flex: 0 0 42px");
    expect(bar).not.toContain("position: absolute");
  });
	it("removes the redundant chat status strip while keeping header controls", () => {
		const source = readFileSync(new URL("./workspace-preview.tsx", import.meta.url), "utf8");
		expect(source).not.toContain("<ChatStatusBar");
		expect(source).not.toContain("listActionCards");
		expect(source).toContain('aria-label="展开侧边栏"');
		expect(source).toContain('<div className="pa-unified-header-center">');
		expect(source).toContain('<div className="pa-unified-header-right">');
		expect(css).not.toContain(".pa-chat-overview");

    const split = rule(".personal-assistant-theme .workspace-preview-split-container");
    expect(split).toContain("flex: 1 1 0");
    expect(split).toContain("min-height: 0");
    expect(split).toContain("height: auto");
    expect(rule(".personal-assistant-theme .workspace-preview-chat-pane")).toContain("min-width: 0");
  });
});
