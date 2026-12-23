/**
 * Huawei account authentication for DevEco Code.
 *
 * The long-lived JWT (stored as OAuth `refresh`) is exchanged for a 30-minute
 * `accessToken` at `jwToken/check`. Three ways to obtain the JWT:
 *   1. browser OAuth via the DevEco console against a 127.0.0.1 callback,
 *   2. pasting a JWT / JWT.json,
 *   3. importing the local DevEco Code / opencode-deveco login state.
 */
import { createDecipheriv } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import type { OAuthCredentials, OAuthLoginCallbacks } from "@earendil-works/pi-ai";
import { decodeJwt, hex } from "./session.ts";

export const ENDPOINTS = {
	studio: "https://cn.devecostudio.huawei.com",
} as const;

export const APP_ID = "1008";
export const ACCESS_MS = 30 * 60 * 1000;
/** Refresh the 30-minute access token five minutes before it expires. */
export const REFRESH_LEAD_MS = 5 * 60 * 1000;

const LOGIN_WAIT_MS = 10 * 60 * 1000;
const PORTS = [10101, 34567, 34568, 34569, 34570];

const AUTH_HEADERS = {
	"User-Agent":
		"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
	"accept-language": "zh-CN",
};

export const MAINLAND_ONLY = "DevEco Code 仅面向中国大陆地区提供服务，不支持欧洲时区发起请求。";
const CHINA_ACCOUNT_ONLY = "DevEco Code 仅支持中国大陆地区的华为账号。";
const REAL_NAME_REQUIRED = "该华为账号尚未完成实名认证，请先完成华为账号实名认证后再重新登录。";

export const expiredError = (message: string): Error =>
	Object.assign(new Error(message), { signIn: "expired" });

/** Europe/… timezones (and the handful of others DevEco rejects) get HTTP 451. */
const EUROPEAN_TIMEZONES = new Set([
	"Atlantic/Azores", "Atlantic/Canary", "Atlantic/Faroe", "Atlantic/Faeroe", "Atlantic/Madeira",
	"Atlantic/Reykjavik", "Arctic/Longyearbyen", "Atlantic/Jan_Mayen", "Africa/Ceuta", "Asia/Nicosia",
	"Asia/Famagusta", "CET", "EET", "WET", "MET", "GB", "GB-Eire", "Eire", "Iceland", "Poland",
	"Portugal", "Turkey", "Asia/Istanbul", "W-SU",
]);

export function europeanTimezone(timezone: string | undefined): boolean {
	if (!timezone) return false;
	return timezone.startsWith("Europe/") || EUROPEAN_TIMEZONES.has(timezone);
}

export function localTimezone(): string | undefined {
	try {
		return Intl.DateTimeFormat().resolvedOptions().timeZone;
	} catch {
		return undefined;
	}
}

// ---------------------------------------------------------------------------
// Huawei endpoints
// ---------------------------------------------------------------------------

type FetchLike = typeof fetch;

async function authGet(
	fetchImpl: FetchLike,
	url: string,
	headers: Record<string, string> = {},
): Promise<{ status: number; text: string }> {
	const res = await fetchImpl(url, {
		headers: { ...AUTH_HEADERS, ...headers },
		redirect: "manual",
		signal: AbortSignal.timeout(30_000),
	});
	return { status: res.status, text: await res.text() };
}

/** Exchange the browser callback's `tempToken` for a long-lived JWT. */
export async function jwtFor(fetchImpl: FetchLike, tempToken: string): Promise<string> {
	const query = new URLSearchParams({
		tempToken: String(tempToken).split("&")[0] ?? "",
		site: "CN",
		version: "1.0.0",
		appid: APP_ID,
	});
	const { status, text } = await authGet(
		fetchImpl,
		`${ENDPOINTS.studio}/authrouter/auth/api/temptoken/check?${query.toString()}`,
	);
	if (status !== 200) throw new Error(`华为登录交换 JWT 失败（HTTP ${status}）`);
	const jwt = text.trim();
	if (jwt.split(".").length !== 3) throw new Error("华为登录未返回合法的 JWT Token");
	return jwt;
}

export interface CheckedAccount {
	access: string;
	realName: boolean | null;
	nationalCode: string;
}

