import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { TaskDagFlow, taskStepStatus } from "./task-dag-flow";
import type { TaskDefinition, TaskRun, TaskStepRun } from "../../../types";

const task: TaskDefinition = {
	id: "task-1",
	title: "Fixture task",
	prompt: "Run the fixture steps",
	schedule: { kind: "once", runAt: "2026-11-06T00:00:00Z" },
	status: "active",
	createdAt: "2026-11-06T00:00:00Z",
	updatedAt: "2026-11-06T00:00:00Z",
	steps: [
		{ id: "inspect", title: "Inspect", prompt: "Inspect the fixture" },
		{ id: "change", title: "Change", prompt: "Change the fixture", dependsOn: ["inspect"] },
		{ id: "verify", title: "Verify", prompt: "Verify the fixture", dependsOn: ["change"] },
	],
};

const run: TaskRun = {
	id: "run-1",
	taskId: task.id,
	status: "running",
	trigger: "manual",
	createdAt: "2026-11-06T00:00:00Z",
};

describe("TaskDagFlow", () => {
	it("maps each step from its persisted step run instead of copying the overall run status", () => {
		const stepRuns: TaskStepRun[] = [
			{ id: "sr-1", runId: run.id, stepId: "inspect", status: "succeeded" },
			{ id: "sr-2", runId: run.id, stepId: "change", status: "running" },
		];
		expect(taskStepStatus("inspect", stepRuns)).toBe("succeeded");
		expect(taskStepStatus("change", stepRuns)).toBe("running");
		expect(taskStepStatus("verify", stepRuns)).toBe("pending");

		const html = renderToStaticMarkup(createElement(TaskDagFlow, { task, run, stepRuns }));
		expect(html).toContain("status-succeeded");
		expect(html).toContain("status-running");
		expect(html).toContain("status-pending");
		expect(html).toContain("已完成");
		expect(html).toContain("执行中");
		expect(html).toContain("待开始");
	});

	it("preserves cancelled step state", () => {
		const stepRuns: TaskStepRun[] = [
			{ id: "sr-1", runId: run.id, stepId: "inspect", status: "cancelled" },
		];
		expect(taskStepStatus("inspect", stepRuns)).toBe("cancelled");
	});

	it("offers verified-complete and retry decisions for unverified side effects", () => {
		const stepRuns: TaskStepRun[] = [
			{ id: "sr-review", runId: run.id, stepId: "change", status: "needs_review", error: "Inspect workspace and Action Ledger." },
		];
		const html = renderToStaticMarkup(createElement(TaskDagFlow, { task, run: { ...run, status: "interrupted" }, stepRuns }));
		expect(html).toContain("需核验副作用");
		expect(html).toContain("确认步骤已完成");
		expect(html).toContain("批准重试该步骤");
		expect(html).toContain("先前完成的步骤会跳过");
	});

	it("shows only run-recorded stages for a single-prompt task", () => {
		const html = renderToStaticMarkup(createElement(TaskDagFlow, {
			task: { ...task, steps: undefined },
			run,
		}));
		expect(html).toContain("任务触发");
		expect(html).toContain("Agent 执行");
		expect(html).toContain("整体运行状态：运行中");
		expect(html).toContain("运行回执");
		expect(html).not.toContain("环境准备");
		expect(html).not.toContain("凭据装载");
	});

	it("labels a command task as a local command run instead of an agent turn", () => {
		const html = renderToStaticMarkup(createElement(TaskDagFlow, {
			task: { ...task, steps: undefined, schedule: { kind: "cron", expression: "10 14 * * *", action: "command", command: "python3 check.py" } },
			run: { ...run, status: "succeeded", finishedAt: "2026-11-06T00:01:00Z" },
		}));
		expect(html).toContain("命令执行");
		expect(html).toContain("本地命令任务");
		expect(html).toContain("整体运行状态：成功");
	});
});
