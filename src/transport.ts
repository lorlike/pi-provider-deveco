/**
 * The DevEco request pipeline.
 *
 * `createDevecoFetch` returns a `fetch` implementation that pi's OpenAI
 * Chat Completions adapter calls for every attempt. It owns everything the
 * adapter cannot express:
 *   - DevEco identity headers (Chat-Id / Session-Id / x-deveco-*)
 *   - request normalization (see normalize.ts)
 *   - non-stream path rewrite (`/no-stream/chat/completions`)
 *   - one transparent 401 refresh-and-retry
 *   - queue/rate-limit detection on both HTTP statuses and 200 payloads
 *   - a single retry after releasing the server-side queue slot
 *   - `exitSessionQueue` when a turn finishes or is cancelled
 *   - an idle timeout on the upstream stream
 */
import { europeanTimezone } from "./auth.ts";
import {
	appendLimitHint,
	describeLimitError,
	normalizeChatRequest,
	resolveRefusalStatus,
	rewriteContextOverflowBody,
	rewriteContextOverflowSseLine,
} from "./normalize.ts";
import { DEFAULT_VISION_FALLBACK_MODEL, resolveModelInfo, type ModelCatalog } from "./models.ts";
import { CLIENT_VERSION } from "./models.ts";
import { conversationKey, hex, normalizeAffinityId, projectIdOf as projectId, taskOf, upstreamSessionId } from "./session.ts";

type FetchLike = typeof fetch;

const STUDIO = "https://cn.devecostudio.huawei.com";
const MAAS_BASE = `${STUDIO}/sse/codeGenie/maas/v2`;

export const DEFAULT_IDLE_TIMEOUT_MS = 120_000;

/** Chat-Id affinity per conversation, shared across turns/process lifetime. */
const chatIds = new Map<string, string>();
const QUEUE_RETRY_DELAY_MS = 800;
const PROBE_WAIT_MS = 10_000;
const PROBE_MAX_BYTES = 64 * 1024;
const SSE_FRAME_END = /\r?\n\r?\n|\r\r/;

export interface TransportOptions {
	/** pi session id, used to derive stable DevEco Chat-Id / Session-Id headers. */
	sessionId?: string;
	/** Stable seed for `x-deveco-project`. */
	projectSeed: string;
	/** Current access token; pi refreshes the stored credential before requests. */
	getAccess: () => Promise<string>;
	/** Force a JWT refresh (used for the transparent 401 retry). Empty = unavailable. */
	refreshAccess: () => Promise<string>;
	catalog?: ModelCatalog;
	/** Whether `X-DevEco-Improvement-Enabled` is sent as true. */
	improvementEnabled?: boolean;
	idleTimeoutMs?: number;
	timezone?: string;
	/** Base fetch, defaults to `globalThis.fetch`. */
	baseFetch?: FetchLike;
}

const jsonError = (status: number, message: string, type: string): Response =>
	new Response(JSON.stringify({ error: { message, type } }), {
		status,
		headers: { "content-type": "application/json" },
	});

/** Bounded idle budget: aborts when no bytes arrive for `idleMs`. */
function createIdleBudget(idleMs: number, externalSignal: AbortSignal | null | undefined) {
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | null = null;
	let timedOut = false;

	const clear = () => {
		if (timer) {
			clearTimeout(timer);
			timer = null;
		}
	};
	const onExternalAbort = () => {
		clear();
		controller.abort(externalSignal?.reason);
	};
	const touch = () => {
		clear();
		if (controller.signal.aborted || !(idleMs > 0)) return;
		timer = setTimeout(() => {
			timedOut = true;
			controller.abort(new Error(`DevEco 上游空闲超时（${Math.round(idleMs / 1000)} 秒未返回数据）`));
		}, idleMs);
	};
	if (externalSignal) {
		if (externalSignal.aborted) controller.abort(externalSignal.reason);
		else externalSignal.addEventListener("abort", onExternalAbort, { once: true });
	}
	touch();
	return {
		signal: controller.signal,
		touch,
		done() {
			clear();
			externalSignal?.removeEventListener("abort", onExternalAbort);
		},
		timedOut: () => timedOut,
	};
}

const sleep = (ms: number, signal?: AbortSignal) =>
	new Promise<void>((resolve, reject) => {
		if (signal?.aborted) return reject(signal.reason ?? new Error("Aborted"));
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		const onAbort = () => {
			clearTimeout(timer);
			reject(signal?.reason ?? new Error("Aborted"));
		};
		signal?.addEventListener("abort", onAbort, { once: true });
	});

