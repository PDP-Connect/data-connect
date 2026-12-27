// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Moving a SQLite database to PostgreSQL keeps what tells a connection's records from before an update renamed them
 * apart, also from a database that never had those columns.
 */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { Client } from "pg";
import { registerConnector } from "../server/auth.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { createSqliteConnectorInstanceStore } from "../server/stores/connector-instance-store.ts";
import { fixtureIds, manifestFor } from "./fixtures/crash/teardown-fixture.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const CLI = join(import.meta.dirname, "../scripts/migrate-storage/cli.ts");
const RENAMED_AT = "2026-05-01T00:00:00.000Z";

async function moved(source: "current" | "older"): Promise<unknown> {
	const dir = mkdtempSync(join(tmpdir(), "pdpp-move-renamed-"));
	const path = join(dir, "pdpp.sqlite");
	try {
		const ids = fixtureIds("move");
		initDb(path);
		await registerConnector(
			manifestFor(ids.connector) as Parameters<typeof registerConnector>[0],
		);
		await createSqliteConnectorInstanceStore().upsert({
			connectorId: ids.connector,
			connectorInstanceId: ids.instanceA,
			createdAt: RENAMED_AT,
			displayName: "Moved",
			ownerSubjectId: "owner_local",
			sourceBinding: { fixture: ids.instanceA },
			sourceBindingKey: ids.instanceA,
			sourceKind: "manual",
			status: "active",
			updatedAt: RENAMED_AT,
		});
		if (source === "current") {
			getDb()
				.prepare(
					"UPDATE connector_instances SET record_identity_generation = 2, records_renamed_at = ?",
				)
				.run(RENAMED_AT);
		} else {
			getDb().exec(
				"ALTER TABLE connector_instances DROP COLUMN record_identity_generation; ALTER TABLE connector_instances DROP COLUMN records_renamed_at",
			);
		}
		// The command refuses a database that holds rows it would leave behind, as every server in use does.
		// This is about the columns it copies, so the fixture keeps none of those rows.
		getDb().exec(
			"DELETE FROM connector_accepted_declarations; DELETE FROM connector_definition_origins; DELETE FROM storage_migration_ledger",
		);
		closeDb();

		let row: unknown;
		await withTemporaryPostgresDatabase(
			{
				connectionString: configuredPostgresTestUrl ?? "",
				databaseName: `pdpp_test_move_renamed_${process.pid}_${source}`,
				templateName: null,
			},
			async (databaseUrl) => {
				await promisify(execFile)(
					process.execPath,
					[
						"--import",
						"tsx",
						CLI,
						"execute",
						"--from",
						path,
						"--to",
						databaseUrl,
						"--quiet",
					],
					{ timeout: 120_000 },
				);
				const client = new Client({ connectionString: databaseUrl });
				await client.connect();
				try {
					row = (
						await client.query(
							"SELECT record_identity_generation::int AS generation, records_renamed_at AS at FROM connector_instances",
						)
					).rows;
				} finally {
					await client.end();
				}
			},
		);
		return row;
	} finally {
		closeDb();
		rmSync(dir, { force: true, recursive: true });
	}
}

const skip = configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset";

test("a move to PostgreSQL keeps the numbering and its date", {
	skip,
	timeout: 180_000,
}, async () => {
	assert.deepEqual(await moved("current"), [{ at: RENAMED_AT, generation: 2 }]);
});

test("a database from before these columns still moves", {
	skip,
	timeout: 180_000,
}, async () => {
	assert.deepEqual(await moved("older"), [{ at: null, generation: 0 }]);
});
