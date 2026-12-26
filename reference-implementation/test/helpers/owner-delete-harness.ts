// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A real server with one source, for tests of what an owner's delete of one record leaves behind. The stream has a
 * date field, a cursor field, search fields and filterable fields, so every place that copies record content is in play.
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getConnectorManifest, registerConnector } from "../../server/auth.ts";
import { closeDb, getDb } from "../../server/db.ts";
import { startServer } from "../../server/index.ts";
import { reconcilePolyfillManifests } from "../../server/polyfill-manifest-reconcile.ts";
import {
	closePostgresStorage,
	postgresQuery,
} from "../../server/postgres-storage.ts";
import {
	drainConnectorInstanceIndexWork,
	ingestRecord,
} from "../../server/records.ts";
import { markAllRenamedRecords } from "../../server/records-renamed-notice.ts";
import { createRequestConnectorInstanceStore } from "../../server/request-store-factories.ts";
import { makeStubBackend } from "../../server/search-semantic.ts";
import { TEST_PRE_REGISTERED_PUBLIC_CLIENTS } from "../fixtures/demo-clients.ts";
import { closeTestServer } from "./close-test-server.ts";
import { withTemporaryPostgresDatabase } from "./postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./postgres-test-urls.ts";

export const BACKENDS = ["sqlite", "postgres"] as const;
export type Backend = (typeof BACKENDS)[number];

export function skipUnavailable(backend: Backend): string | false {
	return backend === "postgres" && !configuredPostgresTestUrl
		? "PDPP_TEST_POSTGRES_URL unset"
		: false;
}

export const STREAM = "erase_items";
/** A second stream of the same connection, declared like the first, for tests that need one. */
export const OTHER_STREAM = "erase_others";

export interface Body {
	approval_review_revision: string;
	data: Array<{
		id: string;
		deleted?: boolean;
		removal?: string;
		data?: Record<string, unknown>;
	}>;
	error: { code: string; message: string };
	grant: {
		streams: Array<{ filter_fields?: unknown; time_constraint?: unknown }>;
	};
	has_more: boolean;
	next_changes_since: string;
	next_cursor: string;
	request_uri: string;
	token: string;
}

export interface Harness {
	readonly backend: Backend;
	readonly connectorId: string;
	readonly instanceId: string;
	readonly asUrl: string;
	readonly rsUrl: string;
	readonly target: { connector_id: string; connector_instance_id: string };
	/** Run one SQL statement, written with `?` placeholders, on the backend under test. */
	sql<Row = Record<string, unknown>>(
		text: string,
		params?: unknown[],
	): Promise<Row[]>;
	write(
		id: string,
		data: Record<string, unknown>,
		op?: "delete" | "upsert",
	): Promise<unknown>;
	drain(): Promise<void>;
	request(
		url: string,
		token?: string,
		payload?: unknown,
	): Promise<{ body: Body; status: number }>;
	/** A client token for the fields below; `since` limits the grant by the `time` field. */
	issueGrant(options?: { since?: string }): Promise<Body>;
	ownerToken(): Promise<string>;
}

interface HarnessOptions {
	readonly dbPath?: string;
	readonly grants?: boolean;
}

const FIELDS = ["id", "status", "amount", "time", "body", "sortkey"];

/**
 * `grants` serves client grants for the stream; without it the owner's ingest and delete routes are served. Each
 * PostgreSQL run has a database of its own. SQLite keeps its database in memory unless `dbPath` names a file.
 */
export async function withOwnerDeleteHarness(
	backend: Backend,
	run: (harness: Harness) => Promise<void>,
	options: HarnessOptions = {},
): Promise<void> {
	if (backend !== "postgres") {
		await runHarness(backend, null, run, options);
		return;
	}
	await withTemporaryPostgresDatabase(
		{
			closeConnections: closePostgresStorage,
			connectionString: configuredPostgresTestUrl ?? "",
			databaseName: `pdpp_test_owner_delete_${process.pid}_${Math.random().toString(36).slice(2, 8)}`,
		},
		(databaseUrl) => runHarness(backend, databaseUrl, run, options),
	);
}

