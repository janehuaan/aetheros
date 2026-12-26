/**
 * Structured LLM error classifier shared by AetherOS diagnostics and the retry layer.
 *
 * Adapted from MiniMax Code `packages/shared/src/llm-error-classifier.ts` (MIT License,
 * Copyright MiniMax Code; see THIRD_PARTY_NOTICES in the MiniMax Code distribution).
 *
 * The design is theirs: turn any thrown value or failed assistant message into bounded
 * `facts` (HTTP status, upstream status code, timeout/abort flags) plus `signals` (a small
 * closed set), then derive the retry decision from those facts only. Business limits,
 * cancellations, safety refusals and deterministic request rejections always win over an
 * outer transient-looking status; unknown failures fail closed (not retried).
 *
 * Omitted from the original on purpose: MiniMax's daemon wire protocol codes, BYOK
 * attribution, local-resource kinds and plugin-only entry points.
 */

// Constants below are ported verbatim from MiniMax Code
// packages/shared/src/llm-error-classifier.ts (MIT).
export const SAFE_NETWORK_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EPIPE',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ENETDOWN',
  'EADDRNOTAVAIL',
  'UND_ERR_SOCKET',
  'ERR_STREAM_PREMATURE_CLOSE',
  'ENOTFOUND',
  'ETIMEDOUT',
  'ESOCKETTIMEDOUT',
  'ECONNABORTED',
  'ERR_CONNECTION_REFUSED',
  'ERR_CONNECTION_RESET',
  'ERR_CONNECTION_CLOSED',
  'ERR_NETWORK_IO_SUSPENDED',
  'ERR_NETWORK_CHANGED',
  'ERR_NAME_NOT_RESOLVED',
  'ERR_INTERNET_DISCONNECTED',
  'ERR_ADDRESS_UNREACHABLE',
  'ERR_PROXY_CONNECTION_FAILED',
  'ERR_HTTP2_PROTOCOL_ERROR',
  'ERR_HTTP2_STREAM_ERROR',
  'NGHTTP2_INTERNAL_ERROR',
  'NGHTTP2_REFUSED_STREAM',
  'NGHTTP2_CANCEL',
  // Retry this record-integrity failure, not arbitrary TLS/certificate errors.
  'ERR_SSL_BAD_RECORD_MAC_ALERT',
  'ERR_TIMED_OUT',
  'ERR_CONNECTION_TIMED_OUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);
const CONNECTION_ERROR_MESSAGE_RE = /Connection error\.?/i;
const ABORT_MESSAGE_RE = /\babort(?:ed|ing)?\b/i;
const TRANSIENT_TIMEOUT_MESSAGE_RE =
  /\b(?:timed?\s*out|timeout|ETIMEDOUT|ESOCKETTIMEDOUT|ECONNABORTED|UND_ERR_(?:CONNECT|HEADERS|BODY)_TIMEOUT)\b/i;
const TRANSIENT_NETWORK_MESSAGE_RE =
  /\b(?:ECONNREFUSED|ECONNRESET|EPIPE|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ENETDOWN|EADDRNOTAVAIL|fetch failed|network(?:_error)?)\b/i;
const SAFE_TRANSPORT_NETWORK_MESSAGE_RE =
  /\b(?:ECONNREFUSED|ECONNRESET|EPIPE|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ENETDOWN|EADDRNOTAVAIL|fetch failed)\b/i;
const CHROMIUM_NETWORK_MESSAGE_RE =
  /\bnet::ERR_(?:CONNECTION_(?:RESET|CLOSED|REFUSED)|NETWORK_IO_SUSPENDED|NETWORK_CHANGED|NAME_NOT_RESOLVED|INTERNET_DISCONNECTED|ADDRESS_UNREACHABLE|PROXY_CONNECTION_FAILED|HTTP2_(?:PROTOCOL|STREAM)_ERROR|SSL_BAD_RECORD_MAC_ALERT)\b/i;
