// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * With two people on the install, rows with no owner could be either person's, so "Make them mine"
 * must refuse the admin and must never answer a member. Oracle: status codes, and every row's owner
 * and the row counts unchanged.
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { getDb } from "../server/db.ts";
import { claimUnassigned } from "../server/people-upgrade.ts";
import { isPostgresStorageBackend, postgresQuery } from "../server/postgres-storage.ts";
import { createPeopleStore } from "../server/stores/people-store.ts";
import { type PeopleWorld, startPeopleWorld } from "./helpers/people/world.ts";

async function rows<T extends Record<string, unknown>>(sql: string): Promise<T[]> {
	if (isPostgresStorageBackend()) return (await postgresQuery<T>(sql)).rows;
	return getDb().prepare(sql).all() as T[];
}

let world: PeopleWorld;
before(async () => {
	world = await startPeopleWorld();
});
after(async () => {
	await world.close();
});

const claim = async (cookie: string) => {
	const response = await fetch(`${world.asUrl}/owner/people/claim-unowned`, {
		body: "{}",
		headers: { Accept: "application/json", "Content-Type": "application/json", Cookie: cookie },
		method: "POST",
	});
	// The tests read fields off the answer by name; its shape is the route's.
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	return { body: (await response.json().catch(() => null)) as any, status: response.status };
};

const everyOwner = async () =>
	(await rows<{ k: string; s: string | null }>("SELECT connector_instance_id AS k, owner_subject_id AS s FROM connector_instances ORDER BY k"));

test("with two people the admin is refused and a member gets a 404; no row changes", async () => {
	const before = await everyOwner();
	assert.ok(before.length >= 2, "set-up: both people have sources");
	const admin = await claim(world.people.A.sessionCookie);
	assert.equal(admin.status, 409);
	assert.equal(admin.body.error.code, "several_people");
	const member = await claim(world.people.B.sessionCookie);
	assert.equal(member.status, 404);
	assert.deepEqual(await everyOwner(), before);
});

test("claimUnassigned itself re-checks the count of people inside its transaction", async () => {
	const before = await everyOwner();
	const result = await claimUnassigned(createPeopleStore(), world.people.A.subject, { displayName: "", signInName: "" });
	assert.deepEqual(result, { kind: "several_people" });
	assert.deepEqual(await everyOwner(), before);
});
