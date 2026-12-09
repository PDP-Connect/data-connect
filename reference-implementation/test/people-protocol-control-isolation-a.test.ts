// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Authorization requests that wait for a person to choose what to share, on an
 * install with two people. A starts an authorization request and the server
 * parks it for A. B holds a valid session and aims it at A's parked request.
 * Each route must answer B about A's request exactly as it answers B about a
 * request nobody made, and A's rows must be the same afterwards.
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

function readPackage(challenge: string): string {
	return `${PACKAGE}?consent_challenge=${encodeURIComponent(challenge)}`;
}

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

test("AS GET /oauth/authorize", async (t) => {
	const { A, B } = world.people;
	const a = actAs(world, personActor(world, "A"));
	const b = actAs(world, personActor(world, "B"));
	const rowsOfB = await rowsOf(B.subject);

	const clientId = await registerClient(a);
	const challenge = await parkChallenge(a, clientId);

	// The request is parked for the person who made it: the row names A, and A can open it.
	assert.deepEqual(await challengeRow(challenge), { owner_subject_id: A.subject, status: "pending" });
	assert.equal((await a.as(readPackage(challenge))).status, 200, "A opens the request A started");
	assertRefusedAsUnknown(
		await b.as(readPackage(challenge)),
		await b.as(readPackage(unknownTarget(challenge))),
		challenge,
		"B opens A's parked request",
	);
	assert.deepEqual(changedTables(rowsOfB, await rowsOf(B.subject)), [], "A's authorize request wrote nothing of B's");

	// The other way round, which is what fails if the route stops reading the session person and falls back to the
	// default owner (A in this world): B's request is parked for B, B can open it, and A is refused it as unknown.
	const rowsOfA = await rowsOf(A.subject);
	const bClient = await registerClient(b, "People protocol fixture B");
	const bChallenge = await parkChallenge(b, bClient);
	assert.deepEqual(await challengeRow(bChallenge), { owner_subject_id: B.subject, status: "pending" });
	assert.equal((await b.as(readPackage(bChallenge))).status, 200, "B opens the request B started");
	assertRefusedAsUnknown(
		await a.as(readPackage(bChallenge)),
		await a.as(readPackage(unknownTarget(bChallenge))),
		bChallenge,
		"A opens B's parked request",
	);
	assert.deepEqual(changedTables(rowsOfA, await rowsOf(A.subject)), [], "B's authorize request wrote nothing of A's");
	t.diagnostic(`People protocol backend: ${world.backend}`);
});

test("AS GET /oauth/authorize/mcp-package", async (t) => {
	const { A } = world.people;
	const a = actAs(world, personActor(world, "A"));
	const b = actAs(world, personActor(world, "B"));
	const challenge = await parkChallenge(a, await registerClient(a), "read");

	const own = await a.as(readPackage(challenge));
	assert.equal(own.status, 200, own.text);
	const rowsOfAAfterOwnRead = await rowsOf(A.subject);
	const unknown = await b.as(readPackage(unknownTarget(challenge)));
	assertRefusedAsUnknown(await b.as(readPackage(challenge)), unknown, challenge, "B reads A's challenge");
	// The native review mark is a write on the challenge; B's request must not make it.
	assertRefusedAsUnknown(
		await b.as(`${readPackage(challenge)}&native=1`),
		await b.as(`${readPackage(unknownTarget(challenge))}&native=1`),
		challenge,
		"B marks A's challenge for native review",
	);
	assert.deepEqual(changedTables(rowsOfAAfterOwnRead, await rowsOf(A.subject)), [], "B's reads left A's rows unchanged");
	assert.equal((await a.as(readPackage(challenge))).status, 200, "A's challenge is still pending");
	t.diagnostic(`People protocol backend: ${world.backend}`);
});

test("AS POST /oauth/authorize/mcp-package", async (t) => {
	const { A } = world.people;
	const a = actAs(world, personActor(world, "A"));
	const b = actAs(world, personActor(world, "B"));
	const challenge = await parkChallenge(a, await registerClient(a), "approve");
	const rowsOfA = await rowsOf(A.subject);

	const decide = (who: typeof a, id: string) =>
		who.as(PACKAGE, { body: { consent_challenge: id }, method: "POST" });
	const unknown = await decide(b, unknownTarget(challenge));
	assertRefusedAsUnknown(await decide(b, challenge), unknown, challenge, "B decides A's challenge");
	assert.deepEqual(changedTables(rowsOfA, await rowsOf(A.subject)), [], "B's attempt left A's rows unchanged");
	assert.deepEqual(await challengeRow(challenge), { owner_subject_id: A.subject, status: "pending" });
	// The control: the same request from A is not refused as unknown, so the 404 above is about whose request it is.
	assert.notEqual((await decide(a, challenge)).status, 404, "A's own challenge is found");
	t.diagnostic(`People protocol backend: ${world.backend}`);
});

test("AS POST /oauth/authorize/mcp-package/cancel", async (t) => {
	const { A } = world.people;
	const a = actAs(world, personActor(world, "A"));
	const b = actAs(world, personActor(world, "B"));
	const challenge = await parkChallenge(a, await registerClient(a), "cancel");
	const rowsOfA = await rowsOf(A.subject);

	const cancel = (who: typeof a, id: string) =>
		who.as(`${PACKAGE}/cancel`, { body: { consent_challenge: id }, method: "POST" });
	const unknown = await cancel(b, unknownTarget(challenge));
	assertRefusedAsUnknown(await cancel(b, challenge), unknown, challenge, "B cancels A's challenge");
	assert.deepEqual(changedTables(rowsOfA, await rowsOf(A.subject)), [], "B's refusal left A's rows unchanged");
	assert.deepEqual(await challengeRow(challenge), { owner_subject_id: A.subject, status: "pending" });

	// A's own refusal works: the client is sent back with access_denied and the challenge is closed.
	const own = await cancel(a, challenge);
	assert.equal(own.status, 302, own.text);
	assert.match(own.headers.get("location") ?? "", /error=access_denied/u);
	assert.deepEqual(await challengeRow(challenge), { owner_subject_id: A.subject, status: "rejected" });
	t.diagnostic(`People protocol backend: ${world.backend}`);
});
