// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The decisions on a parked authorization request, on an install with two people.
 * A starts an authorization request and the server parks it for A. B holds a
 * valid session and aims a decision at A's request. Each route must answer B
 * about A's request exactly as it answers B about a request nobody made, A's
 * request must stay open, and A's rows must be the same afterwards.
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { actAs, type ActorResponse, personActor } from "./helpers/people/actors.ts";
import { parkChallenge, registerClient } from "./helpers/people/oauth-challenges.ts";
import { openPersonalDb, readSchema } from "./helpers/people/personal-data.ts";
import { changedTables, hashPersonRows } from "./helpers/people/row-fingerprint.ts";
import { sameRefusal, unknownTarget } from "./helpers/people/server-isolation.ts";
import { type PeopleWorld, startPeopleWorld } from "./helpers/people/world.ts";

// One world for the file: a PostgreSQL test database admits a single world, and its rows stay after it closes.
let world: PeopleWorld;
before(async () => {
	world = await startPeopleWorld();
});
after(async () => world?.close());

const PACKAGE = "/oauth/authorize/mcp-package";
const CHALLENGES = "/oauth/authorize/consent-challenges";

async function challengeRow(id: string): Promise<{ owner_subject_id: string; status: string } | undefined> {
	const rows = await openPersonalDb(world.backend).all(
		"SELECT owner_subject_id, status FROM consent_challenges WHERE id = ?",
		[id],
	);
	return rows[0] as { owner_subject_id: string; status: string } | undefined;
}

/** A's stored rows, taken before and after B acts, so a change in any personal table of A shows. */
async function rowsOf(subject: string) {
	const db = openPersonalDb(world.backend);
	return hashPersonRows(db, await readSchema(db), subject);
}

function assertRefusedAsUnknown(
	other: ActorResponse,
	unknown: ActorResponse,
	challenge: string,
	message: string,
): void {
	assert.equal(other.status, 404, `${message}: ${other.text}`);
	assert.ok(
		sameRefusal(other, unknown, [challenge], [unknownTarget(challenge)]),
		`${message}: B's answer about A's challenge differs from the answer about one that names nothing`,
	);
}

test("AS POST /oauth/authorize/mcp-package/confirm", async (t) => {
	const { A } = world.people;
	const a = actAs(world, personActor(world, "A"));
	const b = actAs(world, personActor(world, "B"));
	const challenge = await parkChallenge(a, await registerClient(a), "confirm");
	const rowsOfA = await rowsOf(A.subject);

	const confirm = (who: typeof a, id: string) =>
		who.as(`${PACKAGE}/confirm`, { body: { consent_challenge: id }, method: "POST" });
	const unknown = await confirm(b, unknownTarget(challenge));
	assertRefusedAsUnknown(await confirm(b, challenge), unknown, challenge, "B confirms A's challenge");
	assert.deepEqual(changedTables(rowsOfA, await rowsOf(A.subject)), [], "B's attempt left A's rows unchanged");
	assert.deepEqual(await challengeRow(challenge), { owner_subject_id: A.subject, status: "pending" });
	// The control: A reaches the review check (A has not reviewed anything yet), not the not-found answer.
	const own = await confirm(a, challenge);
	assert.equal(own.status, 400, own.text);
	assert.match(JSON.stringify(own.body), /Review what you want to share/u);
	t.diagnostic(`People protocol backend: ${world.backend}`);
});

test("AS POST /oauth/authorize/consent-challenges/:challenge/accept", async (t) => {
	const { A } = world.people;
	const a = actAs(world, personActor(world, "A"));
	const b = actAs(world, personActor(world, "B"));
	const challenge = await parkChallenge(a, await registerClient(a), "accept");
	const rowsOfA = await rowsOf(A.subject);

	const accept = (who: typeof a, id: string) =>
		who.as(`${CHALLENGES}/${encodeURIComponent(id)}/accept`, { body: {}, method: "POST" });
	const unknown = await accept(b, unknownTarget(challenge));
	assertRefusedAsUnknown(await accept(b, challenge), unknown, challenge, "B accepts A's challenge");
	assert.deepEqual(changedTables(rowsOfA, await rowsOf(A.subject)), [], "B's attempt left A's rows unchanged");
	assert.deepEqual(await challengeRow(challenge), { owner_subject_id: A.subject, status: "pending" });
	// The control: A's accept with nothing chosen is refused for its content, not as an unknown challenge,
	// and the challenge stays open so A can choose and try again.
	const own = await accept(a, challenge);
	assert.equal(own.status, 400, own.text);
	assert.deepEqual(await challengeRow(challenge), { owner_subject_id: A.subject, status: "pending" });
	t.diagnostic(`People protocol backend: ${world.backend}`);
});

test("AS POST /oauth/authorize/consent-challenges/:challenge/reject", async (t) => {
	const { A } = world.people;
	const a = actAs(world, personActor(world, "A"));
	const b = actAs(world, personActor(world, "B"));
	const challenge = await parkChallenge(a, await registerClient(a), "reject");
	const rowsOfA = await rowsOf(A.subject);

	const reject = (who: typeof a, id: string) =>
		who.as(`${CHALLENGES}/${encodeURIComponent(id)}/reject`, { body: {}, method: "POST" });
	const unknown = await reject(b, unknownTarget(challenge));
	assertRefusedAsUnknown(await reject(b, challenge), unknown, challenge, "B rejects A's challenge");
	assert.deepEqual(changedTables(rowsOfA, await rowsOf(A.subject)), [], "B's refusal left A's rows unchanged");
	assert.deepEqual(await challengeRow(challenge), { owner_subject_id: A.subject, status: "pending" });

	// A's own refusal works: the client is told access_denied and the challenge is closed.
	const own = await reject(a, challenge);
	assert.equal(own.status, 200, own.text);
	assert.match((own.body as { redirect_url?: string }).redirect_url ?? "", /error=access_denied/u);
	assert.deepEqual(await challengeRow(challenge), { owner_subject_id: A.subject, status: "rejected" });
	t.diagnostic(`People protocol backend: ${world.backend}`);
});
