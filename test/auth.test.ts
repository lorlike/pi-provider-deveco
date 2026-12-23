import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { extractJwtInput, readLocalDevEcoJwt } from "../src/auth.ts";

const JWT = "header.payload.signature";

test("readLocalDevEcoJwt reads an opencode-deveco plaintext store", async () => {
	const home = await mkdtemp(join(tmpdir(), "deveco-home-"));
	const dir = join(home, ".config", "opencode", "opencode-deveco");
	await mkdir(dir, { recursive: true });
	await writeFile(join(dir, "token.json"), JSON.stringify({ jwtToken: JWT }));
	const found = await readLocalDevEcoJwt({ home, env: {} });
	assert.equal(found?.jwt, JWT);
	assert.match(found?.source ?? "", /opencode-deveco/u);
});

test("readLocalDevEcoJwt reads a ts-login JWT.json", async () => {
	const home = await mkdtemp(join(tmpdir(), "deveco-home-"));
	const dir = join(home, ".config", "ts-login");
	await mkdir(dir, { recursive: true });
	await writeFile(join(dir, "JWT.json"), JSON.stringify({ jwt: JWT }));
	const found = await readLocalDevEcoJwt({ home, env: {} });
	assert.equal(found?.jwt, JWT);
});

test("readLocalDevEcoJwt returns null without credentials", async () => {
	const home = await mkdtemp(join(tmpdir(), "deveco-home-"));
	assert.equal(await readLocalDevEcoJwt({ home, env: {} }), null);
});

test("extractJwtInput keeps a three-part raw token", () => {
	assert.equal(extractJwtInput(JWT), JWT);
});
