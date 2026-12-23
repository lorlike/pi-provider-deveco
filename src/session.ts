/**
 * DevEco gateway identity helpers.
 *
 * DevEco's CodeGenie gateway keys its server-side queue on a handful of
 * headers (`Chat-Id`, `Session-Id`, `x-deveco-task`, `x-deveco-project`) and
 * rejects values that are too long. These helpers derive stable, constrained
 * values from pi's own identifiers.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** 32 hex chars, no dashes. */
export const hex = (): string => randomUUID().replace(/-/g, "");

/** Normalize any affinity id into DevEco's 30-character safe form. */
export function normalizeAffinityId(value: unknown): string {
	const trimmed = String(value ?? "").trim();
	if (!trimmed) return "";
	if (UUID_RE.test(trimmed)) return trimmed.replace(/-/g, "").toLowerCase().slice(0, 30);
	if (trimmed.length <= 30) return trimmed;
	return createHash("sha256").update(trimmed).digest("hex").slice(0, 30);
}

/** Session-Id as DevEco expects it: `ses_` + 26 chars, 30 total. */
export function upstreamSessionId(value: unknown): string {
	const raw = String(value ?? "");
	if (/^ses_[A-Za-z0-9]{1,26}$/u.test(raw)) return raw;
	const digest = createHash("sha256").update(raw || "deveco").digest("hex").slice(0, 26);
	return `ses_${digest}`;
}

/** A fresh `msg_` task id (28 chars). */
export function newTaskId(): string {
	return `msg_${randomBytes(13).toString("hex")}`;
}

/**
 * Deterministic per-user-message task id so a multi-step tool loop reuses the
 * same upstream task, matching the native DevEco Code client.
 */
export function taskOf(sessionId: string, body: unknown): string {
	const messages = (body as { messages?: unknown } | undefined)?.messages;
	if (!Array.isArray(messages)) return newTaskId();
	const users = messages.filter(
		(m): m is { role: string; content: unknown } =>
			!!m && typeof m === "object" && (m as { role?: unknown }).role === "user",
	);
	if (!users.length) return newTaskId();
	const last = users[users.length - 1];
	const digest = createHash("sha256")
		.update(`${sessionId}\n${users.length}\n${JSON.stringify(last?.content ?? "")}`)
		.digest("hex")
		.slice(0, 26);
	return `msg_${digest}`;
}

/** Stable project id sent as `x-deveco-project`. */
export function projectIdOf(seed: string): string {
	return createHash("sha1").update(String(seed || "pi-deveco")).digest("hex");
}

/** Stable conversation key derived from the first user message. */
export function conversationKey(body: unknown): string {
	const messages = (body as { messages?: unknown } | undefined)?.messages;
	const list = Array.isArray(messages) ? messages : [];
	const firstUser =
		list.find((m) => m && typeof m === "object" && (m as { role?: unknown }).role === "user") ??
		list[0] ??
		"";
	return createHash("sha256").update(JSON.stringify(firstUser)).digest("hex").slice(0, 32);
}

/** Decode a JWT payload without verifying it. */
export function decodeJwt(token: unknown): Record<string, unknown> {
	const part = String(token ?? "").split(".")[1];
	if (!part) return {};
	try {
		const base64 = part.replace(/-/g, "+").replace(/_/g, "/");
		const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), "=");
		const parsed = JSON.parse(Buffer.from(padded, "base64").toString("utf8"));
		return parsed && typeof parsed === "object" ? parsed : {};
	} catch {
		return {};
	}
}
