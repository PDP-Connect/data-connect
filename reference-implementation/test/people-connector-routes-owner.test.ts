// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The connector and connection routes of `/_ref` on an install with two
 * people. Person B holds a valid session and aims it at person A's connection:
 * B must not read it, change it, or learn that it exists. Every route answers
 * B about A's connection exactly as it answers B about a connection nobody has,
 * and A's connection and schedule are the same afterwards. SQLite, and
 * PostgreSQL when PDPP_TEST_POSTGRES_URL names a dedicated server.
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { registerConnector } from "../server/auth.ts";
import { createRequestConnectorInstanceStore } from "../server/request-store-factories.ts";
import { actAs, personActor } from "./helpers/people/actors.ts";
import {
	gmailManifest,
	type PeopleWorld,
	startPeopleWorld,
} from "./helpers/people/world.ts";

let world: PeopleWorld;
// A connector only A has a connection to, and one nobody has.
const ONLY_A = "people_only_a_source";
const NOBODY = "people_nobody_source";

before(async () => {
	world = await startPeopleWorld();
	for (const connectorId of [ONLY_A, NOBODY])
		await registerConnector({
			...gmailManifest(),
			connector_id: connectorId,
			connector_key: connectorId,
			source: { id: `https://registry.example.invalid/connectors/${connectorId}` },
		});
	const now = new Date().toISOString();
	await createRequestConnectorInstanceStore().upsert({
		connectorId: ONLY_A,
		connectorInstanceId: "cin_people_only_a",
		createdAt: now,
		displayName: "only a",
		ownerSubjectId: world.people.A.subject,
		sourceBinding: { kind: "test_account", label: "only-a@example.invalid" },
		sourceBindingKey: "only-a@example.invalid",
		sourceKind: "account",
		status: "active",
		updatedAt: now,
	});
});

after(async () => {
	await world.close();
});

const A = () => world.people.A;
const b = () => actAs(world, personActor(world, "B"));
const a = () => actAs(world, personActor(world, "A"));

/** What B can tell about an id: status and body, with the id B typed removed. */
function shape(response: { body: unknown; status: number; text: string }, id: string) {
	return {
		body: response.text
			.split(id)
			.join("<id>")
			.replace(/"request_id":"[^"]*"/u, '"request_id":"<req>"'),
		status: response.status,
	};
}

const UNKNOWN = "cin_people_nobody_has_this";

const connectionRoutes = (id: string, stream = "messages") =>
	[
		["GET", `/_ref/connections/${id}`],
		["GET", `/_ref/connector-instances/${id}`],
		["PATCH", `/_ref/connections/${id}`, { display_name: "taken over" }],
		["POST", `/_ref/connections/${id}/run`, {}],
		["PUT", `/_ref/connections/${id}/schedule`, { enabled: false, interval_seconds: 60 }],
		["POST", `/_ref/connections/${id}/schedule/pause`, {}],
		["POST", `/_ref/connections/${id}/schedule/resume`, {}],
		["DELETE", `/_ref/connections/${id}/schedule`],
		["POST", `/_ref/connections/${id}/revoke`, {}],
		["POST", `/_ref/connections/${id}/browser-profile/purge`, {}],
		["POST", `/_ref/connections/${id}/reset-state`, {}],
		["POST", `/_ref/connections/${id}/search-index/${stream}/park`, {}],
		["POST", `/_ref/connections/${id}/search-index/${stream}/rearm`, {}],
		["DELETE", `/_ref/connections/${id}`],
		["POST", `/_ref/connections/${id}/reactivate`, {}],
	] as const;

async function snapshotOfA() {
	const connection = await a().as(`/_ref/connections/${A().connectionId}`);
	const list = await a().as("/_ref/connector-instances");
	return JSON.stringify([connection.status, connection.body, list.body]);
}

for (const [method, path, body] of connectionRoutes(":id")) {
	test(`${method} ${path.replace(":id", "<connection>")}: B acting on A's connection is answered like an unknown connection, and A's is unchanged`, async () => {
		const before = await snapshotOfA();
		const init = (_id: string) => ({
			...(body === undefined ? {} : { body: body as Record<string, unknown> }),
			method,
		});
		const theirs = await b().as(path.replace(":id", A().connectionId), init(A().connectionId));
		const unknown = await b().as(path.replace(":id", UNKNOWN), init(UNKNOWN));
		assert.notEqual(theirs.status, 500, theirs.text);
		assert.deepEqual(shape(theirs, A().connectionId), shape(unknown, UNKNOWN));
		assert.equal(await snapshotOfA(), before, "A's connection is unchanged");
	});
}

test("GET /_ref/connectors/<connector>: B is answered about a connector only A uses like one nobody uses", async () => {
	const own = await a().as(`/_ref/connectors/${ONLY_A}`);
	assert.equal(own.status, 200);
	assert.ok(own.text.includes("cin_people_only_a"), "control: A sees their own");
	const theirs = await b().as(`/_ref/connectors/${ONLY_A}`);
	const nobody = await b().as(`/_ref/connectors/${NOBODY}`);
	assert.equal(theirs.status, nobody.status);
	assert.ok(!theirs.text.includes("cin_people_only_a"));
	assert.ok(!theirs.text.includes(A().connectionId));
	assert.equal(
		theirs.text.split(ONLY_A).join("<c>"),
		nobody.text.split(NOBODY).join("<c>"),
	);
	const sharedConnector = await b().as(`/_ref/connectors/${A().connectorId}`);
	assert.equal(sharedConnector.status, 200);
	assert.ok(!sharedConnector.text.includes(A().connectionId), "B's own gmail answer holds no A evidence");
	assert.ok(sharedConnector.text.includes(world.people.B.connectionId));
});

test("GET /_ref/connectors/<connector>/schedule: B reads their own schedule, never A's", async () => {
	const response = await b().as(`/_ref/connectors/${A().connectorId}/schedule`);
	assert.ok(!response.text.includes(A().connectionId));
	const nobody = await b().as(`/_ref/connectors/${ONLY_A}/schedule`);
	const none = await b().as(`/_ref/connectors/${NOBODY}/schedule`);
	assert.equal(nobody.status, none.status);
	// Each answer names a default connection made for B (a fresh random id) and a request id.
	const plain = (text: string, connector: string) =>
		text
			.split(connector)
			.join("<c>")
			.replace(/cin_[0-9a-f]{16,}/gu, "<cin>")
			.replace(/"request_id":"[^"]*"/u, '"request_id":"<req>"');
	assert.equal(plain(nobody.text, ONLY_A), plain(none.text, NOBODY));
});
