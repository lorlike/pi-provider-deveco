import assert from "node:assert/strict";
import { test } from "node:test";
import { buildModel, mergeCatalogs, parseModelConfig, parseReasoningEfforts, snapEffort } from "../src/models.ts";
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

test("IDE catalog units, configurable thinking, and ignored outer models", () => {
	const payload = {
		code: 200,
		body: {
			version: 20,
			inner_models: [
				{
					group_name_cn: "mass",
					protocol: "inner",
					model_configs: [
						{ model_id: "glm-5.2", thinking_mode: "configurable", input_modalities: ["text"], context_window: 198, tool_call_mode: "tool_calls" },
					],
				},
			],
			outer_models: [
				{
					group_name_cn: "Anthropic",
					model_configs: [{ model_id: "claude-sonnet-4-5-20250929", thinking_mode: "off", context_window: 200 }],
				},
			],
		},
	};
	const parsed = parseModelConfig(payload, { contextUnit: "k", defaultOutput: 32_768 });
	const model = parsed.models["glm-5.2"];
	assert.equal(model?.reasoning, true);
	assert.equal(model?.levels.length, 0);
	assert.equal(model?.contextWindow, 198 * 1024);
	assert.equal(model?.maxTokens, 32_768);
	assert.equal(parsed.models["claude-sonnet-4-5-20250929"], undefined);
});

test("mergeCatalogs unions ids case-insensitively and keeps the first entry", () => {
	const cli = parseModelConfig({
		code: 200,
		body: {
			inner_models: [
				{
					group_name_cn: "mep",
					model_configs: [
						{ model_id: "DeepSeek-V4.1-Flash-1017", thinking_mode: "on", input_modalities: ["text", "image"], context_window: 1048576, output: 131072, reasoning_effort: '["low","high","max"]' },
						{ model_id: "Qwen3_5_397B_A17B_w8a8_single", thinking_mode: "off", input_modalities: ["text", "image"], context_window: 32768 },
					],
					task_default_model_map: { blacklist: "Qwen3_5_397B_A17B_w8a8_single" },
				},
			],
		},
	});
	const ide = parseModelConfig(
		{
			code: 200,
			body: {
				inner_models: [
					{
						group_name_cn: "mass",
						model_configs: [
							{ model_id: "deepseek-v4.1-flash-1017", thinking_mode: "configurable", input_modalities: ["text"], context_window: 1024 },
							{ model_id: "glm-5.2", thinking_mode: "configurable", input_modalities: ["text"], context_window: 198 },
						],
					},
				],
			},
		},
		{ contextUnit: "k" },
	);

	const merged = mergeCatalogs(cli, ide);
	assert.deepEqual(Object.keys(merged.models).sort(), ["DeepSeek-V4.1-Flash-1017", "glm-5.2"]);
	// CLI entry wins for the duplicate id (case-insensitive).
	assert.equal(merged.models["DeepSeek-V4.1-Flash-1017"]?.contextWindow, 1_048_576);
	assert.equal(merged.visionModel, "Qwen3_5_397B_A17B_w8a8_single");
	assert.deepEqual(mergeCatalogs(cli, undefined), cli);
});
