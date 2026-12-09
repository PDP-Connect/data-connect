// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The before-invite check makes things with no owner the admin's on its own, on a server that has only ever had
 * this one person. Risk: it takes something that had an owner, runs where someone else could own the rows, or
 * an app or the admin loses access because of it. Oracle: owners of every row that had one are unchanged,
 * the app's read of its source works after the check, and on a server that has had a second person nothing
 * is taken.
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { getDb } from "../server/db.ts";
import { isPostgresStorageBackend, postgresQuery } from "../server/postgres-storage.ts";
import { OWNER_PASSWORD, type SoloOwnerWorld, signInAs, startPeopleWorld } from "./helpers/people/world.ts";

async function rows<T extends Record<string, unknown>>(sql: string): Promise<T[]> {
	if (isPostgresStorageBackend()) return (await postgresQuery<T>(sql)).rows;
	return getDb().prepare(sql).all() as T[];
}

async function change(sql: string): Promise<void> {
	if (isPostgresStorageBackend()) await postgresQuery(sql);
	else getDb().exec(sql);
}

let world: SoloOwnerWorld;
let cookie: string;
before(async () => {
	world = await startPeopleWorld({ appManagedPassword: true, soloOwner: true });
	cookie = await signInAs(world.asUrl, "", OWNER_PASSWORD);
});
after(async () => {
	await world.close();
});

async function check() {
	const response = await fetch(`${world.asUrl}/owner/people/first-invite`, {
		body: JSON.stringify({ signInName: "ada" }),
		headers: { Accept: "application/json", "Content-Type": "application/json", Cookie: cookie },
		method: "POST",
	});
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	return { body: (await response.json()) as any, status: response.status };
}

/** A read of the admin's records, as their app (its grant's token) or as a script or tool (an owner token). */
async function read(token: string) {
	const A = world.people.A;
	const response = await fetch(
		`${world.rsUrl}/v1/streams/messages/records?connector_id=${A.connectorId}&connector_instance_id=${A.connectionId}`,
		{ headers: { Authorization: `Bearer ${token}` } },
	);
	return { status: response.status, text: await response.text() };
}

// Only these can have no owner at all: every other owned table declares its owner NOT NULL (db.ts).
const owners = () =>
	rows<{ k: string; s: string | null }>(
		isPostgresStorageBackend()
			? "SELECT document_id AS k, owner_subject_id AS s FROM cimd_client_documents UNION ALL SELECT client_id AS k, metadata_json::jsonb->>'issuer_subject_id' AS s FROM oauth_clients ORDER BY k"
			: "SELECT document_id AS k, owner_subject_id AS s FROM cimd_client_documents UNION ALL SELECT client_id AS k, json_extract(metadata_json, '$.issuer_subject_id') AS s FROM oauth_clients ORDER BY k",
	);

test("on a server that has had a second person, the check takes nothing and inviting stays off", async () => {
	const now = "2026-01-01T00:00:00Z";
	await change(`INSERT INTO cimd_client_documents (document_id, owner_subject_id, created_at, updated_at) VALUES ('doc_maybe_theirs', NULL, '${now}', '${now}')`);
	await change(
		"INSERT INTO people (person_id, subject_id, name, is_admin, created_at, removed_at, purged_at) VALUES ('per_gone', 'sub_gone', 'Gone', 0, 1, 2, 3)",
	);
	try {
		const before = await owners();
		const checked = await check();
		assert.equal(checked.status, 200);
		assert.equal(checked.body.claimed, 0, "a purged person may have owned it: nothing is taken");
		assert.equal(checked.body.invitingAllowed, false);
		assert.deepEqual(await owners(), before);
	} finally {
		await change("DELETE FROM people WHERE person_id = 'per_gone'");
		await change("DELETE FROM cimd_client_documents WHERE document_id = 'doc_maybe_theirs'");
	}
});

test("a row owned by an id nobody here has is never taken and keeps inviting off; a second check takes nothing more", async () => {
	const now = "2026-01-01T00:00:00Z";
	await change(`INSERT INTO cimd_client_documents (document_id, owner_subject_id, created_at, updated_at) VALUES ('doc_stranger', 'a_subject_nobody_knows', '${now}', '${now}')`);
	await change(`INSERT INTO cimd_client_documents (document_id, owner_subject_id, created_at, updated_at) VALUES ('doc_loose', NULL, '${now}', '${now}')`);
	try {
		const first = await check();
		assert.equal(first.body.claimed, 1, "only the row with no owner is taken");
		assert.equal(first.body.invitingAllowed, false, "the stranger's row still keeps inviting off");
		const after = await owners();
		assert.equal(after.find((row) => row.k === "doc_stranger")?.s, "a_subject_nobody_knows");
		assert.equal(after.find((row) => row.k === "doc_loose")?.s, world.people.A.subject);
		const again = await check();
		assert.equal(again.body.claimed, 0, "running the check again takes nothing");
		assert.deepEqual(await owners(), after);
	} finally {
		await change("DELETE FROM cimd_client_documents WHERE document_id IN ('doc_stranger', 'doc_loose')");
	}
});

