/**
 * Budgeted, class-driven retry for LLM streams, with reply guards.
 *
 * Adapted from MiniMax Code `packages/agent-core/src/pi-turn-runner/llm-retry.ts` (MIT License,
 * Copyright MiniMax Code). The policy is theirs:
 * - a retry is decided by the error classifier, never by a bare status code;
 * - retries are bounded by a count and by a time window measured from the first failure;
 * - the delay is equal-jitter exponential backoff, unless the provider asked for a longer one
 *   (`Retry-After`), and the provider's `x-should-retry: false` ends the retries;
 * - each attempt runs until its first committed output (text, reasoning or tool-call delta);
 *   a failure before that point is invisible to the caller, a failure after it is final;
 * - a device that is offline is waited for inside a window that is not charged as retries, and a
 *   sleep that overran its delay by far is read as the system having slept, which resets the window;
 * - a reply that is empty or stuck in a loop is asked again a bounded number of times.
 *
 * Differences from the original: no call lease, watchdog or partial-stream recovery (the Pi SDK
 * owns stream liveness), and the wrapper is installed on a `ModelRuntime.streamSimple` instead of
 * the agent's stream function, so Pi's auth routing for summaries stays byte-identical.
 */

import {
  createAssistantMessageEventStream,
  type Api,
  type ProviderResponse,
  type AssistantMessage,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  type Model,
  type SimpleStreamOptions,
  type Usage,
} from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { applyContextBudget, type ContextBudgetOptions } from "./context-budget.js";
import { LLMReplyLoopGuard, llmReplyLoopMessage, type LLMReplyLoopTrip } from "./llm-reply-loop-guard.js";
import {
  classifyLlmFailure,
  isLLMContextOverflowMessage,
  isLlmDeterministicRequestRejection,
  type LlmErrorReason,
} from "./llm-error-classifier.js";

export interface LlmRetryPolicy {
  /** Most retries after the first attempt. */
  readonly maxRetries: number;
  /** Delay before the first retry, before jitter. */
  readonly baseDelayMs: number;
  /** Upper bound of the computed backoff (a provider's `Retry-After` may exceed it). */
  readonly maxDelayMs: number;
  /** Window from the first failure in which retries are still allowed. */
  readonly maxRetryElapsedMs: number;
}

/** MiniMax Code's default policy: at most ten retries, none before 5 s, within 300 s. */
export const DEFAULT_LLM_RETRY_POLICY: Readonly<LlmRetryPolicy> = {
  maxRetries: 10,
  baseDelayMs: 5000,
  maxDelayMs: 30000,
  maxRetryElapsedMs: 300000,
};

export interface LlmReplyGuardPolicy {
  /** Times an empty reply (no text and no tool call) is asked again. */
  readonly emptyRetries: number;
  readonly loopGuard: boolean;
  /** Times a reply cut for looping is asked again when nothing was committed yet. */
  readonly loopRetries: number;
}

export const DEFAULT_LLM_REPLY_GUARD_POLICY: Readonly<LlmReplyGuardPolicy> = {
  emptyRetries: 2,
  loopGuard: true,
  loopRetries: 1,
};

export interface LlmNetworkRecovery {
  /** True while the device has no usable route to the provider. */
  readonly isOffline: (baseUrl: string | undefined, signal?: AbortSignal) => Promise<boolean>;
  /** How long an offline device is waited for; this time is not charged as retries. */
  readonly maxOfflineWaitMs: number;
  /** Pause between offline probes. */
  readonly probeDelayMs: number;
}

/** A sleep that took at least this much longer than asked is read as the system having slept. */
export const SYSTEM_WAKE_OVERRUN_MS = 30000;

export type LlmRetryWaitReason = "backoff" | "network";

export type LlmRetryEvent =
  | {
      type: "waiting";
      reason: LlmAttemptReason;
      attempt: number;
      maxRetries: number;
      /** Milliseconds until the next attempt; undefined while waiting for the network. */
      delayMs?: number;
      waitingForNetwork: boolean;
      /** The failed attempt did produce an HTTP response, so response telemetry saw it. */
      afterResponseStatus: boolean;
      message: string;
    }
  | { type: "recovered"; attempt: number }
  | { type: "exhausted"; reason: LlmAttemptReason; retriesUsed: number; cause: "max_retries" | "window_expired" | "network_wait_expired" };

/** Kinds that end the retries even when a retry would otherwise be allowed. */
type ExhaustedCause = Extract<LlmRetryEvent, { type: "exhausted" }>["cause"];