const CHROMIUM_TIMEOUT_MESSAGE_RE = /\bnet::ERR_(?:TIMED_OUT|CONNECTION_TIMED_OUT)\b/i;
// Stable transport codes and premature-EOF diagnostics emitted by providers and HTTP/2 stacks.
// Do not treat bare "terminated" or arbitrary "closed" as network failures.
const STREAM_DISCONNECT_MESSAGE_RE =
  /\b(?:UND_ERR_SOCKET|ERR_STREAM_PREMATURE_CLOSE|socket hang up|NGHTTP2_(?:INTERNAL_ERROR|REFUSED_STREAM|CANCEL)|HTTP2(?:StreamReset|RefusedStream))\b|\bstream ended without any message events\b|\bStream ended without (?:a finish reason|finish_reason)\b|\bstream closed before a (?:finish_reason|terminal response event)\b|\bCodex stream ended before terminal completion event\b|\bWebSocket stream closed before response\.completed\b|\bhttp2 request did not get a response\b|\bupstream connect error or disconnect\/reset before headers\b|\bother side closed\b|\bunexpected end of file\b|\bProvider finish_reason:\s*network_error\b/i;
const LLM_OVERLOADED_MESSAGE_RE =
  /\b529\b|cluster\s+overload|\boverloaded_error\b|\bserver_is_overloaded\b|\boverloaded\b/i;
