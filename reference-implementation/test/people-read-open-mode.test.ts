// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Owner auth off, over HTTP. `GET /_ref/connections` is the first route on the
 * read authority. With owner auth off nobody signs in, so the install's only
 * active person reads; with two people nobody can be chosen and the read is
 * refused; and where the deployment posture forbids an open owner surface the
 * route is refused before the read authority is asked. SQLite, and PostgreSQL
 * when the runner supplies a dedicated server.
 */

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { registerConnector } from "../server/auth.ts";
import { closeDb } from "../server/db.ts";
import { startServer } from "../server/index.ts";
import { createOwnerPasswordVerifier } from "../server/owner-password-verifier.ts";
import {
	closePostgresStorage,
	initPostgresStorage,
} from "../server/postgres-storage.ts";
import { createRequestConnectorInstanceStore } from "../server/request-store-factories.ts";
import { createPeopleStore } from "../server/stores/people-store.ts";
import {
	closeTestServer,
	type TestServer,
} from "./helpers/close-test-server.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { gmailManifest } from "./helpers/people/world.ts";

const postgresUrl = dedicatedPostgresTestUrl(
	process.env.PDPP_TEST_POSTGRES_URL,
);
const FIRST = "owner_local";
const SECOND = "owner_second";
let dataDir: string;

before(async () => {
	dataDir = await mkdtemp(join(tmpdir(), "pdpp-people-open-"));
	process.env.PDPP_DATA_DIR = dataDir;
	if (postgresUrl)
		await initPostgresStorage({
			backend: "postgres",
			databaseUrl: postgresUrl,
		});
});

after(async () => {
	if (postgresUrl) await closePostgresStorage();
	else closeDb();
	delete process.env.PDPP_DATA_DIR;
	await rm(dataDir, { force: true, recursive: true });
});

async function open(): Promise<TestServer> {
	return startServer({
		asPort: 0,
		autoEnrollEligibleSchedules: false,
		...(postgresUrl ? { databaseUrl: postgresUrl } : {}),
		dbPath: ":memory:",
		ownerAuthPassword: "",
		quiet: true,
		rsPort: 0,
		startClientEventDeliveryWorker: false,
		storageBackend: postgresUrl ? "postgres" : "sqlite",
	});
}

async function connectionFor(subject: string, id: string): Promise<void> {
	await registerConnector(gmailManifest());
	const now = new Date().toISOString();
	await createRequestConnectorInstanceStore().upsert({
		connectorId: "gmail",
		connectorInstanceId: id,
		createdAt: now,
		displayName: id,
		ownerSubjectId: subject,
		sourceBinding: { kind: "test_account", label: `${id}@example.invalid` },
		sourceBindingKey: `${id}@example.invalid`,
		sourceKind: "account",
		status: "active",
		updatedAt: now,
	});
}

async function list(server: TestServer) {
	const response = await fetch(
		`http://localhost:${server.asPort}/_ref/connections`,
		{
			headers: { Accept: "application/json" },
			redirect: "manual",
		},
	);
	return { status: response.status, text: await response.text() };
}

test("owner auth off: one active person reads their own connections; a second person makes it refuse", async () => {
	const server = await open();
	try {
		await connectionFor(FIRST, "cin_open_first");
		const alone = await list(server);
		assert.equal(alone.status, 200);
		assert.ok(
			alone.text.includes("cin_open_first"),
			"the only person reads their own",
		);

		await createPeopleStore().createPerson({
			isAdmin: false,
			name: "Second",
			signInName: "second",
			subjectId: SECOND,
			verifier: await createOwnerPasswordVerifier(
				"people-open-second-password",
			),
		});
		await connectionFor(SECOND, "cin_open_second");
		const both = await list(server);
		assert.equal(
			both.status,
			401,
			"two people and no sign-in: nobody can be chosen",
		);
		assert.ok(!both.text.includes("cin_open_first"));
		assert.ok(!both.text.includes("cin_open_second"));
	} finally {
		await closeTestServer(server);
	}
});

test("a posture that forbids an open owner surface refuses before the read authority is asked", async () => {
	const before = process.env.PDPP_OWNER_AUTH_REQUIRED;
	process.env.PDPP_OWNER_AUTH_REQUIRED = "1";
	try {
		const server = await open();
		try {
			await connectionFor(FIRST, "cin_open_first");
			const refused = await list(server);
			assert.ok(
				refused.status === 401 || refused.status === 302,
				`the open posture is not allowed here, got ${refused.status}`,
			);
			assert.ok(!refused.text.includes("cin_open_first"));
		} finally {
			await closeTestServer(server);
		}
	} finally {
		if (before === undefined) delete process.env.PDPP_OWNER_AUTH_REQUIRED;
		else process.env.PDPP_OWNER_AUTH_REQUIRED = before;
	}
});
