// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Routes of `/_ref` that start a source for the signed-in person, and the
 * catalog route that registers one for everybody, on an install with two
 * people. What a person starts is theirs and no one else's: the connection a
 * route makes or runs belongs to the person whose session asked, person B's
 * rows are the same afterwards, and a person who is not an admin cannot change
 * the shared catalog.
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { registerConnector } from "../server/auth.ts";
import { createConnectorInstallService } from "../server/connector-install/index.ts";
import { installedConnectorManifestRegistration } from "../server/connector-install/manifest-registration.ts";
import { createRequestConnectorInstanceStore } from "../server/request-store-factories.ts";
import { actAs, type ActorResponse, personActor } from "./helpers/people/actors.ts";
import { createBrowserArtifactFixtures, setBrowserHostCapability } from "./helpers/browser-artifact-fixtures.ts";
import { openPersonalDb, readSchema } from "./helpers/people/personal-data.ts";
import { changedTables, hashPersonRows } from "./helpers/people/row-fingerprint.ts";
import { containsTarget } from "./helpers/people/server-isolation.ts";
import { readShippedManifests } from "./helpers/shipped-manifests.ts";
import { gmailManifest, type PeopleWorld, startPeopleWorld } from "./helpers/people/world.ts";

/** A connector only B has a connection to. */
const ONLY_B = "people_only_b_source";
const ONLY_B_CONNECTION = "cin_people_only_b";

const fixtures = createBrowserArtifactFixtures();
const restoreHost = setBrowserHostCapability(true);
let world: PeopleWorld | undefined;

before(async () => {
	// The fixtures own the data directory and a browser-capable host, so a browser connector can start enrolling.
	world = await startPeopleWorld({
		connectorInstallService: createConnectorInstallService({
			...installedConnectorManifestRegistration,
			catalogLoader: async () => [],
		}),
		credentialCaptureTest: true,
	});
	const amazon = readShippedManifests().find((entry) => entry.file === "amazon.json")?.manifest;
	assert.ok(amazon, "shipped amazon manifest");
	await registerConnector((await fixtures.publish(amazon as Record<string, unknown>)) as never);
	await registerConnector({
		...gmailManifest(),
		connector_id: ONLY_B,
		connector_key: ONLY_B,
		source: { id: `https://registry.example.invalid/connectors/${ONLY_B}` },
	});
	const now = new Date().toISOString();
	await createRequestConnectorInstanceStore().upsert({
		connectorId: ONLY_B,
		connectorInstanceId: ONLY_B_CONNECTION,
		createdAt: now,
		displayName: "only b",
		ownerSubjectId: peopleWorld().people.B.subject,
		sourceBinding: { kind: "test_account", label: "only-b@example.invalid" },
		sourceBindingKey: "only-b@example.invalid",
		sourceKind: "account",
		status: "active",
		updatedAt: now,
	});
});

after(async () => {
	await world?.close();
	restoreHost();
	fixtures.close();
});

function peopleWorld(): PeopleWorld {
	assert.ok(world, "the two-person world started");
	return world;
}

const as = (person: "A" | "B") => actAs(peopleWorld(), personActor(peopleWorld(), person));

/** Runs `attempt`, then checks B's rows are the same as before it. */
async function leavingBUntouched<T>(attempt: () => Promise<T>): Promise<T> {
	const current = peopleWorld();
	const db = openPersonalDb(current.backend);
	const schema = await readSchema(db);
	const before = await hashPersonRows(db, schema, current.people.B.subject);
	const result = await attempt();
	assert.deepEqual(
		changedTables(before, await hashPersonRows(db, schema, current.people.B.subject)),
		[],
		"none of B's rows changed",
	);
	return result;
}

/** The ids of one person's connections to a connector, as that person sees them. */
async function connectionIds(person: "A" | "B", connectorId: string): Promise<string[]> {
	const listed = await as(person).as(`/_ref/connections?connector_id=${encodeURIComponent(connectorId)}`);
	assert.equal(listed.status, 200, listed.text);
	return (listed.body as { data: { connector_instance_id: string }[] }).data.map((row) => row.connector_instance_id);
}

