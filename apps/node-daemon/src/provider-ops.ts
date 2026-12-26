import { getAppSettings, getProviderModelConfig, saveModelProvider } from "./conversation-config.js";

type JsonObject = Record<string, unknown>;
const text = (value: unknown): string => typeof value === "string" ? value.trim() : "";
const obj = (value: unknown): JsonObject => value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {};
const positiveNum = (value: unknown): number | undefined => {
	const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
	return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : undefined;
};
/**
 * Read the limits a provider actually publishes for a model.
 *
 * The name heuristic below is a guess; a gateway that reports 1,048,576 for GLM while the guess says
 * 131,072 makes the context budget eight times too small, so every turn compacts. Published values win.
 */
const declaredLimits = (item: JsonObject): { contextWindow?: number; maxTokens?: number; input?: Array<"text" | "image">; reasoning?: boolean } => {
	// Output caps above 64k buy nothing for this agent and a bogus 1M ceiling makes some relays reject
	// the request, so the published value is honoured only up to that bound.
	const declaredMaxTokens = positiveNum(item.max_output_tokens) ?? positiveNum(item.maxOutputTokens) ?? positiveNum(item.max_completion_tokens);
	// The name heuristic cannot see modalities or reasoning support either: it dropped image input
	// and reasoning from qwen4-max every time the catalogue was refreshed.
	const modalities = obj(item.modalities);
	const inputs = Array.isArray(modalities.input) ? modalities.input.filter((entry): entry is string => typeof entry === "string") : [];
	const input: Array<"text" | "image"> | undefined = inputs.length
		? ["text", ...(inputs.some((entry) => /image|vision/i.test(entry)) ? ["image" as const] : [])]
		: undefined;
	return {
		contextWindow: positiveNum(item.context_length) ?? positiveNum(item.context_window) ?? positiveNum(item.max_input_tokens) ?? positiveNum(item.maxInputTokens),
		...(declaredMaxTokens ? { maxTokens: Math.min(declaredMaxTokens, 65_536) } : {}),
		...(input ? { input } : {}),
		...(typeof item.reasoning === "boolean" ? { reasoning: item.reasoning } : {}),
	};
};
const modelSpecs = (id: string) => {
	const name = id.toLowerCase();
	const vision = /gemini|claude|gpt-4o|gpt-4\.5|gpt-5|mimo|agnes|vision|(?:^|[-/])vl(?:[-/]|$)|image|kimi-k2\.[67]|kimi-k3|qwen-?3\.[78]/.test(name);
	const reasoning = /thinking|reason|r1|o1|o3|o4|high|claude-3-7|claude-sonnet-4|claude-opus-4|kimi-k2\.[78]|kimi-k3|qwen-?3\.[78]|glm-5/.test(name);
	const contextWindow = /gemini|gpt-5|minimax|mimo|agnes|deepseek|qwen-?3\.[78]/.test(name) ? 1_000_000
		: /kimi|sensenova|qwen-?3/.test(name) ? 262_144
		: /claude/.test(name) ? 200_000 : /qwen|glm|seed/.test(name) ? 131_072 : 128_000;
	return { vision, reasoning, contextWindow, maxTokens: contextWindow >= 1_000_000 ? 65_536 : contextWindow >= 200_000 ? 16_384 : 8_192 };
};
const modelName = (id: string): string => id.split("/").at(-1)?.replace(/[-_]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()) || id;
const chatModel = (id: string): boolean => !/(embedding|embed|whisper|tts|dall-e|moderation|rerank|bge-|speech|audio|text-to-)/i.test(id);

async function resolveProvider(input: JsonObject): Promise<{ id: string; provider: JsonObject }> {
	const providers = await getProviderModelConfig();
	const settings = await getAppSettings();
	const requested = text(input.providerId) || text(settings.defaultProvider);
	const match = requested
		? Object.entries(providers).find(([id, config]) => id === requested || text(config.name) === requested)
		: Object.entries(providers).length === 1 ? Object.entries(providers)[0] : undefined;
	if (!match && !text(input.baseUrl)) throw new Error(`Unknown model provider: ${requested || "(none)"}`);
	return {
		id: match?.[0] ?? requested,
		provider: {
			...(match?.[1] ?? {}),
			...(text(input.baseUrl) ? { baseUrl: text(input.baseUrl) } : {}),
			...(text(input.apiKey) ? { apiKey: text(input.apiKey) } : {}),
		},
	};
}

