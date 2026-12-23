// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Only removing the connection forgets an owner's delete. Every other clearing keeps it: the owner's reset of a stream,
 * and the two that run by themselves when a manifest changes at start-up.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { detectMismatches } from "../scripts/repair/record-current-projection-repair.ts";
import { getConnectorManifest } from "../server/auth.ts";
import { installedConnectorManifestRegistration } from "../server/connector-install/manifest-registration.ts";
import { REGISTRY_CONNECTOR_PREFIX } from "../server/connector-key.ts";
import { systemScope } from "../server/person-scope.ts";
import { reconcilePolyfillManifests } from "../server/polyfill-manifest-reconcile.ts";
import { getPostgresPool } from "../server/postgres-storage.ts";
import { ingestRecord } from "../server/records.ts";
import { getConnectorSummaryForRoute } from "../server/ref-control.ts";
import { createRequestConnectorInstanceStore } from "../server/request-store-factories.ts";
import {
	rebuildRetainedSize,
	reconcileDirtyRetainedSize,
} from "../server/retained-size-read-model.ts";
import { getDefaultConnectorAttentionStore } from "../server/stores/connector-attention-store.ts";
import { detectCurrentProjectionDrift } from "./helpers/current-projection-invariant.ts";
import {
	BACKENDS,
	type Harness,
	ownerClient as owner,
	placesHolding,
	STREAM,
	skipUnavailable,
	withOwnerDeleteHarness,
} from "./helpers/owner-delete-harness.ts";

const TIME = "2026-03-01T00:00:00Z";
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

function record(body: string): Record<string, unknown> {
	return { body, sortkey: "a", time: TIME };
}

function line(id: string, body: string): string {
	return JSON.stringify({ data: { id, ...record(body) }, key: id });
}

type Manifest = Record<string, unknown> & {
	capabilities?: Record<string, unknown>;
	version?: string;
};

/** Start-up reconciliation of the harness connector against `shipped`, with `fixture` as its reference fixture. */
async function reconcile(
	shipped: Manifest,
	fixture: Manifest | null,
): Promise<void> {
	const root = mkdtempSync(join(tmpdir(), "pdpp-owner-delete-reset-"));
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
		assert.equal(summary.updated, 1, logged.join("\n"));
	} finally {
		rmSync(root, { force: true, recursive: true });
	}
}

/** The persisted manifest as a shipped one would carry it, without the block the server generates. */
async function persistedManifest(harness: Harness): Promise<Manifest> {
	const manifest = (await getConnectorManifest(
		harness.connectorId,
	)) as Manifest;
	Reflect.deleteProperty(manifest, "source_declaration");
	return manifest;
}

/** A connector update that changes how the source names its records. */
async function raiseIdentityGeneration(
	harness: Harness,
	generation = 1,
): Promise<void> {
	const persisted = await persistedManifest(harness);
	await reconcile(
		{
			...persisted,
			// Published manifests name themselves by the registry's URL; what is stored has the short key.
			connector_id: `${REGISTRY_CONNECTOR_PREFIX}${harness.connectorId}`,
			connector_key: harness.connectorId,
			capabilities: {
				...persisted.capabilities,
				record_identity: { generation },
			},
		},
		null,
	);
}

async function resetStream(harness: Harness): Promise<void> {
	const token = await harness.ownerToken();
	const response = await fetch(
		`${harness.rsUrl}/v1/streams/${STREAM}/records?${scopeQuery(harness)}`,
		{ headers: { Authorization: `Bearer ${token}` }, method: "DELETE" },
	);
	assert.ok(response.ok, await response.text());
}

/** Every way records are cleared while the connection stays. */
const CLEARINGS: Array<[string, (harness: Harness) => Promise<void>]> = [
	["the owner's reset of the stream", resetStream],
	["an update that renames the records", raiseIdentityGeneration],
	[
		"an update that replaces a demo manifest",
		async (harness) => {
			const persisted = await persistedManifest(harness);
			await reconcile({ ...persisted, version: "99.0.0" }, persisted);
		},
	],
];

function scopeQuery(harness: Harness, instance = harness.instanceId): string {
	return `connector_id=${encodeURIComponent(harness.connectorId)}&connector_instance_id=${instance}`;
}

async function read(
	harness: Harness,
	token: string,
	query = "",
	instance?: string,
): Promise<{ ids: string[]; next: string; status: number }> {
	const { body, status } = await harness.request(
		`${harness.rsUrl}/v1/streams/${STREAM}/records?${scopeQuery(harness, instance)}${query}`,
		token,
	);
	return {
		ids: (body.data ?? []).map((entry) => entry.id).sort(),
		next: body.next_changes_since,
		status,
	};
}