const LLM_TRANSIENT_SERVER_ERROR_TYPE_RE =
  /["'](?:type|code)["']\s*:\s*["'](?:api_error|server_error|internal_error|internal_server_error|service_unavailable|slow_down)["']|\b(?:ServiceUnavailableException|InternalServerException|ModelStreamErrorException)\b/i;

/**
 * Provider rejected the request for carrying too many images, e.g.
 * `Too many images in request: 31 > 30` (#425) or Hunyuan's
 * `InvalidParameter.ImageCountLimitExceededError`. Re-sending the same history
 * always fails again, so this is never a transient condition.
 */
export const LLM_IMAGE_LIMIT_MESSAGE_RE =
  /\btoo many images\b|\b(?:max|maximum) (?:number of |of \d+ )?images\b|\bnumber of images\b[^.]{0,40}\bexceed|\bimages? (?:count |limit )?exceed(?:s|ed)?\b|\bat most \d+ images?\b|\bImageCountLimitExceeded/i;
/**
 * MiniMax's rejection of one image or video block it cannot or will not take
 * (`invalid params` / `invalid param`, code 2013), in the gateway's own words:
 * - its decoder failed and it names nothing: `invalid params, 400 (2013)` for a
 *   video (a sample table pointing past the file, no video track, no
 *   keyframe), `invalid params, 410 (2013)` for an image with a 2px edge;
 * - the bytes are not readable media: `invalid param: invalid video content: run
 *   ffprobe: exit status 1 (2013)`, `invalid image content: decode image config:
 *   ... (2013)`;
 * - the format is not allowed: `invalid param: video format ".webm" not allowed
 *   (2013)`, `image format ".bmp" not allowed (2013)`;
 * - the block breaks a rule: `invalid params, messages[0]'s content[0] video's
 *   duration is bigger than 1800 seconds, please check your input (2013)`,
 *   `... image's aspect ratio exceeds 200:1 ...`.
 * The same media is rejected on every resend; the request goes through without
 * it. Context overflow (`context window exceeds limit (2013)`) names no media and
 * a media count limit is read by {@link parseLLMMediaCountLimitMessage}.
 */
const LLM_MEDIA_CONTENT_REJECTION_MESSAGE_RES: readonly RegExp[] = [
  /\binvalid params?,\s*\d{3}\s*\(2013\)/i,
  /\binvalid params?\b[^()]{0,300}?\b(?:video|image)(?:'s|s)?\b[^()]{0,300}?\(2013\)/i,
];
/** MiniMax: `invalid params, the num of video is larger than the limit:  20 (2013)`. */
export const LLM_MEDIA_COUNT_LIMIT_MESSAGE_RE =
  /\bthe num of (video|image)s? is larger than the limit:\s*(\d+)/i;
/** Common provider error type for a request the provider will never accept as sent. */
export const LLM_INVALID_REQUEST_MESSAGE_RE = /\binvalid_request_error\b/i;
/**
 * Gateway rejection of the request shape itself, reported inside a 5xx: e.g.
 * `500 upstream error (invalid_argument): There is an issue with this request,
 * please try a different model.` Resending the same body fails identically.
 */
export const LLM_INVALID_ARGUMENT_MESSAGE_RE =
  /\binvalid_argument\b|\bthere is an issue with this request\b/i;
/**
 * The request is over a provider or client size limit: HTTP 413 bodies
 * (`request_too_large`, "Request Entity Too Large", "Payload Too Large"), the
 * local pre-send check (`Request body too large: N bytes exceeds client limit`),
 * gateway rewrites (AWSB's "Input is too long."), a 413 a gateway reports inside
 * another status, a body length limit (http-body's `length limit exceeded`;
 * axum answers `Failed to buffer the request body: length limit exceeded` with a
 * 400 when the limit error reaches it wrapped), each provider's own body, field
 * or attachment limit below, and per-image size or dimension limits. The same
 * request is rejected again on every resend; fewer or smaller images may fit.
 */
const LLM_REQUEST_TOO_LARGE_MESSAGE_RES: readonly RegExp[] = [
  // OpenRouter reports the same limits as `payload_too_large` / `image_too_large`.
  /\brequest_too_large\b|\bREQUEST_BODY_TOO_LARGE\b|\bpayload_too_large\b|\bimage_too_large\b/i,
  /\brequest entity too large\b|\bpayload too large\b/i,
  /\binput is too long\b/i,
  /\b(?:request|body)(?: body)? (?:is )?too large\b/i,
  /\bexceeds? (?:the )?max(?:imum)? (?:allowed )?(?:request |body |payload )?size\b/i,
  /\blength limit exceeded\b/i,
  // Gemini API / Vertex AI: `Request payload size exceeds the limit: 20971520 bytes.`
  /\brequest payload size exceeds the limit\b/i,
  // Tencent Cloud API (Hunyuan): `RequestSizeLimitExceeded`, `Your current request size exceed max 10485760B`.
  /\bRequestSizeLimitExceeded\b|\brequest size exceeds? max\b/i,
  // Kimi: `total message size 5943865 exceeds limit 2097152`.
  /\btotal message size \d+ exceeds limit\b/i,
  // OpenAI per-field limit on message content (not the `user` field):
  // `Invalid 'messages[1].content': string too long. Expected a string with maximum length ...`.
  /\binvalid '(?:messages|input)\b[^']*': string too long\b/i,
  /\b413\b/,
  /\bimages? (?:exceeds?|is too large|too large)\b/i,
  /\bimage dimensions? exceeds?\b/i,
  // DashScope (Qwen-VL): `Exceeded limit on max bytes per data-uri item : 10485760`, `Multimodal file size is too large`.
  /\bexceeded limit on max bytes per data-uri item\b|\bmultimodal file size is too large\b/i,
  // Azure OpenAI: `The image size must be greater than zero and cannot exceed 20971520 bytes.`;
  // OpenAI: `You uploaded an unsupported image. Please make sure your image is below 20 MB in size`.
  /\bimage size must be greater than zero and cannot exceed\b|\bimage is below \d+ ?MB\b/i,
  // Messages API: `A maximum of 100 PDF pages may be provided.`
  /\bmaximum of \d+ PDF pages\b/i,
];
/**
 * The prompt is over the model context window, in each provider's wording.
 * Kept to unambiguous shapes: bare provider codes (MiniMax 2013, Zhipu 1261 and
 * 1210) are generic invalid-params codes and are not read on their own.
 */
const LLM_CONTEXT_OVERFLOW_MESSAGE_RES: readonly RegExp[] = [
  // Messages API: `prompt is too long: N tokens > M maximum`, `input length and `max_tokens` exceed context limit: ...`.
  /\bprompt is too long\b|\bexceeds? (?:the )?context limit\b/i,
  // MiniMax: `invalid params, context window exceeds limit (2013)`.
  /\bcontext window exceeds limit\b/i,
  // OpenAI: `Your input exceeds the context window of this model`, `Input tokens exceed the configured limit of 272000 tokens`.
  /\bexceeds the context window\b|\binput tokens exceed the configured limit\b/i,
  // OpenAI / DeepSeek / OpenRouter: `This model's maximum context length is N tokens`.
  /\bmaximum context length\b|\bmodel'?s maximum context limit\b/i,
  // Bedrock: `Input is too long for requested model.`; Bedrock Mantle: `prompt tokens (N) exceed model maximum (M)`.
  /\binput is too long for requested model\b|\bprompt tokens \(\d+\) exceed model maximum\b/i,
  /\bcontext[_ ]length[_ ]exceeded\b|\bmodel_context_window_exceeded\b/i,
  // Gemini API: `The input token count (N) exceeds the maximum number of tokens allowed (M).`;
  // Vertex AI: `Unable to submit request because the input token count is N but model only supports up to M.`
  /\bexceeds the maximum number of tokens allowed\b|\binput token count is \d+ but model only supports up to\b/i,
  // Kimi: `Your request exceeded model token limit: N`, `k3-256k supports only 256K context.`, `model max length exceeded`.
  /\bexceeded model token limit\b|\bsupports only \d+k context\b|\bmodel max length exceeded\b/i,
  // Zhipu / Z.AI: `Prompt exceeds max length` and `Prompt 超长` (1261), Coding Plan
  // `tokens in request more than max tokens allowed` (1210).
  /\bprompt exceeds max(?:imum)? length\b|prompt\s*超长|\btokens in request more than max tokens allowed\b/i,
  // DashScope (Qwen): `Range of input length should be [1, N]`, `Total message token length exceed model limit`.
  /\brange of input length should be\b|\btotal message token length exceeds? model limit\b/i,
  // Together: `is longer than the model's context length`; llama.cpp: `exceeds the available context size`.
  /\bis longer than the model'?s context length\b|\bexceeds the available context size\b/i,
];
export const LLM_USAGE_LIMIT_UPSTREAM_STATUS_CODES = [2056, 2067] as const;
export const LLM_USAGE_LIMIT_UPSTREAM_STATUS_CODE_SET = new Set<number>(
  LLM_USAGE_LIMIT_UPSTREAM_STATUS_CODES,
);
export const LLM_USAGE_LIMIT_UPSTREAM_STATUS_CODE_RE = /\b(?:2056|2067)\b/u;
// MiniMax "请求处理超时，请稍后重试 (2066)": the provider gave up on the request
// server-side. It is a transient timeout, but its text has no English timeout

export const PROVIDER_REFUSAL_MESSAGE_RES = [
  /\bstop_reason:\s*refusal\b/i,
  /\bflagged as potentially violating our usage policy\b/i,
  /["'](?:code|type)["']\s*:\s*["'](?:invalid_prompt|content_policy_violation)["']/i,
  /^(?:(?:\[Error\]|Error:)\s*)?(?:[45]\d\d[: ]\s*)?(?:invalid_prompt|content_policy_violation)(?:\s*:|\s*$)/i,
  /\bcontent_policy_rejected\b/i,
  /\brefused this request\b[\s\S]{0,200}?\b(?:safety|policy|moderation|content[_ ]?filter)\b/i,
  /\bblocked by\b[\s\S]{0,80}?\busage policy\b/i,
] as const;

/** Upstream status codes that mean "the provider gave up on this request server-side". */
const TIMEOUT_TRANSPORT_CODE_RE = /TIMEOUT|TIMED_OUT/u;

function isLLMTransportTimeoutCode(code: string): boolean {
  return TIMEOUT_TRANSPORT_CODE_RE.test(code);
}

export interface LlmErrorFacts {
  httpStatus?: number;
  /** A status code the provider reports inside the body (e.g. MiniMax `base_resp.status_code`). */
  upstreamStatusCode?: number;
  /** A small numeric `code` field carried in the provider's error body. */
  providerMessageCode?: number;
  explicitAbort: boolean;
  timeout: boolean;
  readonly signals: Set<LlmErrorSignal>;
}

export type LlmErrorSignal =
  | 'network'
  | 'stream_socket_closed'
  | 'incomplete_stream'
  | 'overloaded'
  | 'server_error'
  | 'tpm_rate_limit'
  | 'usage_limit'
  | 'credits_exhausted'
  | 'content_filter'
  | 'refusal'
  | 'empty_response'
  | 'image_limit'
  | 'invalid_request'
  | 'invalid_argument'
  | 'request_too_large'
  | 'context_overflow'
  | 'length';

/** Bounded reason enum; stable enough to log, chart and match on. */
export const LLM_ERROR_REASONS = [
  'abort',
  'refusal',
  'credits_exhausted',
  'usage_limit',
  'auth',
  'not_found',
  'bad_request',
  'content_filter',
  'context_overflow',
  'image_limit',
  'request_too_large',
  'rate_limited',
  'tpm_rate_limited',
  'timeout',
  'overloaded',
  'server_error',
  'network',
  'empty_response',
  'unknown',
] as const;
export type LlmErrorReason = (typeof LLM_ERROR_REASONS)[number];

export interface LlmErrorInput {
  /** The thrown value, an API error, anything. */
  raw?: unknown;
  /** A failed assistant message's `errorMessage`. */
  errorMessage?: string;
  statusCode?: number;
  finishReason?: string;
  explicitAbort?: boolean;
}

export interface NormalizedLlmError {
  facts: LlmErrorFacts;
  sanitizedMessage?: string;
}

export interface LlmRetryDecision {
  retryable: boolean;
  reason: LlmErrorReason;
}

function emptyFacts(): LlmErrorFacts {
  return { explicitAbort: false, timeout: false, signals: new Set() };
}

function validInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 2_000_000_000
    ? value
    : undefined;
}

function validHttpStatus(value: unknown): number | undefined {
  const n = validInteger(value);
  return n !== undefined && n >= 100 && n <= 599 ? n : undefined;
}

function sanitizeMessage(message: string): string {
  return message.slice(0, 4096);
}

interface SafeExtracted {
  httpStatus?: number;
  upstreamStatusCode?: number;
  providerMessageCode?: number;
  explicitAbort?: boolean;
  timeout?: boolean;
  network?: boolean;
  socketClosed?: boolean;
  message?: string;
}

function textMessage(value: string): string {
  // An inner JSON body often repeats the status and nothing else; keep the human-readable part.
  const trimmed = value.trim();
  if (!trimmed.startsWith('{')) return sanitizeMessage(trimmed);
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    for (const key of ['status_msg', 'status_message', 'message', 'error']) {
      const inner = parsed[key];
      if (typeof inner === 'string' && inner.trim()) return sanitizeMessage(inner);
      if (inner && typeof inner === 'object') {
        const nested = (inner as Record<string, unknown>).message;
        if (typeof nested === 'string' && nested.trim()) return sanitizeMessage(nested);
      }
    }
  } catch {
    /* not JSON */
  }
  return sanitizeMessage(trimmed);
}

