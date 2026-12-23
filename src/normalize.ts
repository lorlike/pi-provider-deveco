/**
 * Request/response normalization for the DevEco CodeGenie gateway.
 *
 * The gateway speaks OpenAI Chat Completions but diverges in ways that break
 * naive clients:
 *  - rejects OpenAI-only fields (`store`, `prompt_cache_key`, ...)
 *  - only accepts `max_tokens`, and caps it per model
 *  - only accepts a string `tool_choice` and the `system` role
 *  - GLM needs `chat_template_kwargs.enable_thinking` to emit `reasoning_content`
 *  - text-only models reject image parts, so images route to a VL model
 *  - reports context overflow as `OverLimitRequestBody` / Chinese text
 *  - reports queueing/rate limits as HTTP 200 or 406 JSON payloads
 */
import { snapEffort, type DevecoModel } from "./models.ts";

const UNSUPPORTED_FIELDS = [
	"store",
	"service_tier",
	"prompt_cache_key",
	"prompt_cache_retention",
	"safety_identifier",
	"metadata",
	"user",
] as const;

const EFFORT_ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
	!!value && typeof value === "object" && !Array.isArray(value);

export interface NormalizedRequest {
	body: Json;
	/** Model the gateway will actually run (may differ from the requested one). */
	upstreamModel: string;
	changed: boolean;
}

export function normalizeChatRequest(
	body: Json,
	modelInfo: DevecoModel | undefined,
	visionFallbackModel: string | undefined,
): NormalizedRequest {
	let current: Json = body;
	let changed = false;

	const apply = (next: { body: Json; changed: boolean }) => {
		if (next.changed) {
			current = next.body;
			changed = true;
		}
	};

	apply(stripUnsupported(current));
	apply(developerToSystem(current));
	apply(stripInlineThink(current));
	apply(normalizeMaxTokens(current, modelInfo?.maxTokens));
	apply(normalizeReasoning(current, modelInfo));

	const vision = applyVisionRouting(current, modelInfo, visionFallbackModel);
	if (vision.changed) {
		current = vision.body;
		changed = true;
	}

	return { body: current, upstreamModel: vision.upstreamModel, changed };
}

// ---------------------------------------------------------------------------
// Individual passes
// ---------------------------------------------------------------------------

function stripUnsupported(body: Json): { body: Json; changed: boolean } {
	let next: Json | undefined;
	for (const field of UNSUPPORTED_FIELDS) {
		if (field in body) {
			next ??= { ...body };
			delete next[field];
		}
	}
	return next ? { body: next, changed: true } : { body, changed: false };
}

function developerToSystem(body: Json): { body: Json; changed: boolean } {
	if (!Array.isArray(body.messages)) return { body, changed: false };
	let changed = false;
	const messages = body.messages.map((message) => {
		if (isObject(message) && message.role === "developer") {
			changed = true;
			return { ...message, role: "system" };
		}
		return message;
	});
	return changed ? { body: { ...body, messages }, changed: true } : { body, changed: false };
}

/** Remove reasoning that leaked inline as `...response` from assistant history. */
function stripInlineThink(body: Json): { body: Json; changed: boolean } {
	if (!Array.isArray(body.messages)) return { body, changed: false };
	const close = "response";
	let changed = false;
	const messages = body.messages.map((message) => {
		if (!isObject(message) || message.role !== "assistant" || typeof message.content !== "string") {
			return message;
		}
		const index = message.content.lastIndexOf(close);
		if (index < 0) return message;
		changed = true;
		return { ...message, content: message.content.slice(index + close.length).trimStart() };
	});
	return changed ? { body: { ...body, messages }, changed: true } : { body, changed: false };
}

function normalizeMaxTokens(body: Json, outputCap: number | undefined): { body: Json; changed: boolean } {
	let changed = false;
	const next: Json = { ...body };
	if ("max_completion_tokens" in next) {
		const value = next.max_completion_tokens;
		delete next.max_completion_tokens;
		if (typeof value === "number" && next.max_tokens === undefined) next.max_tokens = value;
		changed = true;
	}
	if (outputCap && typeof next.max_tokens === "number" && next.max_tokens > outputCap) {
		next.max_tokens = outputCap;
		changed = true;
	}
	return changed ? { body: next, changed: true } : { body, changed: false };
}

