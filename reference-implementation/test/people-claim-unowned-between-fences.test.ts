// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * "Make them mine" while a second page of the same admin saves other names. Risk: the claim and the check
 * that follows it run as two locked steps, so the second page's save lands between them and the follow-up
 * check writes the first page's old sign-in name back over it (or answers an unrelated refusal after rows
 * were already assigned). Oracle: the people table after the claim, and the claim's own answer.
 *
 * The second page's save is run exactly when the claim's locked step ends: the store the claim is given
 * runs it right after the first fenced transaction it opens closes.
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { getDb } from "../server/db.ts";
import { claimUnassigned, runFirstInviteCheck } from "../server/people-upgrade.ts";
import { isPostgresStorageBackend, postgresQuery } from "../server/postgres-storage.ts";
import { createPeopleStore, type PeopleStore } from "../server/stores/people-store.ts";
import { OWNER_PASSWORD, type SoloOwnerWorld, signInAs, startPeopleWorld } from "./helpers/people/world.ts";

async function rows<T extends Record<string, unknown>>(sql: string): Promise<T[]> {
	if (isPostgresStorageBackend()) return (await postgresQuery<T>(sql)).rows;
	return getDb().prepare(sql).all() as T[];
}

async function change(sql: string): Promise<void> {
	if (isPostgresStorageBackend()) await postgresQuery(sql);
	else getDb().exec(sql);
}

let solo: SoloOwnerWorld;

before(async () => {
	solo = await startPeopleWorld({ appManagedPassword: true, soloOwner: true });
	await signInAs(solo.asUrl, "", OWNER_PASSWORD);
});

after(async () => {
	await solo.close();
});

const NOW = "2026-01-01T00:00:00Z";
const addDocument = (id: string, owner: string | null) =>
	change(
		`INSERT INTO cimd_client_documents (document_id, owner_subject_id, created_at, updated_at) VALUES ('${id}', ${owner === null ? "NULL" : `'${owner}'`}, '${NOW}', '${NOW}')`,
	);
const stored = async () => (await rows<{ name: string; sign_in_name: string }>("SELECT name, sign_in_name FROM people"))[0];

/** The real store, except that `between` runs once, right after the first fenced transaction closes. */
function storeWithSecondPage(between: () => Promise<void>): PeopleStore {
	const real = createPeopleStore();
	let pending: (() => Promise<void>) | null = between;
	return {
		...real,
		withPeopleWriteFence: async (tables, body) => {
			const result = await real.withPeopleWriteFence(tables, body);
			const step = pending;
			pending = null;
			if (step) await step();
			return result;
		},
	};
}

test("a second page that saves other names right after the claim's locked step is never overwritten with the first page's old sign-in name", async () => {
	const subject = solo.people.A.subject;
	await addDocument("doc_between_free", "owner_before_sign_in");
	// Something here no claim can take, so the check stays failed after the claim: an app registration in use
	// whose document is not an object, so it has nowhere to hold an owner.
	const [grant] = await rows<{ client_id: string }>("SELECT client_id FROM grants LIMIT 1");
	assert.ok(grant, "set-up: the install has an app");
	const [{ doc: original } = { doc: "" }] = await rows<{ doc: string }>(`SELECT CAST(metadata_json AS TEXT) AS doc FROM oauth_clients WHERE client_id = '${grant.client_id}'`);
	const json = (text: string) => (isPostgresStorageBackend() ? `'${text.replace(/'/g, "''")}'::jsonb` : `'${text.replace(/'/g, "''")}'`);
	await change(`UPDATE oauth_clients SET registration_mode = 'dynamic', metadata_json = ${json('["not", "an", "object"]')} WHERE client_id = '${grant.client_id}'`);
	try {
		const first = await runFirstInviteCheck(createPeopleStore(), { subjectId: subject }, "sam", { displayName: "Sam A" });
		assert.equal(first.kind, "ok");
		const secondPage = async () => {
			const saved = await runFirstInviteCheck(createPeopleStore(), { subjectId: subject }, "sam2", { displayName: "Sam B" });
			assert.equal(saved.kind, "ok", "the second page's check runs");
		};
		const claim = await claimUnassigned(storeWithSecondPage(secondPage), subject, { displayName: "Sam A", signInName: "sam" });
		assert.equal(claim.kind, "claimed");
		assert.deepEqual(await stored(), { name: "Sam B", sign_in_name: "sam2" }, "the second page's names stay as it saved them");
		if (claim.kind === "claimed") {
			// The answer describes the claim's own locked step, which ran under the names this page checked.
			assert.deepEqual({ name: claim.displayName, signIn: claim.signInName }, { name: "Sam A", signIn: "sam" });
			assert.equal(claim.invitingAllowed, false, "the registration no claim can take still keeps inviting off");
			assert.equal(claim.claimOffered, false, "what the press could not take is not offered again");
		}
	} finally {
		await change(`UPDATE oauth_clients SET metadata_json = ${json(original)} WHERE client_id = '${grant.client_id}'`);
		await change("DELETE FROM cimd_client_documents WHERE document_id = 'doc_between_free'");
	}
});

test("a second page that checks right after the claim's locked step does not turn the claim into a refusal", async () => {
	const subject = solo.people.A.subject;
	await addDocument("doc_between_late", "owner_before_sign_in");
	try {
		const first = await runFirstInviteCheck(createPeopleStore(), { subjectId: subject }, "sam3", { displayName: "Sam C" });
		assert.equal(first.kind, "ok");
		let secondPageAnswer = "";
		const secondPage = async () => {
			// It sends another sign-in name. Run before the claim's check, it would pass and fix "sam4".
			secondPageAnswer = (await runFirstInviteCheck(createPeopleStore(), { subjectId: subject }, "sam4", { displayName: "Sam D" })).kind;
		};
		const claim = await claimUnassigned(storeWithSecondPage(secondPage), subject, { displayName: "Sam C", signInName: "sam3" });
		assert.equal(claim.kind, "claimed", "the rows were assigned, so the answer says so");
		if (claim.kind === "claimed") assert.equal(claim.claimed, 1);
		if (claim.kind === "claimed") assert.equal(claim.invitingAllowed, true, "the claim's own check passed");
		assert.equal(secondPageAnswer, "name_locked", "so the second page is told the sign-in name is fixed");
		assert.deepEqual(await stored(), { name: "Sam C", sign_in_name: "sam3" }, "and the names the claim checked are the ones kept");
	} finally {
		await change("UPDATE people_install_state SET inviting_allowed_at = NULL WHERE singleton = 1");
		await change("DELETE FROM cimd_client_documents WHERE document_id = 'doc_between_late'");
	}
});
