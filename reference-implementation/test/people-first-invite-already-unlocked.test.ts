// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A server that has only ever had one person, whose before-invite check already passed and whose invitation is
 * already sent, then lost a data source row under its records (as older data can). The check does not run again: it
 * answers at once that inviting is allowed, gives nothing back and writes nothing (server/people-upgrade.ts returns
 * before any claim). The records stay that person's all the same: Explore, their app and the assistant still return
 * them, by the one-person reading rule (server/person-scope.ts, resolveFanInBindings).
 *
 * That rule ends when the first invitation is accepted. So the acceptance first gives the admin what is provably
 * theirs while they are still the only person (settleBeforeFirstMember: the same automatic claim the check makes),
 * and the admin reads the same records after the new person joins as before. The new person reads none of them.
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { change, MARK, SECRET, worldReads } from "./helpers/people/unowned-reads.ts";
import { OWNER_PASSWORD, type SoloOwnerWorld, signInAs, startPeopleWorld } from "./helpers/people/world.ts";

let solo: SoloOwnerWorld;
let reader: ReturnType<typeof worldReads>;

before(async () => {
	solo = await startPeopleWorld({ appManagedPassword: true, soloOwner: true });
	reader = worldReads(solo);
});

after(async () => {
	await solo.close();
});

async function check(cookie: string): Promise<{ claimOffered: boolean; claimed: number; invitingAllowed: boolean }> {
	const response = await fetch(`${solo.asUrl}/owner/people/first-invite`, {
		// The admin names themself in the same check: an admin with no name cannot invite (#1514).
		body: JSON.stringify({ name: "Ada", signInName: "ada" }),
		headers: { Accept: "application/json", "Content-Type": "application/json", Cookie: cookie },
		method: "POST",
	});
	assert.equal(response.status, 200, await response.clone().text());
	return (await response.json()) as { claimOffered: boolean; claimed: number; invitingAllowed: boolean };
}

function tokenOf(link: string): string {
	return new URLSearchParams(new URL(link).hash.slice(1)).get("token") ?? "";
}

// The reads that keep such records on a one-person server (people-removed-source-records-one-person.test.ts).
const STILL_FOUND = [
	"A (administrator) session: Explore records",
	`A (administrator) app: search ${MARK.gone}`,
	`A (administrator) app, assistant: search ${MARK.gone}`,
	"A (administrator) app: messages",
	"A (administrator) app, assistant: messages",
];

test("after the check passed, a lost data source row changes nothing: inviting stays allowed and the records stay theirs, also once someone joins", async () => {
	await reader.ingestMarker("A", MARK.gone, SECRET.gone);
	const cookie = await signInAs(solo.asUrl, "", OWNER_PASSWORD);
	const first = await check(cookie);
	assert.equal(first.invitingAllowed, true, "control: everything is theirs, so the check passes and inviting is allowed");
	const invited = await fetch(`${solo.asUrl}/owner/people/invites`, {
		body: JSON.stringify({ name: "Alex" }),
		headers: { Accept: "application/json", "Content-Type": "application/json", Cookie: cookie },
		method: "POST",
	});
	assert.equal(invited.status, 201, await invited.clone().text());
	const { link } = (await invited.json()) as { link: string };

	await change(`DELETE FROM connector_instances WHERE connector_instance_id = '${reader.person("A").connectionId}'`);
	const again = await check(cookie);
	assert.deepEqual(
		{ claimOffered: again.claimOffered, claimed: again.claimed, invitingAllowed: again.invitingAllowed },
		{ claimOffered: false, claimed: 0, invitingAllowed: true },
		"the check does not run again: inviting stays allowed, nothing is offered or given back",
	);
	const found = await reader.found("A", [SECRET.gone], ["A"]);
	assert.deepEqual(STILL_FOUND.filter((name) => !found.includes(name)), [], `found through: ${found.join("; ") || "nothing"}`);

	// The invitation sent before the row was lost is accepted: the server now has two people.
	const accepted = await fetch(`${solo.asUrl}/owner/invite/accept`, {
		body: JSON.stringify({ password: "a password that only Alex knows", signInName: "alex", token: tokenOf(link) }),
		headers: { Accept: "application/json", "Content-Type": "application/json" },
		method: "POST",
	});
	assert.equal(accepted.status, 201, await accepted.clone().text());
	const joined = await reader.found("A", [SECRET.gone], ["A"]);
	assert.deepEqual(STILL_FOUND.filter((name) => !joined.includes(name)), [], `after someone joined, found through: ${joined.join("; ") || "nothing"}`);
	const alexCookie = (accepted.headers.getSetCookie?.() ?? []).map((value) => value.split(";")[0]).join("; ");
	assert.ok(alexCookie, "the new person is signed in");
	const alexExplore = await fetch(`${solo.asUrl}/_ref/explore/records?limit=200`, { headers: { Cookie: alexCookie } });
	assert.equal(alexExplore.status, 200, "control: the new person's Explore answers");
	assert.doesNotMatch(await alexExplore.text(), new RegExp(SECRET.gone), "the new person reads none of the admin's records");
});