/**
 * Best-effort, bounded and no-throw walk over an error value and its envelopes
 * (`cause`, `error`, `data`, a JSON `responseBody`). It reads own data properties
 * only, so hostile getters cannot throw or run side effects.
 */
function safeExtract(raw: unknown): SafeExtracted {
  const out: SafeExtracted = {};
  const seen = new WeakSet<object>();
  const queue: Array<{ value: unknown; depth: number }> = [{ value: raw, depth: 0 }];
  let visited = 0;
  while (queue.length > 0 && visited++ < 32) {
    const item = queue.shift()!;
    if (item.depth > 4 || typeof item.value !== 'object' || item.value === null) continue;
    if (seen.has(item.value)) continue;
    seen.add(item.value);
    if (item.value instanceof Error || (typeof DOMException !== 'undefined' && item.value instanceof DOMException)) {
      const builtinError = item.value as Error;
      if (builtinError.name === 'AbortError') out.explicitAbort = true;
      if (/TimeoutError/u.test(builtinError.name)) out.timeout = true;
      if (!out.message && builtinError.message) out.message = textMessage(builtinError.message);
    }
    let descriptors: PropertyDescriptorMap;
    try {
      descriptors = Object.getOwnPropertyDescriptors(item.value);
    } catch {
      continue;
    }
    const value = (key: string): unknown => {
      const descriptor = descriptors[key];
      return descriptor && 'value' in descriptor ? descriptor.value : undefined;
    };
    const name = value('name');
    const code = value('code');
    if (name === 'AbortError') out.explicitAbort = true;
    if (typeof name === 'string' && /TimeoutError/u.test(name)) out.timeout = true;
    if (typeof code === 'string' && SAFE_NETWORK_CODES.has(code)) {
      out.network = true;
      if (isLLMTransportTimeoutCode(code)) out.timeout = true;
    }
    if (typeof code === 'string' && code === 'UND_ERR_SOCKET') out.socketClosed = true;
    out.httpStatus ??= validHttpStatus(value('statusCode')) ?? validHttpStatus(value('status'));
    // The Vercel AI SDK reports "no response came back at all" as APICallError without a status.
    if (name === 'APICallError' && out.httpStatus === undefined && item.value instanceof Error) out.network = true;
    out.upstreamStatusCode ??= validInteger(value('status_code')) ?? validInteger(value('statusCode'));
    const providerCode = validInteger(value('code'));
    if (providerCode !== undefined && providerCode < 10000) out.providerMessageCode ??= providerCode;
    const statusMessage = value('status_message') ?? value('status_msg');
    const message = value('message');
    if (typeof statusMessage === 'string') out.message = sanitizeMessage(statusMessage);
    else if (!out.message && typeof message === 'string') out.message = textMessage(message);
    const responseBody = value('responseBody');
    if (typeof responseBody === 'string' && responseBody.length <= 64_000) {
      try {
        queue.push({ value: JSON.parse(responseBody), depth: item.depth + 1 });
      } catch {
        /* compatibility fallback */
      }
    }
    for (const key of ['cause', 'error', 'data']) {
      queue.push({ value: value(key), depth: item.depth + 1 });
    }
  }
  return out;
}

