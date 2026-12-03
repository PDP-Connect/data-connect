// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Run one store-level test on SQLite and, when the runner supplies a dedicated
 * PostgreSQL listener, on PostgreSQL too. Each run gets an empty database.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { closeDb, initDb } from "../../../server/db.ts";
import {
	closePostgresStorage,
	initPostgresStorage,
} from "../../../server/postgres-storage.ts";
import { dedicatedPostgresTestUrl } from "../dedicated-postgres-test-url.ts";
import { withTemporaryPostgresDatabase } from "../postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "../postgres-test-urls.ts";

const POSTGRES_URL = dedicatedPostgresTestUrl(
	configuredPostgresTestUrl,
);

export function eachBackend(name: string, body: () => Promise<void>): void {
	test(`${name} (SQLite)`, async () => {
		const dir = await mkdtemp(join(tmpdir(), "pdpp-people-sqlite-"));
		initDb(join(dir, "pdpp.sqlite"));
		try {
			await body();
		} finally {
			closeDb();
			await rm(dir, { force: true, recursive: true });
		}
	});
	test(`${name} (PostgreSQL)`, { skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset" }, async () => {
		assert.ok(POSTGRES_URL);
		const databaseName = `pdpp_test_people_${crypto.randomBytes(4).toString("hex")}_1`;
		await withTemporaryPostgresDatabase(
			{ connectionString: POSTGRES_URL, databaseName },
			async (databaseUrl) => {
				await initDb(":memory:");
				try {
					await initPostgresStorage({ backend: "postgres", databaseUrl });
					await body();
				} finally {
					await closePostgresStorage();
					closeDb();
				}
			},
		);
	});
}
