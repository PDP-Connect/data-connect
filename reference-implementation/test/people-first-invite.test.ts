// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The first-invite check on a whole install that was set up before several
 * people could share it: one owner with sources, records, apps, tokens, a
 * collector, a webhook, a schedule and an alert. The check must leave all of it
 * exactly as it was, say that all of it is theirs, and only then record that
 * inviting is allowed. Run through the real routes; on PostgreSQL when the
 * runner supplies a listener.
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { issueOwnerToken } from "../server/auth.ts";
import { getDb } from "../server/db.ts";
import {
	checkOwnership,
	OWNERSHIP_TABLES,
	runFirstInviteCheck,
} from "../server/people-upgrade.ts";
import {
	isPostgresStorageBackend,
	postgresQuery,
} from "../server/postgres-storage.ts";
import { createPeopleStore } from "../server/stores/people-store.ts";
import {
	OWNER_PASSWORD,
	type SoloOwnerWorld,
	signInAs,
	startPeopleWorld,
} from "./helpers/people/world.ts";

async function rows<T extends Record<string, unknown>>(
	sql: string,
): Promise<T[]> {
	if (isPostgresStorageBackend()) return (await postgresQuery<T>(sql)).rows;
	return getDb().prepare(sql).all() as T[];
}

let solo: SoloOwnerWorld;

before(async () => {
	solo = await startPeopleWorld({ appManagedPassword: true, soloOwner: true });
});

after(async () => {
	await solo.close();
});

const INVENTORY_TABLES = [
	"connector_instances",
	"records",
	"grants",
	"tokens",
	"device_exporters",
	"client_event_subscriptions",
	"web_push_subscriptions",
	"connector_schedules",
	"blobs",
	"run_history",
] as const;

async function inventory(): Promise<Record<string, number>> {
	const counts: Record<string, number> = {};
	for (const table of INVENTORY_TABLES) {
		const row = (
			await rows<{ n: number | string }>(`SELECT COUNT(*) AS n FROM ${table}`)
		)[0];
		counts[table] = Number(row?.n ?? 0);
	}
	return counts;
}

async function ownersSeen(): Promise<string[]> {
	const found = new Set<string>();
	for (const [table, column] of [
		["connector_instances", "owner_subject_id"],
		["grants", "subject_id"],
		["tokens", "subject_id"],
		["device_exporters", "owner_subject_id"],
		["client_event_subscriptions", "subject_id"],
		["web_push_subscriptions", "owner_subject_id"],
	] as const) {
		for (const row of await rows<Record<string, string>>(
			`SELECT DISTINCT ${column} AS s FROM ${table}`,
		)) {
			found.add(String(row.s));
		}
	}
	return [...found].sort();
}

test("an existing install: the first-invite check passes, and the inventory is the same and still all theirs", async () => {
	const before = await inventory();
	assert.ok(
		(before.connector_instances ?? 0) > 0 && (before.records ?? 0) > 0,
		"set-up: the install has data",
	);
	const ownersBefore = await ownersSeen();
	assert.deepEqual(
		ownersBefore,
		["owner_local"],
		"set-up: everything has one owner",
	);

	const people = createPeopleStore();
	const admin = await people.findBySubject("owner_local");
	assert.ok(admin, "set-up: the install owner is a person");
	// An upgrade that stops after each step leaves the inventory alone and inviting off.
	for (const step of ["name_saved", "checked"] as const) {
		await assert.rejects(
			runFirstInviteCheck(people, admin, "ada", {
				checkpoint(reached) {
					if (reached === step) throw new Error(`killed after ${step}`);
				},
			}),
		);
		assert.equal(await people.readInvitingAllowedAt(), null);
		assert.deepEqual(await inventory(), before);
	}

	const cookie = await signInAs(solo.asUrl, "", OWNER_PASSWORD);
	const response = await fetch(`${solo.asUrl}/owner/people/first-invite`, {
		body: JSON.stringify({ signInName: "Ada" }),
		headers: {
			Accept: "application/json",
			"Content-Type": "application/json",
			Cookie: cookie,
		},
		method: "POST",
	});
	const body = (await response.json()) as {
		invitingAllowed: boolean;
		ownership: {
			counts: Record<string, number>;
			passed: boolean;
			summary: string;
		};
		signInName: string;
	};
	assert.equal(response.status, 200);
	assert.equal(body.invitingAllowed, true);
	assert.equal(body.signInName, "ada");
	assert.equal(body.ownership.passed, true);
	assert.match(body.ownership.summary, /^Everything here is yours/u);
	assert.ok(body.ownership.counts.sources && body.ownership.counts.sources > 0);

	assert.deepEqual(
		await inventory(),
		before,
		"nothing was added, removed or moved",
	);
	assert.deepEqual(
		await ownersSeen(),
		ownersBefore,
		"everything is still owned by the same person",
	);
	assert.ok(
		await people.readInvitingAllowedAt(),
		"inviting is recorded as allowed",
	);

	const state = await fetch(`${solo.asUrl}/owner/people/first-invite`, {
		headers: { Accept: "application/json", Cookie: cookie },
	});
	assert.equal(
		((await state.json()) as { invitingAllowed: boolean }).invitingAllowed,
		true,
	);
});

test("a leftover token owned by nobody the install knows keeps inviting off, and is named", async () => {
	const stray = await issueOwnerToken("a_subject_nobody_knows", {
		clientId: "pdpp_cli",
	});
	assert.ok(stray);
	const found = await createPeopleStore().withPeopleWriteFence(
		OWNERSHIP_TABLES,
		(tx) => checkOwnership(tx, "owner_local"),
	);
	assert.equal(found.passed, false);
	assert.equal(found.unowned.tokens, 1);
	assert.match(found.summary, /^Some things here have no owner: 1 tokens/u);
});