export function isLLMContextOverflowMessage(message: string | undefined): boolean {
  return message !== undefined && (LLM_CONTEXT_OVERFLOW_MESSAGE_RES.some((re) => re.test(message)) || /\bcontext_overflow\b/i.test(message));
}

export function isLLMImageLimitMessage(message: string | undefined): boolean {
  return message !== undefined && LLM_IMAGE_LIMIT_MESSAGE_RE.test(message);
}

export function isLLMRequestTooLargeMessage(message: string | undefined): boolean {
  return message !== undefined && LLM_REQUEST_TOO_LARGE_MESSAGE_RES.some((re) => re.test(message));
}

/** A refusal is a policy outcome, not a transport error; its text never yields status codes. */
export function isLLMProviderRefusalMessage(message: string | undefined): boolean {
  return typeof message === 'string' && PROVIDER_REFUSAL_MESSAGE_RES.some((pattern) => pattern.test(message));
}

/** pi-ai Messages-stream guards for a stream truncated before completing the protocol. */
const INCOMPLETE_STREAM_GUARD_MESSAGE_RE = /\bstream ended (?:without (?:stop_reason|message_start)|before message_stop)\b/;

export function isLLMIncompleteStreamMessage(message: string | undefined): boolean {
  return typeof message === 'string' && INCOMPLETE_STREAM_GUARD_MESSAGE_RE.test(message);
}

