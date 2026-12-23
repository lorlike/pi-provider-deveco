/**
 * DevEco Code model catalog.
 *
 * The gateway exposes the account's real catalog at `/codeGenie/modelConfig`.
 * Until that loads (or if the account is offline) a small built-in list keeps
 * the provider selectable, mirroring the models the native client ships with.
 */
import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";

/** DevEco Code client version used in `pluginVersion`/`x-deveco-client`. */
export const CLIENT_VERSION = "0.3.1";

/** Fallback text->vision routing target when the gateway lists a VL model. */
export const DEFAULT_VISION_FALLBACK_MODEL = "Qwen3_5_397B_A17B_w8a8_single";

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } as const;

const EXTENDED_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
const EFFORT_ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** Parsed `reasoning_effort` column from the catalog. */
export interface ReasoningEfforts {
	levels: string[];
	default?: string;
}

/** One model as parsed from `/codeGenie/modelConfig`, with gateway extras. */
export interface DevecoModel {
	id: string;
	name: string;
	reasoning: boolean;
	/** Declared effort levels; empty means boolean thinking. */
	levels: string[];
	/** Preferred effort level when unset. */
	defaultEffort?: string;
	/** Input modalities the gateway says the model accepts. */
	input: ("text" | "image")[];
	contextWindow: number;
	maxTokens: number;
	config: ProviderModelConfig;
}

export interface ModelCatalog {
	/** Models first-party to pi (blacklist filtered out). */
	models: Record<string, DevecoModel>;
	/** Every model including blacklisted helper models such as the VL fallback. */
	allModels: Record<string, DevecoModel>;
	visionModel?: string;
}

// ---------------------------------------------------------------------------
// Built-in fallback catalog
// ---------------------------------------------------------------------------

const FALLBACK_RAW = [
	{
		id: "glm-5.2",
		context: 198 * 1024,
		output: 32_768,
		input: ["text"] as ("text" | "image")[],
		levels: [] as string[],
		defaultEffort: undefined,
	},
	{
		id: "DeepSeek-V4.1-Flash-1017",
		context: 1_048_576,
		output: 131_072,
		input: ["text", "image"] as ("text" | "image")[],
		levels: ["low", "high", "max"],
		defaultEffort: "high",
	},
];

export const FALLBACK_MODELS: DevecoModel[] = FALLBACK_RAW.map((m) =>
	buildModel({
		id: m.id,
		family: undefined,
		reasoning: true,
		levels: m.levels,
		defaultEffort: m.defaultEffort,
		input: m.input,
		contextWindow: m.context,
		maxTokens: m.output,
	}),
);

// ---------------------------------------------------------------------------
// Model building
// ---------------------------------------------------------------------------

export function snapEffort(value: string, levels: string[]): string {
	if (levels.includes(value)) return value;
	if (!levels.length) return value;
	const target = EFFORT_ORDER.indexOf(value as (typeof EFFORT_ORDER)[number]);
	if (target < 0) return levels[0]!;
	let best = levels[0]!;
	let bestDistance = Number.POSITIVE_INFINITY;
	for (const level of levels) {
		const idx = EFFORT_ORDER.indexOf(level as (typeof EFFORT_ORDER)[number]);
		if (idx < 0) continue;
		const distance = Math.abs(idx - target);
		if (distance < bestDistance || (distance === bestDistance && idx > EFFORT_ORDER.indexOf(best as (typeof EFFORT_ORDER)[number]))) {
			best = level;
			bestDistance = distance;
		}
	}
	return best;
}

function thinkingLevelMap(levels: string[]): Record<string, string | null> {
	const map: Record<string, string | null> = {};
	for (const level of EXTENDED_THINKING_LEVELS) {
		if (levels.includes(level)) {
			map[level] = level;
			continue;
		}
		// `xhigh`/`max` only exist when the gateway declares them.
		if (level === "xhigh" || level === "max") continue;
		if (level === "off" && !levels.includes("none")) {
			map[level] = null;
			continue;
		}
		const snapped = levels.length ? snapEffort(level === "off" ? "none" : level, levels) : undefined;
		if (snapped && levels.includes(snapped)) map[level] = snapped;
		else map[level] = null;
	}
	return map;
}

export interface BuildModelInput {
	id: string;
	name?: string;
	family?: string;
	reasoning: boolean;
	levels: string[];
	defaultEffort?: string;
	input: ("text" | "image")[];
	tools?: boolean;
	contextWindow: number;
	maxTokens: number;
}

