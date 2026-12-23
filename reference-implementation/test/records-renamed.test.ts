// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * An update that changes how a source names its records clears nothing, and a record the owner deleted never comes back
 * without a warning: on the source's page and in the answer of the delete.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { mock } from "node:test";
import { registerConnector } from "../server/auth.ts";
import { installedConnectorManifestRegistration } from "../server/connector-install/manifest-registration.ts";
import { REGISTRY_CONNECTOR_PREFIX } from "../server/connector-key.ts";
import { __setLocalCollectorProfilesDirectoryForTest } from "../server/local-collector-profiles.ts";
import { ingestRecord } from "../server/records.ts";
import { markRenamedRecords, noteRecordsCleared } from "../server/records-renamed-notice.ts";
import { getConnectorSummaryForRoute } from "../server/ref-control.ts";
import { createRequestConnectorInstanceStore } from "../server/request-store-factories.ts";
import { getDefaultConnectorAttentionStore } from "../server/stores/connector-attention-store.ts";
import {
	BACKENDS,
	type Harness,
	type Manifest,
	ownerClient,
	persistedManifest,
	STREAM,
	skipUnavailable,
	startUp,
	withOwnerDeleteHarness,
} from "./helpers/owner-delete-harness.ts";

const WARNING =
	"record_may_return: an update renamed this source's records after this one was imported; importing the same data again may add it back";

function body(id: string): Record<string, unknown> {
	return { body: id, id, sortkey: "a", time: "2026-03-01T00:00:00Z" };
}

const line = (id: string): string =>
	JSON.stringify({ data: body(id), key: id });

/** The connector's stored manifest, one release on, naming its records by `generation`. */
async function renaming(
	harness: Harness,
	generation: number,
	version: string,
): Promise<Manifest> {
	const persisted = await persistedManifest(harness);
	return {
		...persisted,
		// Published manifests name themselves by the registry's URL; what is stored has the short key.
		connector_id: `${REGISTRY_CONNECTOR_PREFIX}${harness.connectorId}`,
		connector_key: harness.connectorId,
		capabilities: {
			...persisted.capabilities,
			record_identity: { generation },
		},
		version,
	};
}

/** Every way an update that renames records reaches this server. */
const UPDATES: Array<
	[string, (harness: Harness, generation: number) => Promise<void>]
> = [
	[
		"a new app version, at start-up",
		async (harness, generation) => {
			assert.equal(
				await startUp(
					await renaming(harness, generation, `9${generation}.0.0`),
				),
				1,
			);
		},
	],
	[
		"an update installed in the app",
		async (harness, generation) => {
			await installedConnectorManifestRegistration.registerManifest(
				await renaming(harness, generation, `9${generation}.0.0`),
			);
		},
	],
	[
		"an install that stopped after registering, then a start-up",
		async (harness, generation) => {
			await registerConnector(
				await renaming(harness, generation, `9${generation}.0.0`),
			);
			await startUp(await persistedManifest(harness));
		},
	],
];

async function restart(harness: Harness): Promise<void> {
	assert.equal(await startUp(await persistedManifest(harness)), 0);
}

async function notice(
	harness: Harness,
	instance = harness.instanceId,
): Promise<number | undefined> {
	const summary = (await getConnectorSummaryForRoute(instance)) as {
		records_renamed?: { deleted_record_count: number };
	};
	return summary.records_renamed?.deleted_record_count;
}

async function storedNotices(harness: Harness): Promise<number> {
	const rows = await harness.sql(
		"SELECT attention_id FROM connector_attention_records WHERE reason_code = ?",
		["records_renamed"],
	);
	return rows.length;
}

/** The owner's delete of one record: its status, warning header and body. */
async function remove(
	harness: Harness,
	id: string,
	instance = harness.instanceId,
): Promise<{ body: string; status: number; warning: string | null }> {
	const response = await fetch(
		`${harness.rsUrl}/v1/streams/${STREAM}/records/${id}?connector_id=${encodeURIComponent(harness.connectorId)}&connector_instance_id=${instance}`,
		{
			headers: { Authorization: `Bearer ${await harness.ownerToken()}` },
			method: "DELETE",
		},
	);
	return {
		body: await response.text(),
		status: response.status,
		warning: response.headers.get("pdpp-warning"),
	};
}