function normalizeReasoning(body: Json, modelInfo: DevecoModel | undefined): { body: Json; changed: boolean } {
	if (!modelInfo?.reasoning) return { body, changed: false };
	let changed = false;
	const next: Json = { ...body };

	if (next.thinking === undefined) {
		next.thinking = { type: "enabled" };
		changed = true;
	}

	const rawEffort = next.reasoning_effort;
	if (rawEffort !== undefined) {
		if (typeof rawEffort !== "string" || !rawEffort.trim()) {
			delete next.reasoning_effort;
			changed = true;
		} else {
			const value = rawEffort.trim().toLowerCase();
			const levels = modelInfo.levels;
			if (levels.length) {
				const snapped = snapEffort(value === "off" ? "none" : value, levels);
				if (levels.includes(snapped)) {
					if (snapped !== rawEffort) {
						next.reasoning_effort = snapped;
						changed = true;
					}
				} else {
					delete next.reasoning_effort;
					changed = true;
				}
			} else if (value === "none" || value === "off" || !EFFORT_ORDER.includes(value)) {
				delete next.reasoning_effort;
				next.thinking = { type: "disabled" };
				changed = true;
			} else if (value !== rawEffort) {
				next.reasoning_effort = value;
				changed = true;
			}
		}
	} else if (modelInfo.defaultEffort) {
		next.reasoning_effort = modelInfo.defaultEffort;
		changed = true;
	}

	// GLM inlines reasoning after `...` unless the template is told otherwise.
	const isGlm = /^glm/i.test(modelInfo.id);
	if (isGlm) {
		const existing = next.chat_template_kwargs;
		if (existing === undefined || isObject(existing)) {
			const kwargs = existing ?? {};
			if (!("enable_thinking" in kwargs)) {
				next.chat_template_kwargs = { ...kwargs, enable_thinking: true };
				changed = true;
			}
		}
	}

	return changed ? { body: next, changed: true } : { body, changed: false };
}

// ---------------------------------------------------------------------------
// Vision routing
// ---------------------------------------------------------------------------

function messageHasImage(message: unknown): boolean {
	if (!isObject(message) || !Array.isArray(message.content)) return false;
	return message.content.some((part) => isObject(part) && part.type === "image_url");
}

function currentTurnHasImage(messages: unknown): boolean {
	if (!Array.isArray(messages)) return false;
	let lastAssistant = -1;
	for (let i = messages.length - 1; i >= 0; i--) {
		if (isObject(messages[i]) && messages[i].role === "assistant") {
			lastAssistant = i;
			break;
		}
	}
	for (let i = lastAssistant + 1; i < messages.length; i++) {
		if (messageHasImage(messages[i])) return true;
	}
	return false;
}

function stripImages(messages: unknown[]): unknown[] {
	return messages.map((message) => {
		if (!isObject(message) || !Array.isArray(message.content)) return message;
		const content = message.content.map((part) =>
			isObject(part) && part.type === "image_url" ? { type: "text", text: "[图片]" } : part,
		);
		return { ...message, content };
	});
}

function applyVisionRouting(
	body: Json,
	modelInfo: DevecoModel | undefined,
	visionFallbackModel: string | undefined,
): { body: Json; upstreamModel: string; changed: boolean } {
	const requested = typeof body.model === "string" ? body.model : "";
	if (!requested) return { body, upstreamModel: "", changed: false };

	const supportsImage = modelInfo ? modelInfo.input.includes("image") : !/^GLM/i.test(requested);
	if (supportsImage) return { body, upstreamModel: requested, changed: false };

	const messages = body.messages;
	if (currentTurnHasImage(messages) && visionFallbackModel) {
		const routed: Json = { ...body, model: visionFallbackModel };
		delete routed.tools;
		delete routed.tool_choice;
		return { body: routed, upstreamModel: visionFallbackModel, changed: true };
	}

	if (Array.isArray(messages) && messages.some(messageHasImage)) {
		return { body: { ...body, messages: stripImages(messages) }, upstreamModel: requested, changed: true };
	}

	return { body, upstreamModel: requested, changed: false };
}

