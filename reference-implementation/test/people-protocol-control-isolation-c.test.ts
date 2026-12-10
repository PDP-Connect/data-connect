// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Routes that start something on an install with two people: registering an
 * app and starting a device authorization for the signed-in person, and the
 * public sign-in routes that start from a pending request, a pushed request,
 * or a nonce. What a person starts must belong to that person; a public route
 * must not hand one person's pending request to another, tie its request to
 * anyone before review, or create a session or person row.
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { type ActingClient, type ActorRequest, actAs, personActor, sendActorRequest } from "./helpers/people/actors.ts";
import { registerClient } from "./helpers/people/oauth-challenges.ts";
import { detail, list } from "./helpers/people/par-requests.ts";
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

async function rowsOf(subject: string) {
	const db = openPersonalDb(world.backend);
	return hashPersonRows(db, await readSchema(db), subject);
}

async function ownClients(person: Pick<ActingClient, "as">): Promise<string[]> {
	const reply = await person.as("/_ref/clients?owner=true");
	assert.equal(reply.status, 200, reply.text);
	return (reply.body as { data: { client_id: string }[] }).data.map((client) => client.client_id);
}

test("AS POST /oauth/register", async (t) => {
	const a = actAs(world, personActor(world, "A"));
	const b = actAs(world, personActor(world, "B"));
	const { A } = world.people;
	const rowsOfA = await rowsOf(A.subject);

	const ofB = await registerClient(b, "B's app");
	// A name in the request body does not move the owner: B asks for A to own the app and still owns it.
	const spoof = await b.as("/oauth/register", {
		body: {
			application_type: "web",
			client_name: "B names A as the owner",
			grant_types: ["authorization_code"],
			issuer_subject_id: A.subject,
			redirect_uris: ["https://client.example/callback"],
			response_types: ["code"],
			token_endpoint_auth_method: "none",
		},
		method: "POST",
	});
	assert.equal(spoof.status, 201, spoof.text);
	const spoofed = (spoof.body as { client_id: string }).client_id;
	const nobody = { as: (path: string, init?: ActorRequest) => sendActorRequest(world.asUrl, path, {}, init) };
	const publicClient = await registerClient(nobody, "Nobody's app");
	assert.deepEqual(changedTables(rowsOfA, await rowsOf(A.subject)), [], "registering for B and for nobody wrote nothing of A's");
	const ofA = await registerClient(a, "A's app");

	const listA = await ownClients(a);
	const listB = await ownClients(b);
	assert.ok(listA.includes(ofA), "the app A registered is A's");
	assert.ok(listB.includes(ofB) && listB.includes(spoofed), "the apps B registered are B's, even the one that named A");
	for (const foreign of [ofB, spoofed, publicClient]) assert.ok(!listA.includes(foreign), `A's list holds ${foreign}`);
	for (const foreign of [ofA, publicClient]) assert.ok(!listB.includes(foreign), `B's list holds ${foreign}`);
	t.diagnostic(`People protocol backend: ${world.backend}`);
});

test("AS POST /oauth/device_authorization", async (t) => {
	const a = actAs(world, personActor(world, "A"));
	const b = actAs(world, personActor(world, "B"));
	const { A, B } = world.people;
	const db = openPersonalDb(world.backend);

	const start = async (person: typeof a) => {
		const reply = await person.as("/oauth/device_authorization", {
			body: new URLSearchParams({ client_id: "pdpp_cli" }),
			method: "POST",
		});
		assert.equal(reply.status, 200, reply.text);
		return reply.body as { device_code: string; user_code: string };
	};
	const startedA = await start(a);
	const startedB = await start(b);
	const subjectOf = async (deviceCode: string) =>
		(await db.all("SELECT subject_id, status FROM owner_device_auth WHERE device_code = ?", [deviceCode]))[0];
	assert.deepEqual(await subjectOf(startedA.device_code), { status: "pending", subject_id: A.subject });
	assert.deepEqual(await subjectOf(startedB.device_code), { status: "pending", subject_id: B.subject });

	// B aims B's session at A's code. Looking it up and approving it must answer as an unknown code does.
	const rowsOfA = await rowsOf(A.subject);
	const unknownCode = unknownTarget(startedA.user_code);
	const aim = (person: typeof a, path: "approve" | "lookup", code: string) =>
		person.as(`/device/${path}`, { body: { user_code: code }, method: "POST" });
	for (const path of ["lookup", "approve"] as const) {
		const foreign = await aim(b, path, startedA.user_code);
		const unknown = await aim(b, path, unknownCode);
		assert.equal(foreign.status, unknown.status, `B ${path}s A's code: ${foreign.status}`);
		assert.notEqual(foreign.status, 200);
		assert.ok(
			sameRefusal(foreign, unknown, [startedA.user_code], [unknownCode]),
			`B ${path}s A's code and is answered differently from a code that names nothing`,
		);
	}
	assert.deepEqual(await subjectOf(startedA.device_code), { status: "pending", subject_id: A.subject }, "B left A's code pending");
	assert.deepEqual(changedTables(rowsOfA, await rowsOf(A.subject)), [], "B's attempts left A's rows unchanged");

	// The control: A finds A's own code, so the refusals above are about whose code it is.
	assert.equal((await aim(a, "lookup", startedA.user_code)).status, 200, "A finds A's own code");
	assert.notEqual((await aim(a, "lookup", startedB.user_code)).status, 200, "A does not find B's code");
	t.diagnostic(`People protocol backend: ${world.backend}`);
});