function requestHeaders(provider: JsonObject): Record<string, string> {
	const headers: Record<string, string> = { Accept: "application/json", ...obj(provider.headers) as Record<string, string> };
	const key = text(provider.apiKey);
	if (key && provider.authHeader !== false && !Object.keys(headers).some((name) => name.toLowerCase() === "authorization")) headers.Authorization = `Bearer ${key}`;
	return headers;
}

async function fetchModels(provider: JsonObject, timeoutMs = 8000): Promise<{ response: Response; payload: JsonObject }> {
	const baseUrl = text(provider.baseUrl).replace(/\/+$/, "");
	if (!baseUrl) throw new Error("Base URL is empty");
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const response = await fetch(`${baseUrl}/models`, { headers: requestHeaders(provider), signal: controller.signal });
		const payload = obj(await response.json().catch(() => ({})));
		return { response, payload };
	} finally { clearTimeout(timer); }
}

export async function pingModelProvider(input: JsonObject): Promise<JsonObject> {
	const { provider } = await resolveProvider(input);
	const baseUrl = text(provider.baseUrl).replace(/\/+$/, "");
	const start = Date.now();
	try {
		const { response, payload } = await fetchModels(provider, 6000);
		const data = Array.isArray(payload.data) ? payload.data : Array.isArray(payload.models) ? payload.models : [];
		return { ok: response.ok, status: response.status, latencyMs: Date.now() - start,
			message: response.ok ? "Connected" : response.status === 401 ? "API key unauthorized (HTTP 401)" : response.status === 404 ? "Provider endpoint not found (HTTP 404)" : `HTTP ${response.status}`,
			modelCount: data.length, resolvedBaseUrl: baseUrl };
	} catch (error) {
		return { ok: false, status: 0, latencyMs: Date.now() - start, message: error instanceof Error ? error.message : String(error), resolvedBaseUrl: baseUrl };
	}
}

export async function fetchProviderRemoteModels(input: JsonObject): Promise<JsonObject> {
	const { id, provider } = await resolveProvider(input);
	try {
		const { response, payload } = await fetchModels(provider);
		if (!response.ok) return { success: false, count: 0, models: [], error: `HTTP ${response.status}: ${text(obj(payload.error).message) || response.statusText}` };
		const rawModels = Array.isArray(payload.data) ? payload.data : Array.isArray(payload.models) ? payload.models : [];
		const models = rawModels.flatMap((item) => {
			const itemObj = obj(item); const modelId = text(itemObj.id);
			if (!modelId || !chatModel(modelId)) return [];
			const specs = modelSpecs(modelId);
			const declared = declaredLimits(itemObj);
			return [{ id: modelId, name: modelName(modelId), api: "openai-completions", input: declared.input ?? (specs.vision ? ["text", "image"] : ["text"]), reasoning: declared.reasoning ?? specs.reasoning,
				contextWindow: declared.contextWindow ?? specs.contextWindow, maxTokens: declared.maxTokens ?? specs.maxTokens, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }];
		});
		if (id) {
			const existing = (await getProviderModelConfig())[id] ?? provider;
			const currentModels = Array.isArray(existing.models) ? existing.models.map(obj) : [];
			const byId = new Map(currentModels.map((model) => [text(model.id), model]));
			for (const model of models) byId.set(text(model.id), { ...byId.get(text(model.id)), ...model });
			await saveModelProvider(id, { ...existing, baseUrl: provider.baseUrl, ...(provider.apiKey ? { apiKey: provider.apiKey } : {}), models: [...byId.values()] });
		}
		return { success: true, count: models.length, models };
	} catch (error) {
		return { success: false, count: 0, models: [], error: error instanceof Error ? error.message : String(error) };
	}
}