async function runHarness(
	backend: Backend,
	databaseUrl: string | null,
	run: (harness: Harness) => Promise<void>,
	{ dbPath = ":memory:", grants = false }: HarnessOptions,
): Promise<void> {
	const native = JSON.parse(
		readFileSync(
			new URL(
				"../../fixtures/seed-manifests/northstar-hr.json",
				import.meta.url,
			),
			"utf8",
		),
	);
	const runtime = JSON.parse(
		readFileSync(
			new URL("../../fixtures/seed-manifests/spotify.json", import.meta.url),
			"utf8",
		),
	);
	const stream = {
		consent_time_field: "time",
		cursor_field: "sortkey",
		name: STREAM,
		primary_key: ["id"],
		query: {
			range_filters: { amount: ["gte", "lt"], time: ["gte", "lt"] },
			search: { lexical_fields: ["body"], semantic_fields: ["body"] },
		},
		schema: {
			properties: {
				amount: { type: "number" },
				body: { type: "string" },
				id: { type: "string" },
				sortkey: { type: "string" },
				status: { type: ["string", "null"] },
				time: { format: "date-time", type: "string" },
			},
			required: ["id"],
			type: "object",
		},
		selection: { fields: true, resources: true },
		semantics: "mutable_state",
	};
	runtime.connector_id = runtime.connector_key;
	runtime.streams = [stream, { ...stream, name: OTHER_STREAM }];
	for (const key of ["source_declaration", "selection_presets", "profiles"]) {
		Reflect.deleteProperty(runtime, key);
	}
	Reflect.deleteProperty(native.source_declaration, "selection_presets");
	native.storage_binding.connector_id = runtime.connector_id;
	native.streams = [stream];
	native.source_declaration.streams = [stream];
	const instanceId = `cin_owner_delete_${process.pid}_${Math.random().toString(36).slice(2, 10)}`;
	const server = await startServer({
		asPort: 0,
		dbPath,
		...(grants ? { nativeManifest: native } : {}),
		rsPort: 0,
		...(databaseUrl
			? { databaseUrl, storageBackend: "postgres" as const }
			: {}),
		preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
		quiet: true,
		reconcilePolyfillManifests: false,
		semanticRetrievalBackend: makeStubBackend({ dimensions: 16 }),
		startClientEventDeliveryWorker: false,
	});
	const origin = (listener: unknown): string => {
		const address = (listener as { address: () => AddressInfo }).address();
		return `http://${address.family === "IPv6" ? `[${address.address}]` : address.address}:${address.port}`;
	};
	try {
		await registerConnector(runtime);
		const now = new Date().toISOString();
		await createRequestConnectorInstanceStore().upsert({
			connectorId: runtime.connector_id,
			connectorInstanceId: instanceId,
			createdAt: now,
			displayName: "Owner delete fixture",
			ownerSubjectId: "owner_local",
			sourceBinding: { fixture: instanceId },
			sourceBindingKey: instanceId,
			sourceKind: "manual",
			status: "active",
			updatedAt: now,
		});
		const asUrl = origin(server.asServer);
		const rsUrl = origin(server.rsServer);
		const target = {
			connector_id: runtime.connector_id as string,
			connector_instance_id: instanceId,
		};

		const request: Harness["request"] = async (url, token, payload) => {
			const response = await fetch(url, {
				...(payload ? { body: JSON.stringify(payload), method: "POST" } : {}),
				headers: {
					Accept: "application/json",
					"Content-Type": "application/json",
					...(token ? { Authorization: `Bearer ${token}` } : {}),
				},
			});
			return { body: (await response.json()) as Body, status: response.status };
		};

		const harness: Harness = {
			asUrl,
			backend,
			connectorId: target.connector_id,
			drain: () => drainConnectorInstanceIndexWork(),
			instanceId,
			async issueGrant({ since } = {}) {
				const client = TEST_PRE_REGISTERED_PUBLIC_CLIENTS.at(-1);
				assert.ok(client);
				const initiated = await request(`${asUrl}/oauth/par`, undefined, {
					authorization_details: [
						{
							type: "https://pdpp.dev/data-access",
							grant_version: "0.2.0",
							access_mode: "continuous",
							purpose_code: "https://pdpp.dev/purpose/personalization",
							source: { id: native.source_declaration.source.id },
							streams: [
								{
									fields: FIELDS,
									instance_ids: [instanceId],
									name: STREAM,
									...(since ? { time_range: { since } } : {}),
								},
							],
						},
					],
					client_id: client.client_id,
				});
				assert.equal(initiated.status, 201, JSON.stringify(initiated.body));
				const review = await request(`${asUrl}/consent/review`, undefined, {
					request_uri: initiated.body.request_uri,
					subject_id: "owner_local",
				});
				assert.equal(review.status, 200, JSON.stringify(review.body));
				const approved = await request(`${asUrl}/consent/approve`, undefined, {
					approval_review_revision: review.body.approval_review_revision,
					confirm_reviewed_decision: "1",
					request_uri: initiated.body.request_uri,
				});
				assert.equal(approved.status, 200, JSON.stringify(approved.body));
				return approved.body;
			},
			async ownerToken() {
				const form = (url: string, values: Record<string, string>) =>
					fetch(url, {
						body: new URLSearchParams(values).toString(),
						headers: { "Content-Type": "application/x-www-form-urlencoded" },
						method: "POST",
					});
				const device = (await (
					await form(`${asUrl}/oauth/device_authorization`, {
						client_id: "pdpp_cli",
					})
				).json()) as {
					device_code: string;
					user_code: string;
				};
				await form(`${asUrl}/device/approve`, {
					subject_id: "owner_local",
					user_code: device.user_code,
				});
				const issued = await form(`${asUrl}/oauth/token`, {
					client_id: "pdpp_cli",
					device_code: device.device_code,
					grant_type: "urn:ietf:params:oauth:grant-type:device_code",
				});
				return ((await issued.json()) as { access_token: string }).access_token;
			},
			request,
			rsUrl,
			async sql<Row>(text: string, params: unknown[] = []) {
				if (backend === "postgres") {
					let index = 0;
					const numbered = text.replace(/\?/gu, () => `$${++index}`);
					return (await postgresQuery(numbered, params)).rows as Row[];
				}
				const statement = getDb().prepare(text);
				if ((statement as unknown as { reader: boolean }).reader) {
					return statement.all(...(params as never[])) as Row[];
				}
				statement.run(...(params as never[]));
				return [] as Row[];
			},
			target,
			write: (id, data, op = "upsert") =>
				ingestRecord(target, {
					data: { id, ...data },
					key: id,
					op,
					stream: STREAM,
				}),
		};
		await run(harness);
		await harness.drain();
	} finally {
		await closeTestServer(server);
		closeDb();
		await closePostgresStorage();
	}
}

