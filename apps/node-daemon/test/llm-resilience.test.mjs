import { describe, expect, it } from "vitest";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { DEFAULT_LLM_RETRY_POLICY, installLlmResilience, withLlmRetry } from "../dist/agent/llm-retry.js";
import { LLM_ERROR_REASONS, classifyLlmFailure } from "../dist/agent/llm-error-classifier.js";
import { LLMReplyLoopGuard } from "../dist/agent/llm-reply-loop-guard.js";
import { boundRequestImages, estimateContextTokens, resolveDynamicMaxTokens } from "../dist/agent/context-budget.js";

const model = { id: "test-model", api: "openai-completions", provider: "test", baseUrl: "http://127.0.0.1:9", contextWindow: 128000, maxTokens: 8192 };
const context = { messages: [{ role: "user", content: "hi", timestamp: Date.now() }] };

const usage = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
const message = (overrides = {}) => ({ role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id, usage: usage(), stopReason: "stop", timestamp: Date.now(), ...overrides });
const textMessage = (text) => message({ content: [{ type: "text", text }] });

/** A stream that emits `events`, then closes with `final`. */
function streamOf(events, final) {
	const stream = createAssistantMessageEventStream();
	for (const event of events) stream.push(event);
	stream.end(final);
	return stream;
}

function failedAttempt(errorMessage) {
	const error = message({ stopReason: "error", errorMessage });
	return streamOf([{ type: "start", partial: message({ stopReason: "aborted" }) }, { type: "error", reason: "error", error }], error);
}

function goodAttempt(text) {
	const final = textMessage(text);
	const partial = message({ stopReason: "aborted" });
	return streamOf([
		{ type: "start", partial },
		{ type: "text_start", contentIndex: 0, partial },
		{ type: "text_delta", contentIndex: 0, delta: text, partial },
		{ type: "text_end", contentIndex: 0, content: text, partial },
		{ type: "done", reason: "stop", message: final },
	], final);
}

/** Deterministic clock and sleep: time advances by exactly what was asked. */
function harness() {
	const delays = [];
	let now = 1_000_000;
	return {
		delays,
		nowMs: () => now,
		random: () => 0.5,
		sleep: async (ms) => { delays.push(ms); now += ms; },
	};
}

async function collect(stream) {
	const events = [];
	for await (const event of stream) events.push(event);
	return { events, final: await stream.result() };
}

describe("LLM error classifier", () => {
	it("keeps its reasons a bounded enum", () => {
		expect(LLM_ERROR_REASONS).toContain("rate_limited");
		expect(LLM_ERROR_REASONS).toContain("network");
		expect(LLM_ERROR_REASONS.length).toBeLessThan(32);
	});

	it("retries throttles, server errors and transport failures", () => {
		expect(classifyLlmFailure({ statusCode: 429, errorMessage: "Too many requests" })).toMatchObject({ retryable: true });
		expect(classifyLlmFailure({ statusCode: 503, errorMessage: "Service Unavailable" })).toMatchObject({ retryable: true });
		expect(classifyLlmFailure({ raw: Object.assign(new Error("fetch failed"), { code: "ECONNRESET" }) })).toMatchObject({ retryable: true });
	});

	it("never retries auth, quota, cancellations, refusals or context overflow", () => {
		expect(classifyLlmFailure({ statusCode: 401, errorMessage: "Invalid API key" })).toMatchObject({ retryable: false });
		expect(classifyLlmFailure({ statusCode: 429, errorMessage: "You exceeded your current quota, please check your plan and billing details." })).toMatchObject({ retryable: false });
		expect(classifyLlmFailure({ explicitAbort: true, errorMessage: "Request was aborted" })).toMatchObject({ retryable: false, reason: "abort" });
		expect(classifyLlmFailure({ statusCode: 400, errorMessage: "prompt is too long: 200000 tokens > 128000 maximum" })).toMatchObject({ retryable: false });
	});

	it("fails closed on failures it has no evidence for", () => {
		expect(classifyLlmFailure({ errorMessage: "something odd happened" })).toMatchObject({ retryable: false });
	});
});

