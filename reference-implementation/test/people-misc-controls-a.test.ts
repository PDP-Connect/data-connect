// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Person A reads three install-wide-looking lists: the stream totals, the count of approved apps, and the sync
 * history. In each, B's data is different from A's on purpose (more records, more app packages, a run only B has),
 * so a read that stopped asking for A's data alone shows B's numbers or ids and fails.
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { registerConnector } from "../server/auth.ts";
import { actAs, personActor } from "./helpers/people/actors.ts";
import { openPersonalDb, type PersonalDb, readSchema } from "./helpers/people/personal-data.ts";
import { changedTables, hashPersonRows, type RowHashes } from "./helpers/people/row-fingerprint.ts";
import { containsTarget } from "./helpers/people/server-isolation.ts";
import { gmailManifest, type PeopleWorld, type Person, startPeopleWorld } from "./helpers/people/world.ts";

const RECORDED_AT = "2026-04-01T00:00:00Z";

let world: PeopleWorld;
let db: PersonalDb;

before(async () => {
	world = await startPeopleWorld();
	db = openPersonalDb(world.backend);
	// B holds one more message than A, so a total that is not A's own shows.
	const { B } = world.people;
	const key = "msg_b_asymmetric_count";
	const query = new URLSearchParams({ connector_id: B.connectorId, connector_instance_id: B.connectionId });
	const ingested = await fetch(`${world.rsUrl}/v1/ingest/messages?${query}`, {
		body: `${JSON.stringify({
			data: { id: key, received_at: RECORDED_AT, subject: "Synthetic extra message", thread_id: "b_count" },
			emitted_at: RECORDED_AT,
			key,
		})}\n`,
		headers: { Authorization: `Bearer ${B.ownerToken}`, "Content-Type": "application/x-ndjson" },
		method: "POST",
	});
	assert.equal(ingested.status, 200);
});

after(async () => {
	await world?.close();
});

async function rowsOfB(): Promise<RowHashes> {
	return await hashPersonRows(db, await readSchema(db), world.people.B.subject);
}

test("AS GET /_ref/dataset/summary/streams", async () => {
	const streamTotals = (body: unknown) => {
		const { streams } = body as { streams: { connector_id: string; record_count: number; stream: string }[] };
		return Object.fromEntries(streams.map((one) => [one.stream, one.record_count]));
	};
	const beforeB = await rowsOfB();
	const asA = await actAs(world, personActor(world, "A")).as("/_ref/dataset/summary/streams");
	assert.equal(asA.status, 200);
	// Both people use the same connector and stream names, so the totals are what tell them apart.
	assert.deepEqual(streamTotals(asA.body), { attachments: 1, messages: 1 }, "A sees A's own totals");
	const asB = await actAs(world, personActor(world, "B")).as("/_ref/dataset/summary/streams");
	assert.equal(asB.status, 200);
	assert.deepEqual(streamTotals(asB.body), { attachments: 1, messages: 2 }, "control: B's own totals are larger");
	assert.deepEqual(changedTables(beforeB, await rowsOfB()), [], "none of B's rows changed");
});

async function addPackage(person: Person, suffix: number): Promise<void> {
	const packageId = `gpkg_misc_count_${person.id}_${suffix}`;
	const packageJson = JSON.stringify({
		client: { client_display: null, client_id: person.app.clientId, registration_mode: "dynamic" },
		package_id: packageId,
		subject: { id: person.subject },
		version: "reference.mcp_package.v2",
	});
	// The count reads package rows alone, so only those are seeded.
	await db.run(
		`INSERT INTO grant_packages(package_id, subject_id, client_id, package_json, created_at, approved_at, status, trace_id)
		 VALUES (?, ?, ?, ?, ?, ?, 'active', 'people-misc-package-count')`,
		[packageId, person.subject, person.app.clientId, packageJson, RECORDED_AT, RECORDED_AT],
	);
}