/** Every place in the database, listed from its own catalogue, whose text or bytes hold `marker`. */
export async function placesHolding(
	harness: Harness,
	marker: string,
): Promise<string[]> {
	const places = new Set<string>();
	if (harness.backend === "postgres") {
		const columns = await harness.sql<{
			table_name: string;
			column_name: string;
			data_type: string;
		}>(
			`SELECT c.table_name, c.column_name, c.data_type
         FROM information_schema.columns c
         JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
        WHERE t.table_type = 'BASE TABLE' AND c.table_schema = ANY(current_schemas(false))`,
		);
		for (const {
			table_name: table,
			column_name: column,
			data_type: type,
		} of columns) {
			const held =
				type === "bytea"
					? `position(convert_to(?, 'UTF8') IN "${column}") > 0`
					: `position(? IN lower("${column}"::text)) > 0`;
			const rows = await harness.sql(
				`SELECT 1 FROM "${table}" WHERE ${held} LIMIT 1`,
				[marker],
			);
			if (rows.length > 0) places.add(`${table}.${column}`);
		}
		return [...places].sort();
	}
	const tables = await harness.sql<{ name: string }>(
		"SELECT name FROM sqlite_master WHERE type = 'table'",
	);
	for (const { name } of tables) {
		for (const row of await harness.sql(`SELECT * FROM "${name}"`)) {
			for (const [column, value] of Object.entries(row)) {
				const held = Buffer.isBuffer(value)
					? value.includes(marker)
					: typeof value === "string" && value.toLowerCase().includes(marker);
				if (held) places.add(`${name}.${column}`);
			}
		}
	}
	return [...places].sort();
}