/** Fire-and-forget `exitSessionQueue` so the server frees the concurrency slot. */
function exitQueue(
	baseFetch: FetchLike,
	access: string,
	model: string,
	sessionId: string,
	chatId: string,
	taskId: string,
): Promise<void> {
	const url = `${STUDIO}/sse/codeGenie/exitSessionQueue?modelId=${encodeURIComponent(model)}`;
	const attempt = (left: number): Promise<void> =>
		baseFetch(url, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"Session-Id": sessionId,
				"x-deveco-session": sessionId,
				"x-deveco-task": taskId,
				"Chat-Id": chatId,
				authorization: `Bearer ${access}`,
			},
			signal: AbortSignal.timeout(5_000),
		})
			.then((res) => {
				if (!res.ok && left > 0) return sleep(500).then(() => attempt(left - 1));
				return undefined;
			})
			.catch(() => (left > 0 ? sleep(500).then(() => attempt(left - 1)) : undefined));
	return attempt(1);
}

/** If a 200 JSON body is actually an error payload, surface it as one. */
async function unwrapJsonRefusal(res: Response): Promise<{ response: Response; refusal?: ReturnType<typeof resolveRefusalStatus> }> {
	if (!res.ok) return { response: res };
	if (!/application\/json/i.test(res.headers.get("content-type") ?? "")) return { response: res };
	let text: string;
	try {
		text = await res.text();
	} catch {
		return { response: res };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return { response: new Response(text, { status: res.status, headers: res.headers }) };
	}
	const refusal = resolveRefusalStatus(parsed, res.status);
	if (refusal.status) {
		return {
			response: new Response(text, {
				status: refusal.status,
				headers: { "content-type": "application/json" },
			}),
			refusal,
		};
	}
	return { response: new Response(text, { status: res.status, headers: res.headers }) };
}

function inspectSseFrame(frame: string): { kind: "answer" } | { kind: "refusal"; refusal: ReturnType<typeof resolveRefusalStatus>; payload: string } | null {
	for (const line of frame.split(/\r\n|\n|\r/)) {
		if (!line.startsWith("data:")) continue;
		const payload = line.slice(5).trim();
		if (!payload || payload === "[DONE]" || payload[0] !== "{") continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(payload);
		} catch {
			continue;
		}
		if (Array.isArray((parsed as { choices?: unknown }).choices) || typeof (parsed as { id?: unknown }).id === "string") {
			return { kind: "answer" };
		}
		const refusal = resolveRefusalStatus(parsed, 200);
		if (refusal.status) return { kind: "refusal", refusal, payload };
	}
	return null;
}

/**
 * Peek at the first SSE frames: a queue/rate-limit refusal arrives as a normal
 * 200 event stream, which must be converted into an error response.
 */
async function unwrapStreamRefusal(res: Response, onTouch: () => void): Promise<{ response: Response; refusal?: ReturnType<typeof resolveRefusalStatus> }> {
	if (!res.ok || !res.body || !/text\/event-stream/i.test(res.headers.get("content-type") ?? "")) {
		return { response: res };
	}
	const [copy, rest] = res.body.tee();
	const passThrough = () => ({ response: new Response(rest, { status: res.status, headers: res.headers }) });
	const reader = copy.getReader();
	const decoder = new TextDecoder();
	let scanned = "";
	let timer: ReturnType<typeof setTimeout> | undefined;
	const stop = () => {
		clearTimeout(timer);
		reader.cancel().catch(() => {});
	};
	try {
		for (;;) {
			const step = await Promise.race([
				reader.read(),
				new Promise<{ timeout: true }>((resolve) => {
					timer = setTimeout(() => resolve({ timeout: true }), PROBE_WAIT_MS);
				}),
			]);
			clearTimeout(timer);
			if ("timeout" in step || step.done) {
				stop();
				return passThrough();
			}
			onTouch();
			scanned += decoder.decode(step.value, { stream: true });
			for (;;) {
				const end = SSE_FRAME_END.exec(scanned);
				if (!end) break;
				const frame = scanned.slice(0, end.index);
				scanned = scanned.slice(end.index + end[0].length);
				const inspected = inspectSseFrame(frame);
				if (inspected?.kind === "refusal") {
					stop();
					rest.cancel().catch(() => {});
					return {
						response: new Response(inspected.payload, {
							status: inspected.refusal.status,
							headers: { "content-type": "application/json" },
						}),
						refusal: inspected.refusal,
					};
				}
				if (inspected?.kind === "answer") {
					stop();
					return passThrough();
				}
			}
			if (scanned.length > PROBE_MAX_BYTES) {
				stop();
				return passThrough();
			}
		}
	} catch {
		stop();
		return passThrough();
	}
}

