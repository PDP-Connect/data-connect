// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Setting up a computer to send its own data. An enrollment code is made by one person and makes a computer that
 * belongs to that person. Another person cannot point a code at someone else's source, cannot use someone else's
 * code, and cannot take away someone else's computer; asking about it gets the answer for a thing that is not there.
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { COLLECTOR_PROTOCOL_VERSION } from "../server/collector-protocol.ts";
import { actAs, personActor } from "./helpers/people/actors.ts";
import { openPersonalDb, type PersonalDb, readSchema } from "./helpers/people/personal-data.ts";
import { changedTables, hashPersonRows, type RowHashes } from "./helpers/people/row-fingerprint.ts";
import { sameRefusal, unknownTarget } from "./helpers/people/server-isolation.ts";
import { type PeopleWorld, startPeopleWorld } from "./helpers/people/world.ts";

let world: PeopleWorld;
let db: PersonalDb;

before(async () => {
	world = await startPeopleWorld();
	db = openPersonalDb(world.backend);
});

after(async () => {
	await world?.close();
});

const PROTOCOL = { "X-PDPP-Collector-Protocol": COLLECTOR_PROTOCOL_VERSION };

async function rowsOf(person: "A" | "B"): Promise<RowHashes> {
	return await hashPersonRows(db, await readSchema(db), world.people[person].subject);
}

async function mintCode(person: "A" | "B", binding: string): Promise<string> {
	const reply = await actAs(world, personActor(world, person)).as("/_ref/device-exporters/enrollment-codes", {
		body: { connector_id: "codex", local_binding_name: binding },
		method: "POST",
	});
	assert.equal(reply.status, 201, reply.text);
	return (reply.body as { enrollment_code: string }).enrollment_code;
}

function enroll(person: "A" | "B", code: string) {
	return actAs(world, personActor(world, person)).as("/_ref/device-exporters/enroll", {
		body: { enrollment_code: code },
		headers: PROTOCOL,
		method: "POST",
	});
}

async function devicesOf(person: "A" | "B"): Promise<string[]> {
	const reply = await actAs(world, personActor(world, person)).as("/_ref/device-exporters");
	assert.equal(reply.status, 200);
	return (reply.body as { data: { device_id: string }[] }).data.map((device) => device.device_id).sort();
}

test("AS POST /_ref/device-exporters/enrollment-codes", async () => {
	const { A, B } = world.people;
	const beforeB = await rowsOf("B");
	const mint = (person: "A" | "B", connectionId: string) =>
		actAs(world, personActor(world, person)).as("/_ref/device-exporters/enrollment-codes", {
			body: { connector_instance_id: connectionId },
			method: "POST",
		});

	// A names B's source to receive a computer. It answers as it does for a source that is not there.
	const foreign = await mint("A", B.collector.connectorInstanceId);
	const missingId = unknownTarget(B.collector.connectorInstanceId);
	const missing = await mint("A", missingId);
	assert.equal(foreign.status, 404, foreign.text);
	assert.ok(
		sameRefusal(foreign, missing, [B.collector.connectorInstanceId], [missingId]),
		"naming B's source is refused exactly like naming one that does not exist",
	);
	assert.equal(foreign.text.includes("enrollment_code"), false, "no code was made");

	// Control: A names A's own source and gets a code that resolves to it.
	const own = await mint("A", A.collector.connectorInstanceId);
	assert.equal(own.status, 201, own.text);
	assert.equal((own.body as { connector_instance_id: string }).connector_instance_id, A.collector.connectorInstanceId);
	assert.deepEqual(changedTables(beforeB, await rowsOf("B")), [], "none of B's rows changed");
});

test("AS POST /_ref/device-exporters/enroll", async () => {
	const { A } = world.people;
	const code = await mintCode("A", "laptop-a-enroll");
	const [beforeA, beforeB] = [await rowsOf("A"), await rowsOf("B")];
	const aDevices = await devicesOf("A");
	const bDevices = await devicesOf("B");

	// B signed in and holding A's code: refused, and the code stays unused.
	const asB = await enroll("B", code);
	assert.equal(asB.status, 403, asB.text);
	assert.equal(asB.text.includes("device_token"), false, "no credential was handed to B");
	assert.deepEqual(await devicesOf("B"), bDevices, "B gained no computer");
	assert.deepEqual(changedTables(beforeA, await rowsOf("A")), [], "the refused use did not touch A's rows");
	assert.deepEqual(changedTables(beforeB, await rowsOf("B")), [], "none of B's rows changed");

	// Control: A, signed in, uses the same code and the computer is A's.
	const asA = await enroll("A", code);
	assert.equal(asA.status, 201, asA.text);
	const device = (asA.body as { device_id: string }).device_id;
	assert.deepEqual(await devicesOf("A"), [...aDevices, device].sort(), "the new computer is listed under A");
	assert.deepEqual(await devicesOf("B"), bDevices, "and not under B");
	assert.equal(aDevices.includes(device) || A.collector.deviceId === device, false, "it is a new computer");
});

test("AS POST /_ref/device-exporters/:deviceId/revoke/unused", async () => {
	const { A, B } = world.people;
	const revoke = (person: "A" | "B", deviceId: string) =>
		actAs(world, personActor(world, person)).as(`/_ref/device-exporters/${encodeURIComponent(deviceId)}/revoke/unused`, {
			method: "POST",
		});
	// A has one computer that has not sent anything yet.
	const spare = ((await enroll("A", await mintCode("A", "laptop-a-spare"))).body as { device_id: string }).device_id;
	assert.ok(spare);
	const beforeB = await rowsOf("B");

	// A reaches for B's computer: the answer for a computer that is not there, and B's computer is untouched.
	const foreign = await revoke("A", B.collector.deviceId);
	const missingId = unknownTarget(B.collector.deviceId);
	const missing = await revoke("A", missingId);
	assert.equal(foreign.status, 404, foreign.text);
	assert.ok(sameRefusal(foreign, missing, [B.collector.deviceId], [missingId]), "B's computer answers like one that does not exist");
	assert.deepEqual(changedTables(beforeB, await rowsOf("B")), [], "none of B's rows changed");

	// Controls: A's own computer that has sent data is kept (this route removes only unused set-ups), and A's spare goes.
	const inUse = await revoke("A", A.collector.deviceId);
	assert.equal(inUse.status, 409, "A's own computer that is in use is not removed here");
	const removed = await revoke("A", spare);
	assert.equal(removed.status, 200, removed.text);
	assert.equal((removed.body as { device_id: string }).device_id, spare);
	assert.deepEqual(changedTables(beforeB, await rowsOf("B")), [], "still none of B's rows changed");
});
