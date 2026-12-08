// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * "Make them mine" on an install that was set up before several people could share it.
 * Risk: the claim gives away or removes something that already had an owner, runs for someone
 * who is not the admin, or runs once a second person exists. Oracle: row counts and the owner
 * of every row that had one are unchanged; the stray row owned by someone else stays theirs;
 * a repeat changes nothing; the check passes afterwards.
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { getDb } from "../server/db.ts";
import { claimUnassigned } from "../server/people-upgrade.ts";
import { isPostgresStorageBackend, postgresQuery } from "../server/postgres-storage.ts";
import { createPeopleStore } from "../server/stores/people-store.ts";
import { OWNER_PASSWORD, type SoloOwnerWorld, signInAs, startPeopleWorld } from "./helpers/people/world.ts";

async function rows<T extends Record<string, unknown>>(sql: string): Promise<T[]> {
	if (isPostgresStorageBackend()) return (await postgresQuery<T>(sql)).rows;
	return getDb().prepare(sql).all() as T[];
}

async function change(sql: string): Promise<void> {
	if (isPostgresStorageBackend()) await postgresQuery(sql);
	else getDb().exec(sql);
}

/** What a page sends to "Make them mine": the names the server last answered a check with. */
const checkedNames = (answer: { displayName: string; signInName: string }) => ({ name: answer.displayName, signInName: answer.signInName });

let solo: SoloOwnerWorld;
let cookie: string;

before(async () => {
	solo = await startPeopleWorld({ appManagedPassword: true, soloOwner: true });
	cookie = await signInAs(solo.asUrl, "", OWNER_PASSWORD);
});

after(async () => {
	await solo.close();
});

const OWNED_TABLES = [
	["connector_instances", "owner_subject_id", "connector_instance_id"],
	["grants", "subject_id", "grant_id"],
	["tokens", "subject_id", "token_id"],
	["cimd_client_documents", "owner_subject_id", "document_id"],
] as const;

async function snapshot() {
	const taken: Record<string, Record<string, string | null>> = {};
	const counts: Record<string, number> = {};
	for (const [table, column, key] of OWNED_TABLES) {
		const found = await rows<Record<string, string | null>>(`SELECT ${key} AS k, ${column} AS s FROM ${table}`);
		counts[table] = found.length;
		taken[table] = Object.fromEntries(found.map((row) => [String(row.k), row.s ?? null]));
	}
	return { counts, owners: taken };
}

async function post(path: string, body: unknown = {}, session = cookie) {
	const response = await fetch(`${solo.asUrl}${path}`, {
		body: JSON.stringify(body),
		headers: { Accept: "application/json", "Content-Type": "application/json", Cookie: session },
		method: "POST",
	});
	// The tests read fields off the answer by name; its shape is the route's.
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	return { body: (await response.json().catch(() => null)) as any, status: response.status };
}

test("the claim assigns only rows with no owner, deletes nothing, and the check then passes; a repeat changes nothing", async () => {
	const first = await snapshot();
	assert.ok(Object.keys(first.owners.connector_instances ?? {}).length > 0, "set-up: the install has a source");
	const [grant] = await rows<{ client_id: string }>("SELECT client_id FROM grants LIMIT 1");
	assert.ok(grant, "set-up: the install has an app");
	const now = "2026-01-01T00:00:00Z";
	const insert = (id: string, owner: string | null) =>
		change(
			`INSERT INTO cimd_client_documents (document_id, owner_subject_id, created_at, updated_at) VALUES ('${id}', ${owner === null ? "NULL" : `'${owner}'`}, '${now}', '${now}')`,
		);
	// Two documents copied in with no owner, one the admin's, one owned by someone the install does not know.
	await insert("doc_no_owner_1", null);
	await insert("doc_no_owner_2", null);
	await insert("doc_admin", "owner_local");
	await insert("doc_stranger", "a_subject_nobody_knows");
	// An app registration that was used before the server had people: its issuer is missing.
	await change(
		isPostgresStorageBackend()
			? `UPDATE oauth_clients SET registration_mode = 'dynamic', metadata_json = metadata_json - 'issuer_subject_id' WHERE client_id = '${grant.client_id}'`
			: `UPDATE oauth_clients SET registration_mode = 'dynamic', metadata_json = json_remove(metadata_json, '$.issuer_subject_id') WHERE client_id = '${grant.client_id}'`,
	);
	const before = await snapshot();
	const clientRows = await rows<{ client_id: string; metadata_json: unknown }>("SELECT client_id, metadata_json FROM oauth_clients ORDER BY client_id");

	const checked = await post("/owner/people/first-invite", { signInName: "ada" });
	assert.equal(checked.status, 200);
	assert.equal(checked.body.invitingAllowed, false);
	assert.equal(checked.body.claimOffered, true, "the only person is offered the claim");
	assert.equal(checked.body.ownership.claimable, 3, "two documents and one app registration have no owner");

	const claimed = await post("/owner/people/claim-unowned", checkedNames(checked.body));
	assert.equal(claimed.status, 200);
	assert.equal(claimed.body.claimed, 3);
	assert.equal(claimed.body.invitingAllowed, false, "the document owned by someone else still keeps inviting off");

	const after = await snapshot();
	assert.deepEqual(after.counts, before.counts, "no row was added or removed");
	for (const [table, owners] of Object.entries(before.owners)) {
		for (const [key, owner] of Object.entries(owners)) {
			if (owner !== null) assert.equal(after.owners[table]?.[key], owner, `${table} ${key} kept its owner`);
		}
	}
	assert.equal(after.owners.cimd_client_documents?.doc_stranger, "a_subject_nobody_knows", "someone else's row is not taken");
	assert.equal(after.owners.cimd_client_documents?.doc_no_owner_1, "owner_local");
	assert.equal(after.owners.cimd_client_documents?.doc_no_owner_2, "owner_local");
	const issuers = await rows<{ client_id: string; issuer: string | null }>(
		isPostgresStorageBackend()
			? "SELECT client_id, metadata_json->>'issuer_subject_id' AS issuer FROM oauth_clients ORDER BY client_id"
			: "SELECT client_id, json_extract(metadata_json, '$.issuer_subject_id') AS issuer FROM oauth_clients ORDER BY client_id",
	);
	assert.equal(issuers.find((row) => row.client_id === grant.client_id)?.issuer, "owner_local");
	assert.equal(issuers.length, clientRows.length, "no registration was added or removed");

	// With the stranger's document gone the check passes, and nothing more is claimed.
	await change("DELETE FROM cimd_client_documents WHERE document_id = 'doc_stranger'");
	const again = await post("/owner/people/claim-unowned", checkedNames(claimed.body));
	assert.equal(again.status, 200);
	assert.equal(again.body.claimed, 0, "running it again changes nothing");
	assert.equal(again.body.invitingAllowed, true);
	assert.ok(await createPeopleStore().readInvitingAllowedAt(), "inviting is recorded as allowed");
});

test("a claim without a person signed in is refused and changes nothing", async () => {
	const before = await snapshot();
	const response = await fetch(`${solo.asUrl}/owner/people/claim-unowned`, {
		body: "{}",
		headers: { Accept: "application/json", "Content-Type": "application/json" },
		method: "POST",
	});
	assert.ok([401, 403, 404].includes(response.status), `status ${response.status}`);
	assert.deepEqual(await snapshot(), before);
});

test("claimUnassigned refuses someone who is not an active admin", async () => {
	const people = createPeopleStore();
	assert.deepEqual(await claimUnassigned(people, "a_subject_nobody_knows", { displayName: "", signInName: "" }), { kind: "forbidden" });
});
