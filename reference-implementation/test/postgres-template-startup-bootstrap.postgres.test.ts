// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import pg from "pg";
import pino from "pino";
import { closeDb } from "../server/db.ts";
import { startServer } from "../server/index.ts";
import { closePostgresStorage } from "../server/postgres-storage.ts";
import { closeTestServer } from "./helpers/close-test-server.ts";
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
	databaseName = actualDatabaseName,
	identity = process.env.PDPP_TEST_POSTGRES_TEMPLATE_IDENTITY,
	schemaVersion = expectedSchemaVersion,
}: {
	databaseName?: string;
	identity?: string;
	schemaVersion?: string;
} = {}): Promise<{ messages: string[]; server: StartedServer }> {
	const previous = {
		PDPP_TEST_POSTGRES_PREBOOTSTRAPPED_DB_NAME:
			process.env.PDPP_TEST_POSTGRES_PREBOOTSTRAPPED_DB_NAME,
		PDPP_TEST_POSTGRES_PREBOOTSTRAPPED_SCHEMA_VERSION:
			process.env.PDPP_TEST_POSTGRES_PREBOOTSTRAPPED_SCHEMA_VERSION,
		PDPP_TEST_POSTGRES_TEMPLATE_IDENTITY:
			process.env.PDPP_TEST_POSTGRES_TEMPLATE_IDENTITY,
	};
	if (databaseName === undefined)
		delete process.env.PDPP_TEST_POSTGRES_PREBOOTSTRAPPED_DB_NAME;
	else process.env.PDPP_TEST_POSTGRES_PREBOOTSTRAPPED_DB_NAME = databaseName;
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
			databaseUrl: postgresUrl,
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

	const client = new pg.Client({ connectionString: postgresUrl });
	await client.connect();
	try {
		await client.query(
			"CREATE TABLE public.pdpp_template_schema_probe (value INTEGER)",
		);
	} finally {
		await client.end();
	}

	try {
		const changedSchema = await startWithMarkers();
		try {
			assert.ok(
				hasFullBootstrap(changedSchema.messages),
				"a changed schema takes the full bootstrap path",
			);
			assert.equal(hasSkippedBootstrap(changedSchema.messages), false);
		} finally {
			await stop(changedSchema.server);
		}
	} finally {
		const cleanup = new pg.Client({ connectionString: postgresUrl });
		await cleanup.connect();
		try {
			await cleanup.query(
				"DROP TABLE IF EXISTS public.pdpp_template_schema_probe",
			);
		} finally {
			await cleanup.end();
		}
	}

	const removeCloneState = new pg.Client({ connectionString: postgresUrl });
	await removeCloneState.connect();
	try {
		await removeCloneState.query(
			"DROP TABLE public.pdpp_test_template_clone_state",
		);
	} finally {
		await removeCloneState.end();
	}

	const missingCloneState = await startWithMarkers();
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