export interface LlmRetryOptions {
  readonly policy?: Partial<LlmRetryPolicy>;
  readonly replyGuard?: Partial<LlmReplyGuardPolicy>;
  readonly networkRecovery?: Partial<LlmNetworkRecovery>;
  readonly onEvent?: (event: LlmRetryEvent) => void;
  readonly nowMs?: () => number;
  readonly random?: () => number;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly contextBudget?: Partial<ContextBudgetOptions>;
}

type RuntimeStream = ModelRuntime["streamSimple"];
type Context = Parameters<RuntimeStream>[1];
type StreamOptions = Parameters<RuntimeStream>[2];

type InnerStream = (model: Model<Api>, context: Context, options?: StreamOptions) => AssistantMessageEventStream;

export interface RetryAttemptFacts {
  /** The failed attempt's HTTP response, when one arrived. */
  responseStatus?: number;
  retryAfterMs?: number;
  /** The provider's explicit retry advice header, when present. */
  shouldRetry?: boolean;
}

/** A classifier reason, or `reply_loop` for a reply the loop guard cut. */
export type LlmAttemptReason = LlmErrorReason | "reply_loop";

export interface LlmAttemptFailure {
  readonly thrown?: unknown;
  readonly final?: AssistantMessage;
  readonly reason: LlmAttemptReason;
  readonly retryable: boolean;
  readonly status?: number;
  readonly retryAfterMs?: number;
  readonly shouldRetry?: boolean;
  /** Set by the reply guards, which are not provider failures. */
  readonly guard?: "empty" | "reply_loop";
  readonly message: string;
}

/** Equal-jitter exponential backoff: half the bound is certain, the other half is random. */
export function computeBackoffMs(policy: LlmRetryPolicy, retryNumber: number, random: () => number = Math.random): number {
  const raw = policy.baseDelayMs * 2 ** Math.max(0, retryNumber - 1);
  const safe = Number.isSafeInteger(raw) ? raw : Number.MAX_SAFE_INTEGER;
  const bound = Math.min(safe, policy.maxDelayMs);
  return Math.floor(bound / 2 + random() * (bound / 2));
}

/** `Retry-After` in seconds or as an HTTP date; `retry-after-ms` in milliseconds. */
export function parseRetryAfterMs(headers: Record<string, string | string[] | undefined> | undefined, nowMs: number): number | undefined {
  if (!headers) return undefined;
  const read = (name: string): string | undefined => {
    const value = headers[name] ?? headers[name.toLowerCase()];
    return Array.isArray(value) ? value[0] : value;
  };
  const ms = Number.parseFloat(read("retry-after-ms") ?? "");
  if (Number.isFinite(ms) && ms >= 0) return Math.ceil(ms);
  const seconds = Number.parseFloat(read("retry-after") ?? "");
  if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1000);
  const date = Date.parse(read("retry-after") ?? "");
  return Number.isFinite(date) ? Math.max(0, date - nowMs) : undefined;
}

export function readShouldRetryHeader(headers: Record<string, string | string[] | undefined> | undefined): boolean | undefined {
  if (!headers) return undefined;
  const value = headers["x-should-retry"] ?? headers["X-Should-Retry"];
  const text = (Array.isArray(value) ? value[0] : value)?.trim().toLowerCase();
  return text === "true" ? true : text === "false" ? false : undefined;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function emptyUsage(): Usage {
  const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
  return { ...zero, cost: { ...zero, total: 0 } };
}

/** A detached failed assistant message for a request that produced no message of its own. */
export function failedMessage(model: Model<Api>, errorMessage: string, stopReason: "error" | "aborted" = "error"): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: emptyUsage(),
    stopReason,
    errorMessage,
    timestamp: Date.now(),
  };
}

function detached(partial: AssistantMessage | undefined, model: Model<Api>): AssistantMessage {
  return partial ? { ...partial, content: partial.content.map((block) => ({ ...block })) } : failedMessage(model, "");
}

function messageOf(event: AssistantMessageEvent): AssistantMessage | undefined {
  if (event.type === "done") return event.message;
  if (event.type === "error") return event.error;
  return event.partial;
}

/** The first output a caller could have seen: anything after this point is committed. */
function partialHasText(partial: AssistantMessage | undefined): boolean {
  if (!partial || !Array.isArray(partial.content)) return false;
  return partial.content.some((block) => block.type === "text" && typeof block.text === "string" && block.text.trim().length > 0);
}