test("an app registration whose document is not an object is left as it is; one that is JSON null is taken", async () => {
	const A = world.people.A;
	const now = "2026-01-01T00:00:00Z";
	const document = async () =>
		(await rows<{ doc: string }>(`SELECT CAST(metadata_json AS TEXT) AS doc FROM oauth_clients WHERE client_id = '${A.app.clientId}'`))[0]?.doc;
	const original = await document();
	assert.ok(original, "set-up: the app has a registration");
	const stored = (text: string) => (isPostgresStorageBackend() ? `'${text.replace(/'/g, "''")}'::jsonb` : `'${text.replace(/'/g, "''")}'`);
	// Invalid JSON cannot be stored in a PostgreSQL JSONB column; SQLite keeps whatever text it is given.
	const kinds: Array<[string, string]> = [
		["an array", '["keep", "me"]'],
		["a string", '"keep me"'],
		["a number", "42"],
		...(isPostgresStorageBackend() ? [] : ([["text that is not JSON", "keep me, not json"]] as Array<[string, string]>)),
	];
	// A row owned by an unknown id keeps inviting off throughout, so the later tests still find inviting not yet allowed.
	await change(`INSERT INTO cimd_client_documents (document_id, owner_subject_id, created_at, updated_at) VALUES ('doc_holds_off', 'a_subject_nobody_knows', '${now}', '${now}')`);
	try {
		for (const [what, text] of kinds) {
			await change(`UPDATE oauth_clients SET registration_mode = 'dynamic', metadata_json = ${stored(text)} WHERE client_id = '${A.app.clientId}'`);
			const before = await document();
			const checked = await check();
			assert.equal(checked.status, 200, `${what}: the check runs`);
			assert.equal(checked.body.claimed, 0, `${what}: nothing is taken`);
			assert.ok(checked.body.ownership.unowned["app registrations"] >= 1, `${what}: the check names it`);
			assert.equal(await document(), before, `${what}: its content is untouched`);
		}
		await change(`UPDATE oauth_clients SET registration_mode = 'dynamic', metadata_json = ${stored("null")} WHERE client_id = '${A.app.clientId}'`);
		const taken = await check();
		assert.equal(taken.body.claimed, 1, "JSON null starts from an empty document and takes the issuer");
		const issuer = (await owners()).find((row) => row.k === A.app.clientId)?.s;
		assert.equal(issuer, A.subject);
	} finally {
		await change(`UPDATE oauth_clients SET metadata_json = ${stored(original)} WHERE client_id = '${A.app.clientId}'`);
		await change("DELETE FROM cimd_client_documents WHERE document_id = 'doc_holds_off'");
	}
});

test("on a server that has only ever had the admin, the check makes what has no owner theirs, keeps every owner, and the app and a script still read", async () => {
	const A = world.people.A;
	const now = "2026-01-01T00:00:00Z";
	for (const token of [A.app.accessToken, A.ownerToken]) {
		const granted = await read(token);
		assert.equal(granted.status, 200, "set-up: the app and the script read the admin's records");
		assert.ok(granted.text.includes(A.recordKey));
	}
	// As an install copied in before it had people: a document and the app's own registration have no owner.
	await change(`INSERT INTO cimd_client_documents (document_id, owner_subject_id, created_at, updated_at) VALUES ('doc_no_owner', NULL, '${now}', '${now}')`);
	await change(
		isPostgresStorageBackend()
			? `UPDATE oauth_clients SET registration_mode = 'dynamic', metadata_json = metadata_json - 'issuer_subject_id' WHERE client_id = '${A.app.clientId}'`
			: `UPDATE oauth_clients SET registration_mode = 'dynamic', metadata_json = json_remove(metadata_json, '$.issuer_subject_id') WHERE client_id = '${A.app.clientId}'`,
	);
	const before = await owners();

	const checked = await check();
	assert.equal(checked.status, 200);
	assert.equal(checked.body.claimed, 2, "the document and the app's registration were taken");
	assert.equal(checked.body.invitingAllowed, true, "with nothing left without an owner, inviting is on");

	const ownersAfter = await owners();
	assert.equal(ownersAfter.length, before.length, "nothing was added or removed");
	for (const row of before) {
		const now = ownersAfter.find((other) => other.k === row.k)?.s;
		// Pre-registered clients ship with the server and never carry an issuer: they stay as they are.
		const taken = row.k === "doc_no_owner" || row.k === A.app.clientId;
		assert.equal(now, taken ? A.subject : row.s, `${row.k}: an owner is kept; only what had none becomes the admin's`);
	}
	for (const [who, token] of [["the app", A.app.accessToken], ["the script", A.ownerToken]] as const) {
		const after = await read(token);
		assert.equal(after.status, 200, `${who} still reads`);
		assert.ok(after.text.includes(A.recordKey), `${who} gets the same record`);
	}
	const own = await fetch(`${world.asUrl}/owner/people`, { headers: { Accept: "application/json", Cookie: cookie } });
	assert.equal(own.status, 200, "the admin is still signed in and can manage people");
});
