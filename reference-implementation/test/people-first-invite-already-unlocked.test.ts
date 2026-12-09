// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A server that has only ever had one person, whose before-invite check already passed, then lost a data source row
 * under its records (as older data can). The check does not run again: it answers at once that inviting is allowed,
 * gives nothing back and writes nothing (server/people-upgrade.ts returns before any claim). The records stay that
 * person's all the same: Explore, their app and the assistant still return them, by the one-person reading rule
 * (server/person-scope.ts, resolveFanInBindings). Nothing in between leaves the person unable to invite or unable to
 * read what they read the day before.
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
		body: JSON.stringify({ signInName: "ada" }),
		headers: { Accept: "application/json", "Content-Type": "application/json", Cookie: cookie },
		method: "POST",
	});
	assert.equal(response.status, 200, await response.clone().text());
	return (await response.json()) as { claimOffered: boolean; claimed: number; invitingAllowed: boolean };
}

// The reads that keep such records on a one-person server (people-removed-source-records-one-person.test.ts).
const STILL_FOUND = [
	"A (administrator) session: Explore records",
	`A (administrator) app: search ${MARK.gone}`,
	`A (administrator) app, assistant: search ${MARK.gone}`,
	"A (administrator) app: messages",
	"A (administrator) app, assistant: messages",
];

test("after the check passed, a lost data source row changes nothing: inviting stays allowed and the records stay theirs", async () => {
	await reader.ingestMarker("A", MARK.gone, SECRET.gone);
	const cookie = await signInAs(solo.asUrl, "", OWNER_PASSWORD);
	const first = await check(cookie);
	assert.equal(first.invitingAllowed, true, "control: everything is theirs, so the check passes and inviting is allowed");

	await change(`DELETE FROM connector_instances WHERE connector_instance_id = '${reader.person("A").connectionId}'`);
	const again = await check(cookie);
	assert.deepEqual(
		{ claimOffered: again.claimOffered, claimed: again.claimed, invitingAllowed: again.invitingAllowed },
		{ claimOffered: false, claimed: 0, invitingAllowed: true },
		"the check does not run again: inviting stays allowed, nothing is offered or given back",
	);
	const found = await reader.found("A", [SECRET.gone], ["A"]);
	assert.deepEqual(STILL_FOUND.filter((name) => !found.includes(name)), [], `found through: ${found.join("; ") || "nothing"}`);
});