describe("withLlmRetry", () => {
	it("retries a transient failure before any output and hides it from the caller", async () => {
		const h = harness();
		let calls = 0;
		const retry = withLlmRetry(() => (++calls === 1 ? failedAttempt("HTTP 503: Service Unavailable") : goodAttempt("done")), {
			...h,
			policy: { baseDelayMs: 1000, maxDelayMs: 4000 },
		});
		const { events, final } = await collect(retry(model, context));
		expect(calls).toBe(2);
		expect(final.stopReason).toBe("stop");
		expect(events.some((event) => event.type === "error")).toBe(false);
		// Equal jitter with random() = 0.5 lands on three quarters of the bound.
		expect(h.delays).toEqual([750]);
	});

	it("waits at least as long as the provider's Retry-After", async () => {
		const h = harness();
		let calls = 0;
		const retry = withLlmRetry((_model, _context, options) => {
			calls += 1;
			if (calls > 1) return goodAttempt("done");
			options.onResponse({ status: 429, headers: { "retry-after": "7" } }, model);
			return failedAttempt("HTTP 429: rate limited");
		}, { ...h, policy: { baseDelayMs: 1000, maxDelayMs: 4000 } });
		const { final } = await collect(retry(model, context));
		expect(calls).toBe(2);
		expect(h.delays).toEqual([7000]);
		expect(final.stopReason).toBe("stop");
	});

	it("stops the retries when the provider says x-should-retry: false", async () => {
		let calls = 0;
		const retry = withLlmRetry((_model, _context, options) => {
			calls += 1;
			options.onResponse({ status: 503, headers: { "x-should-retry": "false" } }, model);
			return failedAttempt("HTTP 503");
		}, harness());
		const { final } = await collect(retry(model, context));
		expect(calls).toBe(1);
		expect(final.stopReason).toBe("error");
	});

	it("gives up after the configured number of retries", async () => {
		const h = harness();
		let calls = 0;
		const retry = withLlmRetry(() => { calls += 1; return failedAttempt("HTTP 503"); }, { ...h, policy: { maxRetries: 2, baseDelayMs: 1000, maxDelayMs: 2000 } });
		const { final } = await collect(retry(model, context));
		expect(calls).toBe(3);
		expect(h.delays.length).toBe(2);
		expect(final.stopReason).toBe("error");
	});

	it("waits for the network without charging retries, then succeeds", async () => {
		const h = harness();
		let online = false;
		let calls = 0;
		const events = [];
		const retry = withLlmRetry(() => { calls += 1; return online ? goodAttempt("back") : failedAttempt("fetch failed"); }, {
			...h,
			networkRecovery: { isOffline: async () => !online, maxOfflineWaitMs: 60000, probeDelayMs: 1000 },
			onEvent: (event) => events.push(event),
		});
		const started = retry(model, context);
		// The network comes back during the first offline probe.
		setTimeout(() => { online = true; }, 5);
		const { final } = await collect(started);
		expect(final.stopReason).toBe("stop");
		expect(calls).toBe(2);
		expect(events.some((event) => event.type === "waiting" && event.waitingForNetwork)).toBe(true);
		expect(events.some((event) => event.type === "recovered")).toBe(true);
	});

	it("keeps the default MiniMax policy: ten retries of at least five seconds within five minutes", () => {
		expect(DEFAULT_LLM_RETRY_POLICY).toEqual({ maxRetries: 10, baseDelayMs: 5000, maxDelayMs: 30000, maxRetryElapsedMs: 300000 });
	});
});

