// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Things a person creates for themselves in the console: a browser that gets notifications, and a client document for
 * a local assistant. Each lands under the person who made it and under nobody else, even when the other person already
 * holds the same endpoint. Invitation links are the other half: a person who is signed in here cannot use one to make
 * another person, and learns nothing about it beyond whether it is still open.
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { createPeopleStore } from "../server/stores/people-store.ts";
import { actAs, personActor, sendActorRequest } from "./helpers/people/actors.ts";
import { openPersonalDb, type PersonalDb, readSchema } from "./helpers/people/personal-data.ts";
import { changedTables, hashPersonRows, type RowHashes } from "./helpers/people/row-fingerprint.ts";
import { containsTarget } from "./helpers/people/server-isolation.ts";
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

async function rowsOf(person: "A" | "B"): Promise<RowHashes> {
	return await hashPersonRows(db, await readSchema(db), world.people[person].subject);
}

interface PushRow {
	device_label: string | null;
	endpoint: string;
	id: string;
	owner_subject_id: string;
}

async function subscriptionsOf(person: "A" | "B"): Promise<PushRow[]> {
	const reply = await actAs(world, personActor(world, person)).as("/_ref/web-push/subscriptions");
	assert.equal(reply.status, 200);
	return (reply.body as { data: PushRow[] }).data;
}

test("AS POST /_ref/web-push/subscriptions", async () => {
	const { A, B } = world.people;
	const beforeB = await rowsOf("B");
	const [bOriginal] = await subscriptionsOf("B");
	assert.equal(bOriginal?.endpoint, B.pushEndpoint, "set-up: B holds its own subscription");

	// A registers the very endpoint B already holds, with keys of A's own. The registration is A's.
	const registered = await actAs(world, personActor(world, "A")).as("/_ref/web-push/subscriptions", {
		body: {
			device_label: "A's browser",
			subscription: { endpoint: B.pushEndpoint, keys: { auth: "auth-a-misc", p256dh: "key-a-misc" } },
		},
		method: "POST",
	});
	assert.equal(registered.status, 201, registered.text);
	const record = (registered.body as { subscription: PushRow }).subscription;
	assert.equal(record.owner_subject_id, A.subject, "the registration names A as its owner");
	assert.equal(record.endpoint, B.pushEndpoint);

	assert.deepEqual(
		(await subscriptionsOf("A")).filter((row) => row.endpoint === B.pushEndpoint).map((row) => [row.id, row.owner_subject_id]),
		[[record.id, A.subject]],
		"A lists the registration under A",
	);
	assert.deepEqual(
		(await subscriptionsOf("B")).map((row) => [row.id, row.owner_subject_id, row.device_label]),
		[[bOriginal?.id, B.subject, bOriginal?.device_label]],
		"B still lists exactly its own registration",
	);
	assert.deepEqual(changedTables(beforeB, await rowsOf("B")), [], "none of B's rows changed");
});

test("AS POST /_ref/web-push/test", async () => {
	const { B } = world.people;
	// B takes its own browser off, so B has nothing to notify and A's one browser is the only difference between them.
	const removed = await actAs(world, personActor(world, "B")).as("/_ref/web-push/subscriptions", {
		body: { endpoint: B.pushEndpoint },
		method: "DELETE",
	});
	assert.equal(removed.status, 200);
	assert.deepEqual(await subscriptionsOf("B"), [], "set-up: B holds no browser");
	assert.ok((await subscriptionsOf("A")).length > 0, "set-up: A holds a browser");
	const beforeB = await rowsOf("B");

	// The fixture's push service is not reachable, so a send to a held browser reports a failure; no browser, no send.
	const asA = await actAs(world, personActor(world, "A")).as("/_ref/web-push/test", { body: {}, method: "POST" });
	assert.equal(asA.status, 200, asA.text);
	assert.equal((asA.body as { failed: boolean }).failed, true, "A's own browser was tried");
	assert.deepEqual(changedTables(beforeB, await rowsOf("B")), [], "none of B's rows changed");
	const asB = await actAs(world, personActor(world, "B")).as("/_ref/web-push/test", { body: {}, method: "POST" });
	assert.equal(asB.status, 200, asB.text);
	assert.deepEqual(
		asB.body,
		{ attempted: 0, failed: false, object: "web_push_test_notification", sent: 0, unavailable: false },
		"B has no browser, so nothing was tried, whatever A holds",
	);
});

