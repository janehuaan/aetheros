import { logDaemonEvent } from "../daemon-log.js";

type MeasuredTool = { name: string; description?: string; parameters?: unknown; promptSnippet?: string };

/** Approximate the bytes a tool definition contributes to the prompt, largest first. */
export function toolSchemaSizes(tools: readonly MeasuredTool[]): Array<{ name: string; bytes: number }> {
	return tools
		.map((tool) => ({
			name: tool.name,
			bytes: Buffer.byteLength(JSON.stringify({
				name: tool.name,
				description: tool.description,
				parameters: tool.parameters,
				promptSnippet: tool.promptSnippet,
			}) ?? "", "utf8"),
		}))
		.sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name));
}

/**
 * One line per turn describing what the prompt is made of.
 *
 * Without this, "the prompt is too big" is a guess: skills, runtime context,
 * memory handbook and tool schemas all have separate budgets, and only a
 * breakdown can say which one is worth cutting.
 */
export function reportContextBudget(sample: {
	sessionId?: string;
	tools?: ReadonlyArray<{ name: string; bytes: number }>;
	systemSections?: Record<string, number>;
}): void {
	const tools = sample.tools ?? [];
	const systemSections = sample.systemSections ?? {};
	logDaemonEvent("info", `[context-budget] ${JSON.stringify({
		sessionId: sample.sessionId ?? null,
		toolCount: tools.length,
		toolSchemaBytes: tools.reduce((sum, tool) => sum + tool.bytes, 0),
		topTools: tools.slice(0, 8),
		systemSectionBytes: Object.values(systemSections).reduce((sum, bytes) => sum + bytes, 0),
		systemSections,
	})}`);
}
