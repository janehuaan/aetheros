import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { ProjectsSurface } from "./projects-surface";
import { PersonalTab } from "./memory/personal-tab";
import type { AgentInstance } from "../../../types";
import type { PersonalMemoryRecord } from "../../../lib/app-types";

const noop = () => {};
const project = { id: "session-1", cwd: "/work/research", label: "real session", status: "online" } as AgentInstance;

describe("project and memory regression rendering", () => {
  it("does not present placeholder weather or a developer name as live user data", () => {
    const now = readFileSync(new URL("../now/now-surface.tsx", import.meta.url), "utf8");
    const workspace = readFileSync(new URL("../workspace/workspace-preview.tsx", import.meta.url), "utf8");
    expect(now + workspace).not.toContain("26°C 新加坡");
    expect(now).toContain('userProfile?.nickname?.trim() || "用户"');
  });

  it("keeps chat goal context sourced from real goals without a redundant focus strip", () => {
    const workspace = readFileSync(new URL("../workspace/workspace-preview.tsx", import.meta.url), "utf8");
    expect(workspace).toContain('desktopApi.listPersonalGoals("active")');
    expect(workspace).toContain("const activeGoal = activeGoals[0] ?? null;");
    expect(workspace).toContain("goalTitle: activeGoal?.title");
    expect(workspace).not.toContain("pa-focus-container");
    for (const placeholder of ["AetherOS 架构改造 72%", "2 个任务已完成", "构建检查通过 · 测试全绿", "决策待裁决: 熔断降级策略"]) {
      expect(workspace).not.toContain(placeholder);
    }
  });

  it("does not invent a project goal or Git repository status", () => {
    const html = renderToStaticMarkup(createElement(ProjectsSurface, {
      projects: [project], onOpenProject: noop, onNewProjectSession: noop, onSelectProjectFolder: noop,
    }));
    expect(html).toContain("未关联目标");
    expect(html).toContain("research");
    expect(html).not.toContain("Personal Agent OS · Reliability Layer");
    expect(html).not.toContain("Git Repository · Worktree");
  });

  it("only displays the explicitly associated workspace goal", () => {
    const html = renderToStaticMarkup(createElement(ProjectsSurface, {
      projects: [project], goalTitlesByWorkspace: { "/work/research": "真实研究目标", "/work/other": "不属于此项目" },
      onOpenProject: noop, onNewProjectSession: noop, onSelectProjectFolder: noop,
    }));
    expect(html).toContain("真实研究目标");
    expect(html).not.toContain("不属于此项目");
  });

  it("renders server page 6 beyond the old 50-record cap without slicing twice", () => {
    const memory = {
      id: "memory-64", category: "preference", content: "第65条真实记忆", source: "test", confidence: 1,
      importance: 0.8, accessCount: 0, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", tags: [], relatedEntities: [],
    } as PersonalMemoryRecord;
    const html = renderToStaticMarkup(createElement(PersonalTab, {
      memories: [memory], total: 65, page: 5, category: "preference", onQueryChange: noop, loading: false, onRefresh: noop,
    }));
    expect(html).toContain("第65条真实记忆");
    expect(html).toContain("6 / 6");
    expect(html).toContain("65");
    expect(html).toMatch(/<button[^>]*>上一页<\/button>/);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>下一页<\/button>/);
  });
});
