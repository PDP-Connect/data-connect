// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The service-path twins of people-first-invite-already-unlocked.test.ts. A server that has only ever had one person
 * passed the before-invite check, then lost a data source row under that person's records. The records still read as
 * theirs by the one-person reading rule, which ends when a second person exists. So every way to join first gives the
 * admin what is provably theirs (settleBeforeFirstMember): here, joining through the sign-in service by an invitation
 * and by the "who can join" rule. Without that, the admin's records read for no one once the second person joins.
 */

import assert from "node:assert/strict";

import { isPostgresStorageBackend } from "../server/postgres-storage.ts";
import { registerConnector } from "../server/auth.ts";
import { canonicalConnectorKey } from "../server/connector-key.ts";
import { eachBackend } from "./helpers/people/both-backends.ts";
import { cookieOf, type ProviderWorld, SESSION_COOKIE, withProviderWorld } from "./helpers/people/provider-world.ts";
import { gmailManifest } from "./helpers/people/world.ts";

const LOST_SOURCE = "cin_lost_source_under_admin";
const SECRET = "zqsecretservicejoin7f3a";

/** A message record under a data source that has no row: what a lost source row leaves under the admin's records. */
async function loseSourceUnderAdminRecords(world: ProviderWorld): Promise<void> {
	const manifest = gmailManifest();
	await registerConnector(manifest);
	const columns = "connector_id, connector_instance_id, stream, record_key, record_json, emitted_at, semantic_time";
	const values = [
		canonicalConnectorKey(manifest.connector_id) ?? manifest.connector_id,
		LOST_SOURCE,
		"messages",
		"message_lost_1",
		JSON.stringify({ id: "message_lost_1", received_at: "2026-04-02T00:00:00Z", subject: `lost ${SECRET}`, thread_id: "t_lost" }),
		"2026-04-02T00:00:00Z",
		"2026-04-02T00:00:00Z",
	];
	await world.sql(
		isPostgresStorageBackend()
			? `INSERT INTO records(${columns}, primary_key_text) VALUES(?, ?, ?, ?, ?::jsonb, ?, ?, ?)`
			: `INSERT INTO records(${columns}) VALUES(?, ?, ?, ?, ?, ?, ?)`,
		isPostgresStorageBackend() ? [...values, "message_lost_1"] : values,
	);
	const sources = await world.people.list();
	assert.equal(sources.length, 1, "control: the admin is the only person");
}

async function exploreText(world: ProviderWorld, session: string): Promise<string> {
	const response = await world.get("/_ref/explore/records?limit=200", session);
	assert.equal(response.status, 200, "Explore answers");
	return await response.text();
}

async function assertRecordsStayWithAdmin(world: ProviderWorld, member: string): Promise<void> {
	assert.match(await exploreText(world, world.admin), new RegExp(SECRET), "the admin still reads their records");
	assert.doesNotMatch(await exploreText(world, member), new RegExp(SECRET), "the new person reads none of the admin's records");
	assert.equal((await world.people.list()).length, 2, "the server now has two people");
}

eachBackend("an invitation accepted through the sign-in service first settles the admin's records, so a lost source row leaves them theirs", async () => {
	await withProviderWorld(async (world) => {
		await loseSourceUnderAdminRecords(world);
		assert.match(await exploreText(world, world.admin), new RegExp(SECRET), "control: the one-person reading rule shows the admin their records");
		const maya = await world.joinThroughService("Maya", "maya");
		await assertRecordsStayWithAdmin(world, maya);
	});
});

eachBackend("a join by the rule first settles the admin's records, so a lost source row leaves them theirs", async () => {
	await withProviderWorld(async (world) => {
		const view = (await (await world.get("/owner/provider/admission", world.admin)).json()) as { revision: string };
		const saved = await world.post("/owner/provider/admission", { revision: view.revision, rule: "anyone", confirmAnyone: true }, world.admin);
		assert.equal(saved.status, 204);
		await loseSourceUnderAdminRecords(world);
		assert.match(await exploreText(world, world.admin), new RegExp(SECRET), "control: the one-person reading rule shows the admin their records");

		const attempt = await world.authorize(await world.post("/owner/provider/login", {}), "maya");
		const arrived = await fetch(attempt.callback, { headers: { Accept: "application/json", Cookie: attempt.browser }, redirect: "manual" });
		assert.equal(arrived.status, 200, await arrived.clone().text());
		const { join } = (await arrived.json()) as { join: string };
		assert.ok(join, "the newcomer is asked to join");
		const joined = await world.post("/owner/provider/join", { join }, attempt.browser);
		assert.equal(joined.status, 303, await joined.clone().text());
		const maya = cookieOf(joined, SESSION_COOKIE);
		assert.ok(maya, "the new person is signed in");
		await assertRecordsStayWithAdmin(world, maya);
	});
});