export function buildModel(model: BuildModelInput): DevecoModel {
	const reasoning = model.reasoning;
	const hasLevels = reasoning && model.levels.length > 0;
	const booleanThinking = reasoning && !hasLevels;

	const compat: Record<string, unknown> = {
		// The gateway rejects OpenAI-only request fields outright.
		supportsStore: false,
		supportsDeveloperRole: false,
		supportsStrictMode: false,
		maxTokensField: "max_tokens",
		promptCacheKeyMode: "disabled",
		supportsLongCacheRetention: false,
		requiresReasoningContentOnAssistantMessages: false,
	};
	if (!hasLevels) compat.supportsReasoningEffort = false;
	if (booleanThinking) {
		compat.thinkingFormat = "chat-template";
		compat.chatTemplateKwargs = {
			enable_thinking: { $var: "thinking.enabled" },
			preserve_thinking: true,
		};
	}

	const config: ProviderModelConfig & { type: "chat"; compat?: unknown; thinkingLevelMap?: unknown } = {
		type: "chat",
		id: model.id,
		name: model.name ?? model.id,
		api: "openai-completions",
		reasoning,
		input: model.input,
		cost: { ...ZERO_COST },
		contextWindow: model.contextWindow,
		maxTokens: model.maxTokens,
		compat,
	};
	if (hasLevels) {
		config.thinkingLevelMap = thinkingLevelMap(model.levels);
	}

	return {
		id: model.id,
		name: config.name,
		reasoning,
		levels: model.levels,
		defaultEffort: model.defaultEffort,
		input: model.input,
		contextWindow: model.contextWindow,
		maxTokens: model.maxTokens,
		config,
	};
}

// ---------------------------------------------------------------------------
// Catalog parsing
// ---------------------------------------------------------------------------

export function parseReasoningEfforts(raw: unknown): ReasoningEfforts {
	if (typeof raw !== "string" || !raw.trim()) return { levels: [] };
	try {
		const parsed = JSON.parse(raw) as unknown;
		const items = (value: unknown): string[] =>
			Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && v.length > 0) : [];
		if (Array.isArray(parsed)) return { levels: items(parsed) };
		if (parsed && typeof parsed === "object") {
			const record = parsed as { level?: unknown; default?: unknown };
			const levels = items(record.level);
			const def =
				typeof record.default === "string" && levels.includes(record.default) ? record.default : undefined;
			return def ? { levels, default: def } : { levels };
		}
		return { levels: [] };
	} catch {
		return { levels: [] };
	}
}

const MODALITIES = new Set(["text", "audio", "image", "video", "pdf"]);

interface RawModelConfig {
	model_id?: unknown;
	thinking_mode?: unknown;
	tool_call_mode?: unknown;
	input_modalities?: unknown;
	output?: unknown;
	context_window?: unknown;
	reasoning_effort?: unknown;
}

export interface ParseCatalogOptions {
	/**
	 * Token unit of `context_window`. The DevEco Code (CLI) catalog reports
	 * tokens; the DevEco Studio (IDE) catalog reports thousands of tokens.
	 */
	contextUnit?: "tokens" | "k";
	/** Output limit when the catalog omits it (the IDE catalog does). */
	defaultOutput?: number;
}

/**
 * Parse `/codeGenie/modelConfig` into a catalog.
 *
 * Response shape (via the native client):
 * `{ code: 200, body: { inner_models: [{ group_name_cn, model_configs: [...] }] } }`
 * with one group also carrying `task_default_model_map`. The IDE catalog also
 * carries `outer_models` (third-party vendors), which this gateway does not
 * serve, so they are ignored.
 */