const WARNS = { body: "", status: 204, warning: WARNING };
const SILENT = { body: "", status: 204, warning: null };

async function liveKeys(
	harness: Harness,
	instance = harness.instanceId,
): Promise<string[]> {
	const rows = await harness.sql<{ record_key: string }>(
		"SELECT record_key FROM records WHERE connector_instance_id = ? AND NOT deleted ORDER BY record_key",
		[instance],
	);
	return rows.map((row) => row.record_key);
}

async function connect(
	harness: Harness,
	suffix: string,
	ids: string[],
): Promise<string> {
	const connectorInstanceId = `${harness.instanceId}_${suffix}`;
	const now = new Date().toISOString();
	await createRequestConnectorInstanceStore().upsert({
		connectorId: harness.connectorId,
		connectorInstanceId,
		createdAt: now,
		displayName: suffix,
		ownerSubjectId: "owner_local",
		sourceBinding: { fixture: connectorInstanceId },
		sourceBindingKey: connectorInstanceId,
		sourceKind: "manual",
		status: "active",
		updatedAt: now,
	});
	for (const id of ids) {
		await ingestRecord(
			{
				connector_id: harness.connectorId,
				connector_instance_id: connectorInstanceId,
			},
			{ data: body(id), key: id, stream: STREAM },
		);
	}
	return connectorInstanceId;
}

function backendTest(
	name: string,
	run: (harness: Harness) => Promise<void>,
): void {
	for (const backend of BACKENDS) {
		test(`${name} (${backend})`, {
			skip: skipUnavailable(backend),
			timeout: 180_000,
		}, async () => {
			await withOwnerDeleteHarness(backend, run);
		});
	}
}

for (const [update, apply] of UPDATES) {
	backendTest(
		`${update}: the records stay and the page says what happens`,
		async (harness) => {
			const app = await ownerClient(harness);
			await app.sync([line("r1"), line("r2"), line("r3")]);
			assert.deepEqual(
				await remove(harness, "r1"),
				SILENT,
				"nothing is renamed yet",
			);
			assert.equal(await notice(harness), undefined);

			await apply(harness, 1);

			assert.deepEqual(await liveKeys(harness), ["r2", "r3"]);
			assert.equal(await notice(harness), 1);
			assert.equal(await storedNotices(harness), 1);
			const health = (await getConnectorSummaryForRoute(
				harness.instanceId,
			)) as {
				connection_health: { state: string };
			};
			assert.notEqual(
				health.connection_health.state,
				"needs_attention",
				"the notice asks nothing of the owner",
			);

			await restart(harness);
			await restart(harness);
			assert.equal(await storedNotices(harness), 1);
			assert.equal(await notice(harness), 1);
		},
	);
}

backendTest(
	"a deleted earlier record is counted and warned of; a later one is not",
	async (harness) => {
		const app = await ownerClient(harness);
		await app.sync([line("r1"), line("r2"), line("r3")]);
		// Copied before the server kept the time of a first copy.
		await harness.sql(
			"UPDATE records SET first_copied_at = NULL WHERE record_key = ?",
			["r3"],
		);
		assert.deepEqual(await remove(harness, "r1"), SILENT);
		await UPDATES[1]?.[1](harness, 1);
		await app.sync([line("n1")]);

		assert.deepEqual(await remove(harness, "r2"), WARNS);
		assert.equal(await notice(harness), 2);
		assert.deepEqual(await remove(harness, "n1"), SILENT);
		assert.equal(await notice(harness), 2);
		assert.deepEqual(await remove(harness, "r3"), WARNS);
		assert.equal(await notice(harness), 3);
		await restart(harness);
		assert.equal(await notice(harness), 3);
	},
);