/** Rewrite DevEco error bodies into something pi retries/compacts correctly. */
async function normalizeErrorResponse(
	res: Response,
	upstreamModel: string,
	modelInfo: ReturnType<typeof resolveModelInfo>,
): Promise<{ response: Response; skipRetry: boolean }> {
	if (![400, 403, 406, 413].includes(res.status)) return { response: res, skipRetry: false };
	if (!/json/i.test(res.headers.get("content-type") ?? "")) return { response: res, skipRetry: false };

	const text = await res.text().catch(() => null);
	if (text === null) return { response: res, skipRetry: false };

	if (res.status === 403 || res.status === 406) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(text);
		} catch {
			return { response: new Response(text, { status: res.status, headers: res.headers }), skipRetry: false };
		}
		const refusal = resolveRefusalStatus(parsed, res.status);
		if (!refusal.status) return { response: new Response(text, { status: res.status, headers: res.headers }), skipRetry: false };
		return {
			response: new Response(text, { status: refusal.status, headers: { "content-type": "application/json" } }),
			skipRetry: refusal.skipRetry,
		};
	}

	const overflow = rewriteContextOverflowBody(text);
	const hint = describeLimitError(res.status, text, upstreamModel, modelInfo);
	if (!overflow && !hint) return { response: new Response(text, { status: res.status, headers: res.headers }), skipRetry: false };
	const body = overflow ? (hint ? appendLimitHint(overflow, hint) : overflow) : appendLimitHint(text, hint!);
	return {
		response: new Response(body, { status: res.status, headers: { "content-type": "application/json" } }),
		skipRetry: false,
	};
}

/** Wrap the upstream SSE body: rewrite overflow frames and release the queue on end. */
function wrapStream(res: Response, hooks: { onTouch: () => void; onEnd: () => void }): Response {
	if (!res.body) {
		hooks.onEnd();
		return res;
	}
	const reader = res.body.getReader();
	const decoder = new TextDecoder();
	const encoder = new TextEncoder();
	let pending = "";
	let finished = false;
	const finish = () => {
		if (finished) return;
		finished = true;
		hooks.onEnd();
	};

	const stream = new ReadableStream<Uint8Array>({
		async pull(controller) {
			try {
				const { done, value } = await reader.read();
				if (done) {
					if (pending) controller.enqueue(encoder.encode(rewriteContextOverflowSseLine(pending)));
					finish();
					controller.close();
					return;
				}
				hooks.onTouch();
				pending += decoder.decode(value, { stream: true });
				const lines = pending.split("\n");
				pending = lines.pop() ?? "";
				if (lines.length) {
					controller.enqueue(encoder.encode(`${lines.map(rewriteContextOverflowSseLine).join("\n")}\n`));
				}
			} catch (error) {
				finish();
				controller.error(error);
			}
		},
		cancel(reason) {
			finish();
			return reader.cancel(reason);
		},
	});

	const headers = new Headers(res.headers);
	headers.delete("content-length");
	headers.delete("content-encoding");
	return new Response(stream, { status: res.status, statusText: res.statusText, headers });
}