test("AS POST /_ref/cimd-client-documents", async () => {
	const { A, B } = world.people;
	const documentsOf = async (person: "A" | "B") => {
		const reply = await actAs(world, personActor(world, person)).as("/_ref/cimd-client-documents");
		assert.equal(reply.status, 200);
		return (reply.body as { data: { client_name: string; document_id: string }[] }).data;
	};
	const create = async (person: "A" | "B", name: string) => {
		const reply = await actAs(world, personActor(world, person)).as("/_ref/cimd-client-documents", {
			body: { client_name: name, redirect_uris: ["http://127.0.0.1/callback"] },
			method: "POST",
		});
		assert.equal(reply.status, 201, reply.text);
		return (reply.body as { document_id: string }).document_id;
	};
	const bDocument = await create("B", "B's assistant");
	const beforeB = await rowsOf("B");
	const aDocument = await create("A", "A's assistant");
	assert.notEqual(aDocument, bDocument);
	assert.deepEqual((await documentsOf("A")).map((row) => row.document_id), [aDocument], "A lists only A's document");
	assert.deepEqual((await documentsOf("B")).map((row) => row.document_id), [bDocument], "B lists only B's document");
	assert.deepEqual(
		await db.all("SELECT owner_subject_id FROM cimd_client_documents WHERE document_id = ?", [aDocument]),
		[{ owner_subject_id: A.subject }],
		"the stored owner is A",
	);
	assert.equal(containsTarget(JSON.stringify(await documentsOf("A")), B.subject), false);
	assert.deepEqual(changedTables(beforeB, await rowsOf("B")), [], "none of B's rows changed");
});

/** A fresh invitation by A, as an admin makes one, and the token its link carries. */
async function invitationByA(name: string): Promise<string> {
	const named = await actAs(world, personActor(world, "A")).as("/owner/me/name", { body: { name: "Ada" }, method: "POST" });
	assert.equal(named.status, 204, "set-up: the invitation shows its maker's name");
	const reply = await actAs(world, personActor(world, "A")).as("/owner/people/invites", { body: { name }, method: "POST" });
	assert.equal(reply.status, 201, reply.text);
	const token = new URLSearchParams(new URL((reply.body as { link: string }).link).hash.slice(1)).get("token");
	assert.ok(token);
	return token;
}

test("AS POST /owner/invite/preview", async () => {
	const token = await invitationByA("Maya");
	const peopleBefore = (await createPeopleStore().list()).length;
	const beforeB = await rowsOf("B");
	for (const who of ["A", "B"] as const) {
		// A signed-in person holding an invitation learns only that it is open, not whose it is or what it names.
		const open = await actAs(world, personActor(world, who)).as("/owner/invite/preview", { body: { token }, method: "POST" });
		assert.equal(open.status, 409);
		assert.deepEqual(open.body, {
			error: { code: "already_signed_in", invite: "open", message: "Sign out to accept this invite." },
		});
		assert.equal(containsTarget(open.text, "Maya"), false, "the invitation's name is not shown");
		assert.equal(open.text.includes("invitedBy"), false, "its maker is not shown");
	}
	// Control: someone who is signed out is shown the invitation, so the refusal above is about being signed in.
	const signedOut = await sendActorRequest(world.asUrl, "/owner/invite/preview", {}, { body: { token }, method: "POST" });
	assert.equal(signedOut.status, 200);
	assert.equal((signedOut.body as { name: string }).name, "Maya");
	assert.equal((await createPeopleStore().list()).length, peopleBefore, "no person was made");
	assert.deepEqual(changedTables(beforeB, await rowsOf("B")), [], "none of B's rows changed");
});

test("AS POST /owner/invite/accept", async () => {
	const token = await invitationByA("Nia");
	const password = "a password specific to the invited person";
	const peopleBefore = (await createPeopleStore().list()).map((person) => person.subjectId).sort();
	const beforeA = await rowsOf("A");
	const beforeB = await rowsOf("B");
	for (const who of ["A", "B"] as const) {
		// A signed-in person cannot use an invitation to make a second sign-in for themselves.
		const refused = await actAs(world, personActor(world, who)).as("/owner/invite/accept", {
			body: { password, signInName: `nia-${who.toLowerCase()}`, token },
			method: "POST",
		});
		assert.equal(refused.status, 409);
		assert.deepEqual(refused.body, { error: { code: "already_signed_in", message: "Sign out to accept this invite." } });
		assert.equal(refused.headers.get("Set-Cookie"), null, "no session was started");
	}
	assert.deepEqual((await createPeopleStore().list()).map((person) => person.subjectId).sort(), peopleBefore, "no person was made");
	// Control: the invitation is still open for someone who is signed out.
	const signedOut = await sendActorRequest(world.asUrl, "/owner/invite/preview", {}, { body: { token }, method: "POST" });
	assert.equal(signedOut.status, 200, "the invitation was not used up");
	assert.deepEqual(changedTables(beforeA, await rowsOf("A")), [], "none of A's rows changed");
	assert.deepEqual(changedTables(beforeB, await rowsOf("B")), [], "none of B's rows changed");
});