export function effectiveHttpStatus(facts: LlmErrorFacts): number | undefined {
  return validHttpStatus(facts.upstreamStatusCode) ?? facts.httpStatus;
}

function applyNumericSignals(facts: LlmErrorFacts, signals: Set<LlmErrorSignal>): void {
  const httpStatus = effectiveHttpStatus(facts);
  if (facts.upstreamStatusCode === 1400010161 || facts.providerMessageCode === 1008 || httpStatus === 402)
    signals.add('credits_exhausted');
  if (facts.upstreamStatusCode !== undefined && LLM_USAGE_LIMIT_UPSTREAM_STATUS_CODE_SET.has(facts.upstreamStatusCode))
    signals.add('usage_limit');
  if (facts.upstreamStatusCode === 2066 || facts.providerMessageCode === 2066) facts.timeout = true;
  if (httpStatus === 429 && [2045, 2046, 2047, 1039, 1041].includes(facts.providerMessageCode ?? -1))
    signals.add('tpm_rate_limit');
}

function applyMessageSignals(message: string, facts: LlmErrorFacts, signals: Set<LlmErrorSignal>): void {
  if (/\brequest was aborted\b/i.test(message)) facts.explicitAbort = true;
  if (effectiveHttpStatus(facts) === undefined) {
    const statusMatch = /\b(?:HTTP\s*)?([1-5]\d{2})\b/i.exec(message);
    if (statusMatch && /\bHTTP\b/i.test(message)) facts.httpStatus = Number(statusMatch[1]);
  }
  if (/\b429\b/u.test(message) || /rate[_\s-]?limit(?:ed)?/i.test(message)) facts.httpStatus ??= 429;
  if (LLM_OVERLOADED_MESSAGE_RE.test(message)) {
    facts.httpStatus ??= 529;
    signals.add('overloaded');
  }
  if (LLM_TRANSIENT_SERVER_ERROR_TYPE_RE.test(message)) signals.add('server_error');
  if (/\b(?:2045|2046|2047|1039|1041)\b/u.test(message)) signals.add('tpm_rate_limit');
  if (
    LLM_USAGE_LIMIT_UPSTREAM_STATUS_CODE_RE.test(message) ||
    /usage[_\s-](?:limit[_\s-])?(?:reached|exceeded|not[_\s-]included)/i.test(message) ||
    // OpenAI-style 429: "You exceeded your current quota, please check your plan and billing details."
    /exceeded (?:your|the) (?:current )?quota|check your plan and billing|quota (?:exceeded|exhausted)|billing (?:limit|details)/i.test(message)
  )
    signals.add('usage_limit');
  if (/\b(?:1400010161|1008)\b/u.test(message) || /credits?\s+exhausted|insufficient\s+balance|insufficient[_\s]quota/i.test(message))
    signals.add('credits_exhausted');
  if (ABORT_MESSAGE_RE.test(message) || TRANSIENT_TIMEOUT_MESSAGE_RE.test(message) || CHROMIUM_TIMEOUT_MESSAGE_RE.test(message))
    facts.timeout = true;
  if (
    CONNECTION_ERROR_MESSAGE_RE.test(message) ||
    TRANSIENT_NETWORK_MESSAGE_RE.test(message) ||
    STREAM_DISCONNECT_MESSAGE_RE.test(message) ||
    CHROMIUM_NETWORK_MESSAGE_RE.test(message)
  )
    signals.add('network');
  if (/\bempty.?response/i.test(message)) signals.add('empty_response');
  if (isLLMImageLimitMessage(message)) signals.add('image_limit');
  if (LLM_INVALID_REQUEST_MESSAGE_RE.test(message)) signals.add('invalid_request');
  if (LLM_INVALID_ARGUMENT_MESSAGE_RE.test(message)) signals.add('invalid_argument');
  if (isLLMRequestTooLargeMessage(message)) signals.add('request_too_large');
  if (isLLMContextOverflowMessage(message)) signals.add('context_overflow');
  // Only trust the wording when no structured status is present: a 429 body that
  // mentions "safety" is still a throttle.
  if (effectiveHttpStatus(facts) === undefined && /\b(content.?filter|content.?policy|safety|blocked)\b/i.test(message))
    signals.add('content_filter');
}