backendTest(
	"the notice has no end date, before and after a delete",
	async (harness) => {
		const app = await ownerClient(harness);
		await app.sync([line("r1"), line("r2")]);
		await UPDATES[1]?.[1](harness, 1);
		const endDates = () =>
			harness.sql(
				"SELECT expires_at FROM connector_attention_records WHERE reason_code = ?",
				["records_renamed"],
			);
		assert.deepEqual(await endDates(), [{ expires_at: null }]);
		assert.equal(await notice(harness), 0, "said with nothing deleted");
		assert.deepEqual(await remove(harness, "r1"), WARNS);
		await restart(harness);
		assert.deepEqual(await endDates(), [{ expires_at: null }]);
		assert.equal(await notice(harness), 1);
	},
);

backendTest(
	"each connection has its own count, and one made after the update has no notice",
	async (harness) => {
		const app = await ownerClient(harness);
		await app.sync([line("r1"), line("r2")]);
		const second = await connect(harness, "second", ["s1"]);
		const empty = await connect(harness, "empty", []);
		assert.deepEqual(await remove(harness, "r1"), SILENT);

		await UPDATES[0]?.[1](harness, 1);
		const after = await connect(harness, "after", ["a1", "a2"]);

		assert.equal(await notice(harness), 1);
		assert.equal(await notice(harness, second), 0);
		assert.equal(
			await notice(harness, empty),
			undefined,
			"it had no records to keep old names",
		);
		assert.deepEqual(await remove(harness, "a1", after), SILENT);
		assert.equal(await notice(harness, after), undefined);
		assert.deepEqual(await remove(harness, "s1", second), WARNS);
		assert.equal(await notice(harness, second), 1);
		assert.equal(await notice(harness), 1);
		await restart(harness);
		assert.equal(await storedNotices(harness), 2);
	},
);

backendTest("a refused update says nothing", async (harness) => {
	const app = await ownerClient(harness);
	await app.sync([line("r1"), line("r2")]);
	assert.deepEqual(await remove(harness, "r1"), SILENT);
	const refused = await renaming(harness, 1, "91.0.0");
	await assert.rejects(
		installedConnectorManifestRegistration.registerManifest({
			...refused,
			streams: "none",
		}),
	);
	assert.equal(await notice(harness), undefined);
	assert.deepEqual(await remove(harness, "r2"), SILENT);
});

for (const [next, bring] of [
	["start-up", restart],
	[
		"delete",
		async (harness: Harness) => {
			assert.deepEqual(await remove(harness, "r2"), WARNS);
		},
	],
] as const) {
	backendTest(
		`a notice that cannot be stored does not fail the update, and the next ${next} brings it`,
		async (harness) => {
			const app = await ownerClient(harness);
			await app.sync([line("r1"), line("r2")]);
			assert.deepEqual(await remove(harness, "r1"), SILENT);
			await harness.sql(
				"ALTER TABLE connector_attention_records RENAME TO attention_away",
			);
			try {
				await UPDATES[1]?.[1](harness, 1);
			} finally {
				await harness.sql(
					"ALTER TABLE attention_away RENAME TO connector_attention_records",
				);
			}
			assert.equal(await storedNotices(harness), 0);

			await bring(harness);

			assert.equal(await notice(harness), next === "delete" ? 2 : 1);
		},
	);
}

backendTest(
	"the time of a record's first copy survives every later write",
	async (harness) => {
		const app = await ownerClient(harness);
		await app.sync([line("r1"), line("r2"), line("r3")]);
		const firstCopies = async () =>
			new Map(
				(
					await harness.sql<{ record_key: string; first_copied_at: string }>(
						"SELECT record_key, first_copied_at FROM records WHERE connector_instance_id = ?",
						[harness.instanceId],
					)
				).map((row) => [row.record_key, row.first_copied_at]),
			);
		const copied = await firstCopies();
		assert.equal([...copied.values()].filter(Boolean).length, 3);

		// A changed copy, a source's delete and its return, an owner's delete, a refused return and a stream reset.
		await harness.write("r2", { ...body("r2"), body: "changed" });
		await harness.write("r3", body("r3"), "delete");
		await harness.write("r3", body("r3"));
		assert.equal((await remove(harness, "r1")).status, 204);
		await app.sync([line("r1"), line("r2")]);
		assert.deepEqual(await firstCopies(), copied);

		const reset = await fetch(
			`${harness.rsUrl}/v1/streams/${STREAM}/records?connector_id=${encodeURIComponent(harness.connectorId)}&connector_instance_id=${harness.instanceId}`,
			{
				headers: { Authorization: `Bearer ${await harness.ownerToken()}` },
				method: "DELETE",
			},
		);
		assert.ok(reset.ok, await reset.text());
		assert.deepEqual(await firstCopies(), new Map([["r1", copied.get("r1")]]));
	},
);

