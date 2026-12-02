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
import { createPeopleStore, sqlAll } from "../server/stores/people-store.ts";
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

async function enrollCode(server: TestServer) {
	const response = await fetch(`http://localhost:${server.asPort}/_ref/device-exporters/enrollment-codes`, {
		method: "POST",
		headers: { Accept: "application/json", "Content-Type": "application/json" },
		body: JSON.stringify({ connector_id: "codex", local_binding_name: "test" }),
		redirect: "manual",
	});
	return { status: response.status, text: await response.text() };
}

test("owner auth off: one person reads; two people make connection routes refuse", async () => {
	const server = await open();
	try {
		await connectionFor(FIRST, "cin_open_first");
		const alone = await list(server);
		assert.equal(alone.status, 200);
		assert.ok(
			alone.text.includes("cin_open_first"),
			"the only person reads their own",
		);
		assert.equal((await enrollCode(server)).status, 201);
		const mintLive = () => fetch(`http://localhost:${server.asPort}/_ref/owner-live/sessions`, { method: "POST" });
		assert.equal((await mintLive()).status, 201, "one person can mint a live session");
		await sqlAll("UPDATE people SET removed_at = ? WHERE subject_id = ? RETURNING subject_id", [1, FIRST]);
		try {
			assert.equal((await mintLive()).status, 401, "no active person cannot mint a live session");
		} finally {
			await sqlAll("UPDATE people SET removed_at = NULL WHERE subject_id = ? RETURNING subject_id", [FIRST]);
		}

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
		assert.equal((await mintLive()).status, 401, "two people cannot mint a live session without sign-in");
		const both = await list(server);
		const enrollment = await enrollCode(server);
		assert.equal(enrollment.status, 401);
		assert.match(enrollment.text, /authentication_error/);
		assert.equal(
			both.status,
			401,
			"two people and no sign-in: nobody can be chosen",
		);
		assert.ok(!both.text.includes("cin_open_first"));
		assert.ok(!both.text.includes("cin_open_second"));
		const base = `http://localhost:${server.asPort}`;
		const routes: [string, string][] = [
			["GET", "/_ref/connector-instances"],
			["GET", "/_ref/connector-instances/cin_open_first"],
			["GET", "/_ref/connectors?limit=50"],
			["GET", "/_ref/connectors/gmail"],
			["GET", "/_ref/connectors/gmail/schedule"],
			["GET", "/_ref/connections/cin_open_first"],
			["PATCH", "/_ref/connections/cin_open_first"],
			["POST", "/_ref/connectors/gmail/run"],
			["POST", "/_ref/connections/cin_open_first/run"],
			["PUT", "/_ref/connections/cin_open_first/schedule"],
			["POST", "/_ref/connections/cin_open_first/schedule/pause"],
			["POST", "/_ref/connections/cin_open_first/revoke"],
			["POST", "/_ref/connections/cin_open_first/reset-state"],
			["DELETE", "/_ref/connections/cin_open_first"],
			["POST", "/_ref/connections/cin_open_first/reactivate"],
		];
		for (const [method, path] of routes) {
			const response = await fetch(`${base}${path}`, {
				...(method === "GET" || method === "DELETE" ? {} : { body: "{}" }),
				headers: { Accept: "application/json", "Content-Type": "application/json" },
				method,
				redirect: "manual",
			});
			const text = await response.text();
			assert.equal(response.status, 401, `${method} ${path}`);
			assert.ok(
				!text.includes("cin_open_first") || path.includes("cin_open_first"),
				`${method} ${path} names a connection`,
			);
			assert.ok(!text.includes("cin_open_second"), `${method} ${path}`);
		}
		const kept = await createRequestConnectorInstanceStore().get("cin_open_first");
		assert.equal(kept?.status, "active", "the first person's connection is untouched");
	} finally {
		await closeTestServer(server);
	}
});

test("owner sign-in on: enrollment without a session is refused", async () => {
	const server = await startServer({
		asPort: 0, rsPort: 0, dbPath: ":memory:", quiet: true,
		ownerAuthPassword: "people-open-test-password",
		autoEnrollEligibleSchedules: false, startClientEventDeliveryWorker: false,
		...(postgresUrl ? { databaseUrl: postgresUrl } : {}),
		storageBackend: postgresUrl ? "postgres" : "sqlite",
	});
	try {
		assert.equal((await enrollCode(server)).status, 401);
	} finally {
		await closeTestServer(server);
	}
});

test("owner auth off: the only person can use the admin-only install routes; two people cannot", async () => {
	// PostgreSQL keeps one database for the whole file: retire a second person left active
	// by an earlier test, or sign-in would be on from the start.
	if (postgresUrl) await sqlAll("UPDATE people SET removed_at = ? WHERE subject_id = ? AND removed_at IS NULL RETURNING subject_id", [1, SECOND]);
	const server = await open();
	try {
		const base = `http://localhost:${server.rsPort}/v1/owner/connector-install`;
		const listing = () => fetch(`${base}/local-sources`, { headers: { Accept: "application/json" }, redirect: "manual" });
		const uninstall = () => fetch(`${base}/uninstall`, { body: JSON.stringify({ connector_key: "not-installed" }), headers: { Accept: "application/json", "Content-Type": "application/json" }, method: "POST", redirect: "manual" });
		assert.equal((await listing()).status, 200, "the only person reads the admin-only listing without signing in");
		const alone = await uninstall();
		assert.notEqual(alone.status, 401, "the only person is let through to an admin-only write without signing in");
		assert.notEqual(alone.status, 403, "the only person is let through to an admin-only write without signing in");
		if (!(await createPeopleStore().findBySubject(SECOND))) {
			await createPeopleStore().createPerson({ isAdmin: false, name: "Second", signInName: "second", subjectId: SECOND, verifier: await createOwnerPasswordVerifier("people-open-second-password") });
		} else {
			await sqlAll("UPDATE people SET removed_at = NULL WHERE subject_id = ? RETURNING subject_id", [SECOND]);
		}
		assert.equal((await listing()).status, 401, "two people and no sign-in: nobody can be chosen for the listing");
		assert.equal((await uninstall()).status, 401, "two people and no sign-in: nobody can be chosen for the write");
	} finally {
		await closeTestServer(server);
		await sqlAll("UPDATE people SET removed_at = ? WHERE subject_id = ? AND removed_at IS NULL RETURNING subject_id", [1, SECOND]);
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
