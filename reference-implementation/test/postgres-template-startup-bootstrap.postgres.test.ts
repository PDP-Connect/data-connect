// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import pg from "pg";
import pino from "pino";
import { deriveDedicatedPostgresDbNameForFile } from "../scripts/dedicated-postgres-db-name.ts";
import { closeDb } from "../server/db.ts";
import { startServer } from "../server/index.ts";
import {
	POSTGRES_TEST_TEMPLATE_SCHEMA_GENERATION_EVENT_TRIGGER,
	POSTGRES_TEST_TEMPLATE_SCHEMA_GENERATION_FUNCTION,
	POSTGRES_TEST_TEMPLATE_SCHEMA_GENERATION_TABLE,
} from "../server/postgres-bootstrap-fingerprint.ts";
import { closePostgresStorage } from "../server/postgres-storage.ts";
import { closeTestServer } from "./helpers/close-test-server.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const postgresUrl = configuredPostgresTestUrl ?? "";
const expectedSchemaVersion =
	process.env.PDPP_TEST_POSTGRES_PREBOOTSTRAPPED_SCHEMA_VERSION;
const templateIdentity = process.env.PDPP_TEST_POSTGRES_TEMPLATE_IDENTITY;
const prebootstrappedDatabaseName =
	process.env.PDPP_TEST_POSTGRES_PREBOOTSTRAPPED_DB_NAME;
const actualDatabaseName = postgresUrl
	? decodeURIComponent(new URL(postgresUrl).pathname.slice(1))
	: "";
const SKIP_REASON =
	postgresUrl &&
	expectedSchemaVersion &&
	templateIdentity &&
	actualDatabaseName &&
	prebootstrappedDatabaseName === actualDatabaseName
		? false
		: "requires a verified PostgreSQL template clone from the reference test runner";

const TEST_PASSWORD = "template-startup-probe-password";

type StartedServer = Awaited<ReturnType<typeof startServer>>;

async function stop(server: StartedServer): Promise<void> {
	await closeTestServer(server);
	await closePostgresStorage();
	closeDb();
}