function commitsOutput(event: AssistantMessageEvent): boolean {
  if (event.type === "text_delta") {
    // A delta with no accumulated text in its partial is not yet a visible reply
    // (some synthetic/test streams omit it); keep buffering so a loop guard can retry.
    return typeof event.delta === "string" && event.delta.length > 0 && partialHasText(event.partial);
  }
  if (event.type === "toolcall_delta" || event.type === "thinking_delta") {
    return typeof event.delta === "string" && event.delta.length > 0;
  }
  return event.type === "toolcall_end";
}

function isEmptyReply(message: AssistantMessage): boolean {
  if (message.stopReason !== "stop") return false;
  return !message.content.some((block) => (block.type === "text" && block.text.trim().length > 0) || block.type === "toolCall");
}

function errorEvent(error: AssistantMessage, aborted: boolean): AssistantMessageEvent {
  return { type: "error", reason: aborted ? "aborted" : "error", error };
}

/** A finished stream: the events already read, then one closing error. */
function failedStream(buffered: readonly AssistantMessageEvent[], error: AssistantMessage, aborted: boolean): AssistantMessageEventStream {
  const out = createAssistantMessageEventStream();
  for (const event of buffered) out.push(event);
  out.push(errorEvent(error, aborted));
  return out;
}

/**
 * Wrap a stream function with the budgeted retry and the reply guards. The returned function
 * resolves once an attempt committed output; retries before that are invisible to the caller.
 */