// ---------------------------------------------------------------------------
// Refusals, rate limits, and context overflow
// ---------------------------------------------------------------------------

export interface RefusalStatus {
	status: number;
	waitingInLine: boolean;
	skipRetry: boolean;
}

const BUSY_OVERLOAD_RE = /当前内置模型服务繁忙|服务繁忙|ModelServiceError|QueueCapacityExceeded|QueueFull|QueueExceeded/i;
const USER_RATE_LIMIT_RE = /UserRateLimit/i;
const ACCOUNT_BANNED_RE = /ModerationBannedWords|异常使用记录|产品封禁|temporarily suspended/i;

/** Map a DevEco refusal payload to an HTTP status pi understands. */
export function resolveRefusalStatus(parsed: unknown, httpStatus = 0): RefusalStatus {
	const none: RefusalStatus = { status: 0, waitingInLine: false, skipRetry: false };
	if (!isObject(parsed)) return none;
	const err = isObject(parsed.error) ? parsed.error : parsed;
	const type = typeof err.type === "string" ? err.type : "";
	const message =
		typeof err.message === "string" ? err.message : typeof err.errorMsg === "string" ? err.errorMsg : "";
	const combined = `${type} ${message}`;
	const code = Number(err.code ?? err.errorCode ?? parsed.errorCode);

	// The gateway sometimes reports an expired token inside a 200 body.
	if (code === 401 || code === 4016 || code === 5002 || /invalid accessToken/i.test(message)) {
		return { status: 401, waitingInLine: false, skipRetry: true };
	}

	const isWaiting =
		type === "WaitingInLine" ||
		((code === 406 || httpStatus === 406) && /WaitingInLine|排队|队列/i.test(combined));
	if (isWaiting) return { status: 429, waitingInLine: true, skipRetry: true };
	if (ACCOUNT_BANNED_RE.test(combined)) return { status: 403, waitingInLine: false, skipRetry: true };
	if ((httpStatus === 403 || code === 403 || USER_RATE_LIMIT_RE.test(type)) && USER_RATE_LIMIT_RE.test(combined)) {
		return { status: 429, waitingInLine: false, skipRetry: true };
	}
	if ((httpStatus === 403 || code === 403 || BUSY_OVERLOAD_RE.test(type)) && BUSY_OVERLOAD_RE.test(combined)) {
		return { status: 503, waitingInLine: false, skipRetry: false };
	}
	if (Number.isInteger(code) && code >= 400 && code <= 599) {
		return { status: code, waitingInLine: false, skipRetry: code === 403 };
	}
	if (type === "OverLimitRequestBody") return { status: 400, waitingInLine: false, skipRetry: true };
	return none;
}

const KNOWN_ERROR_CODES = new Set([
	"context_length_exceeded",
	"insufficient_quota",
	"insufficient_credit",
	"CreditExhausted",
	"usage_not_included",
	"invalid_prompt",
	"server_is_overloaded",
	"server_error",
]);

const OVERFLOW_TEXT_PATTERNS = [
	/当前对话达到上下文容量上限/,
	/this conversation has reached its limit[.\s]*try again later or start a new chat/i,
	/maximum context length is \d+ tokens/i,
	/prompt is too long/i,
	/input is too long for requested model/i,
	/exceeds the context window/i,
	/context[_ ]length[_ ]exceeded/i,
	/request entity too large/i,
];

const CLIENT_COMPACT_PATTERNS = [
	/maximum context length is \d+ tokens/i,
	/prompt is too long/i,
	/exceeds the context window/i,
	/context[_ ]length[_ ]exceeded/i,
	/request entity too large/i,
];

function parseJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

function textOf(payload: unknown): string[] {
	const obj = isObject(payload) ? payload : {};
	const err = isObject(obj.error) ? obj.error : obj;
	const param = isObject(err.param) ? err.param : undefined;
	return [err.message, param?.originalMessage, obj.message].filter(
		(value): value is string => typeof value === "string" && value.length > 0,
	);
}

