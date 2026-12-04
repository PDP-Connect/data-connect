// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Opening one record with `expand[]=<relation>` must read its child rows by key, not by walking the child stream.
 *
 * Production incident: opening one Gmail message took 17 to 20 seconds on an instance with about 400,000 Gmail
 * records. Reading the message alone took 0.06 s; adding `expand[]=message_bodies` took 2.5 to 6 s, because the
 * child lookup `record_json->>'message_id' = ANY(...)` had no index and read every message body.
 *
 * The test plans the exact statement the expansion sends (`__buildPostgresExpansionQueryForTest`) over a child
 * stream far larger than the one parent's children, once before and once after the relationship-key index is built.
 * It asserts the plan, not wall-clock time: before the index the plan reads the stream's rows and discards almost
 * all of them; after it the plan probes the index and reads only the parent's rows.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { registerConnector } from "../server/auth.ts";
import { closeDb, initDb } from "../server/db.ts";
import { __buildPostgresExpansionQueryForTest } from "../server/postgres-records.ts";
import {
	createRelationKeyIndexMaintainer,
	ensurePostgresRelationKeyIndex,
	relationKeyFieldsFromManifests,
	relationKeyIndexName,
} from "../server/postgres-relation-key-indexes.ts";
import {
	closePostgresStorage,
	initPostgresStorage,
	postgresQuery,
} from "../server/postgres-storage.ts";
import { getRecord as _getRecord, ingestRecord } from "../server/records.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { withFixtureSourceDeclaration } from "./helpers/fixture-source-declaration.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

test("relationKeyFieldsFromManifests lists each declared foreign key once, in a stable order", () => {
	const fields = relationKeyFieldsFromManifests([
		{
			streams: [
				{
					relationships: [
						{ foreign_key: "message_id" },
						{ foreign_key: "account_id" },
						{ foreign_key: "" },
						{},
					],
				},
				{ relationships: undefined },
			],
		},
		{ streams: [{ relationships: [{ foreign_key: "message_id" }] }] },
		{},
	]);
	assert.deepEqual(fields, ["account_id", "message_id"]);
});

test("relationKeyIndexName is a safe, bounded identifier that differs per field", () => {
	const names = [
		"message_id",
		"message-id",
		"Message ID",
		"a".repeat(200),
		"ünï",
		"o'brien",
	].map(relationKeyIndexName);
	for (const name of names) {
		assert.match(name, /^idx_pg_records_relkey_[a-z0-9_]+$/);
		assert.ok(name.length <= 63, `${name} is ${name.length} characters`);
	}
	assert.equal(new Set(names).size, names.length);
	assert.equal(
		relationKeyIndexName("message_id"),
		relationKeyIndexName("message_id"),
	);
});

test("the maintainer builds each declared field once, retries a failed build, and joins overlapping runs", async () => {
	const built: string[] = [];
	let failNext = true;
	let release: () => void = () => undefined;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const maintainer = createRelationKeyIndexMaintainer({
		ensureIndex: async (field) => {
			await gate;
			if (field === "b_id" && failNext) {
				failNext = false;
				throw new Error("build interrupted");
			}
			built.push(field);
		},
		listManifests: async () => [
			{
				streams: [
					{ relationships: [{ foreign_key: "b_id" }, { foreign_key: "a_id" }] },
				],
			},
		],
		log: () => undefined,
	});
	const first = maintainer.run();
	const overlapping = maintainer.run();
	assert.equal(
		first,
		overlapping,
		"a run in flight is joined, not started twice",
	);
	release();
	await assert.rejects(first, /build interrupted/);
	assert.deepEqual(built, ["a_id"]);
	await maintainer.run();
	assert.deepEqual(
		built,
		["a_id", "b_id"],
		"the failed field is retried and the built one is not rebuilt",
	);
	await maintainer.run();
	assert.deepEqual(built, ["a_id", "b_id"]);
});

const POSTGRES_URL = dedicatedPostgresTestUrl(configuredPostgresTestUrl);

interface PlanNode {
	"Index Name"?: string;
	"Node Type": string;
	"Plan Rows"?: number;
	Plans?: PlanNode[];
	"Relation Name"?: string;
}

function planNodes(node: PlanNode): PlanNode[] {
	return [node, ...(node.Plans ?? []).flatMap(planNodes)];
}

