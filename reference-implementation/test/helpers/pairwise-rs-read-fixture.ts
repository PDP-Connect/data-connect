// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import type { TestContext } from "node:test";

import type { RunBlobUploadCredentialRegistry } from "../../server/run-blob-upload-credentials.ts";
import { withTemporaryPostgresDatabase } from "./postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./postgres-test-urls.ts";
import {
	TEST_INTROSPECTION_SERVER_OPTS,
	TEST_RS_INTROSPECTION_CREDENTIALS,
} from "./introspection-test-credentials.ts";

const { basicIntrospectionAuthorization } = await import(
	"../../server/introspection-http.ts"
);
const { startServer } = await import("../../server/index.ts");
export const { ingestRecord } = await import("../../server/records.ts");
const { createRequestConnectorInstanceStore } = await import(
	"../../server/request-store-factories.ts"
);
const { getConnectorManifest, registerConnector } = await import("../../server/auth.ts");
const { createConnectorInstallService, createConnectorInstallStore, inspectActiveConnector } =
	await import("../../server/connector-install/index.ts");
const { closePostgresStorage } = await import("../../server/postgres-storage.ts");
const { configureSemanticBackend, getSemanticBackend, makeStubBackend } =
	await import("../../server/search-semantic.ts");

export const INTERNAL_A = "cin_pairwise_detail_a";
export const INTERNAL_B = "cin_pairwise_detail_b";
export const INTERNAL_C = "cin_pairwise_detail_c";
export const INTERNAL_FOREIGN = "cin_pairwise_detail_foreign_owner";
export const INTERNAL_INACTIVE = "cin_pairwise_detail_inactive";
export const CLIENT_A = "inst_v1_pairwise_client_a";
export const CLIENT_B = "inst_v1_pairwise_client_b";
export const OWNER_A = "inst_v1_pairwise_owner_a";
export const OWNER_B = "inst_v1_pairwise_owner_b";
export const OWNER_C = "owner-instance-c";
export const CONNECTOR_ID = "pairwise-detail-fixture";
export const SOURCE_ID = "https://sources.example/records/pairwise-detail-fixture";
export const ISSUER = "https://as.pairwise-detail.example";
export const CLIENT_ID = "pairwise_detail_client";
export const CLIENT_TOKEN = "pairwise-detail-client-token";
export const OWNER_TOKEN = "pairwise-detail-owner-token";
export const OWNER_SUBJECT = "pairwise_detail_owner_internal";
export const PUBLIC_SUBJECT = "pairwise_detail_subject_public";
export const GRANT_ID = "pairwise_detail_grant";

let fixtureSequence = 0;

/** Same owned temporary database helper used by the other two-store fixtures. */
async function acquireFixtureDatabase() {
	if (!configuredPostgresTestUrl) return { backend: "sqlite" as const, release: async () => {} };
	let resolveReady!: (url: string) => void;
	let rejectReady!: (error: unknown) => void;
	const ready = new Promise<string>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
	let resolveDone!: () => void;
	const done = new Promise<void>(resolve => { resolveDone = resolve; });
	const lifetime = withTemporaryPostgresDatabase({
		connectionString: configuredPostgresTestUrl,
		databaseName: `pdpp_test_pairwise_read_${process.pid}_${++fixtureSequence}`,
		closeConnections: closePostgresStorage,
	}, async databaseUrl => {
		resolveReady(databaseUrl);
		await done;
	});
	void lifetime.catch(rejectReady);
	const databaseUrl = await ready;
	return { backend: "postgres" as const, databaseUrl, release: async () => { resolveDone(); await lifetime; } };
}

export type Reply = { status: number; text: string; body: Record<string, unknown>; headers: string };
export type Fixture = {
	asUrl: string;
	backend: "sqlite" | "postgres";
	client: (path: string) => Promise<Reply>;
	owner: (path: string) => Promise<Reply>;
	request: (path: string, authorization?: string) => Promise<Reply>;
	/** The address of the resource server, for a request that needs its own method or headers. */
	rsUrl: string;
	rsServer: Awaited<ReturnType<typeof startServer>>["rsServer"];
	registerSource: (connectorId: string, sourceId: string) => Promise<void>;
	/** Publishes the next version of this source's declaration, with `change` made to its streams. */
	redeclare: (
		change: (streams: Record<string, any>[]) => void, // eslint-disable-line @typescript-eslint/no-explicit-any
		/** Publish as an install does: the repair of stored columns is only queued. */
		options?: { repairLater?: boolean },
	) => Promise<void>;
	introspection: Map<string, Record<string, unknown>>;
	store: ReturnType<typeof createRequestConnectorInstanceStore>;
	/** Restore the process-global semantic backend this fixture stubbed; idempotent, safe per case. */
	restoreSemanticBackend: () => void;
};