export function withLlmRetry(
  inner: InnerStream,
  options: LlmRetryOptions = {},
  /** Lets the installer re-entrancy-guard a call; returning false hands it to `inner` unchanged. */
  enter: (context: Context, done: () => Promise<unknown>) => boolean = () => true,
): InnerStream {
  const policy: LlmRetryPolicy = { ...DEFAULT_LLM_RETRY_POLICY, ...options.policy };
  const guard: LlmReplyGuardPolicy = { ...DEFAULT_LLM_REPLY_GUARD_POLICY, ...options.replyGuard };
  const network: LlmNetworkRecovery = {
    isOffline: async () => false,
    maxOfflineWaitMs: policy.maxRetryElapsedMs,
    probeDelayMs: 5000,
    ...options.networkRecovery,
  };
  const nowMs = options.nowMs ?? Date.now;
  const random = options.random ?? Math.random;
  const sleep = options.sleep ?? defaultSleep;
  const emit = (event: LlmRetryEvent): void => {
    try {
      options.onEvent?.(event);
    } catch {
      // Observability must not replace the failure being reported.
    }
  };

  const run = (async (model: Model<Api>, context: Context, streamOptions: StreamOptions | undefined): Promise<AssistantMessageEventStream> => {
    const callerSignal = streamOptions?.signal;
    let retriesUsed = 0;
    let emptyRetries = 0;
    let loopRetries = 0;
    let attempt = 0;
    let windowStartMs: number | undefined;
    let ownWaitWithoutStatus = false;

    const exhausted = (failure: LlmAttemptFailure, cause: ExhaustedCause): AssistantMessageEventStream => {
      emit({ type: "exhausted", reason: failure.reason, retriesUsed, cause });
      const aborted = callerSignal?.aborted === true;
      const final =
        failure.final ??
        (failure.guard === "reply_loop"
          ? failedMessage(model, failure.message)
          : failedMessage(model, failure.message || "Request failed", aborted ? "aborted" : "error"));
      return failedStream([], aborted ? { ...final, stopReason: "aborted" as const, errorMessage: undefined } : final, aborted);
    };

    const wait = async (ms: number): Promise<"slept" | "aborted" | "woke"> => {
      const startedAt = nowMs();
      try {
        await sleep(ms, callerSignal);
      } catch {
        return "aborted";
      }
      return nowMs() - startedAt > ms + SYSTEM_WAKE_OVERRUN_MS ? "woke" : "slept";
    };

    for (;;) {
      if (callerSignal?.aborted) {
        return failedStream([], failedMessage(model, "Request aborted", "aborted"), true);
      }
      attempt += 1;
      const outcome = await runAttempt(inner, model, context, streamOptions, guard);
      if (outcome.kind === "committed") {
        if (ownWaitWithoutStatus) emit({ type: "recovered", attempt });
        return outcome.stream;
      }
      const failure = outcome.failure;
      if (callerSignal?.aborted) {
        return failedStream([], failedMessage(model, failure.message || "Request aborted", "aborted"), true);
      }
      if (!failure.retryable) return exhausted(failure, "max_retries");

      if (failure.guard === "empty") {
        if (emptyRetries >= guard.emptyRetries) return exhausted(failure, "max_retries");
      } else if (failure.guard === "reply_loop") {
        if (loopRetries >= guard.loopRetries) return exhausted(failure, "max_retries");
      }

      // The time window runs from the first failure; a system sleep or an offline wait resets it.
      const now = nowMs();
      windowStartMs ??= now;
      if (now - windowStartMs > policy.maxRetryElapsedMs) return exhausted(failure, "window_expired");

      let delayMs: number;
      let waitingForNetwork = false;
      if (failure.reason === "network" && (await network.isOffline(model.baseUrl, callerSignal))) {
        waitingForNetwork = true;
        const networkDeadline = now + network.maxOfflineWaitMs;
        emit(waitEvent(failure, "network", undefined, waitingForNetwork, policy, retriesUsed));
        ownWaitWithoutStatus = ownWaitWithoutStatus || !failure.status;
        for (;;) {
          const probed = await wait(network.probeDelayMs);
          if (probed === "aborted") return failedStream([], failedMessage(model, "Request aborted", "aborted"), true);
          // Yield a macrotask so connectivity probes and external timers can advance
          // even when the injected sleep is a deterministic no-op clock.
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
          if (!(await network.isOffline(model.baseUrl, callerSignal))) break;
          if (nowMs() >= networkDeadline) return exhausted(failure, "network_wait_expired");
        }
        windowStartMs = undefined;
        delayMs = 0;
      } else {
        delayMs = computeBackoffMs(policy, retriesUsed + 1, random);
        if (failure.retryAfterMs !== undefined) {
          if (failure.retryAfterMs > policy.maxRetryElapsedMs) return exhausted(failure, "window_expired");
          delayMs = Math.max(delayMs, failure.retryAfterMs);
        }
        emit(waitEvent(failure, "backoff", delayMs, false, policy, retriesUsed));
        ownWaitWithoutStatus = ownWaitWithoutStatus || !failure.status;
      }

      if (retriesUsed + 1 > policy.maxRetries) return exhausted(failure, "max_retries");
      retriesUsed += 1;
      if (failure.guard === "empty") emptyRetries += 1;
      if (failure.guard === "reply_loop") loopRetries += 1;

      if (delayMs > 0) {
        const slept = await wait(delayMs);
        if (slept === "aborted") return failedStream([], failedMessage(model, "Request aborted", "aborted"), true);
        if (slept === "woke") windowStartMs = undefined;
      }
    }
  });

  return (model, context, streamOptions) => {
    const out = createAssistantMessageEventStream();
    if (!enter(context, () => out.result().then(() => undefined, () => undefined))) {
      return inner(model, context, streamOptions);
    }
    void (async () => {
      try {
        const stream = await run(model, context, streamOptions);
        for await (const event of stream) out.push(event);
        out.end(await stream.result().catch(() => undefined));
      } catch (thrown) {
        out.push(errorEvent(failedMessage(model, thrown instanceof Error ? thrown.message : String(thrown ?? "Unknown error")), false));
      }
    })();
    return out;
  };
}

function waitEvent(
  failure: LlmAttemptFailure,
  reason: LlmRetryWaitReason,
  delayMs: number | undefined,
  waitingForNetwork: boolean,
  policy: LlmRetryPolicy,
  retriesUsed: number,
): LlmRetryEvent {
  return {
    type: "waiting",
    reason: failure.reason,
    attempt: retriesUsed + 1,
    maxRetries: policy.maxRetries,
    delayMs,
    waitingForNetwork,
    afterResponseStatus: failure.status !== undefined,
    message: waitingForNetwork
      ? "网络连接中断，等待网络恢复后自动重试"
      : `模型请求失败（${failure.reason}），${Math.ceil((delayMs ?? 0) / 1000)} 秒后自动重试`,
  };
}

async function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Aborted"));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error("Aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, Math.max(0, ms));
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

type AttemptOutcome =
  | { kind: "committed"; stream: AssistantMessageEventStream }
  | { kind: "failed"; failure: LlmAttemptFailure };