/** Validate a JWT (optionally forcing a refresh) and return its access token. */
export async function checkJwt(fetchImpl: FetchLike, jwt: string, refresh: boolean): Promise<CheckedAccount> {
	const { status, text } = await authGet(
		fetchImpl,
		`${ENDPOINTS.studio}/authrouter/auth/api/jwToken/check`,
		{ refresh: refresh ? "true" : "false", jwtToken: jwt },
	);
	if (status === 401 || status === 403) throw expiredError(`华为账号登录已失效（HTTP ${status}），请重新登录`);
	if (status !== 200) throw new Error(`华为账号令牌校验失败（HTTP ${status}）`);

	let body: unknown;
	try {
		body = JSON.parse(text);
	} catch {
		throw new Error("华为账号令牌校验返回了非 JSON 响应");
	}
	const info = (body as { userInfo?: Record<string, unknown> } | null)?.userInfo;
	if (!(body as { status?: unknown } | null)?.status || !info?.accessToken) {
		throw expiredError("华为账号会话已失效，请重新登录");
	}

	const nationalCode = String(info.nationalCode ?? "").trim().toUpperCase();
	if (nationalCode && nationalCode !== "CN") throw expiredError(CHINA_ACCOUNT_ONLY);

	const realName = parseRealName(info.realName);
	return { access: String(info.accessToken), realName, nationalCode: nationalCode || "CN" };
}

function parseRealName(value: unknown): boolean | null {
	if (value === undefined || value === null) return null;
	if (value === true || value === 1) return true;
	const text = String(value).trim().toLowerCase();
	return text === "true" || text === "1" || text === "yes";
}

async function probeModelAccess(fetchImpl: FetchLike, access: string): Promise<boolean> {
	try {
		const res = await fetchImpl(
			`${ENDPOINTS.studio}/codeGenie/modelConfig?localVersion=0&pluginVersion=CLI.0.3.1`,
			{
				headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" },
				signal: AbortSignal.timeout(10_000),
			},
		);
		if (!res.ok) return false;
		const body = (await res.json().catch(() => null)) as { code?: number } | null;
		return body?.code === 200;
	} catch {
		return false;
	}
}

export interface SignedIn extends OAuthCredentials {
	accountId?: string;
	uid?: string;
	username?: string;
	metadata?: Record<string, unknown>;
}

/**
 * Turn a JWT into stored OAuth credentials. Retries with `refresh=true` once
 * because Huawei may return a stale real-name flag on the cached check, then
 * falls back to a live modelConfig probe before rejecting an account.
 */
export async function signedIn(fetchImpl: FetchLike, jwt: string, now = Date.now()): Promise<SignedIn> {
	let check = await checkJwt(fetchImpl, jwt, false);
	if (check.realName === false) check = await checkJwt(fetchImpl, jwt, true);
	if (check.realName === false && !(await probeModelAccess(fetchImpl, check.access))) {
		throw new Error(REAL_NAME_REQUIRED);
	}

	const claims = decodeJwt(jwt);
	const userId =
		typeof claims.userId === "string" || typeof claims.userId === "number" ? String(claims.userId) : "";
	const username = typeof claims.userName === "string" ? claims.userName.trim() : "";
	const accountId = username || userId;

	return {
		type: "oauth",
		refresh: jwt,
		access: check.access,
		expires: now + ACCESS_MS,
		...(accountId ? { accountId } : {}),
		...(userId ? { uid: userId } : {}),
		...(username ? { username, metadata: { email: username, userName: username, userId } } : {}),
	} as SignedIn;
}

// ---------------------------------------------------------------------------
// Local DevEco Code login import
// ---------------------------------------------------------------------------

function aesGcmDecrypt(key: Buffer, ciphertextB64: string, ivB64: string, authTagB64: string): Buffer {
	const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(ivB64, "base64"));
	decipher.setAuthTag(Buffer.from(authTagB64, "base64"));
	return Buffer.concat([decipher.update(Buffer.from(ciphertextB64, "base64")), decipher.final()]);
}

async function readJsonSafe(path: string): Promise<Record<string, unknown> | null> {
	try {
		return JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
	} catch {
		return null;
	}
}

/** Decode a JWT out of either a raw string or a `{ jwtToken | jwt | refresh }` JSON. */
export function extractJwtInput(raw: unknown): string {
	const trimmed = String(raw ?? "").trim();
	if (!trimmed) return "";
	if (trimmed.startsWith("{")) {
		try {
			const parsed = JSON.parse(trimmed) as Record<string, unknown>;
			const candidate = parsed.jwtToken ?? parsed.jwt ?? parsed.refresh;
			if (typeof candidate === "string") return candidate.trim();
		} catch {
			// fall through
		}
	}
	return trimmed;
}

export interface LocalJwt {
	jwt: string;
	source: string;
}

/**
 * Read the JWT from an installed DevEco Code client (`token.enc`, AES-256-GCM
 * wrapped by a keys/<kekId>.bin key-encryption key) or an opencode-deveco /
 * ts-login plaintext store.
 */
