/**
 * Per-request context budget: output clamp and image ceiling.
 *
 * Adapted from MiniMax Code's context manager
 * (`packages/agent-modules/context-manager/src/{provider-budget,request-media}.ts`,
 * MIT License, Copyright MiniMax Code) for the Pi SDK AetherOS uses:
 * - `resolveDynamicMaxTokens`: never ask for more output tokens than the model's window has left
 *   after the request, so a request near the window edge is not rejected for
 *   `input + max_tokens > context window` (Pi's overflow recovery stays as the last resort);
 * - `boundRequestImages`: inline images live in persisted history and every request re-sends all of
 *   them, so without a ceiling a long session passes the provider's per-request image limit and
 *   every following request fails the same way (MiniMax #425). The oldest images are replaced by a
 *   short text marker; the newest ones are kept, so the request prefix stays cache-friendly.
 *
 * Not ported: the BPE token estimator (a conservative character estimate is used), image resizing
 * and the process-wide decode gate, which need changes inside pi-ai.
 */

import type { Api, Model } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

/** Stays below the smallest general-purpose per-request limit seen in practice (30). */
export const DEFAULT_MAX_IMAGES_PER_REQUEST = 20;
/** Space kept free for the system prompt, tools and estimation error. */
export const CONTEXT_MARGIN_TOKENS = 2048;
/** Never clamp the output below this, so a reply can still complete. */
export const MIN_OUTPUT_TOKENS = 16384;

export interface ContextBudgetOptions {
  readonly maxImagesPerRequest: number;
}

export const DEFAULT_CONTEXT_BUDGET: Readonly<ContextBudgetOptions> = {
  maxImagesPerRequest: DEFAULT_MAX_IMAGES_PER_REQUEST,
};

export interface DynamicMaxTokensInput {
  readonly contextWindow: number | undefined;
  /** The output limit that would have been sent without this layer. */
  readonly configuredMaxTokens: number | undefined;
  readonly estimatedContextTokens: number;
}

/** `configuredMaxTokens` narrowed to the window's remainder, but not below the output floor. */
export function resolveDynamicMaxTokens(input: DynamicMaxTokensInput): number | undefined {
  const { contextWindow, configuredMaxTokens, estimatedContextTokens } = input;
  if (!contextWindow || contextWindow <= 0) return configuredMaxTokens;
  const requested = configuredMaxTokens !== undefined && configuredMaxTokens > 0 ? configuredMaxTokens : contextWindow;
  const remaining = contextWindow - estimatedContextTokens - CONTEXT_MARGIN_TOKENS;
  if (remaining >= requested) return configuredMaxTokens;
  // Already at/over the window edge: clamping output cannot rescue the request, and
  // a tiny max_tokens would truncate the reply; let Pi's overflow recovery handle it.
  if (remaining <= 0) return configuredMaxTokens;
  return Math.max(1, Math.min(requested, Math.floor(remaining)));
}

/**
 * Conservative token estimate of the request text: ASCII at four characters per token, every
 * other character at one token (CJK is 1–1.5 characters per token). Tool definitions and the
 * system prompt are covered by the margin.
 */
export function estimateContextTokens(textLength: { ascii: number; other: number }): number {
  return Math.ceil(textLength.ascii / 4) + textLength.other;
}

export function countRequestText(text: unknown, into: { ascii: number; other: number }): void {
  if (typeof text !== "string") return;
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) < 0x80) into.ascii += 1;
    else into.other += 1;
  }
}

interface RequestImage {
  readonly type: "image";
}

interface ImageBlock {
  readonly type: string;
  readonly text?: string;
  readonly data?: string;
  readonly mimeType?: string;
}

function isImageBlock(block: unknown): block is ImageBlock {
  return typeof block === "object" && block !== null && (block as { type?: unknown }).type === "image";
}

/** The request copy with at most `maxImages` newest inline images; the caller's history is untouched. */
export function boundRequestImages<T>(messages: readonly T[], maxImages: number): { messages: T[]; omittedCount: number } {
  const positions: Array<{ message: number; block: number }> = [];
  messages.forEach((message, messageIndex) => {
    const content = (message as { content?: unknown }).content;
    if (!Array.isArray(content)) return;
    content.forEach((block, blockIndex) => {
      if (isImageBlock(block)) positions.push({ message: messageIndex, block: blockIndex });
    });
  });
  const omitted = new Set(positions.slice(0, Math.max(0, positions.length - maxImages)).map((position) => `${position.message}:${position.block}`));
  if (omitted.size === 0) return { messages: [...messages], omittedCount: 0 };
  const marker = `[image omitted: ${omitted.size} older image(s) dropped to respect the per-request image limit of ${maxImages}]`;
  return {
    messages: messages.map((message, messageIndex) => {
      const content = (message as { content?: unknown }).content;
      if (!Array.isArray(content)) return message;
      let changed = false;
      const nextContent = content.map((block, blockIndex) => {
        if (!omitted.has(`${messageIndex}:${blockIndex}`)) return block;
        changed = true;
        return { type: "text", text: marker };
      });
      return changed ? ({ ...message, content: nextContent } as T) : message;
    }),
    omittedCount: omitted.size,
  };
}

/** Apply both budgets to one request. */
export function applyContextBudget(
  inner: ModelRuntime["streamSimple"],
  model: Model<Api>,
  context: { messages?: unknown[] },
  options: Parameters<ModelRuntime["streamSimple"]>[2],
  budget: Partial<ContextBudgetOptions> = {},
): ReturnType<ModelRuntime["streamSimple"]> {
  const maxImages = budget.maxImagesPerRequest ?? DEFAULT_CONTEXT_BUDGET.maxImagesPerRequest;
  let nextContext = context as Parameters<ModelRuntime["streamSimple"]>[1];
  if (Array.isArray(context?.messages)) {
    const text = { ascii: 0, other: 0 };
    let imageCount = 0;
    for (const message of context.messages) {
      const content = (message as { content?: unknown })?.content;
      if (typeof content === "string") countRequestText(content, text);
      else if (Array.isArray(content)) {
        for (const block of content) {
          if (!block || typeof block !== "object") continue;
          if ((block as { type?: unknown }).type === "image") imageCount += 1;
          else countRequestText((block as { text?: unknown }).text, text);
        }
      }
    }
    if (imageCount > maxImages && maxImages > 0) nextContext = { ...context, messages: boundRequestImages(context.messages, maxImages).messages } as Parameters<ModelRuntime["streamSimple"]>[1];
    const maxTokens = resolveDynamicMaxTokens({
      contextWindow: model.contextWindow,
      configuredMaxTokens: options?.maxTokens ?? model.maxTokens,
      estimatedContextTokens: estimateContextTokens(text),
    });
    if (maxTokens !== undefined && maxTokens !== options?.maxTokens) options = { ...(options ?? {}), maxTokens };
  }
  return inner(model, nextContext, options);
}
