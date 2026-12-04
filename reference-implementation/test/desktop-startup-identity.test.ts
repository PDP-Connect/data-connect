// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { closeDb } from "../server/db.ts";
import { writeDesktopStartupIdentity } from "../server/desktop-startup-identity.ts";
import { startServer } from "../server/index.ts";
import { closePostgresStorage } from "../server/postgres-storage.ts";
import { closeTestServer } from "./helpers/close-test-server.ts";
import {
	desktopOwnerSignInName,
	desktopSessionCookie,
	disableDesktopInstallAdmin,
	requestDesktopOwner,
	seedSecondDesktopAdmin,
	signInSecondDesktopAdmin,
} from "./helpers/people/desktop-startup.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const password = "synthetic desktop owner password";

async function checkManagedRestart(
	t: TestContext,
	databaseUrl?: string,
): Promise<void> {
	const dataDir = await mkdtemp(join(tmpdir(), "pdpp-desktop-startup-"));
	t.after(() => rm(dataDir, { force: true, recursive: true }));
	const launchDir = join(dataDir, "launch");
	await mkdir(launchDir, { mode: 0o700 });
	const outputPath = join(launchDir, "identity.json");
	const dbPath = join(dataDir, "pdpp.sqlite");
	const originalEnvironment = {
		PDPP_DATA_DIR: process.env.PDPP_DATA_DIR,
		PDPP_DATABASE_ENCRYPTION_KEY: process.env.PDPP_DATABASE_ENCRYPTION_KEY,
		PDPP_DESKTOP_STARTUP_IDENTITY_PATH:
			process.env.PDPP_DESKTOP_STARTUP_IDENTITY_PATH,
	};
	t.after(() => {
		for (const [key, value] of Object.entries(originalEnvironment)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});
	process.env.PDPP_DATA_DIR = dataDir;
	process.env.PDPP_DATABASE_ENCRYPTION_KEY =
		"synthetic desktop startup database key";
	process.env.PDPP_DESKTOP_STARTUP_IDENTITY_PATH = outputPath;

	async function start() {
		const server = await startServer({
			asPort: 0,
			autoEnrollEligibleSchedules: false,
			bindHost: "127.0.0.1",
			dbPath,
			...(databaseUrl
				? { databaseUrl, storageBackend: "postgres" }
				: { storageBackend: "sqlite" }),
			ownerAuthPassword: password,
			ownerPasswordManagedByDesktop: true,
			quiet: true,
			rsPort: 0,
			startClientEventDeliveryWorker: false,
		});
		return {
			origin: `http://127.0.0.1:${server.asPort}`,
			close: async () => {
				await closeTestServer(server);
				if (databaseUrl) await closePostgresStorage();
				closeDb();
			},
		};
	}

	const cold = await start();
	try {
		assert.deepEqual(JSON.parse(await readFile(outputPath, "utf8")), {
			installOwnerSignInName: null,
			installOwnerSignInUnavailable: false,
		});
		if (process.platform !== "win32")
			assert.equal((await stat(outputPath)).mode & 0o777, 0o600);
		if (!databaseUrl) {
			assert.ok((await stat(dbPath)).size > 0);
			assert.notEqual(
				(await readFile(dbPath)).subarray(0, 16).toString(),
				"SQLite format 3\0",
				"desktop baseline must use an encrypted SQLite file",
			);
		}

		await seedSecondDesktopAdmin(cold.origin, password);
	} finally {
		await cold.close();
	}

	// Reuse the launch path to exercise replacement after a supervised restart.
	const restarted = await start();
	try {
		const identity = JSON.parse(await readFile(outputPath, "utf8"));
		assert.deepEqual(identity, {
			installOwnerSignInName: desktopOwnerSignInName,
			installOwnerSignInUnavailable: false,
		});
		if (process.platform !== "win32")
			assert.equal((await stat(outputPath)).mode & 0o777, 0o600);

		const missingName = await requestDesktopOwner(
			restarted.origin,
			"/owner/login",
			{
				password,
			},
		);
		assert.equal(missingName.status, 401);
		assert.equal(desktopSessionCookie(missingName), undefined);

		const named = await requestDesktopOwner(restarted.origin, "/owner/login", {
			password,
			signInName: identity.installOwnerSignInName,
		});
		assert.equal(named.status, 302);
		const session = desktopSessionCookie(named);
		assert.ok(session);
		const account = await requestDesktopOwner(
			restarted.origin,
			"/owner/password",
			undefined,
			session,
		);
		assert.equal(account.status, 200);
		const accountBody = (await account.json()) as { source: string };
		assert.equal(accountBody.source, "desktop");
		await disableDesktopInstallAdmin(restarted.origin, "pause");
	} finally {
		await restarted.close();
	}

	async function checkInactiveRestart(
		expectedState: "paused" | "being removed",
	) {
		const inactive = await start();
		try {
			const identity = JSON.parse(await readFile(outputPath, "utf8"));
			assert.deepEqual(identity, {
				installOwnerSignInName: desktopOwnerSignInName,
				installOwnerSignInUnavailable: true,
			});

			const denied = await requestDesktopOwner(
				inactive.origin,
				"/owner/login",
				{
					password,
					signInName: identity.installOwnerSignInName,
				},
			);
			assert.equal(denied.status, 401);
			assert.equal(desktopSessionCookie(denied), undefined);

			const remainingAdmin = await signInSecondDesktopAdmin(inactive.origin);
			const roster = await requestDesktopOwner(
				inactive.origin,
				"/owner/people",
				undefined,
				remainingAdmin,
			);
			assert.equal(roster.status, 200);
			const { people } = (await roster.json()) as {
				people: { signInName: string | null; state: string }[];
			};
			assert.equal(
				people.find((person) => person.signInName === desktopOwnerSignInName)
					?.state,
				expectedState,
			);
			if (expectedState === "paused")
				await disableDesktopInstallAdmin(inactive.origin, "remove");
		} finally {
			await inactive.close();
		}
	}

	await checkInactiveRestart("paused");
	await checkInactiveRestart("being removed");
}

test("managed startup hands off the adopted owner's identity on encrypted SQLite", (t) =>
	checkManagedRestart(t));

test("managed startup hands off the adopted owner's identity on PostgreSQL", {
	skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset",
}, async (t) => {
	assert.ok(configuredPostgresTestUrl);
	await withTemporaryPostgresDatabase(
		{
			connectionString: configuredPostgresTestUrl,
			databaseName: "desktop-startup-identity",
		},
		(url) => checkManagedRestart(t, url),
	);
});

test("a failed handoff removes its unpublished temporary file", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "pdpp-desktop-startup-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const output = join(directory, "identity.json");
	await mkdir(output);
	assert.throws(() =>
		writeDesktopStartupIdentity(output, {
			signInName: desktopOwnerSignInName,
			pausedAt: null,
			removedAt: null,
		}),
	);
	assert.deepEqual(await readdir(directory), ["identity.json"]);
});
