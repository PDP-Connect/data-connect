// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer, Server } from "node:http";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import {
	TEST_INTROSPECTION_SERVER_OPTS,
	TEST_RS_INTROSPECTION_CREDENTIALS,
} from "./introspection-test-credentials.ts";

if (process.env.CORE1_DETAIL_PG === "1") {
	assert.ok(
		process.env.PDPP_TEST_POSTGRES_URL,
		"PostgreSQL mode needs the wrapper-provided owned database",
	);
	process.env.PDPP_DATABASE_URL = process.env.PDPP_TEST_POSTGRES_URL;
}
const { basicIntrospectionAuthorization } = await import(
	"../../server/introspection-http.ts"
);
const { startServer } = await import("../../server/index.ts");
export const { ingestRecord } = await import("../../server/records.ts");
const { deleteRecord } = await import("../../server/records.ts");
const { createRequestConnectorInstanceStore } = await import(
	"../../server/request-store-factories.ts"
);
const {
	closePostgresStorage,
	getPostgresPool,
	isPostgresStorageBackend,
	postgresQuery,
	resolveStorageBackend,
} = await import("../../server/postgres-storage.ts");
const { getDb } = await import("../../server/db.ts");
const { execDynamicSqlAcknowledged } = await import("../../lib/db.ts");

export const INTERNAL_A = "cin_pairwise_detail_a";
export const INTERNAL_B = "cin_pairwise_detail_b";
export const INTERNAL_C = "cin_pairwise_detail_c";
export const INTERNAL_SECOND_SOURCE = "cin_pairwise_detail_second_source";
export const INTERNAL_FOREIGN = "cin_pairwise_detail_foreign_owner";
export const INTERNAL_INACTIVE = "cin_pairwise_detail_inactive";
export const CLIENT_A = "inst_v1_pairwise_client_a";
export const CLIENT_B = "inst_v1_pairwise_client_b";
export const OWNER_A = "inst_v1_pairwise_owner_a";
export const OWNER_B = "inst_v1_pairwise_owner_b";
export const OWNER_C = "owner-instance-c";
export const OWNER_SECOND_SOURCE = "inst_v1_pairwise_owner_second_source";
export const CONNECTOR_ID = "pairwise-detail-fixture";
export const SOURCE_ID =
	"https://sources.example/records/pairwise-detail-fixture";
export const SECOND_CONNECTOR_ID = "pairwise-detail-fixture-second";
export const SECOND_SOURCE_ID = `${SOURCE_ID}/second`;
export const ISSUER = "https://as.pairwise-detail.example";
export const CLIENT_ID = "pairwise_detail_client";
export const CLIENT_TOKEN = "pairwise-detail-client-token";
export const OWNER_TOKEN = "pairwise-detail-owner-token";
export const OWNER_SUBJECT = "pairwise_detail_owner_internal";
export const PUBLIC_SUBJECT = "pairwise_detail_subject_public";
export const GRANT_ID = "pairwise_detail_grant";

test.after(async () => {
	if (process.env.CORE1_DETAIL_PG === "1") await closePostgresStorage();
});

export type Reply = {
	status: number;
	text: string;
	body: Record<string, unknown>;
};
export type Fixture = {
	client: (path: string) => Promise<Reply>;
	owner: (path: string) => Promise<Reply>;
	request: (path: string, authorization?: string) => Promise<Reply>;
	registerSource: (connectorId: string, sourceId: string) => Promise<void>;
	requestRaw: (
		path: string,
		authorization?: string,
		init?: RequestInit,
	) => Promise<{
		body: Uint8Array;
		headers: Headers;
		status: number;
	}>;
	uploadBlob: (args: {
		bytes: Uint8Array;
		connectorId?: string;
		connectorInstanceId: string;
		recordKey: string;
		stream: string;
	}) => Promise<{
		blob_id: string;
		mime_type: string;
		sha256: string;
		size_bytes: number;
	}>;
	removeOriginBlobBinding: (args: {
		blobId: string;
		connectorInstanceId: string;
		recordKey: string;
		stream: string;
	}) => Promise<void>;
	seedRecord: (args: {
		connectorId?: string;
		connectorInstanceId: string;
		data: Record<string, unknown>;
		emittedAt?: string;
		key: string;
		stream: string;
	}) => Promise<void>;
	deleteRecord: (args: {
		connectorId?: string;
		connectorInstanceId: string;
		key: string;
		stream: string;
	}) => Promise<void>;
	introspection: Map<string, Record<string, unknown>>;
	store: ReturnType<typeof createRequestConnectorInstanceStore>;
};