/** One attempt up to its first committed output; after that its stream is handed over live. */
async function runAttempt(
  inner: InnerStream,
  model: Model<Api>,
  context: Context,
  streamOptions: StreamOptions | undefined,
  guard: LlmReplyGuardPolicy,
): Promise<AttemptOutcome> {
  const facts: RetryAttemptFacts = {};
  const stop = new AbortController();
  const callerSignal = streamOptions?.signal;
  const attemptOptions: SimpleStreamOptions = {
    ...(streamOptions ?? {}),
    // This layer owns the retries: the provider SDK must not run its own.
    maxRetries: 0,
    ...(callerSignal ? { signal: AbortSignal.any([callerSignal, stop.signal]) } : { signal: stop.signal }),
    onResponse: (response: ProviderResponse, responseModel: Model<Api>) => {
      const status = (response as { status?: unknown }).status;
      facts.responseStatus = typeof status === "number" ? status : undefined;
      const headers = (response as { headers?: unknown }).headers;
      const record = headers instanceof Headers ? Object.fromEntries(headers.entries()) : (headers as Record<string, string> | undefined);
      facts.retryAfterMs = parseRetryAfterMs(record, Date.now());
      facts.shouldRetry = readShouldRetryHeader(record);
      return streamOptions?.onResponse?.(response, responseModel);
    },
  };

  let source: AssistantMessageEventStream;
  try {
    source = inner(model, context, attemptOptions);
  } catch (thrown) {
    return { kind: "failed", failure: failureOf(model, thrown, undefined, facts, callerSignal) };
  }

  const iterator = source[Symbol.asyncIterator]();
  const buffered: AssistantMessageEvent[] = [];
  const loop = guard.loopGuard ? new LLMReplyLoopGuard() : undefined;
  let lastPartial: AssistantMessage | undefined;

  const release = async (): Promise<void> => {
    if (!stop.signal.aborted) stop.abort();
    await iterator.return?.().catch(() => undefined);
  };

  for (;;) {
    let next: IteratorResult<AssistantMessageEvent>;
    try {
      next = await iterator.next();
    } catch (thrown) {
      return { kind: "failed", failure: failureOf(model, thrown, lastPartial, facts, callerSignal) };
    }
    if (next.done) {
      let final: AssistantMessage;
      try {
        final = await source.result();
      } catch (thrown) {
        return { kind: "failed", failure: failureOf(model, thrown, lastPartial, facts, callerSignal) };
      }
      if (final.stopReason === "error" || final.stopReason === "aborted") {
        return { kind: "failed", failure: failureOf(model, undefined, final, facts, callerSignal) };
      }
      if (isEmptyReply(final)) {
        const message = "The model returned an empty reply.";
        return {
          kind: "failed",
          failure: { reason: "empty_response", retryable: true, guard: "empty", message, final: { ...final, stopReason: "error", errorMessage: message } },
        };
      }
      return { kind: "committed", stream: replay(buffered, final) };
    }
    const event = next.value;
    lastPartial = messageOf(event) ?? lastPartial;
    const trip = loop?.feed(event);
    if (trip) {
      await release();
      return { kind: "failed", failure: { reason: "reply_loop", retryable: true, guard: "reply_loop", message: llmReplyLoopMessage(trip), final: loopCutMessage(trip, lastPartial, model) } };
    }
    if (event.type === "error") {
      await release();
      return { kind: "failed", failure: failureOf(model, undefined, event.error, facts, callerSignal) };
    }
    if (commitsOutput(event)) {
      return { kind: "committed", stream: live(buffered, iterator, source, loop, model, release) };
    }
    buffered.push(event);
  }
}

/** A reply cut for looping, as a failed message carrying a stable diagnostic. */
function loopCutMessage(trip: LLMReplyLoopTrip, partial: AssistantMessage | undefined, model: Model<Api>): AssistantMessage {
  const text = llmReplyLoopMessage(trip);
  return {
    ...detached(partial, model),
    stopReason: "error",
    errorMessage: text,
    diagnostics: [
      {
        type: "aether.llm_stream_failure",
        timestamp: Date.now(),
        error: { name: "LLMStreamFailure", message: text, code: "llm_reply_loop" },
        details: { channel: trip.reasoning ? "reasoning" : "text", window: trip.window, runOn: trip.runOn },
      },
    ],
  } as AssistantMessage;
}

