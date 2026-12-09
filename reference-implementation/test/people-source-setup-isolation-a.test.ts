// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import {
	actAs,
	type ActorResponse,
	personActor,
	sendActorRequest,
} from "./helpers/people/actors.ts";
import { openPersonalDb, readSchema } from "./helpers/people/personal-data.ts";
import { changedTables, hashPersonRows } from "./helpers/people/row-fingerprint.ts";
import { containsTarget } from "./helpers/people/server-isolation.ts";
import { type PeopleWorld, startPeopleWorld } from "./helpers/people/world.ts";

const PUBLIC_DETAIL = "/connectors/gmail";
const MANIFEST_LIST = "/_ref/connector-manifests";
const MANUAL_SETUP = "/_ref/connectors/whatsapp/manual-upload-setup";
const STATIC_SETUP = "/_ref/connectors/gmail/static-secret-setup";
const SHARED_READS = [PUBLIC_DETAIL, MANIFEST_LIST, MANUAL_SETUP, STATIC_SETUP] as const;
type SharedReadPath = (typeof SHARED_READS)[number];

let world: PeopleWorld | undefined;
const beforePersonB = new Map<SharedReadPath, ActorResponse>();

before(async () => {
	// Let the journey runner supply either backend; do not create a second DB
	// underneath this world. Keep the source fixtures identical across backends.
	world = await startPeopleWorld({
		beforeSecondPersonData: async (asUrl, personA) => {
			await Promise.all(SHARED_READS.map(async (path) => {
				const reply = await sendActorRequest(asUrl, path, { Cookie: personA.sessionCookie });
				beforePersonB.set(path, reply);
			}));
		},
		isolateSummaryEvidenceForReplay: true,
	});
});

after(async () => {
	await world?.close();
});

function peopleWorld(): PeopleWorld {
	assert.ok(world, "the isolated two-person world started");
	return world;
}

function record(value: unknown): Record<string, unknown> {
	assert.ok(value && typeof value === "object" && !Array.isArray(value));
	return value as Record<string, unknown>;
}

function assertNoPersonMarkers(reply: ActorResponse, current: PeopleWorld): void {
	for (const person of Object.values(current.people)) {
		for (const marker of [
			person.subject,
			person.connectionId,
			person.upload.connectionId,
			person.recordKey,
			person.blobId,
		]) {
			assert.equal(containsTarget(reply.text, marker), false, `fixture marker ${marker}`);
		}
	}
}

async function assertSharedRead(path: SharedReadPath, anonymousStatus: 200 | 401) {
	const current = peopleWorld();
	const earlier = beforePersonB.get(path);
	assert.ok(earlier, `A read the same route before seeding B: ${path}`);
	const [a, b, anonymous] = await Promise.all([
		actAs(current, personActor(current, "A")).as(path),
		actAs(current, personActor(current, "B")).as(path),
		sendActorRequest(current.asUrl, path, {}),
	]);
	assert.equal(earlier.status, 200);
	assert.equal(a.status, 200);
	assert.equal(b.status, 200);
	assert.equal(anonymous.status, anonymousStatus);
	assert.deepEqual(a.body, earlier.body, "adding B's own fixture data does not change A's answer");
	assert.deepEqual(b.body, a.body, "both signed-in people see the same registry projection");
	if (anonymousStatus === 200) {
		assert.deepEqual(anonymous.body, a.body, "public response needs no session");
	} else {
		const error = record(record(anonymous.body).error);
		assert.equal(error.code, "owner_session_required");
	}
	for (const reply of [earlier, a, b, anonymous]) assertNoPersonMarkers(reply, current);
	return record(a.body);
}

test("AS GET /connectors/:connectorId", async (t) => {
	const manifest = await assertSharedRead(PUBLIC_DETAIL, 200);
	assert.equal(manifest.connector_key, "gmail");
	assert.ok(Array.isArray(manifest.streams) && manifest.streams.length > 0);
	t.diagnostic(`People source/setup backend: ${peopleWorld().backend}`);
});

test("AS GET /_ref/connector-manifests", async (t) => {
	const manifestList = await assertSharedRead(MANIFEST_LIST, 401);
	assert.equal(manifestList.object, "list");
	assert.ok(Array.isArray(manifestList.data));
	const keys = manifestList.data.map((item: unknown) => record(item).connector_key);
	assert.ok(keys.includes("gmail") && keys.includes("whatsapp"), "both fixture registrations are visible");
	t.diagnostic(`People source/setup backend: ${peopleWorld().backend}`);
});

test("AS GET /_ref/connectors/:connectorId/manual-upload-setup", async (t) => {
	const setup = await assertSharedRead(MANUAL_SETUP, 401);
	assert.equal(setup.object, "manual_upload_setup");
	assert.equal(setup.connector_id, "whatsapp");
	assert.ok(Array.isArray(setup.accepted_file_extensions) && setup.accepted_file_extensions.includes(".txt"));
	t.diagnostic(`People source/setup backend: ${peopleWorld().backend}`);
});

test("AS GET /_ref/connectors/:connectorId/static-secret-setup", async (t) => {
	const setup = await assertSharedRead(STATIC_SETUP, 401);
	assert.equal(setup.object, "static_secret_setup");
	assert.equal(setup.connector_id, "gmail");
	const fields = record(setup.credential_capture).fields;
	assert.ok(Array.isArray(fields) && fields.length > 0, "the projection includes the declared fields");
	t.diagnostic(`People source/setup backend: ${peopleWorld().backend}`);
});

test("AS DELETE /_ref/connectors/:connectorId/schedule", async (t) => {
	const current = peopleWorld();
	const { A, B } = current.people;
	assert.equal(A.connectorId, B.connectorId, "both people use the same catalog connector");
	assert.notEqual(A.scheduleConnectionId, B.scheduleConnectionId);

	// The response is bodyless: read the exact two seeded rows independently of
	// the route so a no-op 204, a wrong-person delete, or a broad delete fails.
	const db = openPersonalDb(current.backend);
	const schedules = (id: string) => db.all(
		"SELECT * FROM connector_schedules WHERE connector_instance_id = ?",
		[id],
	);
	const beforeA = await schedules(A.scheduleConnectionId);
	const beforeB = await schedules(B.scheduleConnectionId);
	const schema = await readSchema(db);
	const rowsOfB = await hashPersonRows(db, schema, B.subject);
	assert.equal(beforeA.length, 1, "A starts with a schedule");
	assert.equal(beforeB.length, 1, "B starts with a different schedule");
	const reply = await actAs(current, personActor(current, "A")).as(
		`/_ref/connectors/${encodeURIComponent(A.connectorId)}/schedule`,
		{ method: "DELETE" },
	);
	assert.equal(reply.status, 204);
	assert.equal(reply.text, "");
	assert.deepEqual(await schedules(A.scheduleConnectionId), [], "A's own schedule was removed");
	assert.deepEqual(await schedules(B.scheduleConnectionId), beforeB, "B's persisted schedule was unchanged");
	assert.deepEqual(changedTables(rowsOfB, await hashPersonRows(db, schema, B.subject)), [], "none of B's rows changed");
	t.diagnostic(`People source/setup backend: ${current.backend}`);
});
