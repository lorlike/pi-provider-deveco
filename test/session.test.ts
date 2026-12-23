import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeJwt, normalizeAffinityId, taskOf, upstreamSessionId } from "../src/session.ts";
import { extractJwtInput } from "../src/auth.ts";

test("normalizeAffinityId shortens UUIDs and long ids to 30 chars", () => {
	assert.equal(normalizeAffinityId("123e4567-e89b-12d3-a456-426614174000"), "123e4567e89b12d3a4564266141740");
	assert.equal(normalizeAffinityId("short"), "short");
	assert.equal(normalizeAffinityId("x".repeat(80)).length, 30);
});

test("upstreamSessionId is stable and prefixed", () => {
	const a = upstreamSessionId("session-abc");
	const b = upstreamSessionId("session-abc");
	assert.equal(a, b);
	assert.match(a, /^ses_[0-9a-f]{26}$/u);
	assert.equal(upstreamSessionId("ses_0123456789012345678901234"), "ses_0123456789012345678901234");
});

test("taskOf is deterministic per last user message", () => {
	const body = { messages: [{ role: "user", content: "hi" }] };
	assert.equal(taskOf("ses_x", body), taskOf("ses_x", body));
	assert.notEqual(taskOf("ses_x", body), taskOf("ses_x", { messages: [{ role: "user", content: "other" }] }));
	assert.equal(taskOf("ses_x", body).length, 30);
});

test("decodeJwt reads payload without verification", () => {
	const payload = Buffer.from(JSON.stringify({ userName: "alice", userId: 7 })).toString("base64url");
	assert.deepEqual(decodeJwt(`x.${payload}.y`), { userName: "alice", userId: 7 });
	assert.deepEqual(decodeJwt("nope"), {});
});

test("extractJwtInput accepts raw tokens and JSON wrappers", () => {
	assert.equal(extractJwtInput(" a.b.c "), "a.b.c");
	assert.equal(extractJwtInput('{"jwtToken":"x.y.z"}'), "x.y.z");
	assert.equal(extractJwtInput('{"refresh":"r.s.t"}'), "r.s.t");
});
