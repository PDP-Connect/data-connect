// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * "Make them mine" is only right on a server that has only ever had one owner. Risk: another person
 * joined, was removed or purged, and left rows with no owner that are theirs; or inviting was already
 * allowed; a claim then hands those rows to the admin. A second risk: an app registration whose
 * document is JSON null cannot take an owner key, so the claim reports success and the check keeps
 * failing. Oracle: the status and error code, every row's owner unchanged on a refusal, and the check
 * passing after a claim of the null-document registration.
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

// One world for the file: a second one would find the first one's rows and be refused as pre-existing data.
let world: SoloOwnerWorld;
let cookie: string;
before(async () => {
	world = await startPeopleWorld({ appManagedPassword: true, soloOwner: true });
	cookie = await signInAs(world.asUrl, "", OWNER_PASSWORD);
});
after(async () => {
	await world.close();
});

async function post(path: string, body: unknown = {}) {
	const response = await fetch(`${world.asUrl}${path}`, {
		body: JSON.stringify(body),
		headers: { Accept: "application/json", "Content-Type": "application/json", Cookie: cookie },
		method: "POST",
	});
	return { body: (await response.json().catch(() => null)) as any, status: response.status };
}

async function addStrayDocument(id: string): Promise<void> {
	const now = "2026-01-01T00:00:00Z";
	await change(
		`INSERT INTO cimd_client_documents (document_id, owner_subject_id, created_at, updated_at) VALUES ('${id}', NULL, '${now}', '${now}')`,
	);
}

const documentOwners = () =>
	rows<{ k: string; s: string | null }>("SELECT document_id AS k, owner_subject_id AS s FROM cimd_client_documents ORDER BY k");

test("a person who joined and was purged leaves no right to claim: refused, nothing changes", async () => {
	await addStrayDocument("doc_theirs");
	// The only person now is the admin; the other one was purged, and their row stays.
	await change(
		"INSERT INTO people (person_id, subject_id, name, is_admin, created_at, removed_at, purged_at) VALUES ('per_gone', 'sub_gone', 'Gone', 0, 1, 2, 3)",
	);
	try {
		const before = await documentOwners();
		assert.equal((await post("/owner/people/first-invite", { signInName: "ada" })).body.claimOffered, false);
		const refused = await post("/owner/people/claim-unowned");
		assert.equal(refused.status, 409);
		assert.equal(refused.body.error.code, "not_first_owner");
		assert.deepEqual(await claimUnassigned(createPeopleStore(), world.people.A.subject), { kind: "not_first_owner" });
		assert.deepEqual(await documentOwners(), before);
		assert.equal(before.find((row) => row.k === "doc_theirs")?.s, null);
	} finally {
		await change("DELETE FROM people WHERE person_id = 'per_gone'");
		await change("DELETE FROM cimd_client_documents WHERE document_id = 'doc_theirs'");
	}
});

test("once inviting was allowed, the claim is refused", async () => {
	await addStrayDocument("doc_late");
	try {
		assert.equal((await post("/owner/people/first-invite", { signInName: "ada" })).status, 200);
		await change(
			"INSERT INTO people_install_state(singleton, inviting_allowed_at) VALUES(1, 5) ON CONFLICT(singleton) DO UPDATE SET inviting_allowed_at = 5",
		);
		const before = await documentOwners();
		const refused = await post("/owner/people/claim-unowned");
		assert.equal(refused.status, 409);
		assert.equal(refused.body.error.code, "not_first_owner");
		assert.deepEqual(await documentOwners(), before);
	} finally {
		await change("UPDATE people_install_state SET inviting_allowed_at = NULL WHERE singleton = 1");
		await change("DELETE FROM cimd_client_documents WHERE document_id = 'doc_late'");
	}
});

test("an app registration whose document is JSON null is claimed, and the check then passes", async () => {
	const [grant] = await rows<{ client_id: string }>("SELECT client_id FROM grants LIMIT 1");
	assert.ok(grant, "set-up: the install has an app");
	await change(`UPDATE oauth_clients SET registration_mode = 'dynamic', metadata_json = 'null' WHERE client_id = '${grant.client_id}'`);
	const checked = await post("/owner/people/first-invite", { signInName: "ada" });
	assert.equal(checked.body.invitingAllowed, false);
	assert.equal(checked.body.ownership.claimable, 1);
	const claimed = await post("/owner/people/claim-unowned");
	assert.equal(claimed.status, 200);
	assert.equal(claimed.body.claimed, 1);
	assert.equal(claimed.body.invitingAllowed, true, "the same claim that reports success makes the check pass");
	const [issuer] = await rows<{ issuer: string | null }>(
		isPostgresStorageBackend()
			? `SELECT metadata_json->>'issuer_subject_id' AS issuer FROM oauth_clients WHERE client_id = '${grant.client_id}'`
			: `SELECT json_extract(metadata_json, '$.issuer_subject_id') AS issuer FROM oauth_clients WHERE client_id = '${grant.client_id}'`,
	);
	assert.equal(issuer?.issuer, world.people.A.subject);
});