function failureOf(
  model: Model<Api>,
  thrown: unknown,
  final: AssistantMessage | undefined,
  facts: RetryAttemptFacts,
  callerSignal: AbortSignal | undefined,
): LlmAttemptFailure {
  const aborted = callerSignal?.aborted === true || final?.stopReason === "aborted" || isAbortError(thrown);
  const decision = classifyLlmFailure({
    raw: thrown,
    errorMessage: final?.errorMessage ?? (thrown instanceof Error ? thrown.message : undefined),
    statusCode: facts.responseStatus,
    explicitAbort: aborted,
  });
  const message = final?.errorMessage ?? decision.sanitizedMessage ?? (thrown instanceof Error ? thrown.message : String(thrown ?? "Unknown error"));
  // A context overflow is handled by Pi's own compaction retry, never resent unchanged.
  const overflow = isLLMContextOverflowMessage(message);
  const serverSaidNo = facts.shouldRetry === false && decision.reason !== "abort" && decision.reason !== "network" && decision.reason !== "timeout";
  return {
    thrown,
    final,
    reason: aborted ? "abort" : overflow ? "context_overflow" : decision.reason,
    retryable: !aborted && !overflow && decision.retryable && !isLlmDeterministicRequestRejection(decision) && !serverSaidNo,
    status: facts.responseStatus,
    retryAfterMs: facts.retryAfterMs,
    shouldRetry: facts.shouldRetry,
    message,
  };
}

/** Replays the events read before the terminal one, then closes with the final message. */
function replay(buffered: readonly AssistantMessageEvent[], final: AssistantMessage): AssistantMessageEventStream {
  const out = createAssistantMessageEventStream();
  for (const event of buffered) out.push(event);
  if (!buffered.some((event) => event.type === "done")) {
    out.push({ type: "done", reason: (final.stopReason ?? "stop") as "stop" | "length" | "toolUse" | "deferred", message: final });
  } else {
    out.end(final);
  }
  return out;
}

type LiveRelease = () => Promise<void>;

/** `instanceof` against the SDK class is unreliable across duplicate installs; duck-type instead. */
const AssistantMessageEventStreamLike = Object.getPrototypeOf(createAssistantMessageEventStream()) as Function;

/** The committed part of an attempt: buffered events, then the provider's events as they arrive. */
function live(
  buffered: readonly AssistantMessageEvent[],
  iterator: AsyncIterator<AssistantMessageEvent>,
  source: AssistantMessageEventStream,
  loop: LLMReplyLoopGuard | undefined,
  model: Model<Api>,
  release: LiveRelease,
): AssistantMessageEventStream {
  const out = createAssistantMessageEventStream();
  void (async () => {
    try {
      for (const event of buffered) out.push(event);
      for (;;) {
        const next = await iterator.next();
        if (next.done) {
          out.end(await source.result());
          return;
        }
        const trip = loop?.feed(next.value);
        if (trip) {
          await release();
          out.push(errorEvent(loopCutMessage(trip, messageOf(next.value), model), false));
          return;
        }
        out.push(next.value);
      }
    } catch (thrown) {
      // Committed output is kept; the failure after it is final.
      const text = thrown instanceof Error ? thrown.message : String(thrown ?? "Unknown error");
      out.push(errorEvent(failedMessage(model, text), false));
    }
  })();
  return out;
}

/**
 * Install the retry layer on a model runtime. Every request that goes through the runtime
 * (agent turns, summaries, auxiliary completions) shares one policy.
 *
 * Skipped on purpose: cache-warming replays (`disableContinuation`, which Pi documents for
 * them) and the runtime's own internal re-routing of a virtual model.
 */
export function installLlmResilience(runtime: ModelRuntime, options: LlmRetryOptions = {}): () => void {
  const inner = runtime.streamSimple.bind(runtime);
  const routing = new WeakSet<object>();
  const guarded = withLlmRetry(
    (model, context, streamOptions) => applyContextBudget(inner, model, context, streamOptions, options.contextBudget) as AssistantMessageEventStream,
    options,
    (context, done) => {
      if (routing.has(context)) return false;
      routing.add(context);
      void done().then(
        () => routing.delete(context),
        () => routing.delete(context),
      );
      return true;
    },
  );
  const passthrough = (model: Model<Api>, context: Context, streamOptions?: SimpleStreamOptions): AssistantMessageEventStream =>
    inner(model, context, streamOptions);
  runtime.streamSimple = (model, context, streamOptions) => {
    if (streamOptions?.disableContinuation) return passthrough(model, context, streamOptions);
    return guarded(model, context, streamOptions);
  };
  return () => {
    runtime.streamSimple = passthrough as ModelRuntime["streamSimple"];
  };
}