describe("reply guards", () => {
	it("asks again for an empty reply", async () => {
		let calls = 0;
		const retry = withLlmRetry(() => (++calls === 1 ? streamOf([], message({ content: [{ type: "thinking", thinking: "..." }] })) : goodAttempt("answer")), harness());
		const { final } = await collect(retry(model, context));
		expect(calls).toBe(2);
		expect(final.stopReason).toBe("stop");
		expect(final.content[0].text).toBe("answer");
	});

	it("cuts a reply stuck in a loop and ends it with an error", async () => {
		const guard = new LLMReplyLoopGuard();
		let trip;
		for (let index = 0; index < 400 && !trip; index += 1) {
			trip = guard.feed({ type: "text_delta", contentIndex: 0, delta: "Now. ", partial: textMessage("") });
		}
		expect(trip).toBeTruthy();
		expect(trip.reasoning).toBe(false);
	});

	it("retries a looping reply once, then reports the loop", async () => {
		const loopAttempt = () => {
			const stream = createAssistantMessageEventStream();
			const partial = textMessage("");
			stream.push({ type: "start", partial });
			for (let index = 0; index < 400; index += 1) stream.push({ type: "text_delta", contentIndex: 0, delta: "Now. ", partial });
			stream.end(textMessage("Now. ".repeat(400)));
			return stream;
		};
		let calls = 0;
		const retry = withLlmRetry(() => { calls += 1; return loopAttempt(); }, harness());
		const { events, final } = await collect(retry(model, context));
		expect(calls).toBe(2);
		expect(final.stopReason).toBe("error");
		expect(String(final.errorMessage)).toMatch(/loop/i);
		expect(events.filter((event) => event.type === "error").length).toBe(1);
	});
});

describe("context budget", () => {
	it("only narrows the output limit near the context window", () => {
		expect(resolveDynamicMaxTokens({ contextWindow: 128000, configuredMaxTokens: 8192, estimatedContextTokens: 20000 })).toBe(8192);
		expect(resolveDynamicMaxTokens({ contextWindow: 32000, configuredMaxTokens: 16384, estimatedContextTokens: 20000 })).toBe(9952);
		expect(resolveDynamicMaxTokens({ contextWindow: 8000, configuredMaxTokens: 16384, estimatedContextTokens: 7900 })).toBe(16384);
		expect(resolveDynamicMaxTokens({ contextWindow: undefined, configuredMaxTokens: 4096, estimatedContextTokens: 10 })).toBe(4096);
	});

	it("counts ASCII and other scripts differently", () => {
		expect(estimateContextTokens({ ascii: 400, other: 100 })).toBe(200);
	});

	it("keeps the newest images and marks the dropped ones without touching history", () => {
		const image = (n) => ({ type: "image", data: String(n), mimeType: "image/png" });
		const history = [0, 1, 2, 3, 4].map((n) => ({ role: "user", content: [image(n)], timestamp: n }));
		const bounded = boundRequestImages(history, 2);
		expect(bounded.omittedCount).toBe(3);
		expect(bounded.messages[0].content[0].type).toBe("text");
		expect(bounded.messages[4].content[0]).toEqual(image(4));
		expect(history[0].content[0]).toEqual(image(0));
	});
});

describe("installLlmResilience", () => {
	it("wraps the runtime's stream function and leaves cache-warming replays alone", async () => {
		let plain = 0;
		let calls = 0;
		const runtime = {
			streamSimple() {
				plain += 1;
				calls += 1;
				return calls === 1 ? failedAttempt("HTTP 503") : goodAttempt("ok");
			},
		};
		const restore = installLlmResilience(runtime, { ...harness(), policy: { baseDelayMs: 1000, maxDelayMs: 2000 } });
		const { final } = await collect(runtime.streamSimple(model, context));
		expect(calls).toBe(2);
		expect(final.stopReason).toBe("stop");
		await collect(runtime.streamSimple(model, context, { disableContinuation: true }));
		expect(plain).toBe(2 + 1);
		restore();
		expect(typeof runtime.streamSimple).toBe("function");
	});
});