export async function makeFixture(
	t: TestContext,
	options: {
		ownerAuthPassword?: string;
		groupedCounts?: boolean;
		connectorKey?: string;
		installedDeclaration?: "active" | "retained" | "missing";
		/** Adds a stream, `attachments`, whose records carry a `blob_ref`, and grants it on both instances. */
		withBlobStream?: boolean;
		blobUploadCredentials?: RunBlobUploadCredentialRegistry;
		/** Adds `mentions`, whose records carry a `resource_ref` in `target`, and `pairs`, whose key has two parts; grants both. */
		withReferenceStream?: boolean;
		/** Declares the members of that `resource_ref`, so a change session follows the links. */
		declaredReference?: boolean;
		/** Declares `name` of `top_artists` for search by word and by meaning. */
		searchableNames?: boolean;
		/** Also declares `image_url` for both searches and adds a date, `updated_at`; no grant lists either. */
		searchableHiddenFields?: boolean;
		/** Adds a declared stream, `folders`, that no grant lists. */
		withUngrantedStream?: boolean;
		/** Advertises lexical search with cross_stream disabled, so streams[] is required. */
		lexicalCrossStreamDisabled?: boolean;
		/** Advertises semantic search with cross_stream disabled (stub backend), so streams[] is required. */
		semanticCrossStreamDisabled?: boolean;
		/** Advertises lexical cross_stream enabled, pinning the hybrid either-capability gate. */
		lexicalCrossStreamEnabled?: boolean;
	} = {},
): Promise<Fixture> {
	const connectorId = options.connectorKey ?? CONNECTOR_ID;
	const declaration = JSON.parse(
		readFileSync(
			join(import.meta.dirname, "../seam-spike/fixtures/pr89/source.json"),
			"utf8",
		),
	) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
	declaration.source.id = SOURCE_ID;
	declaration.streams = [
		declaration.streams.find(
			(stream: { name: string }) => stream.name === "top_artists",
		),
	];
	declaration.streams[0].query = {
		aggregations: { count: true, ...(options.groupedCounts && { group_by: ["rank"] }) },
		...(options.searchableNames ? { search: { lexical_fields: ["name"], semantic_fields: ["name"] } } : {}),
	};
	declaration.streams[0].schema.properties.rank = { type: "integer" };
	if (options.searchableHiddenFields) {
		const fields = ["name", "image_url"];
		declaration.streams[0].query.search = { lexical_fields: fields, semantic_fields: fields };
		declaration.streams[0].schema.properties.image_url = { type: "string" };
		declaration.streams[0].schema.properties.updated_at = { type: "string" };
	}
	// Application payload fields named like identity selectors must survive projection.
	declaration.streams[0].schema.properties.connection_id = { type: "string" };
	declaration.streams[0].schema.properties.connector_instance_id = { type: "string" };
	declaration.streams[0].schema.properties.object = {
		properties: { connection_id: { type: "string" } },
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
				properties: { id: { type: "string" }, name: { type: "string" } },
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
					parent_id: { type: "string" },
				},
				required: ["id", "parent_id"],
				type: "object",
			},
			selection: { fields: true, resources: true },
			semantics: "mutable_state",
		},
	);
	if (options.withUngrantedStream) {
		declaration.streams.push({
			name: "folders",
			primary_key: ["id"],
			schema: { properties: { id: { type: "string" }, title: { type: "string" } }, required: ["id"], type: "object" },
			selection: { fields: true, resources: true },
			semantics: "mutable_state",
		});
	}
	if (options.withReferenceStream) {
		const member = { type: "string" };
		const members = { record_id: member, source_id: member, stream: member };
		const target = { type: "object", ...(options.declaredReference && { properties: members }) };
		declaration.streams.push({
			name: "mentions",
			primary_key: ["id"],
			schema: { properties: { id: { type: "string" }, target }, required: ["id"], type: "object" },
			selection: { fields: true, resources: true },
			semantics: "mutable_state",
		});
		declaration.streams.push({
			name: "pairs",
			primary_key: ["left", "right"],
			schema: { properties: { left: member, right: member }, required: ["left", "right"], type: "object" },
			selection: { fields: true, resources: true },
			semantics: "mutable_state",
		});
	}
	if (options.withBlobStream) {
		declaration.streams.push({
			name: "attachments",
			primary_key: ["id"],
			schema: {
				properties: {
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
					id: { type: "string" },
				},
				required: ["id"],
				type: "object",
			},
			selection: { fields: true, resources: true },
			semantics: "mutable_state",
		});
	}
	const { source, ...legacyDeclaration } = declaration;
	const legacyManifest = {
		...legacyDeclaration,
		connector_id: connectorId,
		connector_key: connectorId,
		display_name: "Pairwise detail fixture",
		manifest_uri: `https://implementations.example/connectors/${connectorId}`,
		version: "1.0.0",
	};
	const manifest: Record<string, any> = { ...legacyManifest, source, source_declaration: declaration }; // eslint-disable-line @typescript-eslint/no-explicit-any
	let declarations = 0;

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
	// eslint-disable-next-line prefer-const -- assigned after the `t.after` closure that reads it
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
	let database: Awaited<ReturnType<typeof acquireFixtureDatabase>> | undefined = undefined;
	t.after(async () => {
		try {
			if (server) {
				server.asServer.closeAllConnections();
				server.rsServer.closeAllConnections();
				await Promise.allSettled([
					new Promise<void>((resolve) => server!.asServer.close(() => resolve())),
					new Promise<void>((resolve) => server!.rsServer.close(() => resolve())),
				]);
			}
		} finally {
			await database?.release();
		}
	});
	database = await acquireFixtureDatabase();
	// The stub is process-global: expose an idempotent restore so a test creating several fixtures
	// restores per case (finally) instead of stacking t.after hooks whose captures are already the stub.
	// t.after remains only as a safety net for callers that never restore.
	let restoreSemanticBackend = () => {};
	if (options.semanticCrossStreamDisabled) {
		const previousBackend = getSemanticBackend();
		configureSemanticBackend(makeStubBackend());
		let restored = false;
		restoreSemanticBackend = () => {
			if (restored) return;
			restored = true;
			configureSemanticBackend(previousBackend);
		};
		t.after(restoreSemanticBackend);
	}
	const startedServer = (await startServer({
		asIssuer: ISSUER,
		...(options.blobUploadCredentials ? { blobUploadCredentials: options.blobUploadCredentials } : {}),
		asPort: 0,
		dbPath: ":memory:",
		storageBackend: database.backend,
		...(database.backend === "postgres" ? { databaseUrl: database.databaseUrl } : {}),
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
		...(options.ownerAuthPassword && { ownerAuthPassword: options.ownerAuthPassword }),
		resolveIntrospectionAudience: () => rsUrl || null,
		resolveIntrospectionIssuer: () => ISSUER,
		rsIntrospectionEndpoint: `http://127.0.0.1:${introspectionPort}/introspect`,
		rsPort: 0,
		...(options.lexicalCrossStreamDisabled || options.lexicalCrossStreamEnabled ? { lexicalRetrievalCapability: { cross_stream: !options.lexicalCrossStreamDisabled, default_limit: 25, endpoint: "/v1/search", max_limit: 100, snippets: true, supported: true } } : {}),
		...(options.semanticCrossStreamDisabled ? { semanticRetrievalCapability: { cross_stream: false, default_limit: 25, dimensions: 64, distance_metric: "cosine", endpoint: "/v1/search/semantic", index_state: "built", lexical_blending: false, max_limit: 100, model: "test-model", query_input: "text", snippets: true, stability: "experimental", supported: true } } : {}),
		...TEST_INTROSPECTION_SERVER_OPTS,
	} as Parameters<typeof startServer>[0])) as NonNullable<typeof server>;
	server = startedServer;
	rsUrl = `http://localhost:${startedServer.rsPort}`;
	if (options.ownerAuthPassword) {
		await registerConnector(manifest);
	} else {
		const registration = await fetch(
			`http://localhost:${startedServer.asPort}/connectors`,
			{
				body: JSON.stringify(options.installedDeclaration && options.installedDeclaration !== "retained" ? legacyManifest : manifest),
				headers: { "Content-Type": "application/json" },
				method: "POST",
			},
		);
		assert.equal(registration.status, 201, await registration.text());
	}

	if (options.installedDeclaration) {
		const dataDir = process.env.PDPP_DATA_DIR;
		assert.ok(dataDir, "install fixture must use a test-owned data directory");
		const digest = `sha256:${"1".repeat(64)}`;
		const configDigest = `sha256:${"2".repeat(64)}`;
		const installStore = createConnectorInstallStore();
		const service = createConnectorInstallService({
			catalogLoader: async () => [{
				bindings: {},
				config_digest: configDigest,
				connector_id: connectorId,
				connector_key: connectorId,
				digest,
				latest: true,
				tier: "supported",
				version: manifest.version,
			}],
			dataDir,
			installArtifact: (root) => {
				mkdirSync(join(root, "profile"), { recursive: true });
				mkdirSync(join(root, "dist"), { recursive: true });
				writeFileSync(join(root, "profile", "collection-profile.json"), JSON.stringify(legacyManifest));
				writeFileSync(join(root, "dist", "collection-profile.mjs"), "export {};\n");
				writeFileSync(join(root, "provenance.json"), "{}\n");
				if (options.installedDeclaration === "active") {
					const sidecar = JSON.stringify(declaration);
					writeFileSync(join(root, "source-declaration.json"), sidecar);
					return {
						configDigest,
						sourceDeclarationSha256: `sha256:${createHash("sha256").update(sidecar).digest("hex")}`,
					};
				}
				return configDigest;
			},
			// The registry row was seeded separately to represent a previously admitted source.
			registerManifest: async () => {},
			store: installStore,
		});
		await service.install(connectorId, digest);
		const inspected = await inspectActiveConnector(installStore, connectorId);
		assert.equal(inspected.status, "active", JSON.stringify(inspected));
		assert.equal(
			Object.hasOwn(inspected.record.manifest, "source_declaration"),
			options.installedDeclaration === "active",
		);
		const registeredDeclaration = (await getConnectorManifest(connectorId))?.source_declaration;
		if (options.installedDeclaration === "retained") {
			assert.partialDeepStrictEqual(registeredDeclaration, { source: { id: SOURCE_ID } });
		} else {
			assert.equal(registeredDeclaration, undefined);
		}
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
	const blobStreamGrants = options.withBlobStream
		? [{ fields: ["id", "blob_ref"], required_fields: ["id"], instance_ids: [INTERNAL_A, INTERNAL_B], name: "attachments" }]
		: [];
	const referenceStreamGrants = options.withReferenceStream
		? [
				{ fields: ["id", "target"], required_fields: ["id"], instance_ids: [INTERNAL_A, INTERNAL_B], name: "mentions" },
				{ fields: ["left", "right"], required_fields: ["left", "right"], instance_ids: [INTERNAL_A, INTERNAL_B], name: "pairs" },
			]
		: [];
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
				fields: ["id", "name", "rank", "connection_id", "connector_instance_id", "object"],
				required_fields: ["id"],
				instance_ids: [INTERNAL_A, INTERNAL_B],
				name: "top_artists",
			},
			{
				fields: ["id", "name"],
				required_fields: ["id"],
				instance_ids: [INTERNAL_A, INTERNAL_B],
				name: "parents",
			},
			{
				fields: ["id", "name", "parent_id"],
				required_fields: ["id", "parent_id"],
				instance_ids: [INTERNAL_A, INTERNAL_B],
				name: "children",
			},
			...blobStreamGrants,
			...referenceStreamGrants,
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
			{ instance_id: OWNER_B, rs_instance: INTERNAL_B, source_id: SOURCE_ID },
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
			return { body, headers: JSON.stringify([...response.headers]), status: response.status, text };
		};
	return {
		asUrl: `http://localhost:${startedServer.asPort}`,
		backend: database.backend,
		client: read(`Bearer ${CLIENT_TOKEN}`),
		owner: read(`Bearer ${OWNER_TOKEN}`),
		request: (path, authorization) => read(authorization)(path),
		rsServer: startedServer.rsServer,
		rsUrl,
		registerSource: async (otherConnectorId, otherSourceId) => {
			const otherManifest = structuredClone(manifest) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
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
		redeclare: async (change, { repairLater = false } = {}) => {
			change(declaration.streams as Record<string, unknown>[]);
			manifest.version = `1.0.${(declarations += 1)}`;
			declaration.declaration_version = manifest.version;
			manifest.streams = declaration.streams;
			if (repairLater) {
				await registerConnector(manifest, { queueDerivedRepair: true, skipDerivedRepair: true });
				return;
			}
			const reply = await fetch(`http://localhost:${startedServer.asPort}/connectors`, {
				body: JSON.stringify(manifest),
				headers: { "Content-Type": "application/json" },
				method: "POST",
			});
			assert.equal(reply.status, 201, await reply.text());
		},
		introspection,
		store,
		restoreSemanticBackend,
	};
}

export function assertNoInternalIds(text: string): void {
	assert.ok(!text.includes(INTERNAL_A), "response exposed stored instance A");
	assert.ok(!text.includes(INTERNAL_B), "response exposed stored instance B");
}
