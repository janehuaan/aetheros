import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";

/**
 * Turn the 人设与偏好 settings into a system-prompt section.
 *
 * Those fields live in `profile.json` and were previously only read back by the
 * settings page: the model never received them. The single trace of them in a
 * request was one derived memory line ("助手身份: …") that memory recall may or
 * may not surface, wrapped as untrusted memory. Render the settings directly so
 * the persona applies to every run instead of depending on retrieval luck.
 */

const TONE_PRESETS: Record<string, string> = {
	concise: "直奔主题，先给结论和可执行方案。",
	professional: "结构化分析原因、方案与取舍。",
	friendly: "表达自然易懂，像并肩协作的伙伴。",
};

const LANGUAGE_NAMES: Record<string, string> = {
	"zh-CN": "简体中文",
	"zh-TW": "繁體中文",
	"zh-HK": "繁體中文",
	en: "English",
	"en-US": "English",
	ja: "日本語",
};

/** `[profile key, label shown to the model]` in the order the settings page lists them. */
const PROFILE_FIELDS: Array<[string, string]> = [
	["nickname", "称呼用户为"],
	["userRole", "用户身份与技术背景"],
	["userHabits", "用户工作习惯与偏好"],
	["codeStyle", "代码工程风格规范"],
	["assistantName", "你的名字"],
	["assistantRole", "你的角色定位"],
];

function text(value: unknown): string {
	return typeof value === "string" ? value.trim() : "";
}

export function buildPersonaSection(profile: Record<string, unknown>): string {
	const lines: string[] = [];
	for (const [key, label] of PROFILE_FIELDS) {
		const value = text(profile[key]);
		if (value) lines.push(`- ${label}：${value}`);
	}
	const customTone = text(profile.customTonePrompt);
	const presetTone = TONE_PRESETS[text(profile.tone)];
	const tone = presetTone ?? (text(profile.tone) === "custom" ? customTone : "");
	if (tone) lines.push(`- 回答语气：${tone}`);
	const language = text(profile.responseLanguage);
	if (language) lines.push(`- 回复语言：${LANGUAGE_NAMES[language] ?? language}`);
	if (lines.length === 0) return "";
	return [
		"以下是用户在 AetherOS「人设与偏好」里配置的身份、习惯与语气，请按此执行；与默认风格冲突时以此为准：",
		...lines,
	].join("\n");
}

/**
 * Lean mode keeps only what changes the greeting and voice: who you are, how you speak,
 * and which language to answer in. Long preference fields stay out of the prompt.
 */
export function buildCompactPersonaSection(profile: Record<string, unknown>): string {
	const lines: string[] = [];
	const name = text(profile.assistantName);
	if (name) lines.push(`- 你的名字：${name}`);
	const tone = TONE_PRESETS[text(profile.tone)] ?? (text(profile.tone) === "custom" ? text(profile.customTonePrompt) : "");
	if (tone) lines.push(`- 表达风格：${tone}`);
	const language = LANGUAGE_NAMES[text(profile.responseLanguage)];
	if (language) lines.push(`- 回复语言：${language}`);
	return lines.join("\n");
}

/** Keep the persona section in sync on every agent start, including checkpoint/retry continuations. */
export function createPersonaContextExtension(persona: string): ExtensionFactory {
	return (pi) => {
		pi.on("before_agent_start", (event) => {
			if (persona) event.systemPromptOptions.sections.aether_persona = persona;
			else delete event.systemPromptOptions.sections.aether_persona;
		});
		pi.on("context_with_system", (event) => {
			if (!persona) return;
			const systemIndex = event.messages.findIndex((message) => message.role === "system");
			if (systemIndex < 0) return;
			const systemMessage = event.messages[systemIndex];
			if (!systemMessage || systemMessage.role !== "system" || typeof systemMessage.content !== "string") return;
			if (systemMessage.content.includes("<aether_persona>")) return;
			const messages = [...event.messages];
			messages[systemIndex] = { ...systemMessage, content: `${systemMessage.content}\n\n<aether_persona>\n${persona}\n</aether_persona>` };
			return { messages };
		});
	};
}
