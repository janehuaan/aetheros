import assert from "node:assert/strict";
import { test } from "vitest";

/**
 * The 人设与偏好 settings used to be write-only: stored in profile.json and
 * shown in the settings page, but never part of the prompt. These checks pin
 * the two halves of the fix — the rendered text and the section it lands in.
 */
test("persona settings become a system-prompt section", async () => {
	const { buildPersonaSection, createPersonaContextExtension } = await import("../dist/agent/persona-context.js");

	const profile = {
		nickname: "Janehuaan",
		userRole: "硬核全栈工程师 / 系统架构师",
		userHabits: "原子级精准修改，禁止大范围批量改写",
		codeStyle: "最小化、外科手术式改动",
		assistantName: "Sakurana",
		assistantRole: "硬核全栈结对工程师",
		tone: "custom",
		customTonePrompt: "称呼用户为 Darling，要嗲",
		responseLanguage: "zh-CN",
	};

	const section = buildPersonaSection(profile);
	for (const expected of ["Janehuaan", "硬核全栈工程师 / 系统架构师", "原子级精准修改", "外科手术式改动", "Sakurana", "Darling", "简体中文"]) {
		assert.ok(section.includes(expected), `persona section must carry "${expected}"`);
	}
	assert.match(section, /称呼用户为：Janehuaan/);
	assert.match(section, /回复语言：简体中文/);

	// Preset tone wins over the custom text, matching what the settings page shows.
	const preset = buildPersonaSection({ ...profile, tone: "concise" });
	assert.match(preset, /回答语气：直奔主题，先给结论和可执行方案。/);
	assert.doesNotMatch(preset, /要嗲/);

	// Nothing configured must not produce an empty section that eats prompt space.
	assert.equal(buildPersonaSection({}), "");

	// The extension writes (and clears) the section on every agent start.
	const handlers = new Map();
	const pi = { on: (name, handler) => { handlers.set(name, handler); } };
	createPersonaContextExtension(section)(pi);
	const start = handlers.get("before_agent_start");
	assert.ok(start, "the extension must hook before_agent_start");

	const event = { systemPromptOptions: { sections: {} } };
	start(event);
	assert.equal(event.systemPromptOptions.sections.aether_persona, section);

	const empty = { systemPromptOptions: { sections: { aether_persona: "stale" } } };
	createPersonaContextExtension("")(pi);
	handlers.get("before_agent_start")(empty);
	assert.equal(empty.systemPromptOptions.sections.aether_persona, undefined, "an empty persona must clear a stale section");

	// When continueFromCheckpoint / agent.continue() bypasses before_agent_start,
	// context_with_system must still inject the persona section (and never duplicate it).
	createPersonaContextExtension(section)(pi);
	const contextWithSystem = handlers.get("context_with_system");
	assert.ok(contextWithSystem, "the extension must also hook context_with_system for continue/retry turns");
	const injected = contextWithSystem({
		messages: [{ role: "system", content: "base prompt\n\n<cwd>\n/tmp\n</cwd>" }],
	});
	assert.ok(injected?.messages?.[0]?.content.includes(`<aether_persona>\n${section}\n</aether_persona>`));
	const notDuplicated = contextWithSystem({
		messages: injected.messages,
	});
	assert.equal(notDuplicated, undefined, "must not duplicate <aether_persona> when already present");

	// Active tool capabilities must also be preserved on continueFromCheckpoint via context_with_system.
	const { createActiveToolContextExtension } = await import("../dist/agent/pi.js");
	const toolHandlers = new Map();
	const toolPi = {
		on: (name, handler) => { toolHandlers.set(name, handler); },
		getActiveTools: () => ["bash", "read", "web_search", "web_fetch"],
	};
	createActiveToolContextExtension()(toolPi);
	const toolContext = toolHandlers.get("context_with_system");
	assert.ok(toolContext, "active tool extension must hook context_with_system for continue/retry turns");
	const withTools = toolContext({
		messages: [{ role: "system", content: "base prompt\n\n<cwd>\n/tmp\n</cwd>" }],
	});
	assert.ok(withTools?.messages?.[0]?.content.includes("<aether_capabilities>"));
	assert.ok(withTools?.messages?.[0]?.content.includes("<aether_web_tools>"));
	assert.ok(!withTools?.messages?.[0]?.content.includes("<aether_rich_ui>"), "headless turns without ask_user must not inject <aether_rich_ui>");
	assert.equal(toolContext({ messages: withTools.messages }), undefined, "must not duplicate tool sections");

	// Interactive turns with ask_user receive <aether_rich_ui> guidance (and never duplicate it).
	const richHandlers = new Map();
	createActiveToolContextExtension()({
		on: (name, handler) => { richHandlers.set(name, handler); },
		getActiveTools: () => ["ask_user", "bash", "read"],
	});
	const richStart = richHandlers.get("before_agent_start");
	const richEvent = { systemPromptOptions: { selectedTools: ["ask_user", "bash"], sections: {} } };
	richStart(richEvent);
	assert.ok(richEvent.systemPromptOptions.sections.aether_rich_ui?.includes("aether-widget"));
	const richContext = richHandlers.get("context_with_system");
	const withRichUi = richContext({ messages: [{ role: "system", content: "base prompt" }] });
	assert.ok(withRichUi?.messages?.[0]?.content.includes("<aether_rich_ui>"));
	assert.equal(richContext({ messages: withRichUi.messages }), undefined, "must not duplicate <aether_rich_ui>");
});

test("lean persona keeps identity, tone and language only", async () => {
	const { buildCompactPersonaSection } = await import("../dist/agent/persona-context.js");
	const profile = {
		nickname: "Janehuaan",
		userRole: "硬核全栈工程师",
		userHabits: "原子级精准修改",
		codeStyle: "外科手术式改动",
		assistantName: "AetherOS",
		assistantRole: "个人助理",
		tone: "friendly",
		responseLanguage: "zh-CN",
	};
	const compact = buildCompactPersonaSection(profile);
	assert.match(compact, /你的名字：AetherOS/);
	assert.match(compact, /表达自然易懂/);
	assert.match(compact, /回复语言：简体中文/);
	// Long preference fields stay out of the lean prompt.
	assert.doesNotMatch(compact, /Janehuaan|硬核全栈工程师|原子级精准修改|外科手术式改动|个人助理/);
	assert.equal(buildCompactPersonaSection({}), "");
});
