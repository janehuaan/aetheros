import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Api, Model, SamplingParams, SamplingParamsByThinkingLevel } from "@earendil-works/pi-ai";
import { dataDir } from "../paths.js";

/** Aether's existing provider/model definition, normalized for Pi's runtime (v1.6.1+). */
export type AetherPiModelCost = {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
};

export type AetherPiModelEntry = {
	id: string;
	name: string;
	api: Api;
	baseUrl: string;
	input: Array<"text" | "image">;
	cost: AetherPiModelCost;
	contextWindow: number;
	/** Optional relay transcript byte budget, independent of model token capacity. */
	maxHistoryBytes?: number;
	maxTokens: number;
	reasoning: boolean;
	headers?: Record<string, string>;
	compat?: Model<Api>["compat"];
	thinkingLevelMap?: Model<Api>["thinkingLevelMap"];
	promptCache?: Model<Api>["promptCache"];
	inputLimits?: Model<Api>["inputLimits"];
	samplingParams?: SamplingParams;
	samplingParamsByThinkingLevel?: SamplingParamsByThinkingLevel;
};

export type AetherPiProvider = {
	providerId: string;
	name: string;
	baseUrl: string;
	/** Kept in memory only; callers must not log or persist this value. */
	apiKey?: string;
	api: Api;
	headers?: Record<string, string>;
	authHeader?: boolean;
	models: AetherPiModelEntry[];
};

export type AetherPiModelConfig = {
	providers: AetherPiProvider[];
	defaultModel?: { providerId: string; modelId: string };
	defaultThinkingLevel?: string;
};

type JsonObject = Record<string, unknown>;
const object = (value: unknown): JsonObject => value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {};
const optionalObject = (value: unknown): JsonObject | undefined => value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : undefined;
const str = (value: unknown): string | undefined => typeof value === "string" && value.trim() ? value.trim() : undefined;
const num = (value: unknown, fallback: number): number => typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
const nonNegativeNum = (value: unknown, fallback = 0): number => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;