/** Totals of the stored size figures of the connection. A stream with no row counts as zero. */
async function totals(harness: Harness): Promise<Record<string, number>> {
	const sums: Record<string, number> = {};
	for (const table of ["retained_size_stream", "retained_size_connection"]) {
		const rows = await harness.sql(
			`SELECT * FROM ${table} WHERE connector_instance_id = ?`,
			[harness.instanceId],
		);
		for (const column of SIZE_COLUMNS) {
			sums[`${table}.${column}`] = rows.reduce(
				(sum, row) => sum + Number(row[column] ?? 0),
				0,
			);
		}
	}
	return sums;
}

async function assertSizesMatchRemeasurement(harness: Harness): Promise<void> {
	await harness.drain();
	await reconcileDirtyRetainedSize(systemScope("test: refresh dirty rows"));
	const kept = await totals(harness);
	await rebuildRetainedSize();
	assert.deepEqual(kept, await totals(harness));
}

for (const backend of BACKENDS) {
	for (const [clearing, clear] of CLEARINGS) {
		test(`an owner's delete survives ${clearing} (${backend})`, {
			skip: skipUnavailable(backend),
			timeout: 180_000,
		}, async () => {
			await withOwnerDeleteHarness(backend, async (harness) => {
				const app = await owner(harness);
				const token = await harness.ownerToken();
				await app.sync([line("r1", "rq1zvdeletedmarker"), line("r2", "two")]);
				await app.upload("r1", "rq1zvfilemarker");
				await harness.drain();
				assert.equal(await app.delete("r1"), 204);
				await harness.drain();
				const before = await read(harness, token, "&changes_since=beginning");

				await clear(harness);

				// The source sends everything again: the deleted record, its file, a refused copy of it, and others.
				assert.deepEqual(
					await app.sync([
						line("r1", "rq1zvdeletedmarker"),
						line("r2", "two"),
						line("r3", "three"),
					]),
					{ accepted: 3, rejected: 0 },
				);
				await app.upload("r1", "rq1zvfilemarker");
				await app.sync([
					JSON.stringify({
						data: { id: "r1", ...record("rq1zvrefusedmarker") },
						key: 7,
					}),
				]);
				await harness.drain();

				assert.deepEqual((await read(harness, token)).ids, ["r2", "r3"]);
				const fresh = await read(harness, token, "&changes_since=beginning");
				assert.deepEqual(fresh.ids, ["r2", "r3"]);
				// A token from before the clearing starts over; one from after it continues without the record.
				assert.equal(
					(await read(harness, token, `&changes_since=${before.next}`)).status,
					410,
				);
				await app.sync([line("r4", "four")]);
				const later = await read(
					harness,
					token,
					`&changes_since=${fresh.next}`,
				);
				assert.deepEqual(later.ids, ["r4"]);
				for (const marker of [
					"rq1zvdeletedmarker",
					"rq1zvfilemarker",
					"rq1zvrefusedmarker",
				]) {
					assert.deepEqual(await placesHolding(harness, marker), [], marker);
				}
				assert.equal(await app.delete("r1"), 404);
				await assertSizesMatchRemeasurement(harness);
				if (harness.backend === "postgres") {
					assert.deepEqual(
						await detectMismatches({
							connectorInstanceId: harness.instanceId,
							limit: null,
							pool: getPostgresPool(),
							recordKey: null,
							stream: STREAM,
						}),
						[],
					);
				} else {
					assert.deepEqual(detectCurrentProjectionDrift(), []);
				}
			});
		});
	}

	test(`sizes are right after clearing a stream that held only a deleted record (${backend})`, {
		skip: skipUnavailable(backend),
		timeout: 120_000,
	}, async () => {
		await withOwnerDeleteHarness(backend, async (harness) => {
			const app = await owner(harness);
			await app.sync([line("r1", "one")]);
			assert.equal(await app.delete("r1"), 204);
			await harness.drain();
			await rebuildRetainedSize();

			await resetStream(harness);

			await assertSizesMatchRemeasurement(harness);
			await app.sync([line("r1", "one")]);
			assert.deepEqual(
				(await read(harness, await harness.ownerToken())).ids,
				[],
			);
		});
	});

	test(`an update that renames records tells the owner once, only if they deleted some (${backend})`, {
		skip: skipUnavailable(backend),
		timeout: 180_000,
	}, async () => {
		await withOwnerDeleteHarness(backend, async (harness) => {
			const app = await owner(harness);
			const notices = async () =>
				(
					await getDefaultConnectorAttentionStore().listOpenAttentionForConnection(
						{
							connectorId: harness.connectorId,
							connectorInstanceId: harness.instanceId,
						},
					)
				).map((entry) => entry?.metadata);
			const summary = async () =>
				(await getConnectorSummaryForRoute(harness.instanceId)) as {
					connection_health: { state: string };
					records_renamed?: { deleted_record_count: number };
				};

			await app.sync([line("r1", "one"), line("r2", "two")]);
			await raiseIdentityGeneration(harness, 1);
			await resetStream(harness);
			assert.deepEqual(await notices(), []);
			assert.equal((await summary()).records_renamed, undefined);

			await app.sync([line("r1", "one"), line("r2", "two")]);
			assert.equal(await app.delete("r1"), 204);
			await resetStream(harness);
			assert.deepEqual(await notices(), [], "a reset renames nothing");

			await raiseIdentityGeneration(harness, 2);
			assert.deepEqual(await notices(), [{ deleted_record_count: 1 }]);
			assert.deepEqual((await summary()).records_renamed, {
				deleted_record_count: 1,
			});
			// The notice asks nothing of the owner, so the connection's status does not change for it.
			assert.notEqual(
				(await summary()).connection_health.state,
				"needs_attention",
			);
			await app.sync([line("n1", "one again")]);
			assert.equal((await notices()).length, 1);

			// A later start-up with the same manifest says nothing more.
			await reconcilePolyfillManifestsUnchanged(harness);
			assert.equal((await notices()).length, 1);
		});
	});

	test(`a renaming update installed in the app clears nothing and tells the owner once (${backend})`, {
		skip: skipUnavailable(backend),
		timeout: 120_000,
	}, async () => {
		await withOwnerDeleteHarness(backend, async (harness) => {
			const app = await owner(harness);
			const renamed = async () =>
				(
					(await getConnectorSummaryForRoute(harness.instanceId)) as {
						records_renamed?: { deleted_record_count: number };
					}
				).records_renamed;
			const install = async (generation: number, version: string) => {
				const persisted = await persistedManifest(harness);
				await installedConnectorManifestRegistration.registerManifest({
					...persisted,
					connector_id: `${REGISTRY_CONNECTOR_PREFIX}${harness.connectorId}`,
					connector_key: harness.connectorId,
					capabilities: {
						...persisted.capabilities,
						record_identity: { generation },
					},
					version,
				});
			};
			await app.sync([line("r1", "one"), line("r2", "two")]);
			await install(1, "98.0.0");
			assert.equal(await renamed(), undefined, "the owner deleted nothing");

			assert.equal(await app.delete("r1"), 204);
			await install(1, "98.0.1");
			assert.equal(await renamed(), undefined, "this update renames nothing");

			await install(2, "98.0.2");
			assert.deepEqual(await renamed(), { deleted_record_count: 1 });
			assert.deepEqual(
				(await read(harness, await harness.ownerToken())).ids,
				["r2"],
				"records stay",
			);
			// The next start-up finds the same manifest and changes nothing.
			await reconcilePolyfillManifestsUnchanged(harness);
			assert.deepEqual(await renamed(), { deleted_record_count: 1 });
		});
	});

	test(`removing the connection forgets the delete (${backend})`, {
		skip: skipUnavailable(backend),
		timeout: 120_000,
	}, async () => {
		await withOwnerDeleteHarness(backend, async (harness) => {
			const app = await owner(harness);
			const token = await harness.ownerToken();
			await app.sync([line("r1", "one")]);
			assert.equal(await app.delete("r1"), 204);
			const removed = await fetch(
				`${harness.rsUrl}/v1/owner/connections/${harness.instanceId}`,
				{ headers: { Authorization: `Bearer ${token}` }, method: "DELETE" },
			);
			assert.equal(removed.status, 200, await removed.text());

			const again = `${harness.instanceId}_again`;
			const now = new Date().toISOString();
			await createRequestConnectorInstanceStore().upsert({
				connectorId: harness.connectorId,
				connectorInstanceId: again,
				createdAt: now,
				displayName: "Connected again",
				ownerSubjectId: "owner_local",
				sourceBinding: { fixture: again },
				sourceBindingKey: again,
				sourceKind: "manual",
				status: "active",
				updatedAt: now,
			});
			await ingestRecord(
				{
					connector_id: harness.connectorId,
					connector_instance_id: again,
				},
				{ data: { id: "r1", ...record("one") }, key: "r1", stream: STREAM },
			);
			assert.deepEqual((await read(harness, token, "", again)).ids, ["r1"]);
		});
	});
}

async function reconcilePolyfillManifestsUnchanged(
	harness: Harness,
): Promise<void> {
	const root = mkdtempSync(join(tmpdir(), "pdpp-owner-delete-reset-"));
	try {
		writeFileSync(
			join(root, "source.json"),
			JSON.stringify(await persistedManifest(harness)),
		);
		const summary = await reconcilePolyfillManifests({
			manifestsDir: root,
			referenceFixturesDir: mkdtempSync(join(root, "fixture-")),
		});
		assert.equal(summary.updated, 0);
	} finally {
		rmSync(root, { force: true, recursive: true });
	}
}