/** The owner's own calls on the harness stream: delete a record, sync lines, attach a file. */
export async function ownerClient(harness: Harness) {
	const token = await harness.ownerToken();
	const authorization = `Bearer ${token}`;
	const scope = (instance = harness.instanceId) =>
		`connector_id=${encodeURIComponent(harness.connectorId)}&connector_instance_id=${instance}`;
	return {
		async delete(id: string): Promise<number> {
			const response = await fetch(
				`${harness.rsUrl}/v1/streams/${STREAM}/records/${id}?${scope()}`,
				{
					headers: { Authorization: authorization },
					method: "DELETE",
				},
			);
			await response.arrayBuffer();
			return response.status;
		},
		async sync(lines: Array<string | Buffer>) {
			const response = await fetch(
				`${harness.rsUrl}/v1/ingest/${STREAM}?${scope()}`,
				{
					body: Buffer.concat(
						lines.flatMap((entry) => [Buffer.from(entry), Buffer.from("\n")]),
					),
					headers: {
						Authorization: authorization,
						"Content-Type": "application/x-ndjson",
					},
					method: "POST",
				},
			);
			const body = (await response.json()) as {
				records_accepted: number;
				records_rejected: number;
			};
			assert.equal(response.status, 200, JSON.stringify(body));
			return {
				accepted: body.records_accepted,
				rejected: body.records_rejected,
			};
		},
		async upload(
			id: string,
			content: string,
			instance?: string,
		): Promise<string> {
			const response = await fetch(
				`${harness.rsUrl}/v1/blobs?${scope(instance)}&stream=${STREAM}&record_key=${id}`,
				{
					body: content,
					headers: {
						Authorization: authorization,
						"Content-Type": "text/plain",
					},
					method: "POST",
				},
			);
			const body = (await response.json()) as { blob_id: string };
			assert.ok(response.ok, JSON.stringify(body));
			return body.blob_id;
		},
	};
}

const SIZE_COLUMNS = [
	"current_record_json_bytes",
	"record_history_json_bytes",
	"blob_bytes",
	"record_rejection_payload_bytes",
	"record_count",
	"record_history_count",
	"blob_count",
	"record_rejection_count",
];

/** The stored size figures for the harness connection, to compare before and after a re-measurement. */
export async function sizeFigures(
	harness: Harness,
): Promise<Record<string, number>> {
	const figures: Record<string, number> = {};
	for (const table of ["retained_size_stream", "retained_size_connection"]) {
		const [row] = await harness.sql(
			`SELECT * FROM ${table} WHERE connector_instance_id = ?`,
			[harness.instanceId],
		);
		assert.ok(row, table);
		for (const column of [...SIZE_COLUMNS, "blob_owned_bytes"]) {
			if (column in row) figures[`${table}.${column}`] = Number(row[column]);
		}
	}
	return figures;
}

export type Manifest = Record<string, unknown> & {
	capabilities?: Record<string, unknown>;
	version?: string;
};

/** The persisted manifest as a shipped one would carry it, without the block the server generates. */
export async function persistedManifest(harness: Harness): Promise<Manifest> {
	// A copy: the server hands out one manifest object to every reader, and it can't be changed.
	const manifest = { ...(await getConnectorManifest(harness.connectorId)) } as Manifest;
	Reflect.deleteProperty(manifest, "source_declaration");
	return manifest;
}

/** Start-up reconciliation against `shipped`, with `fixture` as its reference fixture; how many manifests it updated. */
export async function startUp(shipped: Manifest, fixture: Manifest | null = null): Promise<number> {
	const root = mkdtempSync(join(tmpdir(), "pdpp-owner-delete-start-up-"));
	const directory = (name: string, manifest: Manifest | null): string => {
		const path = mkdtempSync(join(root, name));
		if (manifest) {
			writeFileSync(join(path, "source.json"), JSON.stringify(manifest));
		}
		return path;
	};
	const logged: string[] = [];
	try {
		const summary = await reconcilePolyfillManifests({
			log: (message) => logged.push(message),
			manifestsDir: directory("shipped-", shipped),
			referenceFixturesDir: directory("fixture-", fixture),
		});
		assert.equal(summary.errors, 0, logged.join("\n"));
		// What startServer does next.
		await markAllRenamedRecords((message) => logged.push(message));
		return summary.updated;
	} finally {
		rmSync(root, { force: true, recursive: true });
	}
}
