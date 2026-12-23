/**
 * 华为 DevEco Code (CodeGenie) — pi provider extension.
 *
 * Registers the `deveco` provider against Huawei's CodeGenie gateway using the
 * OpenAI Chat Completions adapter for message conversion and streaming, with a
 * custom fetch pipeline for DevEco's identity headers, protocol quirks, queue
 * management, and token refresh.
 *
 * Usage:
 *   pi -e .            # then /login deveco, or set up credentials first
 *   pi -e . --provider deveco --model GLM-5.3 "你好"
 */
import {
	type Api,
	type AssistantMessageEventStream,
	type Model,
	type OAuthCredentials,
	type OAuthLoginCallbacks,
	openAICompletionsApi,
	type SimpleStreamOptions,
	type TranscriptContext,
} from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI, ProviderConfig } from "@earendil-works/pi-coding-agent";
import { expiredError, login as devecoLogin, refreshToken as devecoRefresh } from "../src/auth.ts";
import {
	CLIENT_VERSION,
	FALLBACK_MODELS,
	catalogToConfigs,
	parseModelConfig,
	type ModelCatalog,
} from "../src/models.ts";
import { createDevecoFetch, MAAS_BASE } from "../src/transport.ts";

const PROVIDER = "deveco";
const STUDIO = "https://cn.devecostudio.huawei.com";
const LOGIN_WAIT_MS = 10 * 60 * 1000;

/** Latest stored credential, mirrored from pi's OAuth calls for the 401 retry. */
interface LatestCredential {
	refresh: string;
	access: string;
	expires: number;
}
let latest: LatestCredential = { refresh: "", access: "", expires: 0 };
let catalog: ModelCatalog | undefined;

const PROJECT_SEED = process.cwd();

function remember(credentials: OAuthCredentials): void {
	latest = {
		refresh: String(credentials.refresh ?? ""),
		access: String(credentials.access ?? ""),
		expires: Number(credentials.expires ?? 0),
	};
}

/** Exchange the stored JWT for a fresh access token (used after a 401). */
async function forceRefresh(): Promise<string> {
	if (!latest.refresh) return "";
	const next = await devecoRefresh({ type: "oauth", ...latest }, new AbortController().signal);
	remember(next);
	return latest.access;
}

const improvementEnabled = (): boolean => process.env.PI_DEVECO_TOOL_IMPROVEMENT === "1";

function streamDeveco(
	model: Model<Api>,
	context: TranscriptContext,
	options?: SimpleStreamOptions,
): AssistantMessageEventStream {
	if (!options?.apiKey) {
		throw new Error("请先登录华为 DevEco 账号：运行 /login deveco");
	}
	const startAccess = options.apiKey;
	const fetchImpl = createDevecoFetch({
		sessionId: options.sessionId,
		projectSeed: PROJECT_SEED,
		catalog,
		improvementEnabled: improvementEnabled(),
		baseFetch: options.fetch,
		getAccess: async () => latest.access || startAccess,
		refreshAccess: forceRefresh,
	});

	// Fold in headers prepared by pi (headers transforms, identity) but let the
	// DevEco pipeline own the ones it must set itself.
	const passthrough: Record<string, string> = {};
	for (const [key, value] of Object.entries(options.headers ?? {})) {
		if (typeof value === "string") passthrough[key] = value;
	}
	for (const key of ["authorization", "host", "content-length", "accept", "content-type", "user-agent"]) {
		delete passthrough[key];
	}

	return openAICompletionsApi().streamSimple(model as Model<"openai-completions">, context, {
		...options,
		// The real bearer token is injected per attempt by the fetch pipeline.
		apiKey: "deveco-oauth",
		headers: passthrough,
		fetch: fetchImpl,
	});
}

function createConfig(): ProviderConfig {
	return {
		name: "华为 DevEco Code",
		baseUrl: MAAS_BASE,
		api: "openai-completions",
		models: FALLBACK_MODELS.map((m) => m.config),
		streamSimple: streamDeveco,

		oauth: {
			name: "华为 DevEco Code",
			isSubscription: true,
			login: (callbacks: OAuthLoginCallbacks) => devecoLogin(callbacks, { loginWaitMs: LOGIN_WAIT_MS }),
			refreshToken: async (credentials, signal) => {
				const next = await devecoRefresh(credentials, signal);
				remember(next);
				return next;
			},
			getApiKey: (credentials) => {
				remember(credentials);
				return String(credentials.access ?? "");
			},
		},

		refreshModels: async (context) => {
			const credential = context.credential;
			if (credential?.type !== "oauth") return FALLBACK_MODELS.map((m) => m.config);
			const access = String(credential.access ?? "");
			remember(credential);

			let res: Response;
			try {
				res = await fetch(`${STUDIO}/codeGenie/modelConfig?localVersion=0&pluginVersion=CLI.${CLIENT_VERSION}`, {
					headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" },
					signal: context.signal ?? AbortSignal.timeout(15_000),
				});
			} catch {
				// Offline or transient failure: keep the last good catalog.
				return catalog ? catalogToConfigs(catalog) : FALLBACK_MODELS.map((m) => m.config);
			}
			if (res.status === 401) throw expiredError(`华为账号登录已失效（HTTP ${res.status}），请重新登录`);
			if (!res.ok) return catalog ? catalogToConfigs(catalog) : FALLBACK_MODELS.map((m) => m.config);
			let parsed;
			try {
				parsed = parseModelConfig((await res.json()) as unknown);
			} catch {
				return catalog ? catalogToConfigs(catalog) : FALLBACK_MODELS.map((m) => m.config);
			}
			catalog = parsed;
			const configs = catalogToConfigs(parsed);
			return configs.length ? configs : FALLBACK_MODELS.map((m) => m.config);
		},

		getDefaultModelId: () => catalog?.models[Object.keys(catalog.models)[0] ?? ""]?.id ?? FALLBACK_MODELS[0]?.id,
	};
}

export default function (pi: ExtensionAPI): void {
	pi.registerProvider(PROVIDER, createConfig());
}