function parseStringRecord(value: unknown): Record<string, string> | undefined {
	const record = optionalObject(value);
	if (!record) return undefined;
	const entries = Object.entries(record).flatMap(([k, v]) => typeof v === "string" && k.trim() ? [[k.trim(), v] as const] : []);
	return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function parseInputModalities(value: unknown): Array<"text" | "image"> {
	if (!Array.isArray(value)) return ["text", "image"];
	const valid = value.filter((item): item is "text" | "image" => item === "text" || item === "image");
	return valid.length > 0 ? [...new Set(valid)] : ["text", "image"];
}

function parseCost(value: unknown): AetherPiModelCost {
	const cost = object(value);
	return {
		input: nonNegativeNum(cost.input, 0),
		output: nonNegativeNum(cost.output, 0),
		cacheRead: nonNegativeNum(cost.cacheRead, 0),
		cacheWrite: nonNegativeNum(cost.cacheWrite, 0),
	};
}

function mergeCompat(providerCompat: unknown, modelCompat: unknown): Model<Api>["compat"] | undefined {
	const p = optionalObject(providerCompat);
	const m = optionalObject(modelCompat);
	if (!p && !m) return undefined;
	return { ...(p ?? {}), ...(m ?? {}) } as Model<Api>["compat"];
}

/** Split the persisted `provider/model` form without breaking provider IDs or
 * model IDs that themselves contain slashes. Prefer a known exact pair. */
export function parseModelReference(value: string, providers: AetherPiProvider[]): { providerId: string; modelId: string } | undefined {
	const exact = providers.flatMap((provider) => {
		const prefix = `${provider.providerId}/`;
		if (!value.startsWith(prefix)) return [];
		const modelId = value.slice(prefix.length);
		return provider.models.some((model) => model.id === modelId) ? [{ providerId: provider.providerId, modelId }] : [];
	}).sort((left, right) => right.providerId.length - left.providerId.length);
	if (exact.length > 0) return exact[0];
	// A relay may expose upstream names such as `mistral/deepseek-v4-1`. Nothing matched the whole
	// model id, so widen the provider side and narrow the model side until a provider claims it.
	for (let index = value.indexOf("/"); index > 0; index = value.indexOf("/", index + 1)) {
		const providerId = value.slice(0, index);
		const modelId = value.slice(index + 1);
		if (modelId && providers.some((candidate) => candidate.providerId === providerId)) return { providerId, modelId };
	}
	const slash = value.lastIndexOf("/");
	return slash > 0 && slash < value.length - 1
		? { providerId: value.slice(0, slash), modelId: value.slice(slash + 1) }
		: undefined;
}

async function readJson(path: string): Promise<JsonObject> {
	try { return object(JSON.parse(await readFile(path, "utf8"))); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw new Error(`Unable to read Aether model configuration (${path}): ${(error as Error).message}`);
	}
}

/** Resolve Pi SDK `Api` type: explicit config wins, then infer from provider ID / baseUrl. */
export function resolvePiApi(providerId: string, explicitApi?: string, baseUrl?: string): Api {
	const normalizedExplicit = str(explicitApi);
	if (normalizedExplicit) return normalizedExplicit as Api;
	const lowerId = providerId.trim().toLowerCase();
	const lowerUrl = (baseUrl ?? "").toLowerCase();
	if (lowerId === "anthropic" || lowerUrl.includes("api.anthropic.com")) return "anthropic-messages";
	if (lowerId === "openai-codex") return "openai-codex-responses";
	if (lowerId === "azure" || lowerId === "azure-openai-responses") return "azure-openai-responses";
	if (lowerId === "openai-responses" || lowerId === "openai") return "openai-responses";
	if (lowerId === "google" || lowerId === "google-generative-ai" || lowerUrl.includes("generativelanguage.googleapis.com")) return "google-generative-ai";
	if (lowerId === "google-vertex") return "google-vertex";
	if (lowerId === "amazon-bedrock" || lowerId === "bedrock") return "bedrock-converse-stream";
	if (lowerId === "mistral") return "mistral-conversations";
	return "openai-completions";
}

/**
 * Read Aether's `$AETHER_DIR/agent/models.json` and settings files without modifying them.
 * Credentials are returned only in memory for `ModelRuntime.registerProvider`.
 */
export async function loadAetherPiModelConfig(rootDir = dataDir): Promise<AetherPiModelConfig> {
	const agentDir = join(rootDir, "agent");
	const [modelsFile, settings, appSettings] = await Promise.all([
		readJson(join(agentDir, "models.json")),
		readJson(join(agentDir, "settings.json")),
		readJson(join(agentDir, "app_settings.json")),
	]);
	const providers: AetherPiProvider[] = [];
	for (const [providerId, raw] of Object.entries(object(modelsFile.providers))) {
		const provider = object(raw);
		const baseUrl = str(provider.baseUrl) ?? "https://api.openai.com/v1";
		const providerApi = resolvePiApi(providerId, str(provider.api), baseUrl);
		const providerHeaders = parseStringRecord(provider.headers);
		const providerAuthHeader = typeof provider.authHeader === "boolean" ? provider.authHeader : undefined;
		const providerContextWindow = num(provider.contextWindow, 128_000);
		const models = (Array.isArray(provider.models) ? provider.models : []).flatMap((rawModel): AetherPiModelEntry[] => {
			const item = object(rawModel);
			const id = str(item.id);
			if (!id) return [];
			const modelBaseUrl = str(item.baseUrl) ?? baseUrl;
			const modelApi = resolvePiApi(providerId, str(item.api) ?? providerApi, modelBaseUrl);
			const modelHeaders = parseStringRecord(item.headers);
			const compat = mergeCompat(provider.compat, item.compat);
			const thinkingLevelMap = optionalObject(item.thinkingLevelMap) as Model<Api>["thinkingLevelMap"] | undefined;
			const promptCache = optionalObject(item.promptCache) as Model<Api>["promptCache"] | undefined;
			const inputLimits = optionalObject(item.inputLimits) as Model<Api>["inputLimits"] | undefined;
			const samplingParams = optionalObject(item.samplingParams) as SamplingParams | undefined;
			const samplingParamsByThinkingLevel = optionalObject(item.samplingParamsByThinkingLevel) as SamplingParamsByThinkingLevel | undefined;
			return [{
				id,
				name: str(item.name) ?? id,
				api: modelApi,
				baseUrl: modelBaseUrl,
				input: parseInputModalities(item.input),
				cost: parseCost(item.cost),
				contextWindow: num(item.contextWindow, providerContextWindow),
				...(num(item.maxHistoryBytes ?? provider.maxHistoryBytes, 0) > 0 ? { maxHistoryBytes: num(item.maxHistoryBytes ?? provider.maxHistoryBytes, 0) } : {}),
				maxTokens: num(item.maxTokens, 8192),
				reasoning: item.reasoning === true,
				...(modelHeaders ? { headers: modelHeaders } : {}),
				...(compat ? { compat } : {}),
				...(thinkingLevelMap ? { thinkingLevelMap } : {}),
				...(promptCache ? { promptCache } : {}),
				...(inputLimits ? { inputLimits } : {}),
				...(samplingParams ? { samplingParams } : {}),
				...(samplingParamsByThinkingLevel ? { samplingParamsByThinkingLevel } : {}),
			}];
		});
		if (!models.length) continue;
		providers.push({
			providerId,
			name: str(provider.name) ?? providerId,
			baseUrl,
			...(str(provider.apiKey) ? { apiKey: str(provider.apiKey) } : {}),
			api: providerApi,
			...(providerHeaders ? { headers: providerHeaders } : {}),
			...(providerAuthHeader !== undefined ? { authHeader: providerAuthHeader } : {}),
			models,
		});
	}
	const defaultModelRaw = str(appSettings.defaultModel) ?? str(settings.defaultModel);
	const defaultProvider = str(appSettings.defaultProvider) ?? str(settings.defaultProvider);
	let defaultModel: AetherPiModelConfig["defaultModel"];
	if (defaultModelRaw) {
		if (defaultProvider && providers.some((provider) => provider.providerId === defaultProvider && provider.models.some((model) => model.id === defaultModelRaw))) {
			defaultModel = { providerId: defaultProvider, modelId: defaultModelRaw };
		} else if (parseModelReference(defaultModelRaw, providers)) defaultModel = parseModelReference(defaultModelRaw, providers);
		else if (defaultProvider) defaultModel = { providerId: defaultProvider, modelId: defaultModelRaw };
		else {
			const matches = providers.flatMap((p) => p.models.some((m) => m.id === defaultModelRaw) ? [p.providerId] : []);
			if (matches.length === 1) defaultModel = { providerId: matches[0], modelId: defaultModelRaw };
		}
	}
	return { providers, ...(defaultModel ? { defaultModel } : {}), ...(str(appSettings.defaultThinkingLevel) ?? str(settings.defaultThinkingLevel) ? { defaultThinkingLevel: str(appSettings.defaultThinkingLevel) ?? str(settings.defaultThinkingLevel) } : {}) };
}