export function parseModelConfig(body: unknown, options: ParseCatalogOptions = {}): ModelCatalog {
	const contextScale = options.contextUnit === "k" ? 1024 : 1;
	const defaultOutput = options.defaultOutput ?? 8_192;
	const root = body as {
		code?: number;
		body?: { inner_models?: unknown };
	} | null;
	if (root?.code !== 200 || !Array.isArray(root.body?.inner_models)) {
		throw new Error("DevEco Code 未返回有效的模型列表");
	}

	const groups = root.body.inner_models as Array<{
		group_name_cn?: string;
		group_name?: string;
		model_configs?: RawModelConfig[];
		task_default_model_map?: Record<string, unknown>;
	}>;

	let taskMap: Record<string, unknown> = {};
	for (const group of groups) {
		if (group?.task_default_model_map && typeof group.task_default_model_map === "object") {
			taskMap = group.task_default_model_map;
		}
	}
	const blacklist = new Set(
		String(taskMap.blacklist ?? "")
			.split(",")
			.map((s) => s.trim())
			.filter(Boolean),
	);

	const models: Record<string, DevecoModel> = {};
	const allModels: Record<string, DevecoModel> = {};

	for (const group of groups) {
		const family = group?.group_name_cn || group?.group_name;
		for (const cfg of Array.isArray(group?.model_configs) ? group.model_configs : []) {
			const id = typeof cfg?.model_id === "string" ? cfg.model_id.trim() : "";
			if (!id || allModels[id]) continue;

			const thinkingMode = String(cfg.thinking_mode ?? "");
			// "configurable" models accept a boolean thinking switch (no effort levels).
			const reasoning = thinkingMode === "on" || thinkingMode === "configurable";
			const tools = cfg.tool_call_mode === "tool_calls";
			const rawInput = Array.isArray(cfg.input_modalities) ? cfg.input_modalities : [];
			const input = rawInput.filter((m): m is "text" | "image" => m === "text" || m === "image");
			if (!input.length) input.push("text");
			// Only text/image survive pi's model metadata; audio/video/pdf are dropped.
			const filtered = input.filter((m) => MODALITIES.has(m));
			const output = typeof cfg.output === "number" ? cfg.output : Number.parseInt(String(cfg.output ?? ""), 10);
			const efforts = parseReasoningEfforts(cfg.reasoning_effort);

			const model = buildModel({
				id,
				name: id,
				family: family || undefined,
				reasoning,
				levels: efforts.levels,
				defaultEffort: efforts.default,
				input: filtered.length ? (filtered as ("text" | "image")[]) : ["text"],
				tools,
				contextWindow:
					Number(cfg.context_window) > 0 ? Number(cfg.context_window) * contextScale : 32_768,
				maxTokens: Number.isFinite(output) && output > 0 ? output : defaultOutput,
			});

			allModels[id] = model;
			if (!blacklist.has(id)) models[id] = model;
		}
	}

	let visionModel =
		typeof taskMap.ui_verification === "string" && taskMap.ui_verification.trim()
			? taskMap.ui_verification.trim()
			: undefined;
	if (!visionModel) {
		const visionOf = (predicate: (m: DevecoModel) => boolean) =>
			Object.values(allModels).find((m) => m.input.includes("image") && predicate(m));
		visionModel =
			visionOf((m) => blacklist.has(m.id))?.id ?? visionOf(() => true)?.id ?? undefined;
	}

	return { models, allModels, visionModel };
}

/** Provider model configs from a parsed catalog (keeps declaration order). */
export function catalogToConfigs(catalog: ModelCatalog): ProviderModelConfig[] {
	return Object.values(catalog.models).map((m) => m.config);
}

/** Look up a model in a catalog by id, including blacklisted helper models. */
export function findModel(catalog: ModelCatalog | undefined, id: string): DevecoModel | undefined {
	if (!catalog) return undefined;
	return catalog.allModels[id] ?? catalog.models[id];
}

/**
 * Union two catalogs, keeping the first one's metadata for the same model id
 * (case-insensitive). DevEco Code and DevEco Studio expose overlapping ids with
 * different case and different detail, so the richer (first) entry wins.
 */
export function mergeCatalogs(primary: ModelCatalog, extra: ModelCatalog | undefined): ModelCatalog {
	if (!extra) return primary;
	const merge = (
		first: Record<string, DevecoModel>,
		second: Record<string, DevecoModel>,
	): Record<string, DevecoModel> => {
		const merged: Record<string, DevecoModel> = {};
		const seen = new Set<string>();
		for (const source of [first, second]) {
			for (const [id, model] of Object.entries(source)) {
				const key = id.toLowerCase();
				if (seen.has(key)) continue;
				seen.add(key);
				merged[id] = model;
			}
		}
		return merged;
	};
	return {
		models: merge(primary.models, extra.models),
		allModels: merge(primary.allModels, extra.allModels),
		visionModel: primary.visionModel ?? extra.visionModel,
	};
}

/** Catalog lookup with the built-in fallback models as a last resort. */
export function resolveModelInfo(catalog: ModelCatalog | undefined, id: string): DevecoModel | undefined {
	return findModel(catalog, id) ?? FALLBACK_MODELS.find((m) => m.id === id);
}
