// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * "Make them mine" is offered only when it would move something, and the panel's numbers are what it moves. On a
 * server that has only ever had its admin, records of a data source whose connector is not installed can be given
 * back to no one (a connection's connector must exist): they keep inviting off, and nothing can be claimed for them.
 * Risk: the button is offered for them, so a press changes nothing and the panel comes back; or the panel counts a
 * data source the press does not move, or misses one it does. The roots are disjoint: a data source under an owner
 * id that names no person has no records, and a different, removed data source has records and no row.
 * Oracle: claimOffered and claimPlan from the check, against the rows the press then moves.
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { getDb } from "../server/db.ts";
import { isPostgresStorageBackend, postgresQuery } from "../server/postgres-storage.ts";
import { OWNER_PASSWORD, type SoloOwnerWorld, signInAs, startPeopleWorld } from "./helpers/people/world.ts";

let solo: SoloOwnerWorld;
let cookie: string;

before(async () => {
	solo = await startPeopleWorld({ appManagedPassword: true, soloOwner: true });
	cookie = await signInAs(solo.asUrl, "", OWNER_PASSWORD);
});

after(async () => {
	await solo.close();
});

/** Change the database as an older server left it: past the routes and the foreign keys, which never allow this. */
async function change(sql: string): Promise<void> {
	if (isPostgresStorageBackend()) {
		await postgresQuery(`SET session_replication_role = replica; ${sql}; SET session_replication_role = origin`);
		return;
	}
	const db = getDb();
	db.pragma("foreign_keys = OFF");
	try {
		db.exec(sql);
	} finally {
		db.pragma("foreign_keys = ON");
	}
}

async function rows<T extends Record<string, unknown>>(sql: string): Promise<T[]> {
	if (isPostgresStorageBackend()) return (await postgresQuery<T>(sql)).rows;
	return getDb().prepare(sql).all() as T[];
}

function recordInsert(connectorId: string, connectionId: string, key: string): string {
	return isPostgresStorageBackend()
		? `INSERT INTO records (connector_id, connector_instance_id, stream, record_key, primary_key_text, record_json, emitted_at) VALUES ('${connectorId}', '${connectionId}', 'messages', '${key}', '${key}', '{}', '2026-01-01T00:00:00Z')`
		: `INSERT INTO records (connector_id, connector_instance_id, stream, record_key, record_json, emitted_at) VALUES ('${connectorId}', '${connectionId}', 'messages', '${key}', '{}', '2026-01-01T00:00:00Z')`;
}

async function post(path: string, body: unknown) {
	const response = await fetch(`${solo.asUrl}${path}`, {
		body: JSON.stringify(body),
		headers: { Accept: "application/json", "Content-Type": "application/json", Cookie: cookie },
		method: "POST",
	});
	// The tests read fields off the answer by name; its shape is the route's.
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	return { body: (await response.json().catch(() => null)) as any, status: response.status };
}

const check = () => post("/owner/people/first-invite", { signInName: "ada" });
const NONE = { app: 0, "data source": 0, device: 0, other: 0, schedule: 0, "script or tool": 0 };

test("nothing claimable: records of a connector that is not installed keep inviting off, and Make them mine is not offered", async () => {
	await change(recordInsert("not_installed", "cin_not_installed", "kept-1"));
	const checked = await check();
	assert.equal(checked.status, 200);
	assert.equal(checked.body.invitingAllowed, false, "they are not the admin's, so inviting stays off");
	assert.equal(checked.body.claimed, 0, "they cannot be given back");
	assert.equal(checked.body.claimOffered, false, "the press would move nothing, so it is not offered");
	assert.equal(checked.body.claimPlan, null);
});

test("disjoint roots: the plan counts the data source the press moves, not the removed one the check gave back", async () => {
	const A = solo.people.A;
	await change(
		`INSERT INTO connector_instances (connector_instance_id, owner_subject_id, connector_id, display_name, status, source_kind, source_binding_key, source_binding_json, created_at, updated_at) VALUES ('cin_legacy', 'owner_before_sign_in', '${A.connectorId}', 'Legacy', 'paused', 'account', 'legacy', '{}', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
	);
	await change(
		`INSERT INTO connector_schedules (connector_instance_id, connector_id, interval_seconds, enabled, owner_assisted, created_at, updated_at)
		 VALUES ('cin_legacy', '${A.connectorId}', 7200, TRUE, TRUE, '2026-01-01', '2026-01-01')`,
	);
	await change(recordInsert(A.connectorId, "cin_removed", "removed-1"));
	const checked = await check();
	assert.equal(checked.body.claimed, 1, "the removed data source is given back by the check, with no panel");
	assert.equal(checked.body.claimOffered, true);
	assert.deepEqual(checked.body.claimPlan, { counts: { ...NONE, "data source": 1, schedule: 1 } }, "the legacy source and its schedule move together");

	const claimed = await post("/owner/people/claim-unowned", { name: checked.body.displayName, signInName: checked.body.signInName });
	assert.equal(claimed.status, 200);
	assert.equal(claimed.body.claimed, 1, "only the source needs a new owner id");
	const schedules = await rows(
		`SELECT c.owner_subject_id, s.interval_seconds, CASE WHEN s.owner_assisted THEN 1 ELSE 0 END AS assisted
		 FROM connector_schedules s JOIN connector_instances c USING (connector_instance_id)
		 WHERE s.connector_instance_id = 'cin_legacy'`,
	);
	assert.deepEqual(schedules, [{ owner_subject_id: A.subject, interval_seconds: 7200, assisted: 1 }]);
	const owners = await rows<{ connector_instance_id: string; owner_subject_id: string }>(
		"SELECT connector_instance_id, owner_subject_id FROM connector_instances WHERE connector_instance_id IN ('cin_legacy', 'cin_removed') ORDER BY connector_instance_id",
	);
	assert.deepEqual(
		owners.map((row) => [row.connector_instance_id, row.owner_subject_id]),
		[["cin_legacy", A.subject], ["cin_removed", A.subject]],
	);
	assert.equal(claimed.body.invitingAllowed, false, "the records of the connector that is not installed are still left");
	assert.equal(claimed.body.claimOffered, false, "the press is not offered again");
});

test("a second Continue after the press: nothing left can be moved, so no panel", async () => {
	const again = await check();
	assert.equal(again.status, 200);
	assert.equal(again.body.claimed, 0);
	assert.equal(again.body.invitingAllowed, false);
	assert.equal(again.body.claimOffered, false);
	assert.equal(again.body.claimPlan, null);
});