export async function readLocalDevEcoJwt(options: {
	env?: NodeJS.ProcessEnv;
	home?: string;
} = {}): Promise<LocalJwt | null> {
	const env = options.env ?? process.env;
	const home = options.home ?? homedir();
	const configDir = join(home, ".config");
	const devecoDirs = [
		...(env.XDG_CONFIG_HOME ? [join(env.XDG_CONFIG_HOME, "deveco")] : []),
		join(configDir, "deveco"),
		...(env.APPDATA ? [join(env.APPDATA, "deveco")] : []),
		...(env.LOCALAPPDATA ? [join(env.LOCALAPPDATA, "deveco")] : []),
	];

	for (const dir of new Set(devecoDirs)) {
		const dek = await readJsonSafe(join(dir, "token.dek"));
		if (!dek?.kekId || !dek.encryptedDek || !dek.iv || !dek.authTag) continue;
		const kekId = String(dek.kekId);
		if (!/^[a-zA-Z0-9._-]+$/u.test(kekId)) continue;
		let kek: Buffer;
		try {
			kek = await readFile(join(dir, "keys", `${kekId}.bin`));
		} catch {
			continue;
		}
		if (kek.length !== 32) continue;
		try {
			let dekKey = aesGcmDecrypt(kek, String(dek.encryptedDek), String(dek.iv), String(dek.authTag));
			if (dekKey.length !== 32) {
				const decoded = Buffer.from(dekKey.toString("utf8").trim(), "base64");
				if (decoded.length === 32) dekKey = decoded;
			}
			if (dekKey.length !== 32) continue;
			const enc = await readJsonSafe(join(dir, "token.enc"));
			if (!enc?.ciphertext || !enc.iv || !enc.authTag) continue;
			const jwt = aesGcmDecrypt(dekKey, String(enc.ciphertext), String(enc.iv), String(enc.authTag))
				.toString("utf8")
				.trim();
			if (jwt.split(".").length === 3) return { jwt, source: join(dir, "token.enc") };
		} catch {
			continue;
		}
	}

	const plainCandidates = [
		...(env.OPENCODE_CONFIG_DIR ? [join(env.OPENCODE_CONFIG_DIR, "opencode-deveco", "token.json")] : []),
		...(env.XDG_CONFIG_HOME ? [join(env.XDG_CONFIG_HOME, "opencode", "opencode-deveco", "token.json")] : []),
		join(configDir, "opencode", "opencode-deveco", "token.json"),
		join(configDir, "ts-login", "JWT.json"),
	];
	for (const path of new Set(plainCandidates)) {
		const data = await readJsonSafe(path);
		const jwt = extractJwtInput(data?.jwtToken ?? data?.jwt ?? data?.refresh ?? "");
		if (jwt.split(".").length === 3) return { jwt, source: path };
	}

	return null;
}

// ---------------------------------------------------------------------------
// Browser OAuth callback server
// ---------------------------------------------------------------------------

function listenOn(port: number): Promise<import("node:http").Server> {
	return new Promise((resolve, reject) => {
		const server = createServer();
		server.once("error", reject);
		server.listen(port, "127.0.0.1", () => {
			server.off("error", reject);
			resolve(server);
		});
	});
}

async function listenLoopback(ports = PORTS): Promise<import("node:http").Server> {
	let lastError: unknown;
	for (const port of ports) {
		try {
			return await listenOn(port);
		} catch (error) {
			lastError = error;
		}
	}
	throw new Error(
		`登录回调端口 ${ports.join(", ")} 均被占用（请检查是否同时在 DevEco Code 中登录）: ${
			lastError instanceof Error ? lastError.message : String(lastError)
		}`,
	);
}

function waitForCallback(
	server: import("node:http").Server,
	options: { state: string; timeoutMs?: number; signal?: AbortSignal },
): Promise<string> {
	const timeoutMs = options.timeoutMs ?? LOGIN_WAIT_MS;
	const successUrl = `${ENDPOINTS.studio}/console/DevEcoCode/loginSuccess`;
	const failedUrl = `${ENDPOINTS.studio}/console/DevEcoCode/loginFailed`;

	return new Promise((resolve, reject) => {
		let settled = false;
		const finish = (settle: () => void) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			options.signal?.removeEventListener("abort", onAbort);
			settle();
		};
		const onAbort = () => finish(() => reject(new Error("登录已取消")));
		const timer = setTimeout(
			() => finish(() => reject(new Error(`登录超时：${Math.round(timeoutMs / 1000)} 秒内未收到浏览器回调`))),
			timeoutMs,
		);
		options.signal?.addEventListener("abort", onAbort, { once: true });
		if (options.signal?.aborted) return onAbort();

		server.on("request", (req, res) => {
			const url = new URL(req.url ?? "/", "http://127.0.0.1");
			if (url.pathname !== "/callback") {
				res.writeHead(404);
				res.end("Not Found");
				return;
			}
			let body = "";
			const handle = () => {
				const params = body.trim() ? new URLSearchParams(body) : url.searchParams;
				if (params.get("code") !== options.state) {
					res.writeHead(400);
					res.end("Bad Request");
					return;
				}
				const quit = params.get("quit");
				if (quit === "true" || quit === "access_denied") {
					res.writeHead(302, { Location: failedUrl });
					res.end();
					finish(() => reject(new Error("用户在浏览器中取消了华为账号授权")));
					return;
				}
				const tempToken = params.get("tempToken");
				const siteId = params.get("siteId");
				if (!tempToken || !siteId) {
					res.writeHead(302, { Location: failedUrl });
					res.end();
					finish(() => reject(new Error("登录回调缺少 tempToken 或 siteId")));
					return;
				}
				if (siteId !== "1") {
					res.writeHead(302, { Location: failedUrl });
					res.end();
					finish(() => reject(new Error(CHINA_ACCOUNT_ONLY)));
					return;
				}
				res.writeHead(302, { Location: successUrl });
				res.end();
				finish(() => resolve(tempToken));
			};
			if (req.method === "POST") {
				req.on("data", (chunk) => {
					body += chunk;
				});
				req.on("end", handle);
				req.on("error", handle);
				return;
			}
			handle();
		});
	});
}