export function createDevecoFetch(options: TransportOptions): FetchLike {
	const baseFetch = options.baseFetch ?? fetch;
	const idleMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
	const timezone = options.timezone ?? localTz();

	return async function devecoFetch(input, init) {
		if (europeanTimezone(timezone)) return jsonError(451, "DevEco Code 仅面向中国大陆地区提供服务，不支持欧洲时区发起请求。", "invalid_request_error");

		let access: string;
		try {
			access = await options.getAccess();
		} catch (error) {
			const expired = (error as { signIn?: string })?.signIn === "expired";
			return jsonError(expired ? 401 : 502, error instanceof Error ? error.message : String(error), "auth_error");
		}
		if (!access) return jsonError(401, "请先登录华为 DevEco 账号。", "auth_error");

		const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
		const incoming = new Headers(init?.headers ?? {});

		let body = typeof init?.body === "string" ? init.body : null;
		let parsed: Record<string, unknown> | null = null;
		if (body && /\/chat\/completions\/?$/u.test(url.pathname)) {
			try {
				parsed = JSON.parse(body) as Record<string, unknown>;
			} catch {
				parsed = null;
			}
		}

		const requestedModel = typeof parsed?.model === "string" ? parsed.model : "";
		const modelInfo = requestedModel ? resolveModelInfo(options.catalog, requestedModel) : undefined;
		const visionFallback = options.catalog?.visionModel ?? DEFAULT_VISION_FALLBACK_MODEL;
		let upstreamModel = requestedModel;

		if (parsed) {
			const normalized = normalizeChatRequest(parsed, modelInfo, visionFallback);
			upstreamModel = normalized.upstreamModel || requestedModel;
			if (normalized.changed) body = JSON.stringify(normalized.body);
			if (parsed.stream === false) {
				url.pathname = url.pathname.replace(/\/$/u, "").replace(/\/chat\/completions$/u, "/no-stream/chat/completions");
			}
		}

		const explicitSession =
			incoming.get("x-deveco-session") ?? incoming.get("x-session-id") ?? options.sessionId ?? "";
		const convKey = (explicitSession && normalizeAffinityId(explicitSession)) || (parsed ? conversationKey(parsed) : hex());
		const sessionId = upstreamSessionId(convKey);
		let chatId = chatIds.get(convKey);
		if (!chatId) {
			if (chatIds.size >= 500) chatIds.delete(chatIds.keys().next().value as string);
			chatId = hex();
			chatIds.set(convKey, chatId);
		}
		const taskId = taskOf(sessionId, parsed ?? {});

		const headers = new Headers(incoming);
		for (const key of ["authorization", "host", "content-length", "accept", "content-type", "user-agent"]) {
			headers.delete(key);
		}
		headers.set("authorization", `Bearer ${access}`);
		headers.set("content-type", "application/json");
		headers.set("accept", parsed?.stream === false ? "application/json, */*" : "text/event-stream, */*");
		headers.set("lang", "en");
		headers.set("Chat-Id", chatId);
		headers.set("Session-Id", sessionId);
		headers.set("x-deveco-session", sessionId);
		headers.set("x-deveco-task", taskId);
		headers.set("x-deveco-client", `deveco-code@${CLIENT_VERSION}`);
		headers.set("x-deveco-project", projectId(options.projectSeed));
		headers.set("User-Agent", `deveco/${CLIENT_VERSION}`);
		headers.set("X-DevEco-Improvement-Enabled", String(options.improvementEnabled ?? false));

		const budget = createIdleBudget(idleMs, init?.signal ?? null);
		const release = () => exitQueue(baseFetch, access, upstreamModel || requestedModel, sessionId, chatId, taskId);

		const runAttempt = async () => {
			let res = await baseFetch(url, { ...init, headers, body: body ?? init?.body, signal: budget.signal });
			budget.touch();
			let refusal: ReturnType<typeof resolveRefusalStatus> | undefined;

			// One transparent sign-in refresh-and-retry. DevEco reports an expired
			// token either as HTTP 401 or as a 200 JSON body with errorCode 4016.
			for (let refreshTried = false; ; ) {
				if (upstreamModel) {
					const jsonCheck = await unwrapJsonRefusal(res);
					res = jsonCheck.response;
					refusal = jsonCheck.refusal;
				}
				const authFailed = res.status === 401 || refusal?.status === 401;
				if (!authFailed || refreshTried) break;

				await res.body?.cancel().catch(() => {});
				let refreshed = "";
				try {
					refreshed = await options.refreshAccess();
				} catch (error) {
					if ((error as { signIn?: string })?.signIn === "expired") {
						return { response: jsonError(401, (error as Error).message, "auth_error"), refusal: undefined };
					}
				}
				if (!refreshed) break;
				access = refreshed;
				headers.set("authorization", `Bearer ${access}`);
				refreshTried = true;
				refusal = undefined;
				budget.touch();
				res = await baseFetch(url, { ...init, headers, body: body ?? init?.body, signal: budget.signal });
				budget.touch();
			}

			if (!upstreamModel) return { response: res, refusal };
			const streamCheck = await unwrapStreamRefusal(res, budget.touch);
			return { response: streamCheck.response, refusal: streamCheck.refusal ?? refusal };
		};

		try {
			let attempt = await runAttempt();
			let normalized = await normalizeErrorResponse(attempt.response, upstreamModel || requestedModel, modelInfo);
			const skipRetry = attempt.refusal?.skipRetry || normalized.skipRetry;

			if (!skipRetry && (normalized.response.status === 429 || normalized.response.status === 503) && !init?.signal?.aborted) {
				await normalized.response.body?.cancel().catch(() => {});
				if (upstreamModel) void release();
				await sleep(QUEUE_RETRY_DELAY_MS, init?.signal ?? undefined);
				budget.touch();
				attempt = await runAttempt();
				normalized = await normalizeErrorResponse(attempt.response, upstreamModel || requestedModel, modelInfo);
			}

			if (!upstreamModel) {
				budget.done();
				return normalized.response;
			}

			const isStream = parsed?.stream !== false;
			if (isStream && normalized.response.ok && normalized.response.body) {
				return wrapStream(normalized.response, {
					onTouch: budget.touch,
					onEnd: () => {
						budget.done();
						void release();
					},
				});
			}

			budget.done();
			void release();
			return normalized.response;
		} catch (error) {
			budget.done();
			if (upstreamModel) void release();
			if (budget.timedOut()) return jsonError(504, error instanceof Error ? error.message : "DevEco 上游空闲超时", "timeout_error");
			throw error;
		}
	};
}

function localTz(): string | undefined {
	try {
		return Intl.DateTimeFormat().resolvedOptions().timeZone;
	} catch {
		return undefined;
	}
}

export { MAAS_BASE };