test("AS GET /_ref/grant-packages/count", async () => {
	const { A, B } = world.people;
	await addPackage(A, 1);
	await addPackage(B, 1);
	await addPackage(B, 2);
	const beforeB = await rowsOfB();
	const asA = await actAs(world, personActor(world, "A")).as("/_ref/grant-packages/count");
	assert.equal(asA.status, 200);
	assert.deepEqual(asA.body, { count: 1, object: "grant_package_count" }, "A counts only A's package");
	const asB = await actAs(world, personActor(world, "B")).as("/_ref/grant-packages/count");
	assert.deepEqual(asB.body, { count: 2, object: "grant_package_count" }, "control: B counts B's two");
	assert.deepEqual(changedTables(beforeB, await rowsOfB()), [], "none of B's rows changed");
});

function day(offsetDays: number): string {
	return new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);
}

test("AS GET /_ref/sync-history", async () => {
	const { A, B } = world.people;
	const window = `first=${day(-2)}&last=${day(2)}&time_zone=UTC`;
	const beforeB = await rowsOfB();
	const asA = await actAs(world, personActor(world, "A")).as(`/_ref/sync-history?${window}`);
	assert.equal(asA.status, 200, asA.text);
	const asB = await actAs(world, personActor(world, "B")).as(`/_ref/sync-history?${window}`);
	assert.equal(asB.status, 200, asB.text);
	// Each person's own finished run is in their own window, so an empty answer cannot pass for a refusal.
	assert.ok(containsTarget(asA.text, A.connectionId), "control: A's own sync history names A's connection");
	assert.ok(containsTarget(asB.text, B.connectionId), "control: B's own sync history names B's connection");
	assert.equal(containsTarget(asA.text, B.connectionId), false, "A's history does not name B's connection");
	assert.equal(containsTarget(asA.text, B.runs.finished), false, "A's history does not name B's run");

	// Naming B's connection hands A nothing: the answer holds no day of B's.
	const named = await actAs(world, personActor(world, "A")).as(
		`/_ref/sync-history?${window}&connection_id=${encodeURIComponent(B.connectionId)}`,
	);
	assert.equal(named.status, 200, named.text);
	assert.deepEqual((named.body as { data: unknown[] }).data, [], "A naming B's connection sees no runs");
	assert.deepEqual(changedTables(beforeB, await rowsOfB()), [], "none of B's rows changed");
});

test("AS GET /_ref/source-declaration", async () => {
	const { A, B } = world.people;
	const shared = `/_ref/source-declaration?connector_id=${A.connectorId}&source=${encodeURIComponent(gmailManifest().source.id)}`;
	assert.equal((await actAs(world, personActor(world, "A")).as(shared)).status, 200, "control: A reads a source A connected");

	// Only B connects this one, so an answer that did not ask who is reading would show it to A too.
	const connectorId = "only_b_connected";
	const sourceId = "https://example.test/sources/only-b-connected";
	const manifest = gmailManifest();
	await registerConnector({
		...manifest,
		connector_id: connectorId,
		connector_key: connectorId,
		manifest_uri: sourceId,
		source: { ...manifest.source, id: sourceId },
	});
	const ingested = await fetch(`${world.rsUrl}/v1/ingest/messages?connector_id=${connectorId}`, {
		body: `${JSON.stringify({
			data: { id: "only_b", received_at: RECORDED_AT, subject: "Synthetic message", thread_id: "only_b" },
			emitted_at: RECORDED_AT,
			key: "only_b",
		})}\n`,
		headers: { Authorization: `Bearer ${B.ownerToken}`, "Content-Type": "application/x-ndjson" },
		method: "POST",
	});
	assert.equal(ingested.status, 200, await ingested.text());
	const beforeB = await rowsOfB();
	const onlyB = `/_ref/source-declaration?connector_id=${connectorId}&source=${encodeURIComponent(sourceId)}`;
	const asB = await actAs(world, personActor(world, "B")).as(onlyB);
	assert.equal(asB.status, 200, `control: B reads a source B connected: ${asB.text}`);
	const asA = await actAs(world, personActor(world, "A")).as(onlyB);
	const unknown = await actAs(world, personActor(world, "A")).as("/_ref/source-declaration?connector_id=never_registered&source=never_registered");
	assert.equal(asA.status, 404, "A has no connection of it");
	assert.equal(asA.status, unknown.status);
	assert.deepEqual((asA.body as { error: { code: string } }).error.code, (unknown.body as { error: { code: string } }).error.code);
	assert.deepEqual(changedTables(beforeB, await rowsOfB()), [], "none of B's rows changed");
});