async function ownerOf(connectionId: string): Promise<string | undefined> {
	return (await createRequestConnectorInstanceStore().get(connectionId))?.ownerSubjectId;
}

function createdId(reply: ActorResponse): string {
	assert.equal(reply.status, 201, reply.text);
	return (reply.body as { connection_id: string }).connection_id;
}

test("AS POST /_ref/connectors/:connectorId/browser-enrollment-shell", async (t) => {
	const current = peopleWorld();
	const shellId = await leavingBUntouched(async () =>
		createdId(await as("A").as("/_ref/connectors/amazon/browser-enrollment-shell", { body: {}, method: "POST" })),
	);
	assert.equal(await ownerOf(shellId), current.people.A.subject, "the shell is A's");
	assert.equal((await connectionIds("B", "amazon")).includes(shellId), false, "B's list does not hold it");
	t.diagnostic(`People source/setup backend: ${current.backend}`);
});

test("AS POST /_ref/connectors/:connectorId/draft-connection", async (t) => {
	const current = peopleWorld();
	const request = {
		body: { setup_fields: { account_email: "shared-mailbox@example.invalid" } },
		method: "POST",
	};
	const path = `/_ref/connectors/${encodeURIComponent(current.people.A.connectorId)}/draft-connection`;
	// B sets up a mailbox first. A asking for the same mailbox must get A's own draft, not B's.
	const draftOfB = createdId(await as("B").as(path, request));
	const draftOfA = await leavingBUntouched(async () => createdId(await as("A").as(path, request)));
	assert.notEqual(draftOfA, draftOfB, "A's draft is not B's connection");
	assert.equal(await ownerOf(draftOfA), current.people.A.subject, "the draft is A's");
	assert.equal(await ownerOf(draftOfB), current.people.B.subject, "B's draft is still B's");
	assert.equal((await connectionIds("B", current.people.A.connectorId)).includes(draftOfA), false);
	t.diagnostic(`People source/setup backend: ${current.backend}`);
});

test("AS POST /_ref/connectors/:connectorId/run", async (t) => {
	const current = peopleWorld();
	assert.deepEqual(await connectionIds("A", ONLY_B), [], "A starts with no connection to this source");
	const reply = await leavingBUntouched(() =>
		as("A").as(`/_ref/connectors/${ONLY_B}/run`, { body: {}, method: "POST" }),
	);
	assert.equal(containsTarget(reply.text, ONLY_B_CONNECTION), false, "the answer does not name B's connection");
	// A connector run addressed by connector id acts on the asking person's own connection, made for them if need be.
	const own = await connectionIds("A", ONLY_B);
	assert.equal(own.length, 1, "A now has a connection of their own");
	assert.notEqual(own[0], ONLY_B_CONNECTION);
	assert.equal(await ownerOf(own[0] as string), current.people.A.subject);
	assert.deepEqual(await connectionIds("B", ONLY_B), [ONLY_B_CONNECTION], "B's list is the one connection B had");
	t.diagnostic(`People source/setup backend: ${current.backend}`);
});

test("AS POST /connectors", async (t) => {
	const current = peopleWorld();
	const newKey = "people_registered_source";
	const manifest = {
		...gmailManifest(),
		connector_id: newKey,
		connector_key: newKey,
		source: { id: `https://registry.example.invalid/connectors/${newKey}` },
	};
	const attempt = { body: manifest as Record<string, unknown>, method: "POST" };
	const refused = await leavingBUntouched(() => as("B").as("/connectors", attempt));
	assert.equal(refused.status, 403, "a person who is not an admin cannot change the shared catalog");
	assert.equal((await as("A").as(`/connectors/${newKey}`)).status, 404, "nothing was registered");
	// Control: the same manifest registers when the admin sends it.
	const registered = await as("A").as("/connectors", attempt);
	assert.equal(registered.status, 201, registered.text);
	assert.equal((await as("B").as(`/connectors/${newKey}`)).status, 200, "everyone sees the admin's registration");
	t.diagnostic(`People source/setup backend: ${current.backend}`);
});