async function startWithMarkers({
	databaseUrl = postgresUrl,
	databaseName,
	identity = process.env.PDPP_TEST_POSTGRES_TEMPLATE_IDENTITY,
	schemaVersion = expectedSchemaVersion,
}: {
	databaseUrl?: string;
	databaseName?: string;
	identity?: string;
	schemaVersion?: string;
} = {}): Promise<{ messages: string[]; server: StartedServer }> {
	const prebootstrappedDatabaseName =
		databaseName ??
		(databaseUrl
			? decodeURIComponent(new URL(databaseUrl).pathname.slice(1))
			: undefined);
	const previous = {
		PDPP_TEST_POSTGRES_URL: postgresUrl || undefined,
		PDPP_TEST_POSTGRES_PREBOOTSTRAPPED_DB_NAME:
			process.env.PDPP_TEST_POSTGRES_PREBOOTSTRAPPED_DB_NAME,
		PDPP_TEST_POSTGRES_PREBOOTSTRAPPED_SCHEMA_VERSION:
			process.env.PDPP_TEST_POSTGRES_PREBOOTSTRAPPED_SCHEMA_VERSION,
		PDPP_TEST_POSTGRES_TEMPLATE_IDENTITY:
			process.env.PDPP_TEST_POSTGRES_TEMPLATE_IDENTITY,
	};
	process.env.PDPP_TEST_POSTGRES_URL = databaseUrl;
	if (prebootstrappedDatabaseName === undefined)
		delete process.env.PDPP_TEST_POSTGRES_PREBOOTSTRAPPED_DB_NAME;
	else
		process.env.PDPP_TEST_POSTGRES_PREBOOTSTRAPPED_DB_NAME =
			prebootstrappedDatabaseName;
	if (schemaVersion === undefined)
		delete process.env.PDPP_TEST_POSTGRES_PREBOOTSTRAPPED_SCHEMA_VERSION;
	else
		process.env.PDPP_TEST_POSTGRES_PREBOOTSTRAPPED_SCHEMA_VERSION =
			schemaVersion;
	if (identity === undefined)
		delete process.env.PDPP_TEST_POSTGRES_TEMPLATE_IDENTITY;
	else process.env.PDPP_TEST_POSTGRES_TEMPLATE_IDENTITY = identity;

	const records: Record<string, unknown>[] = [];
	const logger = pino(
		{ level: "info" },
		{
			write: (line) =>
				records.push(JSON.parse(line) as Record<string, unknown>),
		},
	);
	try {
		const server = await startServer({
			asPort: 0,
			databaseUrl,
			dbPath: ":memory:",
			logger,
			ownerAuthPassword: TEST_PASSWORD,
			rsPort: 0,
			storageBackend: "postgres",
			startClientEventDeliveryWorker: false,
		});
		return {
			messages: records.map((record) => String(record.msg ?? "")),
			server,
		};
	} finally {
		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

async function withFreshTemplateClone(
	callback: (databaseUrl: string) => Promise<void>,
): Promise<void> {
	const templateName = process.env.PDPP_TEST_POSTGRES_TEMPLATE;
	const identity = process.env.PDPP_TEST_POSTGRES_TEMPLATE_IDENTITY;
	assert.ok(
		templateName,
		"the reference test runner supplies the verified template name",
	);
	assert.ok(
		identity,
		"the reference test runner supplies the verified template identity",
	);

	const runnerId = randomBytes(4).toString("hex");
	const databaseName = deriveDedicatedPostgresDbNameForFile(
		"test/postgres-template-startup-bootstrap.postgres.test.ts",
		runnerId,
		0,
	);
	await withTemporaryPostgresDatabase(
		{
			connectionString: postgresUrl,
			databaseName,
			templateName,
			templateIdentity: identity,
		},
		callback,
	);
}

function hasSkippedBootstrap(messages: string[]): boolean {
	return messages.some((message) =>
		message.includes("template schema matched; skipped schema bootstrap"),
	);
}

function hasFullBootstrap(messages: string[]): boolean {
	return messages.some((message) =>
		message.includes("postgres bootstrap lock wait budget"),
	);
}

test("startServer verifies each template clone before skipping PostgreSQL bootstrap", {
	skip: SKIP_REASON,
}, async () => {
	const untouched = await startWithMarkers();
	try {
		assert.ok(
			hasSkippedBootstrap(untouched.messages),
			`an untouched verified clone skips schema bootstrap; startup logs: ${untouched.messages.join(" | ")}`,
		);
		assert.equal(
			hasFullBootstrap(untouched.messages),
			false,
			"the untouched clone does not run full bootstrap",
		);
	} finally {
		await stop(untouched.server);
	}

	const wrongName = await startWithMarkers({
		databaseName: `${actualDatabaseName}_wrong`,
	});
	try {
		assert.ok(
			hasFullBootstrap(wrongName.messages),
			"a database-name mismatch takes the full bootstrap path",
		);
		assert.equal(hasSkippedBootstrap(wrongName.messages), false);
	} finally {
		await stop(wrongName.server);
	}

	const wrongIdentity = await startWithMarkers({ identity: "0".repeat(64) });
	try {
		assert.ok(
			hasFullBootstrap(wrongIdentity.messages),
			"a template-identity mismatch takes the full bootstrap path",
		);
		assert.equal(hasSkippedBootstrap(wrongIdentity.messages), false);
	} finally {
		await stop(wrongIdentity.server);
	}

	const wrongSchemaVersion = await startWithMarkers({
		schemaVersion: "0".repeat(64),
	});
	try {
		assert.ok(
			hasFullBootstrap(wrongSchemaVersion.messages),
			"a schema-version mismatch takes the full bootstrap path",
		);
		assert.equal(hasSkippedBootstrap(wrongSchemaVersion.messages), false);
	} finally {
		await stop(wrongSchemaVersion.server);
	}

	await withFreshTemplateClone(async (databaseUrl) => {
		const client = new pg.Client({ connectionString: databaseUrl });
		await client.connect();
		try {
			await client.query(
				"CREATE TABLE public.pdpp_template_schema_probe (value INTEGER)",
			);
		} finally {
			await client.end();
		}

		const changedSchema = await startWithMarkers({ databaseUrl });
		try {
			assert.ok(
				hasFullBootstrap(changedSchema.messages),
				"a changed schema takes the full bootstrap path",
			);
			assert.equal(hasSkippedBootstrap(changedSchema.messages), false);
		} finally {
			await stop(changedSchema.server);
		}
	});

	// PostgreSQL 17+ lets a superuser turn off every event trigger for one
	// session. PostgreSQL 16 has no such setting, so assert that the bypass is
	// unavailable there. The repository guard still rejects this setting in
	// every other test and source file on every server version.
	await withFreshTemplateClone(async (databaseUrl) => {
		const client = new pg.Client({ connectionString: databaseUrl });
		let hasEventTriggerSetting: boolean;
		await client.connect();
		try {
			const version = await client.query<{
				hasEventTriggerSetting: boolean;
				majorVersion: number;
			}>(
				`SELECT current_setting('server_version_num')::integer / 10000 AS "majorVersion",
					EXISTS (SELECT 1 FROM pg_settings WHERE name = $1) AS "hasEventTriggerSetting"`,
				["event_triggers"],
			);
			const server = version.rows[0];
			assert.ok(
				server,
				"PostgreSQL reports its version and available settings",
			);
			hasEventTriggerSetting = server.hasEventTriggerSetting;
			assert.equal(
				hasEventTriggerSetting,
				server.majorVersion >= 17,
				"event_triggers is available from PostgreSQL 17; older servers cannot use this session-level bypass",
			);
			if (hasEventTriggerSetting) {
				await client.query("SET event_triggers = off");
				await client.query(
					"CREATE TABLE public.pdpp_template_schema_probe_with_triggers_off (value INTEGER)",
				);
				await client.query("SET event_triggers = on");
				const marker = await client.query(
					`SELECT generation::text FROM ${POSTGRES_TEST_TEMPLATE_SCHEMA_GENERATION_TABLE} WHERE singleton = true`,
				);
				assert.equal(
					marker.rows[0]?.generation,
					"0",
					"DDL done while PostgreSQL event triggers are off cannot update the schema-generation marker",
				);
			}
		} finally {
			await client.end();
		}

		if (hasEventTriggerSetting) {
			const changedWithTriggersOff = await startWithMarkers({ databaseUrl });
			try {
				assert.ok(
					hasSkippedBootstrap(changedWithTriggersOff.messages),
					"this characterization shows why the repository guard forbids disabling event triggers in other tests",
				);
				assert.equal(
					hasFullBootstrap(changedWithTriggersOff.messages),
					false,
					"the event-trigger setting is the case the repository guard excludes",
				);
			} finally {
				await stop(changedWithTriggersOff.server);
			}
		}
	});

	await withFreshTemplateClone(async (databaseUrl) => {
		const client = new pg.Client({ connectionString: databaseUrl });
		await client.connect();
		try {
			await client.query(
				`ALTER EVENT TRIGGER ${POSTGRES_TEST_TEMPLATE_SCHEMA_GENERATION_EVENT_TRIGGER} DISABLE`,
			);
			await client.query(
				"CREATE TABLE public.pdpp_template_schema_probe_without_tracker (value INTEGER)",
			);
			await client.query(
				`ALTER EVENT TRIGGER ${POSTGRES_TEST_TEMPLATE_SCHEMA_GENERATION_EVENT_TRIGGER} ENABLE`,
			);
		} finally {
			await client.end();
		}

		const changedWithoutTracker = await startWithMarkers({ databaseUrl });
		try {
			assert.ok(
				hasFullBootstrap(changedWithoutTracker.messages),
				"schema changes made while the DDL tracker was disabled take the full bootstrap path",
			);
			assert.equal(hasSkippedBootstrap(changedWithoutTracker.messages), false);
			assert.ok(
				changedWithoutTracker.messages.some((message) =>
					message.includes('"ddlTrackerUnchanged":false'),
				),
				"the changed event-trigger catalog row invalidates the saved tracker identity",
			);
		} finally {
			await stop(changedWithoutTracker.server);
		}
	});

	await withFreshTemplateClone(async (databaseUrl) => {
		const client = new pg.Client({ connectionString: databaseUrl });
		await client.connect();
		try {
			await client.query(`
				CREATE OR REPLACE FUNCTION pdpp_test_guard.${POSTGRES_TEST_TEMPLATE_SCHEMA_GENERATION_FUNCTION}()
				RETURNS event_trigger
				LANGUAGE plpgsql
				AS $function$
				BEGIN
					RAISE NOTICE 'test-only tracker handler replaced';
				END;
				$function$
			`);
			await client.query(
				"CREATE TABLE public.pdpp_template_schema_probe_with_replaced_handler (value INTEGER)",
			);
		} finally {
			await client.end();
		}

		const changedWithReplacedHandler = await startWithMarkers({ databaseUrl });
		try {
			assert.ok(
				hasFullBootstrap(changedWithReplacedHandler.messages),
				"schema changes after replacing the DDL tracker handler take the full bootstrap path",
			);
			assert.equal(
				hasSkippedBootstrap(changedWithReplacedHandler.messages),
				false,
			);
			assert.ok(
				changedWithReplacedHandler.messages.some((message) =>
					message.includes('"ddlFunctionUnchanged":false'),
				),
				"the changed function catalog row invalidates the saved tracker handler identity",
			);
		} finally {
			await stop(changedWithReplacedHandler.server);
		}
	});

	await withFreshTemplateClone(async (databaseUrl) => {
		const client = new pg.Client({ connectionString: databaseUrl });
		await client.connect();
		try {
			await client.query("SET session_replication_role = replica");
			const deleted = await client.query(
				"DELETE FROM public.storage_migration_ledger WHERE migration_id = $1",
				["local_device_connector_canonicalization_v1"],
			);
			await client.query("RESET session_replication_role");
			assert.equal(
				deleted.rowCount,
				1,
				"the untouched template clone carries the migration receipt used by this regression",
			);
		} finally {
			await client.end();
		}

		const rolledBackMigration = await startWithMarkers({ databaseUrl });
		try {
			assert.ok(
				hasFullBootstrap(rolledBackMigration.messages),
				"rolling back a migration receipt takes the full bootstrap path",
			);
			assert.equal(hasSkippedBootstrap(rolledBackMigration.messages), false);
		} finally {
			await stop(rolledBackMigration.server);
		}
	});

	await withFreshTemplateClone(async (databaseUrl) => {
		const client = new pg.Client({ connectionString: databaseUrl });
		await client.connect();
		try {
			await client.query(
				`DROP TABLE ${POSTGRES_TEST_TEMPLATE_SCHEMA_GENERATION_TABLE}`,
			);
		} finally {
			await client.end();
		}

		const missingGeneration = await startWithMarkers({ databaseUrl });
		try {
			assert.ok(
				hasFullBootstrap(missingGeneration.messages),
				"a clone without generation state takes the full bootstrap path",
			);
			assert.equal(hasSkippedBootstrap(missingGeneration.messages), false);
		} finally {
			await stop(missingGeneration.server);
		}
	});

	await withFreshTemplateClone(async (databaseUrl) => {
		const client = new pg.Client({ connectionString: databaseUrl });
		await client.connect();
		try {
			await client.query("DROP TABLE public.pdpp_test_template_clone_state");
		} finally {
			await client.end();
		}

		const missingCloneState = await startWithMarkers({ databaseUrl });
		try {
			assert.ok(
				hasFullBootstrap(missingCloneState.messages),
				"a clone without test-runner state takes the full bootstrap path",
			);
			assert.equal(
				hasSkippedBootstrap(missingCloneState.messages),
				false,
				"missing test-runner state does not throw or skip schema bootstrap",
			);
		} finally {
			await stop(missingCloneState.server);
		}
	});
});