/** The connection's numbering columns. */
async function numbering(harness: Harness, instance = harness.instanceId) {
	const [row] = await harness.sql<{
		record_identity_generation: number | string;
		records_renamed_at: string | null;
	}>(
		"SELECT record_identity_generation, records_renamed_at FROM connector_instances WHERE connector_instance_id = ?",
		[instance],
	);
	return {
		dated: row?.records_renamed_at != null,
		generation: Number(row?.record_identity_generation),
	};
}

async function install(harness: Harness, generation: number, release: number): Promise<void> {
	await installedConnectorManifestRegistration.registerManifest(
		await renaming(harness, generation, `${release}.0.0`),
	);
}

async function clearStream(harness: Harness): Promise<void> {
	const response = await fetch(
		`${harness.rsUrl}/v1/streams/${STREAM}/records?connector_id=${encodeURIComponent(harness.connectorId)}&connector_instance_id=${harness.instanceId}`,
		{
			headers: { Authorization: `Bearer ${await harness.ownerToken()}` },
			method: "DELETE",
		},
	);
	assert.ok(response.ok, await response.text());
}

backendTest(
	"a rollback and the next update each date the records again",
	async (harness) => {
		const app = await ownerClient(harness);
		await app.sync([line("r1"), line("r2")]);
		await install(harness, 1, 91);
		await app.sync([line("n1"), line("n2")]);
		assert.deepEqual(await remove(harness, "n1"), SILENT);

		// Back to the first numbering: what was saved since the update now has the other names.
		await install(harness, 0, 92);
		assert.deepEqual(await numbering(harness), { dated: true, generation: 0 });
		assert.equal(await notice(harness), 1, "n1 is now an earlier deleted record");
		assert.deepEqual(await remove(harness, "n2"), WARNS);
		await app.sync([line("m1"), line("m2")]);
		assert.deepEqual(await remove(harness, "m1"), SILENT);

		await install(harness, 1, 93);
		assert.deepEqual(await remove(harness, "m2"), WARNS);
		assert.equal(await notice(harness), 4);
		assert.equal(await storedNotices(harness), 1);
	},
);

backendTest("a manifest that cannot be read changes nothing", async (harness) => {
	const app = await ownerClient(harness);
	await app.sync([line("r1")]);
	await install(harness, 1, 91);
	const before = await harness.sql("SELECT record_identity_generation, records_renamed_at FROM connector_instances");
	const logged: string[] = [];
	await harness.sql("ALTER TABLE connectors RENAME TO connectors_away");
	try {
		await markRenamedRecords(harness.connectorId, (message) => logged.push(message));
	} finally {
		await harness.sql("ALTER TABLE connectors_away RENAME TO connectors");
	}
	assert.equal(logged.length, 1, logged.join("\n"));
	assert.deepEqual(
		await harness.sql("SELECT record_identity_generation, records_renamed_at FROM connector_instances"),
		before,
	);
});

backendTest("a connection with no record gets no date", async (harness) => {
	const app = await ownerClient(harness);
	await app.sync([line("r1")]);
	const empty = await connect(harness, "empty", []);

	await install(harness, 1, 91);

	assert.deepEqual(await numbering(harness), { dated: true, generation: 1 });
	assert.deepEqual(await numbering(harness, empty), { dated: false, generation: 1 });
});

backendTest(
	"a delete after a stopped install dates only the record's connection",
	async (harness) => {
		const app = await ownerClient(harness);
		await app.sync([line("r1")]);
		const second = await connect(harness, "second", ["s1"]);
		await registerConnector(await renaming(harness, 1, "91.0.0"));

		assert.deepEqual(await remove(harness, "r1"), WARNS);

		assert.deepEqual(await numbering(harness), { dated: true, generation: 1 });
		assert.deepEqual(await numbering(harness, second), { dated: false, generation: 0 });
	},
);