/** Best-effort, bounded and no-throw extraction of stable LLM error facts. */
export function normalizeLlmError(input: LlmErrorInput): NormalizedLlmError {
  try {
    const facts = emptyFacts();
    const signals = facts.signals;
    facts.explicitAbort = input.explicitAbort === true || input.finishReason === 'aborted';
    if (input.finishReason === 'length') signals.add('length');
    if (input.finishReason === 'content-filter' || input.finishReason === 'content_filter') signals.add('content_filter');

    const extracted = safeExtract(input.raw);
    facts.httpStatus ??= validHttpStatus(input.statusCode) ?? extracted.httpStatus;
    facts.upstreamStatusCode ??= extracted.upstreamStatusCode;
    facts.providerMessageCode ??= extracted.providerMessageCode;
    facts.explicitAbort ||= extracted.explicitAbort === true;
    facts.timeout ||= extracted.timeout === true;
    if (extracted.network) signals.add('network');
    if (extracted.socketClosed) signals.add('stream_socket_closed');
    const visibleMessage = extracted.message ?? input.errorMessage;
    if (isLLMProviderRefusalMessage(visibleMessage)) {
      signals.add('refusal');
      signals.add('content_filter');
      return { facts, ...(visibleMessage ? { sanitizedMessage: sanitizeMessage(visibleMessage) } : {}) };
    }
    if (isLLMIncompleteStreamMessage(visibleMessage)) {
      // Diagnostics after the guard are counts and timings that look like status codes.
      signals.add('incomplete_stream');
      return { facts, ...(visibleMessage ? { sanitizedMessage: sanitizeMessage(visibleMessage) } : {}) };
    }
    if (visibleMessage) applyMessageSignals(visibleMessage, facts, signals);
    applyNumericSignals(facts, signals);
    return { facts, ...(visibleMessage ? { sanitizedMessage: sanitizeMessage(visibleMessage) } : {}) };
  } catch {
    return {
      facts: emptyFacts(),
      ...(typeof input.errorMessage === 'string' ? { sanitizedMessage: input.errorMessage.slice(0, 4096) } : {}),
    };
  }
}

