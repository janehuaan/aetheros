import { chmod, copyFile, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { assertNodeWritesEnabled, dataDir } from "./paths.js";
import { appendJournalMetadata } from "./journal.js";
import { loadAetherPiModelConfig } from "./agent/model-config.js";

type JsonObject = Record<string, unknown>;
const object = (value: unknown): JsonObject => value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {};
const agentDir = () => join(dataDir, "agent");
/** Provider keys live here, so an existing directory must also be tightened, not just newly created ones. */
const ensureAgentDir = async (): Promise<void> => {
	await mkdir(agentDir(), { recursive: true, mode: 0o700 });
	await chmod(agentDir(), 0o700).catch(() => undefined);
};
const readFileObject = async (name: string): Promise<JsonObject> => {
	try { return object(JSON.parse(await readFile(join(agentDir(), name), "utf8"))); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw error;
	}
};
const writeFileObject = async (name: string, value: JsonObject): Promise<void> => {
	assertNodeWritesEnabled();
	await ensureAgentDir();
	await writeFile(join(agentDir(), name), `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
};

async function readSettings(): Promise<JsonObject> {
	try { return object(JSON.parse(await readFile(join(agentDir(), "settings.json"), "utf8"))); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw error;
	}
}

async function writeSettings(settings: JsonObject): Promise<void> {
	assertNodeWritesEnabled();
	await ensureAgentDir();
	await writeFile(join(agentDir(), "settings.json"), `${JSON.stringify(settings, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
}

async function appendJournalEvent(sessionId: string, entry: JsonObject): Promise<void> {
	if (!/^[A-Za-z0-9._-]{1,128}$/.test(sessionId)) throw new Error("invalid session id");
	// Model and thinking changes describe the session, not the conversation: they must stay on the
	// active branch so the messages after them keep their history instead of starting a new root.
	await appendJournalMetadata(sessionId, entry);
}

export type ConversationModelState = {
	model: { id: string; name: string; provider: string };
	sessionId: string;
	isStreaming: boolean;
	isCompacting: boolean;
};

export async function setConversationModel(
	sessionId: string,
	provider: string,
	modelId: string,
	applyToRuntime?: (provider: string, modelId: string, name: string) => Promise<void>,
): Promise<ConversationModelState> {
	if (!sessionId || !provider || !modelId) throw new Error("set_conversation_model requires sessionId, provider, and modelId");
	const config = await loadAetherPiModelConfig();
	const model = config.providers.find((item) => item.providerId === provider)?.models.find((item) => item.id === modelId);
	if (!model) throw new Error(`unknown model: ${provider}/${modelId}`);
	if (applyToRuntime) await applyToRuntime(provider, modelId, model.name);
	await appendJournalEvent(sessionId, { type: "model_change", modelId, name: model.name, provider });
	return { model: { id: modelId, name: model.name, provider }, sessionId, isStreaming: false, isCompacting: false };
}

export async function setConversationThinkingLevel(
	sessionId: string,
	level: string,
	applyToRuntime?: (level: string) => Promise<void>,
): Promise<{ thinkingLevel: string; sessionId: string }> {
	if (!sessionId) throw new Error("set_conversation_thinking_level requires sessionId");
	const allowed = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
	if (!allowed.has(level)) throw new Error(`invalid thinking level: ${level}`);
	if (applyToRuntime) await applyToRuntime(level);
	await appendJournalEvent(sessionId, { type: "thinking_level_change", thinkingLevel: level });
	return { thinkingLevel: level, sessionId };
}

export async function readVisionFallback() {
	const settings = await readSettings();
	const configured = object(settings.visionFallback);
	const credentials = await readFileObject("vision-credentials.json");
	return {
		enabled: configured.enabled === true,
		provider: "智谱",
		model: typeof configured.model === "string" ? configured.model : "glm-4v-plus",
		apiKey: typeof credentials.apiKey === "string" ? credentials.apiKey : "",
	};
}

export async function getVisionFallback(): Promise<JsonObject> {
	const { apiKey, ...fallback } = await readVisionFallback();
	return { ...fallback, configured: Boolean(apiKey) };
}

export async function configureVisionFallback(input: { enabled?: boolean; model?: string; apiKey?: string }): Promise<JsonObject> {
	const current = await readVisionFallback();
	const apiKey = input.apiKey?.trim() || current.apiKey;
	const model = input.model?.trim() || current.model;
	const enabled = input.enabled ?? current.enabled;
	if (enabled && !apiKey) throw new Error("请先输入智谱 API Key");
	if (!/^[\w.-]{1,128}$/.test(model)) throw new Error("无效的视觉模型 ID");
	if (input.apiKey?.trim()) await writeFileObject("vision-credentials.json", { apiKey });
	const settings = await readSettings();
	settings.visionFallback = { enabled, model };
	await writeSettings(settings);
	return getVisionFallback();
}

/** Merge the core Pi settings with desktop overrides, as the legacy desktop did. */
export async function getAppSettings(): Promise<JsonObject> {
	return { piPermissionMode: "bypass", ...await readFileObject("settings.json"), ...await readFileObject("app_settings.json") };
}

const appSettingsSyncedToCore = [
	"defaultModel", "defaultProvider", "reviewer", "defaultThinkingLevel", "defaultMode",
	"autoCompact", "autoMemory", "reserveTokens", "desktopNotifications", "notificationThresholdSec",
	"cacheWarming", "transport", "notices", "mcpToolSearchThreshold",
];

export async function updateAppSettings(patch: JsonObject): Promise<JsonObject> {
	const merged = { ...await getAppSettings(), ...patch };
	await writeFileObject("app_settings.json", merged);
	const core = await readFileObject("settings.json");
	for (const key of appSettingsSyncedToCore) if (key in merged) core[key] = merged[key];
	await writeFileObject("settings.json", core);
	return merged;
}

export async function getUserProfile(): Promise<JsonObject> {
	const profile = await readFileObject("profile.json");
	return Object.keys(profile).length ? profile : { nickname: "Huaan", avatar: "", avatarEmoji: "🚀", synced: true };
}

/** Preserve unrelated profile/persona fields and retain the previous file for rollback. */
export async function saveUserProfile(patch: JsonObject): Promise<JsonObject> {
	assertNodeWritesEnabled();
	const path = join(agentDir(), "profile.json");
	const existing = await readFileObject("profile.json");
	const merged = { ...existing };
	for (const [key, value] of Object.entries(patch)) {
		if (value === null) delete merged[key];
		else merged[key] = value;
	}
	await ensureAgentDir();
	try { await copyFile(path, join(agentDir(), "profile.json.bak")); } catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	await writeFileObject("profile.json", merged);
	return merged;
}

/** Provider credentials are stored only in the local models.json file. */
export async function getProviderModelConfig(): Promise<Record<string, JsonObject>> {
	const root = await readFileObject("models.json");
	const providers = object(root.providers);
	return Object.fromEntries(Object.entries(providers).filter(([id]) => id.trim().length > 0).map(([id, config]) => [id, object(config)]));
}

export async function saveModelProvider(providerId: string, config: JsonObject): Promise<boolean> {
	const id = providerId.trim();
	if (!id) return false;
	assertNodeWritesEnabled();
	const root = await readFileObject("models.json");
	const providers = object(root.providers);
	providers[id] = config;
	await writeFileObject("models.json", { ...root, providers });
	return true;
}

export async function deleteModelProvider(providerId: string): Promise<boolean> {
	const id = providerId.trim();
	if (!id) return false;
	assertNodeWritesEnabled();
	const root = await readFileObject("models.json");
	const providers = object(root.providers);
	delete providers[id];
	await writeFileObject("models.json", { ...root, providers });
	return true;
}