if (POSTGRES_URL) {
	test("expand[] reads child rows through the relationship-key index", async (t) => {
		const suffix = `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
		const connectorId = `pg_relkey_${suffix}`;
		const parentStream = "messages";
		const childStream = "message_bodies";
		const manifest = withFixtureSourceDeclaration(
			{
				capabilities: { human_interaction: [] },
				connector_id: connectorId,
				display_name: "Relationship key index test",
				manifest_uri: `https://registry.pdpp.dev/connectors/${connectorId}`,
				protocol_version: "0.1.0",
				streams: [
					{
						consent_time_field: "received_at",
						cursor_field: "received_at",
						name: parentStream,
						primary_key: ["id"],
						query: { expand: [{ name: "message_bodies" }] },
						relationships: [
							{
								cardinality: "has_one",
								foreign_key: "message_id",
								name: "message_bodies",
								stream: childStream,
							},
						],
						schema: {
							properties: {
								id: { type: "string" },
								message_id: { type: "string" },
								received_at: { format: "date-time", type: "string" },
							},
							required: ["id"],
							type: "object",
						},
						selection: { fields: true, resources: false },
						semantics: "append_only",
					},
					{
						consent_time_field: "received_at",
						cursor_field: "received_at",
						name: childStream,
						primary_key: ["id"],
						relationships: [
							{
								cardinality: "has_one",
								foreign_key: "message_id",
								name: "message",
								stream: parentStream,
							},
						],
						schema: {
							properties: {
								body_text: { type: "string" },
								id: { type: "string" },
								message_id: { type: "string" },
								received_at: { format: "date-time", type: "string" },
							},
							required: ["id", "message_id"],
							type: "object",
						},
						selection: { fields: true, resources: false },
						semantics: "append_only",
					},
				],
				version: "1.0.0",
			},
			{ sourceId: `https://registry.pdpp.dev/connectors/${connectorId}` },
		);
		const grant = {
			streams: [
				{ fields: ["id", "received_at"], name: parentStream },
				{
					fields: ["id", "message_id", "body_text", "received_at"],
					name: childStream,
				},
			],
		};

		initDb(":memory:");
		await initPostgresStorage({
			backend: "postgres",
			databaseUrl: POSTGRES_URL,
		});
		t.after(async () => {
			try {
				await postgresQuery(
					`DELETE FROM record_changes WHERE connector_id = $1;
           DELETE FROM records WHERE connector_id = $1;
           DELETE FROM version_counter WHERE connector_id = $1;
           DELETE FROM connector_instances WHERE connector_id = $1;
           DELETE FROM connectors WHERE connector_id = $1;`,
					[connectorId],
				);
			} catch {
				/* intentional: cleanup is best-effort */
			}
			await closePostgresStorage();
			closeDb();
		});
		await registerConnector(manifest);

		await ingestRecord(connectorId, {
			data: { id: "m_target", received_at: "2026-02-01T00:00:00Z" },
			key: "m_target",
			stream: parentStream,
		});
		await ingestRecord(connectorId, {
			data: {
				body_text: "the body",
				id: "b_target",
				message_id: "m_target",
				received_at: "2026-02-01T00:00:00Z",
			},
			key: "b_target",
			stream: childStream,
		});
		const instance = await postgresQuery(
			`SELECT DISTINCT connector_instance_id FROM records WHERE connector_id = $1`,
			[connectorId],
		);
		const connectorInstanceId = String(instance.rows[0]?.connector_instance_id);
		// Many other messages' bodies, so a walk over the child stream is far larger than the one parent's child.
		const fillerRows = 30_000;
		await postgresQuery(
			`INSERT INTO records (connector_id, connector_instance_id, stream, record_key, record_json, emitted_at, primary_key_text)
       SELECT $1, $2, $3, 'b_' || n, jsonb_build_object('id', 'b_' || n, 'message_id', 'm_' || n, 'body_text', repeat('x', 200)), '2026-01-01T00:00:00Z', 'b_' || n
         FROM generate_series(1, $4::int) AS n`,
			[connectorId, connectorInstanceId, childStream, fillerRows],
		);
		await postgresQuery("ANALYZE records");

		const planExpansion = async () => {
			const { params, sql } = __buildPostgresExpansionQueryForTest({
				connectorInstanceId,
				grant,
				manifest: manifest as never,
				parentKeys: ["m_target"],
				relation: "message_bodies",
				stream: parentStream,
			});
			const explained = await postgresQuery(
				`EXPLAIN (FORMAT JSON) ${sql}`,
				params,
			);
			const [{ Plan }] = Object.values(explained.rows[0] ?? {})[0] as [
				{ Plan: PlanNode },
			];
			return planNodes(Plan).filter(
				(node) => node["Relation Name"] === "records",
			);
		};
		const indexName = relationKeyIndexName("message_id");

		await t.test(
			"without the index the expansion plans a scan of the child stream",
			async () => {
				const scans = await planExpansion();
				assert.ok(scans.length > 0, "the plan reads records");
				assert.ok(
					scans.every((node) => node["Index Name"] !== indexName),
					"no relationship-key index exists yet",
				);
				assert.ok(
					scans.some(
						(node) =>
							(node["Plan Rows"] ?? 0) > 1 || node["Node Type"] === "Seq Scan",
					),
					`the plan reads many rows to find one: ${JSON.stringify(scans)}`,
				);
			},
		);

		await t.test(
			"with the index the expansion probes the index and reads only the parent's rows",
			async () => {
				await ensurePostgresRelationKeyIndex("message_id");
				await postgresQuery("ANALYZE records");
				const scans = await planExpansion();
				assert.ok(
					scans.some((node) => node["Index Name"] === indexName),
					`the plan uses ${indexName}: ${JSON.stringify(scans)}`,
				);
				assert.ok(
					scans.every((node) => node["Node Type"] !== "Seq Scan"),
					`the plan does not scan records: ${JSON.stringify(scans)}`,
				);
			},
		);

		await t.test(
			"building the index again is a no-op, and an invalid index is rebuilt",
			async () => {
				await ensurePostgresRelationKeyIndex("message_id");
				await postgresQuery(
					"UPDATE pg_index SET indisvalid = false WHERE indexrelid = to_regclass($1)",
					[indexName],
				);
				await ensurePostgresRelationKeyIndex("message_id");
				const state = await postgresQuery(
					"SELECT indisvalid FROM pg_index WHERE indexrelid = to_regclass($1)",
					[indexName],
				);
				assert.equal(state.rows[0]?.indisvalid, true);
			},
		);

		await t.test(
			"the record read returns the same child as before the index existed",
			async () => {
				const record = (await _getRecord(
					connectorId,
					parentStream,
					"m_target",
					grant,
					manifest,
					{
						expand: "message_bodies",
					},
				)) as {
					expanded?: {
						message_bodies?: {
							id: string;
							data?: Record<string, unknown>;
						} | null;
					};
				};
				assert.equal(record.expanded?.message_bodies?.id, "b_target");
				assert.equal(
					record.expanded?.message_bodies?.data?.body_text,
					"the body",
				);
			},
		);
	});
}