/** The bounded metric kind of a failure, from facts only. */
export function toLlmErrorKind(facts: LlmErrorFacts): LlmErrorReason {
  if (facts.explicitAbort) return 'abort';
  const status = effectiveHttpStatus(facts);
  if (facts.signals.has('context_overflow')) return 'context_overflow';
  if (facts.signals.has('image_limit')) return 'image_limit';
  if (facts.signals.has('request_too_large')) return 'request_too_large';
  if (facts.signals.has('refusal') || facts.signals.has('content_filter')) return 'content_filter';
  if (facts.signals.has('credits_exhausted') || status === 402) return 'credits_exhausted';
  if (facts.signals.has('usage_limit')) return 'usage_limit';
  if (status === 401 || status === 403) return 'auth';
  if (status === 404) return 'not_found';
  if (facts.timeout || status === 408) return 'timeout';
  if (facts.signals.has('network') || facts.signals.has('incomplete_stream') || facts.signals.has('stream_socket_closed'))
    return 'network';
  if (status === 409 || status === 429) return facts.signals.has('tpm_rate_limit') ? 'tpm_rate_limited' : 'rate_limited';
  if (status === 529 || facts.signals.has('overloaded')) return 'overloaded';
  if ((status !== undefined && status >= 500) || facts.signals.has('server_error')) return 'server_error';
  if (status !== undefined && status >= 400 && status < 500) return 'bad_request';
  if (facts.signals.has('invalid_request') || facts.signals.has('invalid_argument')) return 'bad_request';
  if (facts.signals.has('empty_response')) return 'empty_response';
  return 'unknown';
}

/** True when a deterministic request rejection forbids retrying: the same bytes fail again. */
export function isLlmDeterministicRequestRejection(normalized: NormalizedLlmError): boolean {
  const { facts } = normalized;
  if (
    facts.signals.has('context_overflow') ||
    facts.signals.has('image_limit') ||
    facts.signals.has('request_too_large') ||
    facts.signals.has('invalid_request') ||
    facts.signals.has('invalid_argument')
  )
    return true;
  const status = effectiveHttpStatus(facts);
  if (status !== undefined && status >= 500) return false;
  if (LLM_MEDIA_CONTENT_REJECTION_MESSAGE_RES.some((re) => re.test(normalized.sanitizedMessage ?? ''))) return true;
  return LLM_MEDIA_COUNT_LIMIT_MESSAGE_RE.test(normalized.sanitizedMessage ?? '');
}

/**
 * Shared retry policy. Quota, credits, auth, safety refusals, deterministic request
 * rejections and explicit cancellation are never retried. Timeouts (including 408),
 * network/incomplete-stream disconnects, 409/429 throttles, 529/overloaded and 5xx
 * server errors are; client 4xx rejections and un-evidenced unknown failures fail closed.
 */
export function toLlmRetryDecision(normalized: NormalizedLlmError): LlmRetryDecision {
  const { facts } = normalized;
  const kind = toLlmErrorKind(facts);
  if (
    facts.explicitAbort ||
    kind === 'abort' ||
    kind === 'usage_limit' ||
    kind === 'credits_exhausted' ||
    kind === 'auth' ||
    kind === 'content_filter' ||
    isLlmDeterministicRequestRejection(normalized)
  )
    return { retryable: false, reason: kind };
  switch (kind) {
    case 'timeout':
    case 'network':
    case 'rate_limited':
    case 'tpm_rate_limited':
    case 'overloaded':
    case 'server_error':
      return { retryable: true, reason: kind };
    default:
      return { retryable: false, reason: kind };
  }
}

/** One-call classifier for hosts: normalize, name the reason, decide the retry. */
export function classifyLlmFailure(input: LlmErrorInput): NormalizedLlmError & LlmRetryDecision {
  const normalized = normalizeLlmError(input);
  const decision = toLlmRetryDecision(normalized);
  if (decision.reason !== 'unknown') return { ...normalized, ...decision };
  // An unknown failure with a transient status is still a throttle or server error.
  return { ...normalized, ...decision };
}