export async function makeFixture(
	t: TestContext,
	options: {
		connectorKey?: string;
		fixedResponseDate?: string;
		/** Extra `startServer` options, e.g. a small `blobReadBudget`. */
		serverOpts?: Record<string, unknown>;
		withSecondSource?: boolean;
	} = {},
): Promise<Fixture> {
	const connectorId = options.connectorKey ?? CONNECTOR_ID;
	const storageConfig = resolveStorageBackend();
	// Capture admission before startServer invokes the parent database guard.
	// Re-admitting after seeding would correctly reject the now nonempty DB.
	const guardedPostgresFixture =
		storageConfig.backend === "postgres" &&
		process.env.CORE1_DETAIL_PG === "1" &&
		process.env.PDPP_REQUIRE_TEST_DATABASE === "1" &&
		Boolean(process.env.PDPP_TEST_POSTGRES_URL) &&
		process.env.PDPP_DATABASE_URL === process.env.PDPP_TEST_POSTGRES_URL &&
		storageConfig.databaseUrl === process.env.PDPP_TEST_POSTGRES_URL;
	const declaration = JSON.parse(
		readFileSync(
			join(import.meta.dirname, "../seam-spike/fixtures/pr89/source.json"),
			"utf8",
		),
	) as Record<string, any>;
	declaration.source.id = SOURCE_ID;
	declaration.streams = [
		declaration.streams.find(
			(stream: { name: string }) => stream.name === "top_artists",
		),
	];
	declaration.streams[0].query = { aggregations: { count: true } };
	declaration.streams[0].schema.properties.rank = { type: "integer" };
	// Application payload fields named like identity selectors must survive projection.
	declaration.streams[0].schema.properties.connection_id = { type: "string" };
	declaration.streams[0].schema.properties.connector_instance_id = { type: "string" };
	declaration.streams[0].schema.properties.object = {
		properties: { connection_id: { type: "string" } },
		type: "object",
	};
	declaration.streams[0].schema.properties.blob_ref = {
		properties: {
			blob_id: { type: "string" },
			mime_type: { type: "string" },
			sha256: { type: "string" },
			size_bytes: { type: "integer" },
		},
		required: ["blob_id"],
		type: "object",
	};
	declaration.streams.push(
		{
			name: "parents",
			primary_key: ["id"],
			query: {
				expand: [{ default_limit: 5, max_limit: 10, name: "children" }],
			},
			relationships: [
				{
					cardinality: "has_many",
					foreign_key: "parent_id",
					name: "children",
					stream: "children",
				},
			],
			schema: {
				properties: {
					id: { type: "string" },
					name: { type: "string" },
					blob_ref: {
						properties: {
							blob_id: { type: "string" },
							mime_type: { type: "string" },
							sha256: { type: "string" },
							size_bytes: { type: "integer" },
						},
						required: ["blob_id"],
						type: "object",
					},
				},
				required: ["id"],
				type: "object",
			},
			selection: { fields: true, resources: true },
			semantics: "mutable_state",
		},
		{
			name: "children",
			primary_key: ["id"],
			schema: {
				properties: {
					id: { type: "string" },
					name: { type: "string" },
					blob_ref: {
						properties: {
							blob_id: { type: "string" },
							mime_type: { type: "string" },
							sha256: { type: "string" },
							size_bytes: { type: "integer" },
						},
						required: ["blob_id"],
						type: "object",
					},
					parent_id: { type: "string" },
				},
				required: ["id", "parent_id"],
				type: "object",
			},
			selection: { fields: true, resources: true },
			semantics: "mutable_state",
		},
	);
	const manifest = {
		...declaration,
		connector_id: connectorId,
		connector_key: connectorId,
		display_name: "Pairwise detail fixture",
		manifest_uri: `https://implementations.example/connectors/${connectorId}`,
		source_declaration: declaration,
		version: "1.0.0",
	};

	let rsUrl = "";
	const introspection = new Map<string, Record<string, unknown>>();
	const introspectionServer = createServer(async (request, response) => {
		let encoded = "";
		for await (const chunk of request) encoded += chunk;
		const token = new URLSearchParams(encoded).get("token") ?? "";
		const info = introspection.get(token);
		if (
			request.headers.authorization !==
				basicIntrospectionAuthorization(TEST_RS_INTROSPECTION_CREDENTIALS) ||
			!info
		) {
			response
				.writeHead(401, { "Content-Type": "application/json" })
				.end(JSON.stringify({ active: false }));
			return;
		}
		const body = structuredClone(info);
		body.aud = rsUrl;
		response
			.writeHead(200, { "Content-Type": "application/json" })
			.end(JSON.stringify(body));
	});
	t.after(async () => {
		introspectionServer.closeAllConnections();
		if (introspectionServer.listening) {
			await new Promise<void>((resolve) =>
				introspectionServer.close(() => resolve()),
			);
		}
	});
	await new Promise<void>((resolve, reject) => {
		introspectionServer.once("error", reject);
		introspectionServer.listen(0, "127.0.0.1", resolve);
	});
	const introspectionPort = (introspectionServer.address() as { port: number })
		.port;
	let server:
		| (Awaited<ReturnType<typeof startServer>> & {
				asServer: {
					close: (cb: () => void) => void;
					closeAllConnections: () => void;
				};
				rsServer: {
					close: (cb: () => void) => void;
					closeAllConnections: () => void;
				};
		  })
		| undefined;
	t.after(async () => {
		if (!server) return;
		server.asServer.closeAllConnections();
		server.rsServer.closeAllConnections();
		await Promise.allSettled([
			new Promise<void>((resolve) => server!.asServer.close(() => resolve())),
			new Promise<void>((resolve) => server!.rsServer.close(() => resolve())),
		]);
	});
	const startedServer = (await startServer({
		asIssuer: ISSUER,
		asPort: 0,
		dbPath: ":memory:",
		preRegisteredPublicClients: [
			{
				client_id: CLIENT_ID,
				metadata: {
					client_name: "Pairwise detail",
					token_endpoint_auth_method: "none",
				},
			},
		],
		quiet: true,
		resolveIntrospectionAudience: () => rsUrl || null,
		resolveIntrospectionIssuer: () => ISSUER,
		rsIntrospectionEndpoint: `http://127.0.0.1:${introspectionPort}/introspect`,
		rsPort: 0,
		...TEST_INTROSPECTION_SERVER_OPTS,
		...options.serverOpts,
	} as Parameters<typeof startServer>[0])) as NonNullable<typeof server>;
	server = startedServer;
	const fixturePostgresPool = isPostgresStorageBackend()
		? getPostgresPool()
		: undefined;
	const fixtureSqliteDb = fixturePostgresPool ? undefined : getDb();
	if (options.fixedResponseDate !== undefined) {
		const fixedResponseDate = options.fixedResponseDate;
		assert.equal(
			new Date(fixedResponseDate).toUTCString(),
			fixedResponseDate,
			"fixedResponseDate must be an RFC1123 HTTP date",
		);
		assert.ok(
			startedServer.rsServer instanceof Server,
			"fixedResponseDate requires the actual Node HTTP server",
		);
		startedServer.rsServer.prependListener("request", (_request, response) => {
			response.setHeader("Date", fixedResponseDate);
		});
	}
	rsUrl = `http://localhost:${startedServer.rsPort}`;
	const registration = await fetch(
		`http://localhost:${startedServer.asPort}/connectors`,
		{
			body: JSON.stringify(manifest),
			headers: { "Content-Type": "application/json" },
			method: "POST",
		},
	);
	assert.equal(registration.status, 201, await registration.text());
	if (options.withSecondSource) {
		const secondDeclaration = structuredClone(declaration);
		secondDeclaration.source.id = SECOND_SOURCE_ID;
		const secondManifest = {
			...secondDeclaration,
			connector_id: SECOND_CONNECTOR_ID,
			connector_key: SECOND_CONNECTOR_ID,
			display_name: "Pairwise detail second source fixture",
			manifest_uri: `https://implementations.example/connectors/${SECOND_CONNECTOR_ID}`,
			source_declaration: secondDeclaration,
			version: "1.0.0",
		};
		const secondRegistration = await fetch(
			`http://localhost:${startedServer.asPort}/connectors`,
			{
				body: JSON.stringify(secondManifest),
				headers: { "Content-Type": "application/json" },
				method: "POST",
			},
		);
		assert.equal(
			secondRegistration.status,
			201,
			await secondRegistration.text(),
		);
	}

	const store = createRequestConnectorInstanceStore();
	for (const id of [INTERNAL_A, INTERNAL_B]) {
		const now = new Date().toISOString();
		await store.upsert({
			connectorId,
			connectorInstanceId: id,
			createdAt: now,
			displayName: id,
			ownerSubjectId: OWNER_SUBJECT,
			sourceBinding: { fixture: id },
			sourceBindingKey: id,
			sourceKind: "account",
			status: "active",
			updatedAt: now,
		});
	}
	if (options.withSecondSource) {
		const now = new Date().toISOString();
		await store.upsert({
			connectorId: SECOND_CONNECTOR_ID,
			connectorInstanceId: INTERNAL_SECOND_SOURCE,
			createdAt: now,
			displayName: INTERNAL_SECOND_SOURCE,
			ownerSubjectId: OWNER_SUBJECT,
			sourceBinding: { fixture: INTERNAL_SECOND_SOURCE },
			sourceBindingKey: INTERNAL_SECOND_SOURCE,
			sourceKind: "account",
			status: "active",
			updatedAt: now,
		});
	}
	for (const [id, ownerSubjectId, status] of [
		[INTERNAL_FOREIGN, "pairwise_detail_other_owner", "active"],
		[INTERNAL_INACTIVE, OWNER_SUBJECT, "revoked"],
	] as const) {
		const now = new Date().toISOString();
		await store.upsert({
			connectorId,
			connectorInstanceId: id,
			createdAt: now,
			displayName: id,
			ownerSubjectId,
			sourceBinding: { fixture: id },
			sourceBindingKey: id,
			sourceKind: "account",
			status,
			updatedAt: now,
		});
	}
	for (const [instance, key, name] of [
		[INTERNAL_A, "shared", "application A"],
		[INTERNAL_B, "shared", "application B"],
		[INTERNAL_A, "unique-a", "unique application A"],
	] as const) {
		await ingestRecord(
			{ connector_id: connectorId, connector_instance_id: instance },
			{
				data: { id: key, name, observed_at: "2026-03-01T00:00:00Z", rank: 7 },
				emitted_at: "2026-03-01T00:00:00Z",
				key,
				stream: "top_artists",
			},
		);
	}
	await ingestRecord(
		{ connector_id: connectorId, connector_instance_id: INTERNAL_A },
		{
			data: { id: "parent-a", name: "parent application data" },
			emitted_at: "2026-03-02T00:00:00Z",
			key: "parent-a",
			stream: "parents",
		},
	);
	if (options.withSecondSource) {
		await ingestRecord(
			{
				connector_id: SECOND_CONNECTOR_ID,
				connector_instance_id: INTERNAL_SECOND_SOURCE,
			},
			{
				data: {
					id: "second-source-record",
					name: "second source application data",
					rank: 8,
					observed_at: "2026-03-03T00:00:00Z",
				},
				emitted_at: "2026-03-03T00:00:00Z",
				key: "second-source-record",
				stream: "top_artists",
			},
		);
	}
	await ingestRecord(
		{ connector_id: connectorId, connector_instance_id: INTERNAL_A },
		{
			data: {
				id: "child-a",
				name: "child application data",
				parent_id: "parent-a",
			},
			emitted_at: "2026-03-02T00:00:00Z",
			key: "child-a",
			stream: "children",
		},
	);
	const issuedAt = new Date().toISOString();
	const grant = {
		access_mode: "continuous",
		client: { client_id: CLIENT_ID },
		grant_id: GRANT_ID,
		issued_at: issuedAt,
		purpose_code: "https://pdpp.dev/purpose/research",
		source: { id: SOURCE_ID, kind: "connector" },
		source_declaration: { version: "1.0.0" },
		streams: [
			{
				fields: ["id", "name", "rank", "connection_id", "connector_instance_id", "object", "blob_ref"],
				instance_ids: [INTERNAL_A, INTERNAL_B],
				name: "top_artists",
			},
			{
				fields: ["id", "name", "blob_ref"],
				instance_ids: [INTERNAL_A, INTERNAL_B],
				name: "parents",
			},
			{
				fields: ["id", "name", "parent_id", "blob_ref"],
				instance_ids: [INTERNAL_A, INTERNAL_B],
				name: "children",
			},
		],
		subject: { id: PUBLIC_SUBJECT },
		version: "0.1.0",
	};
	introspection.set(CLIENT_TOKEN, {
		active: true,
		authorization_details: [
			{
				access_mode: grant.access_mode,
				purpose_code: grant.purpose_code,
				source: grant.source,
				streams: grant.streams,
				type: "https://pdpp.dev/data-access",
			},
		],
		client_id: CLIENT_ID,
		grant_id: GRANT_ID,
		grant_storage_binding: { connector_id: connectorId },
		iss: ISSUER,
		pdpp: {
			client_id: CLIENT_ID,
			context_kind: "oauth_rar_0_1",
			grant_id: GRANT_ID,
			issued_at: issuedAt,
			source: { id: SOURCE_ID, kind: "connector" },
			source_declaration: { version: "1.0.0" },
			subject_id: OWNER_SUBJECT,
		},
		pdpp_instance_bindings: grant.streams.flatMap((stream) =>
			[CLIENT_A, CLIENT_B].map((instance_id, index) => ({
				instance_id,
				rs_instance: index === 0 ? INTERNAL_A : INTERNAL_B,
				source_id: SOURCE_ID,
				stream: stream.name,
			})),
		),
		pdpp_token_kind: "client",
		subject_id: OWNER_SUBJECT,
	});
	introspection.set(OWNER_TOKEN, {
		active: true,
		client_id: "@owner",
		iss: ISSUER,
		pdpp_instance_bindings: [
			{ instance_id: OWNER_A, rs_instance: INTERNAL_A, source_id: SOURCE_ID },
			{
				instance_id: options.withSecondSource ? OWNER_SECOND_SOURCE : OWNER_B,
				rs_instance: options.withSecondSource
					? INTERNAL_SECOND_SOURCE
					: INTERNAL_B,
				source_id: options.withSecondSource ? SECOND_SOURCE_ID : SOURCE_ID,
			},
		],
		pdpp_token_kind: "owner",
		subject_id: OWNER_SUBJECT,
	});
	const read =
		(authorization: string | undefined) =>
		async (path: string): Promise<Reply> => {
			const response = await fetch(`${rsUrl}${path}`, {
				headers: authorization ? { Authorization: authorization } : {},
			});
			const text = await response.text();
			let body: Record<string, unknown> = {};
			try {
				body = JSON.parse(text) as Record<string, unknown>;
			} catch {
				/* preserve raw body */
			}
			return { body, status: response.status, text };
		};
	const requestRaw = async (
		path: string,
		authorization?: string,
		init: RequestInit = {},
	) => {
		const response = await fetch(`${rsUrl}${path}`, {
			...init,
			headers: {
				...(authorization ? { Authorization: authorization } : {}),
				...init.headers,
			},
		});
		return {
			body: new Uint8Array(await response.arrayBuffer()),
			headers: response.headers,
			status: response.status,
		};
	};
	return {
		client: read(`Bearer ${CLIENT_TOKEN}`),
		owner: read(`Bearer ${OWNER_TOKEN}`),
		request: (path, authorization) => read(authorization)(path),
		registerSource: async (otherConnectorId, otherSourceId) => {
			const otherManifest = structuredClone(manifest) as Record<string, any>;
			otherManifest.connector_id = otherConnectorId;
			otherManifest.connector_key = otherConnectorId;
			otherManifest.manifest_uri = `https://implementations.example/connectors/${otherConnectorId}`;
			otherManifest.source.id = otherSourceId;
			otherManifest.source_declaration.source.id = otherSourceId;
			const reply = await fetch(
				`http://localhost:${startedServer.asPort}/connectors`,
				{
					body: JSON.stringify(otherManifest),
					headers: { "Content-Type": "application/json" },
					method: "POST",
				},
			);
			assert.equal(reply.status, 201, await reply.text());
		},
		requestRaw,
		uploadBlob: async ({
			bytes,
			connectorId: targetConnectorId = connectorId,
			connectorInstanceId,
			recordKey,
			stream,
		}) => {
			const query = new URLSearchParams({
				connector_id: targetConnectorId,
				connector_instance_id: connectorInstanceId,
				record_key: recordKey,
				stream,
			});
			const response = await fetch(`${rsUrl}/v1/blobs?${query}`, {
				body: Buffer.from(bytes),
				headers: {
					Authorization: `Bearer ${OWNER_TOKEN}`,
					"Content-Type": "application/octet-stream",
				},
				method: "POST",
			});
			const text = await response.text();
			assert.equal(response.status, 200, text);
			return JSON.parse(text) as {
				blob_id: string;
				mime_type: string;
				sha256: string;
				size_bytes: number;
			};
		},
		removeOriginBlobBinding: async ({
			blobId,
			connectorInstanceId,
			recordKey,
			stream,
		}) => {
			const params = [blobId, connectorId, connectorInstanceId, stream, recordKey];
			const sql = `DELETE FROM blob_bindings
				WHERE blob_id = ? AND connector_id = ? AND connector_instance_id = ?
				  AND stream = ? AND record_key = ?`;
			let changes: number | null;
			if (isPostgresStorageBackend()) {
				assert.ok(
					guardedPostgresFixture,
					"origin-only mutation requires the parent's admitted disposable PG fixture",
				);
				assert.ok(
					getPostgresPool() === fixturePostgresPool,
					"origin-only mutation must use the fixture's initialized pool",
				);
				let position = 0;
				const result = await postgresQuery(
					sql.replaceAll("?", () => `$${++position}`),
					params,
				);
				changes = result.rowCount;
			} else {
				assert.equal(storageConfig.backend, "sqlite");
				assert.ok(getDb() === fixtureSqliteDb);
				assert.ok(fixtureSqliteDb && "name" in fixtureSqliteDb);
				assert.equal(fixtureSqliteDb.name, ":memory:");
				// REVIEWED-DYNAMIC: Test-only tuple removal must not enter the production query registry.
				changes = execDynamicSqlAcknowledged(sql, params).changes;
			}
			assert.equal(changes, 1, "fixture setup: remove exactly one upload binding");
		},
		seedRecord: async ({
			connectorId: targetConnectorId = connectorId,
			connectorInstanceId,
			data,
			emittedAt,
			key,
			stream,
		}) => {
			await ingestRecord(
				{
					connector_id: targetConnectorId,
					connector_instance_id: connectorInstanceId,
				},
				{
					data,
					emitted_at: emittedAt ?? "2026-03-03T00:00:00Z",
					key,
					stream,
				},
			);
		},
		deleteRecord: async ({
			connectorId: targetConnectorId = connectorId,
			connectorInstanceId,
			key,
			stream,
		}) => {
			await deleteRecord(
				{
					connector_id: targetConnectorId,
					connector_instance_id: connectorInstanceId,
				},
				stream,
				key,
			);
		},
		introspection,
		store,
	};
}

export function assertNoInternalIds(text: string): void {
	assert.ok(!text.includes(INTERNAL_A), "response exposed stored instance A");
	assert.ok(!text.includes(INTERNAL_B), "response exposed stored instance B");
}