// ---------------------------------------------------------------------------
// Login flows
// ---------------------------------------------------------------------------

const LOGIN_OPTIONS = [
	{ id: "browser", label: "华为账号浏览器登录" },
	{ id: "jwt", label: "导入 JWT Token" },
	{ id: "local", label: "读取本机 DevEco Code 登录态" },
];

async function loginBrowser(
	fetchImpl: FetchLike,
	callbacks: OAuthLoginCallbacks,
	loginWaitMs: number,
): Promise<SignedIn> {
	const server = await listenLoopback();
	const state = hex();
	const port = (server.address() as import("node:net").AddressInfo).port;
	const waiting = waitForCallback(server, { state, timeoutMs: loginWaitMs, signal: callbacks.signal });
	waiting.catch(() => {});

	callbacks.onAuth({
		url: `${ENDPOINTS.studio}/console/DevEcoIDE/apply?port=${port}&appid=${APP_ID}&code=${state}`,
		instructions: "请在浏览器中使用已完成实名认证的中国大陆华为账号登录，授权后将自动完成接入。",
	});

	try {
		const tempToken = await waiting;
		const jwt = await jwtFor(fetchImpl, tempToken);
		return await signedIn(fetchImpl, jwt);
	} finally {
		server.close();
	}
}

async function loginJwt(fetchImpl: FetchLike, callbacks: OAuthLoginCallbacks): Promise<SignedIn> {
	const raw = await callbacks.onPrompt({
		message: "DevEco JWT Token（或 JWT.json 内容）",
		placeholder: "eyJ…",
	});
	const jwt = extractJwtInput(raw);
	if (jwt.split(".").length !== 3) throw new Error("请填写有效的 JWT Token（三段以 . 分隔，或包含 jwtToken 的 JSON）");
	return signedIn(fetchImpl, jwt);
}

async function loginLocal(fetchImpl: FetchLike): Promise<SignedIn> {
	const found = await readLocalDevEcoJwt();
	if (!found) {
		throw new Error("未在本机找到 DevEco Code 或 opencode-deveco 的已登录凭据，请使用浏览器登录或手动导入 JWT。");
	}
	return signedIn(fetchImpl, found.jwt);
}

export interface AuthDeps {
	fetchImpl?: FetchLike;
	loginWaitMs?: number;
}

/** OAuth `login`: let the user pick one of the three sign-in methods. */
export async function login(callbacks: OAuthLoginCallbacks, deps: AuthDeps = {}): Promise<OAuthCredentials> {
	const fetchImpl = deps.fetchImpl ?? fetch;
	const choice = await callbacks.onSelect({ message: "选择 DevEco Code 登录方式", options: LOGIN_OPTIONS });
	if (!choice) throw new Error("登录已取消");
	switch (choice) {
		case "jwt":
			return loginJwt(fetchImpl, callbacks);
		case "local":
			return loginLocal(fetchImpl);
		default:
			return loginBrowser(fetchImpl, callbacks, deps.loginWaitMs ?? LOGIN_WAIT_MS);
	}
}

/** OAuth `refreshToken`: swap the stored JWT for a fresh access token. */
export async function refreshToken(
	credentials: OAuthCredentials,
	_signal: AbortSignal,
	deps: AuthDeps = {},
): Promise<OAuthCredentials> {
	const fetchImpl = deps.fetchImpl ?? fetch;
	const jwt = String(credentials.refresh ?? "");
	if (jwt.split(".").length !== 3) throw expiredError("DevEco 登录凭据缺失，请重新登录");
	const { access } = await checkJwt(fetchImpl, jwt, true);
	return { ...credentials, type: "oauth", refresh: jwt, access, expires: Date.now() + ACCESS_MS };
}