test("AS POST /agent-connect", async (t) => {
	const b = actAs(world, personActor(world, "B"));
	const { A } = world.people;
	const rowsOfA = await rowsOf(A.subject);
	const { deviceCode, requestUri } = A.pendingConsent;
	const unknownUri = requestUri.replace(deviceCode, unknownTarget(deviceCode));
	assert.notEqual(unknownUri, requestUri, "the unknown request_uri differs from A's");

	// B aims B's session at A's pending request, which already names A. It must
	// answer as an unknown request does, and as it answers someone with no account.
	const aim = (person: Pick<ActingClient, "as">, uri: string) =>
		person.as("/agent-connect", { body: { request_uri: uri }, method: "POST" });
	const foreign = await aim(b, requestUri);
	const unknown = await aim(b, unknownUri);
	const nobody = { as: (path: string, init?: ActorRequest) => sendActorRequest(world.asUrl, path, {}, init) };
	const anonymous = await aim(nobody, requestUri);
	for (const reply of [foreign, unknown, anonymous]) {
		assert.equal(reply.status, 400, reply.text);
		assert.equal((reply.body as { error: { code: string } }).error.code, "expired_token", reply.text);
	}
	assert.ok(
		sameRefusal(foreign, unknown, [requestUri], [unknownUri]),
		"B is answered differently for A's pending request than for an unknown one",
	);
	assert.ok(sameRefusal(foreign, anonymous, [], []), "B is answered differently from someone with no account");
	assert.deepEqual(changedTables(rowsOfA, await rowsOf(A.subject)), [], "B's attempts left A's rows unchanged");
	t.diagnostic(`People protocol backend: ${world.backend}`);
});

test("AS POST /oauth/par", async (t) => {
	const a = actAs(world, personActor(world, "A"));
	const b = actAs(world, personActor(world, "B"));
	const { A, B } = world.people;
	const approvalIds = async (person: typeof a) => (await list(person)).map(({ approval_id }) => approval_id).sort();
	const approvalsBefore = [await approvalIds(a), await approvalIds(b)];
	const rowsBefore = [await rowsOf(A.subject), await rowsOf(B.subject)];

	// B pushes a request naming A's connection, and so does someone with no
	// account. Neither push ties the request to a person: it enters nobody's
	// pending list and writes nobody's rows until someone reviews it.
	const pushAs = async (person: Pick<ActingClient, "as">) => {
		const reply = await person.as("/oauth/par", {
			body: { authorization_details: [detail(A.connectionId, "pushed for nobody yet")], client_id: "longview" },
			method: "POST",
		});
		assert.equal(reply.status, 201, reply.text);
		return reply.body as { request_uri?: unknown };
	};
	const nobody = { as: (path: string, init?: ActorRequest) => sendActorRequest(world.asUrl, path, {}, init) };
	const ofB = await pushAs(b);
	const ofNobody = await pushAs(nobody);
	assert.equal(typeof ofB.request_uri, "string");
	assert.equal(typeof ofNobody.request_uri, "string");
	assert.notEqual(ofB.request_uri, ofNobody.request_uri, "each push starts its own request");
	assert.deepEqual(Object.keys(ofB).sort(), Object.keys(ofNobody).sort(), "B and nobody are answered alike");
	assert.deepEqual(
		[changedTables(rowsBefore[0], await rowsOf(A.subject)), changedTables(rowsBefore[1], await rowsOf(B.subject))],
		[[], []],
		"pushing wrote neither A's nor B's rows",
	);
	assert.deepEqual([await approvalIds(a), await approvalIds(b)], approvalsBefore, "an unreviewed push is in no pending list");
	t.diagnostic(`People protocol backend: ${world.backend}`);
});

test("AS POST /owner/desktop-pairings/identity", async (t) => {
	const b = actAs(world, personActor(world, "B"));
	const { A, B } = world.people;
	const db = openPersonalDb(world.backend);
	const sessions = async () =>
		Number((await db.all("SELECT COUNT(*) AS n FROM owner_sessions"))[0]?.n);
	const sessionsBefore = await sessions();
	const rowsBefore = [await rowsOf(A.subject), await rowsOf(B.subject)];

	// The answer is the install's own public identity for the nonce: B and
	// someone with no account get the same proof, and asking creates no
	// session and no person row.
	const nonce = Buffer.alloc(16, 7).toString("base64url");
	const aim = (person: Pick<ActingClient, "as">) =>
		person.as("/owner/desktop-pairings/identity", { body: { nonce }, method: "POST" });
	const nobody = { as: (path: string, init?: ActorRequest) => sendActorRequest(world.asUrl, path, {}, init) };
	const foreign = await aim(b);
	const anonymous = await aim(nobody);
	assert.equal(foreign.status, 200, foreign.text);
	assert.equal(anonymous.status, 200, anonymous.text);
	assert.deepEqual(foreign.body, anonymous.body, "B and nobody are answered alike");
	const proof = foreign.body as { fingerprint: string; public_key: string; signature: string };
	assert.deepEqual(Object.keys(proof).sort(), ["fingerprint", "public_key", "signature"]);
	assert.match(proof.public_key, /^[A-Za-z0-9_-]{43}$/u);
	assert.match(proof.fingerprint, /^[A-Z2-7]{4}(-[A-Z2-7]{4}){3}$/u);
	assert.equal(await sessions(), sessionsBefore, "asking created no session");
	assert.deepEqual(
		[changedTables(rowsBefore[0], await rowsOf(A.subject)), changedTables(rowsBefore[1], await rowsOf(B.subject))],
		[[], []],
		"asking wrote neither A's nor B's rows",
	);
	t.diagnostic(`People protocol backend: ${world.backend}`);
});
