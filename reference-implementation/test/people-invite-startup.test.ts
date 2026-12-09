// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * An invitation link's strength comes from the server's own key, which lives in the instance identity
 * file. Risk: a server boots without that identity, so an admin who asks for a link gets an error
 * (or a link that cannot be repeated) only when they ask. Oracle: the identity exists as soon as the
 * server has booted; creating, repeating and redeeming an invitation works on a freshly booted server
 * on whichever backend the run uses (SQLite, or PostgreSQL when the runner names one); and a server
 * that cannot keep its identity does not boot at all.
 */

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { closeDb } from "../server/db.ts";
import { startServer } from "../server/index.ts";
import { INSTANCE_IDENTITY_FILE } from "../server/instance-identity.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";
import { closeTestServer, type TestServer } from "./helpers/close-test-server.ts";
import { startPeopleWorld } from "./helpers/people/world.ts";

const backend = dedicatedPostgresTestUrl(configuredPostgresTestUrl) ? "PostgreSQL" : "SQLite";
const tokenOf = (link: string) => new URLSearchParams(new URL(link).hash.slice(1)).get("token") ?? "";

test(`${backend}: a freshly booted server has its identity, and creates, repeats and redeems an invitation`, async () => {
	const world = await startPeopleWorld({ soloOwner: true });
	try {
		const dataDir = process.env.PDPP_DATA_DIR ?? "";
		assert.ok(dataDir, "the world gives the server a data directory");
		const file = await stat(join(dataDir, INSTANCE_IDENTITY_FILE));
		assert.equal(file.isFile(), true, "the identity exists before anyone has asked for a link");
		assert.equal(file.mode & 0o077, 0, "only the server can read it");

		const admin = world.people.A.sessionCookie;
		const post = (path: string, body: object, cookie?: string) =>
			fetch(new URL(path, world.asUrl), {
				body: JSON.stringify(body),
				headers: { Accept: "application/json", "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) },
				method: "POST",
			});
		assert.equal((await post("/owner/people/first-invite", { name: "Ada", signInName: "ada" }, admin)).status, 200);

		const key = "startup-0123456789abcdef0123456789abcdef";
		const first = await post("/owner/people/invites", { idempotencyKey: key, name: "Alex" }, admin);
		assert.equal(first.status, 201, "never 501: an admin is not told the server cannot do this");
		const made = await first.json() as { id: string; link: string };
		const retry = await post("/owner/people/invites", { idempotencyKey: key, name: "Alex" }, admin);
		assert.equal(retry.status, 201);
		const again = await retry.json() as { id: string; link: string };
		assert.equal(again.id, made.id);
		assert.equal(again.link, made.link, "a retry gets the same link");

		const accepted = await post("/owner/invite/accept", {
			password: "a password that only Alex knows",
			signInName: "alex",
			token: tokenOf(made.link),
		});
		assert.equal(accepted.status, 201, "the link works");
	} finally {
		await world.close();
	}
});

test("a server whose identity file is unusable does not boot, instead of failing when an admin asks for a link", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-bad-identity-"));
	await writeFile(join(dir, INSTANCE_IDENTITY_FILE), "not json");
	const before = process.env.PDPP_DATA_DIR;
	process.env.PDPP_DATA_DIR = dir;
	let booted: TestServer | undefined;
	let failure: unknown;
	try {
		booted = await startServer({
			asPort: 0,
			dbPath: ":memory:",
			ownerAuthPassword: "owner password for the boot test",
			quiet: true,
			rsPort: 0,
			startClientEventDeliveryWorker: false,
			storageBackend: "sqlite",
		});
	} catch (error) {
		failure = error;
	}
	try {
		assert.match(String((failure as Error | undefined)?.message), /instance identity file .* cannot be parsed/iu);
		assert.equal(await readFile(join(dir, INSTANCE_IDENTITY_FILE), "utf8"), "not json", "the file is left alone");
	} finally {
		if (before === undefined) delete process.env.PDPP_DATA_DIR;
		else process.env.PDPP_DATA_DIR = before;
		if (booted) await closeTestServer(booted);
		closeDb();
		await rm(dir, { force: true, recursive: true });
	}
});