backendTest(
	"a connector the owner's device runs is dated by its pinned release, at a delete and at start-up",
	async (harness) => {
		const app = await ownerClient(harness);
		await app.sync([line("r1"), line("r2")]);
		const profile = JSON.stringify(await renaming(harness, 1, "91.0.0"));
		const profiles = mkdtempSync(join(tmpdir(), "pdpp-renamed-pin-"));
		writeFileSync(join(profiles, `${harness.connectorId}.json`), profile);
		writeFileSync(
			join(profiles, `${harness.connectorId}.pin.json`),
			JSON.stringify({
				connector_key: harness.connectorId,
				digest: `sha256:${"a".repeat(64)}`,
				profile_sha256: `sha256:${createHash("sha256").update(profile).digest("hex")}`,
				version: "91.0.0",
			}),
		);
		__setLocalCollectorProfilesDirectoryForTest(profiles);
		try {
			// This server still holds the manifest of the release before.
			assert.deepEqual(await remove(harness, "r1"), WARNS);
			await markRenamedRecords(harness.connectorId);
			assert.deepEqual(await numbering(harness), { dated: true, generation: 1 });
			assert.deepEqual(await remove(harness, "r2"), WARNS);
			assert.equal(await notice(harness), 2);
		} finally {
			__setLocalCollectorProfilesDirectoryForTest(null);
			rmSync(profiles, { force: true, recursive: true });
		}
	},
);

backendTest(
	"the notice ends when a cleared stream leaves no earlier record, and a later update brings it back",
	async (harness) => {
		const app = await ownerClient(harness);
		await app.sync([line("r1"), line("r2")]);
		await install(harness, 1, 91);
		assert.equal(await notice(harness), 0);

		await clearStream(harness);

		assert.equal(await notice(harness), undefined);
		assert.deepEqual(await numbering(harness), { dated: false, generation: 1 });
		await app.sync([line("n1"), line("n2")]);
		assert.deepEqual(await remove(harness, "n1"), SILENT);
		await restart(harness);
		assert.equal(await notice(harness), undefined);

		await install(harness, 2, 92);
		assert.equal(await notice(harness), 1);
	},
);

backendTest(
	"an update that renames the records while the notice ends keeps its date and its notice",
	async (harness) => {
		const app = await ownerClient(harness);
		await app.sync([line("r1")]);
		await install(harness, 1, 91);
		await app.sync([line("n1")]);
		await harness.sql("DELETE FROM records WHERE record_key = ?", ["r1"]);
		const store = getDefaultConnectorAttentionStore();
		const end = store.transitionAttention.bind(store);
		const ending = mock.method(
			store,
			"transitionAttention",
			async (...input: Parameters<typeof end>) => {
				ending.mock.restore();
				await install(harness, 0, 92);
				return end(...input);
			},
		);

		await noteRecordsCleared(harness.instanceId);

		assert.equal(ending.mock.callCount(), 1);
		assert.deepEqual(await numbering(harness), { dated: true, generation: 0 });
		assert.equal(await notice(harness), 0);
		assert.deepEqual(await remove(harness, "n1"), WARNS);
	},
);

backendTest(
	"a record the owner deleted keeps the notice through a cleared stream",
	async (harness) => {
		const app = await ownerClient(harness);
		await app.sync([line("r1"), line("r2")]);
		await install(harness, 1, 91);
		assert.deepEqual(await remove(harness, "r1"), WARNS);

		await clearStream(harness);
		await restart(harness);

		assert.equal(await notice(harness), 1);
	},
);

backendTest(
	"a record first copied in the same millisecond as the change counts as earlier",
	async (harness) => {
		const app = await ownerClient(harness);
		await app.sync([line("r1")]);
		await install(harness, 1, 91);
		await harness.sql(
			`UPDATE connector_instances SET records_renamed_at =
         (SELECT first_copied_at FROM records WHERE record_key = ?) WHERE connector_instance_id = ?`,
			["r1", harness.instanceId],
		);

		assert.deepEqual(await remove(harness, "r1"), WARNS);
	},
);
