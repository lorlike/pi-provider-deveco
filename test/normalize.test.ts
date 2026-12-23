import assert from "node:assert/strict";
import { test } from "node:test";
import { buildModel, parseModelConfig, parseReasoningEfforts, snapEffort } from "../src/models.ts";
import { normalizeChatRequest, rewriteContextOverflowBody, resolveRefusalStatus, rewriteContextOverflowSseLine } from "../src/normalize.ts";

const glm = buildModel({
	id: "GLM-5.3",
	reasoning: true,
	levels: ["low", "high", "max"],
	defaultEffort: "high",
	input: ["text"],
	contextWindow: 170_000,
	maxTokens: 32_000,
});

test("snapEffort picks the nearest declared level", () => {
	assert.equal(snapEffort("medium", ["low", "high", "max"]), "high");
	assert.equal(snapEffort("xhigh", ["low", "high", "max"]), "max");
	assert.equal(snapEffort("high", ["low", "high", "max"]), "high");
});

test("parseReasoningEfforts accepts both shapes", () => {
	assert.deepEqual(parseReasoningEfforts('["low","high"]'), { levels: ["low", "high"] });
	assert.deepEqual(parseReasoningEfforts('{"level":["low","high"],"default":"high"}'), {
		levels: ["low", "high"],
		default: "high",
	});
	assert.deepEqual(parseReasoningEfforts("not json"), { levels: [] });
});

test("thinkingLevelMap only advertises declared levels", () => {
	const map = (glm.config as { thinkingLevelMap?: Record<string, string | null> }).thinkingLevelMap ?? {};
	assert.equal(map.max, "max");
	assert.equal(map.off, null);
	assert.equal(map.xhigh, undefined);
});

test("normalize strips unsupported fields and converts max tokens", () => {
	const { body, changed } = normalizeChatRequest(
		{
			model: "GLM-5.3",
			store: false,
			prompt_cache_key: "x",
			max_completion_tokens: 999_999,
			messages: [{ role: "developer", content: "sys" }, { role: "user", content: "hi" }],
		},
		glm,
		undefined,
	);
	assert.equal(changed, true);
	assert.equal("store" in body, false);
	assert.equal("prompt_cache_key" in body, false);
	assert.equal("max_completion_tokens" in body, false);
	// Capped to the model's output limit.
	assert.equal(body.max_tokens, 32_000);
	assert.equal((body.messages as Array<{ role: string }>)[0]?.role, "system");
	assert.deepEqual(body.thinking, { type: "enabled" });
	assert.deepEqual(body.chat_template_kwargs, { enable_thinking: true });
});

test("images are stripped for text-only models, routed for the current turn", () => {
	const imageBody = {
		model: "GLM-5.3",
		messages: [
			{ role: "user", content: [{ type: "text", text: "old" }, { type: "image_url", image_url: { url: "data:x" } }] },
			{ role: "assistant", content: "ok" },
			{ role: "user", content: "new question" },
		],
	};
	const stripped = normalizeChatRequest(imageBody, glm, "VL-model");
	assert.deepEqual(stripped.body.messages, [
		{ role: "user", content: [{ type: "text", text: "old" }, { type: "text", text: "[图片]" }] },
		{ role: "assistant", content: "ok" },
		{ role: "user", content: "new question" },
	]);

	const currentTurn = {
		model: "GLM-5.3",
		tools: [{ type: "function", function: { name: "x" } }],
		messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "data:x" } }] }],
	};
	const routed = normalizeChatRequest(currentTurn, glm, "VL-model");
	assert.equal(routed.upstreamModel, "VL-model");
	assert.equal(routed.body.model, "VL-model");
	assert.equal("tools" in routed.body, false);
});

test("parseModelConfig builds a catalog and filters the blacklist", () => {
	const payload = {
		code: 200,
		body: {
			inner_models: [
				{
					group_name_cn: "GLM",
					task_default_model_map: { blacklist: "helper-vl", ui_verification: "helper-vl" },
					model_configs: [
						{
							model_id: "GLM-5.3",
							thinking_mode: "on",
							tool_call_mode: "tool_calls",
							input_modalities: ["text"],
							output: 32000,
							context_window: 170000,
							reasoning_effort: '["low","high","max"]',
						},
						{
							model_id: "helper-vl",
							thinking_mode: "off",
							tool_call_mode: "tool_calls",
							input_modalities: ["text", "image"],
							output: 8192,
							context_window: 32000,
						},
					],
				},
			],
		},
	};
	const parsed = parseModelConfig(payload);
	assert.deepEqual(Object.keys(parsed.models), ["GLM-5.3"]);
	assert.equal(parsed.visionModel, "helper-vl");
	assert.equal(parsed.allModels["helper-vl"]?.input.includes("image"), true);
	assert.equal((parsed.models["GLM-5.3"]?.config as { maxTokens?: number }).maxTokens, 32000);
});

test("context overflow payloads are rewritten to context_length_exceeded", () => {
	const body = JSON.stringify({ error: { type: "OverLimitRequestBody", message: "too big" } });
	const rewritten = JSON.parse(rewriteContextOverflowBody(body) ?? "{}");
	assert.equal(rewritten.error.code, "context_length_exceeded");

	const line = rewriteContextOverflowSseLine('data: {"error":{"message":"当前对话达到上下文容量上限"}}');
	assert.match(line, /context_length_exceeded/u);
});

test("refusal status mapping separates queueing from failures", () => {
	assert.deepEqual(resolveRefusalStatus({ error: { type: "WaitingInLine" } }, 200), {
		status: 429,
		waitingInLine: true,
		skipRetry: true,
	});
	assert.equal(resolveRefusalStatus({ error: { type: "ModelServiceError" } }, 403).status, 503);
	assert.equal(resolveRefusalStatus({ error: { message: "UserRateLimit reached" } }, 403).status, 429);
});
