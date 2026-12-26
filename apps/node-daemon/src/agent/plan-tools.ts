import { Type } from "typebox";
import type { ExtensionFactory, ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
	formatSessionPlanBody,
	formatSessionPlanContext,
	planRequiredForTool,
	planToUiPayload,
	readSessionPlan,
	saveSessionPlanFromUpdate,
	SESSION_PLAN_ID,
	type SessionPlanStatus,
} from "../session-plan.js";

const PLAN_SECTION = /<aether_plan>[\s\S]*?<\/aether_plan>/;

export function planSessionIdFor(uiSessionId: string | undefined): string | undefined {
	return uiSessionId && SESSION_PLAN_ID.test(uiSessionId) ? uiSessionId : undefined;
}

export function createUpdatePlanTool(sessionId: string | undefined, onUiRequest?: (event: unknown) => void): ToolDefinition {
	return {
		name: "update_plan",
		label: "Update structured plan",
		description: "Maintain this session's plan board. Call this for multi-step work and before file edits. Send the full ordered step list each time, mark the current step in_progress, and update statuses as steps finish. Simple one-step requests should not use it.",
		promptSnippet: "Set and update the session plan board",
		parameters: Type.Object({
			steps: Type.Array(Type.Object({
				title: Type.String({ minLength: 1, maxLength: 200 }),
				status: Type.Union([Type.Literal("pending"), Type.Literal("in_progress"), Type.Literal("completed")]),
			}), { minItems: 1, maxItems: 8 }),
			explanation: Type.Optional(Type.String({ maxLength: 300 })),
		}),
		execute: async (_callId, params: { steps: Array<{ title: string; status: SessionPlanStatus }>; explanation?: string }) => {
			const steps = Array.isArray(params?.steps) ? params.steps.slice(0, 8).map((step) => ({
				title: String(step?.title ?? "").slice(0, 200),
				status: step?.status === "completed" ? "completed" as const : step?.status === "in_progress" ? "in_progress" as const : "pending" as const,
			})).filter((step) => step.title.trim().length > 0) : [];
			if (!steps.length) return { content: [{ type: "text" as const, text: "Plan requires at least one step." }], details: undefined, isError: true };
			try {
				if (sessionId) {
					const plan = await saveSessionPlanFromUpdate(sessionId, { steps, explanation: params?.explanation });
					onUiRequest?.({ type: "plan_updated", plan: planToUiPayload(plan) });
					return { content: [{ type: "text" as const, text: formatSessionPlanContext(plan) }], details: undefined };
				}
				onUiRequest?.({ type: "plan_updated", plan: { steps, explanation: params?.explanation, updatedAt: Date.now() } });
				return { content: [{ type: "text" as const, text: `Plan updated: ${steps.map((step) => `${step.status === "completed" ? "[x]" : step.status === "in_progress" ? "[>]" : "[ ]"} ${step.title}`).join(" | ")}` }], details: undefined };
			} catch (error) {
				return { content: [{ type: "text" as const, text: error instanceof Error ? error.message : String(error) }], details: undefined, isError: true };
			}
		},
	};
}

function upsertPlanSection(content: string, section: string): string {
	if (PLAN_SECTION.test(content)) return content.replace(PLAN_SECTION, section);
	return `${content}\n\n${section}`;
}

/** Keep the live plan visible on every provider call, including mid-turn tool steps. */
export function createPlanContextExtension(sessionId: string | undefined): ExtensionFactory {
	return (pi) => {
		const refreshBody = async () => formatSessionPlanBody(sessionId ? await readSessionPlan(sessionId) : undefined);
		pi.on("before_agent_start", async (event) => {
			event.systemPromptOptions.sections.aether_plan = await refreshBody();
		});
		pi.on("context_with_system", async (event) => {
			if (!sessionId) return;
			const systemIndex = event.messages.findIndex((message) => message.role === "system");
			if (systemIndex < 0) return;
			const systemMessage = event.messages[systemIndex];
			if (!systemMessage || systemMessage.role !== "system" || typeof systemMessage.content !== "string") return;
			const section = `<aether_plan>\n${await refreshBody()}\n</aether_plan>`;
			const next = upsertPlanSection(systemMessage.content, section);
			if (next === systemMessage.content) return;
			const messages = [...event.messages];
			messages[systemIndex] = { ...systemMessage, content: next };
			return { messages };
		});
		pi.on("tool_call", async (event) => {
			if (!planRequiredForTool(event.toolName)) return;
			if (!sessionId || await readSessionPlan(sessionId)) return;
			return { block: true, reason: "No session plan. Call update_plan with ordered steps before editing files." };
		});
	};
}