export async function probeModelCapabilities(input: JsonObject): Promise<JsonObject> {
	const modelId = text(input.modelId);
	if (!modelId) throw new Error("modelId is required");
	const { id, provider } = await resolveProvider(input);
	const specs = modelSpecs(modelId); const start = Date.now();
	const baseUrl = text(provider.baseUrl).replace(/\/+$/, "");
	let ok = false; let error: string | undefined; let reasoning = specs.reasoning;
	try {
		if (!baseUrl) throw new Error("Base URL is empty");
		const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), 10_000);
		try {
			const response = await fetch(`${baseUrl}/chat/completions`, { method: "POST", headers: { ...requestHeaders(provider), "Content-Type": "application/json" },
				body: JSON.stringify({ model: modelId, messages: [{ role: "user", content: "1+1=?" }], max_tokens: 10 }), signal: controller.signal });
			const payload = obj(await response.json().catch(() => ({})));
			if (!response.ok) throw new Error(text(obj(payload.error).message) || `HTTP ${response.status}`);
			ok = true;
			const choice = Array.isArray(payload.choices) ? obj(payload.choices[0]) : {};
			const message = obj(choice.message);
			const usage = obj(payload.usage); const details = obj(usage.completion_tokens_details);
			if (text(message.reasoning_content) || Number(details.reasoning_tokens) > 0) reasoning = true;
		} finally { clearTimeout(timer); }
	} catch (cause) { error = cause instanceof Error ? cause.message : String(cause); }
	// A probe only learns what a model *answers*; it never measures capacity. Keep the window and
	// output cap already recorded for this model, and fall back to the name heuristic only when absent.
	const existingProvider = id ? (await getProviderModelConfig())[id] : undefined;
	const existingModel = Array.isArray(existingProvider?.models)
		? existingProvider.models.map(obj).find((model) => text(model.id) === modelId)
		: undefined;
	const contextWindow = positiveNum(existingModel?.contextWindow) ?? specs.contextWindow;
	const maxTokens = positiveNum(existingModel?.maxTokens) ?? specs.maxTokens;
	const result = { modelId, ok, latencyMs: Date.now() - start, contextWindow, maxTokens, reasoning,
		input: specs.vision ? ["text", "image"] : ["text"], ...(error ? { error } : {}), probedAt: Date.now(),
		details: { visionSupport: specs.vision, detectedMaxTokens: maxTokens, detectedContext: contextWindow, reasoningTokensDetected: reasoning } };
	if (id) {
		const existing = existingProvider;
		if (existing && Array.isArray(existing.models)) {
			const models = existing.models.map((item) => { const model = obj(item); return text(model.id) === modelId ? { ...model, reasoning, input: result.input, contextWindow, maxTokens } : model; });
			await saveModelProvider(id, { ...existing, models });
		}
	}
	return result;
}

export async function batchProbeProviderModels(input: JsonObject): Promise<JsonObject> {
	const providerId = text(input.providerId);
	const configured = (await getProviderModelConfig())[providerId];
	if (!configured) throw new Error(`Unknown model provider: ${providerId}`);
	const allowed = Array.isArray(input.modelIds) ? new Set(input.modelIds.filter((item): item is string => typeof item === "string")) : undefined;
	const models = Array.isArray(configured.models) ? configured.models.map(obj).filter((model) => !allowed || allowed.has(text(model.id))) : [];
	const results: JsonObject[] = [];
	for (const model of models) results.push(await probeModelCapabilities({ providerId, modelId: text(model.id) }));
	return { results, count: results.length };
}

export async function getProviderAuthStatus(): Promise<JsonObject[]> {
	const providers = await getProviderModelConfig();
	return Object.entries(providers).map(([provider, config]) => ({
		provider,
		type: text(config.apiKey) ? "api_key" : undefined,
		source: "local_config",
		configured: Boolean(text(config.apiKey)),
	}));
}

export async function providerLogin(providerId: string, authType: string): Promise<JsonObject> {
	if (authType !== "api_key") throw new Error("OAuth login is not available in the Node desktop runtime; configure the provider API key in Models settings");
	const config = (await getProviderModelConfig())[providerId];
	if (!config) throw new Error(`Unknown model provider: ${providerId}`);
	if (!text(config.apiKey)) throw new Error(`No API key is configured for ${providerId}`);
	return { provider: providerId, type: "api_key" };
}

export async function providerLogout(providerId: string): Promise<boolean> {
	const config = (await getProviderModelConfig())[providerId];
	if (!config) return false;
	const next = { ...config };
	delete next.apiKey;
	return saveModelProvider(providerId, next);
}