export function isContextOverflow(payload: unknown): boolean {
	if (typeof payload === "string") return OVERFLOW_TEXT_PATTERNS.some((p) => p.test(payload));
	if (!isObject(payload)) return false;
	const err = isObject(payload.error) ? payload.error : payload;
	if (err.type === "OverLimitRequestBody") return true;
	if (typeof err.code === "string" && KNOWN_ERROR_CODES.has(err.code)) return false;
	const text = textOf(payload).join("\n");
	return OVERFLOW_TEXT_PATTERNS.some((p) => p.test(text));
}

function overflowMessage(payload: unknown): string {
	const text = textOf(payload).join("\n\n");
	if (CLIENT_COMPACT_PATTERNS.some((p) => p.test(text))) return text;
	return text
		? `${text}\n\nInput exceeds the context window of this model.`
		: "Input exceeds the context window of this model.";
}

export function normalizeOverflowPayload(payload: unknown): Json | null {
	if (!isContextOverflow(payload)) return null;
	if (typeof payload === "string") {
		return {
			type: "error",
			error: {
				type: "invalid_request_error",
				code: "context_length_exceeded",
				message: overflowMessage({ error: { message: payload } }),
			},
		};
	}
	const obj = payload as Json;
	const nested = isObject(obj.error) ? obj.error : undefined;
	const source = nested ?? obj;
	const rewritten = {
		...source,
		type: "invalid_request_error",
		code: "context_length_exceeded",
		message: overflowMessage(obj),
	};
	return nested ? { ...obj, error: rewritten } : { type: "error", error: rewritten };
}

/** Rewrite a whole JSON error body to a `context_length_exceeded` payload. */
export function rewriteContextOverflowBody(text: string): string | null {
	const parsed = parseJson(text);
	if (parsed === undefined) return null;
	const normalized = normalizeOverflowPayload(parsed);
	return normalized ? JSON.stringify(normalized) : null;
}

/** Rewrite one SSE `data:` line if it carries a context-overflow payload. */
export function rewriteContextOverflowSseLine(line: string): string {
	const cr = line.endsWith("\r") ? "\r" : "";
	const body = cr ? line.slice(0, -1) : line;
	const match = /^(\s*data:\s*)(.*)$/u.exec(body);
	if (!match || !match[2] || match[2] === "[DONE]") return line;
	const parsed = parseJson(match[2]);
	if (parsed === undefined) return line;
	const normalized = normalizeOverflowPayload(parsed);
	return normalized ? `${match[1]}${JSON.stringify(normalized)}${cr}` : line;
}

const OVER_LIMIT_PATTERNS = [/OverLimitRequestBody/i, /prompt length/i, /maximum input length/i, /context length/i, /too many tokens/i];

/** Human hint appended to a 400/413 limit error. */
export function describeLimitError(
	status: number,
	bodyText: string,
	model: string,
	modelInfo: DevecoModel | undefined,
): string | null {
	if (status !== 400 && status !== 413) return null;
	if (!OVER_LIMIT_PATTERNS.some((p) => p.test(bodyText))) return null;
	const label = model || "this model";
	const context = modelInfo?.contextWindow;
	const detail = context
		? `DevEco 渠道为 ${label} 声明的上下文上限为 ${context.toLocaleString("en-US")} tokens，请精简上下文后重试。`
		: `请求超出 DevEco 渠道对 ${label} 的上下文限制，请精简后重试。`;
	return `DevEco 拒绝了过长的请求。${detail}`;
}

export function appendLimitHint(bodyText: string, hint: string): string {
	const parsed = parseJson(bodyText);
	if (isObject(parsed)) {
		if (isObject(parsed.error) && typeof parsed.error.message === "string") {
			return JSON.stringify({
				...parsed,
				error: { ...parsed.error, message: `${parsed.error.message}\n\n${hint}` },
			});
		}
		if (typeof parsed.message === "string") return JSON.stringify({ ...parsed, message: `${parsed.message}\n\n${hint}` });
	}
	return JSON.stringify({
		error: { message: `${bodyText.slice(0, 500)}\n\n${hint}`, type: "invalid_request_error" },
	});
}
