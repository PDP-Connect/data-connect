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
import { accessTokenIdOf } from "../lib/access-token-id.ts";

import { createConsentExchangeCode } from "../server/auth.ts";
import { introspectionHeaders } from "./helpers/introspection.ts";
import { type ActingClient, type ActorRequest, actAs, personActor, sendActorRequest } from "./helpers/people/actors.ts";
import { registerClient } from "./helpers/people/oauth-challenges.ts";
import { detail, list } from "./helpers/people/par-requests.ts";
import { openPersonalDb, readSchema } from "./helpers/people/personal-data.ts";
import { changedTables, hashPersonRows, type RowHashes } from "./helpers/people/row-fingerprint.ts";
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

function assertHashes(hashes: RowHashes | undefined): asserts hashes is RowHashes {
	assert.ok(hashes, "row hashes were taken before comparing");
}

/** The tables one redemption changed, without the row counts that move on every redemption. */
function changedTableNames(before: RowHashes | undefined, after: RowHashes): string[] {
	assertHashes(before);
	return changedTables(before, after).map((entry) => entry.split(" (")[0] ?? entry);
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
	const rowsBefore = [await rowsOf(A.subject), await rowsOf(B.subject)] as const;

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
	const rowsBefore = [await rowsOf(A.subject), await rowsOf(B.subject)] as const;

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

test("AS POST /owner/this-computer", async (t) => {
	const b = actAs(world, personActor(world, "B"));
	const { A, B } = world.people;
	const db = openPersonalDb(world.backend);
	const sessions = async () => Number((await db.all("SELECT COUNT(*) AS n FROM owner_sessions"))[0]?.n);
	const sessionsBefore = await sessions();
	const rowsBefore = [await rowsOf(A.subject), await rowsOf(B.subject)] as const;

	// The answer is about the install's own console: B and someone with no
	// account get the same one. This world has no desktop app, so that is a
	// refusal; test/reachability-desktop-host.test.ts covers the signature.
	const request = { body: { ask: Buffer.alloc(16, 7).toString("base64url") }, method: "POST" };
	const foreign = await b.as("/owner/this-computer", request);
	const anonymous = await sendActorRequest(world.asUrl, "/owner/this-computer", {}, request);
	assert.equal(foreign.status, 404, foreign.text);
	assert.deepEqual([foreign.status, foreign.body], [anonymous.status, anonymous.body], "B and nobody are answered alike");
	assert.equal(await sessions(), sessionsBefore, "asking created no session");
	assert.deepEqual(
		[changedTables(rowsBefore[0], await rowsOf(A.subject)), changedTables(rowsBefore[1], await rowsOf(B.subject))],
		[[], []],
		"asking wrote neither A's nor B's rows",
	);
	t.diagnostic(`People protocol backend: ${world.backend}`);
});

test("AS POST /consent/exchange", async (t) => {
	const b = actAs(world, personActor(world, "B"));
	const { A, B } = world.people;
	const db = openPersonalDb(world.backend);
	const grantRows = await db.all("SELECT grant_json FROM grants WHERE grant_id = ?", [A.app.grantId]);
	assert.equal(grantRows.length, 1, "A's grant is stored");
	const storedGrant = grantRows[0]?.grant_json;
	const grant = (typeof storedGrant === "string" ? JSON.parse(storedGrant) : storedGrant) as Record<
		string,
		unknown
	>;
	assert.ok(grant && typeof grant === "object", "A's stored grant is an object");

	// The exchange code is the whole credential and already names A, so B
	// presenting a fresh code for A's grant is answered exactly as nobody
	// presenting the next fresh code is, and A's rows change in the same
	// tables. Minting a code invalidates any older outstanding code, so each
	// code is minted just before it is redeemed.
	const mintCode = () =>
		createConsentExchangeCode({ grant, grantId: A.app.grantId, token: A.app.accessToken });
	const redeem = (person: Pick<ActingClient, "as">, code: string) =>
		person.as("/consent/exchange", { body: { code }, method: "POST" });
	const nobody = { as: (path: string, init?: ActorRequest) => sendActorRequest(world.asUrl, path, {}, init) };
	const rowsBefore: (RowHashes | undefined)[] = [];

	const codeForB = await mintCode();
	rowsBefore.push(await rowsOf(A.subject));
	const rowsOfB = await rowsOf(B.subject);
	const ofB = await redeem(b, codeForB);
	const changedByB = changedTableNames(rowsBefore[0], await rowsOf(A.subject));
	assert.deepEqual(changedTables(rowsOfB, await rowsOf(B.subject)), [], "redeeming as B wrote nothing of B's");

	const codeForNobody = await mintCode();
	rowsBefore.push(await rowsOf(A.subject));
	const ofNobody = await redeem(nobody, codeForNobody);
	assert.deepEqual(
		changedTableNames(rowsBefore[1], await rowsOf(A.subject)),
		changedByB,
		"B's redemption changed different tables of A's than nobody's",
	);

	assert.equal(ofB.status, 200, ofB.text);
	assert.equal(ofNobody.status, 200, ofNobody.text);
	assert.deepEqual(ofB.body, ofNobody.body, "B and nobody are answered alike");
	const envelope = ofB.body as { grant_id: string; token: string };
	assert.equal(envelope.grant_id, A.app.grantId, "the code redeemed A's grant, not B's");
	assert.equal(envelope.token, A.app.accessToken, "the code redeemed A's token, not B's");
	t.diagnostic(`People protocol backend: ${world.backend}`);
});

test("AS POST /introspect", async (t) => {
	const b = actAs(world, personActor(world, "B"));
	const { A, B } = world.people;

	// The presented token is the whole credential and already names A, so B
	// presenting it (with the resource server's own caller credential) is
	// answered exactly as nobody presenting it is, and A's rows change in
	// the same tables.
	const aim = (person: Pick<ActingClient, "as">) =>
		person.as("/introspect", {
			body: { token: A.app.accessToken },
			headers: introspectionHeaders(),
			method: "POST",
		});
	const nobody = { as: (path: string, init?: ActorRequest) => sendActorRequest(world.asUrl, path, {}, init) };
	const rowsBefore: (RowHashes | undefined)[] = [];

	rowsBefore.push(await rowsOf(A.subject));
	const rowsOfB = await rowsOf(B.subject);
	const ofB = await aim(b);
	const changedByB = changedTableNames(rowsBefore[0], await rowsOf(A.subject));
	assert.deepEqual(changedTables(rowsOfB, await rowsOf(B.subject)), [], "introspecting as B wrote nothing of B's");

	rowsBefore.push(await rowsOf(A.subject));
	const ofNobody = await aim(nobody);
	assert.deepEqual(
		changedTableNames(rowsBefore[1], await rowsOf(A.subject)),
		changedByB,
		"B's introspection changed different tables of A's than nobody's",
	);

	assert.equal(ofB.status, 200, ofB.text);
	assert.equal(ofNobody.status, 200, ofNobody.text);
	assert.deepEqual(ofB.body, ofNobody.body, "B and nobody are answered alike");
	const answer = ofB.body as { active: boolean; client_id: string; grant_id: string; subject_id: string };
	assert.equal(answer.active, true, "A's token is active");
	assert.equal(answer.subject_id, A.subject, "the answer names A, not B");
	assert.equal(answer.grant_id, A.app.grantId, "the answer names A's grant");
	assert.equal(answer.client_id, A.app.clientId, "the answer names A's client");
	t.diagnostic(`People protocol backend: ${world.backend}`);
});

test("AS POST /oauth/token", async (t) => {
	const a = actAs(world, personActor(world, "A"));
	const b = actAs(world, personActor(world, "B"));
	const { A, B } = world.people;
	const db = openPersonalDb(world.backend);

	// A starts and approves a device authorization, so the device code is
	// the whole credential and already names A. B redeeming a fresh approved
	// code is answered as nobody redeeming the next fresh approved code is
	// (apart from the token values themselves), the tokens issued belong to
	// A, and A's rows change in the same tables.
	const approvedDeviceCode = async () => {
		const started = await a.as("/oauth/device_authorization", {
			body: new URLSearchParams({ client_id: "pdpp_cli" }),
			method: "POST",
		});
		assert.equal(started.status, 200, started.text);
		const { device_code: deviceCode, user_code: userCode } = started.body as {
			device_code: string;
			user_code: string;
		};
		const approved = await a.as("/device/approve", { body: { user_code: userCode }, method: "POST" });
		assert.equal(approved.status, 200, approved.text);
		return deviceCode;
	};
	const redeem = (person: Pick<ActingClient, "as">, deviceCode: string) =>
		person.as("/oauth/token", {
			body: new URLSearchParams({
				client_id: "pdpp_cli",
				device_code: deviceCode,
				grant_type: "urn:ietf:params:oauth:grant-type:device_code",
			}),
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			method: "POST",
		});
	const nobody = { as: (path: string, init?: ActorRequest) => sendActorRequest(world.asUrl, path, {}, init) };
	const rowsBefore: (RowHashes | undefined)[] = [];

	const codeForB = await approvedDeviceCode();
	rowsBefore.push(await rowsOf(A.subject));
	const rowsOfB = await rowsOf(B.subject);
	const ofB = await redeem(b, codeForB);
	const changedByB = changedTableNames(rowsBefore[0], await rowsOf(A.subject));
	assert.deepEqual(changedTables(rowsOfB, await rowsOf(B.subject)), [], "redeeming as B wrote nothing of B's");

	const codeForNobody = await approvedDeviceCode();
	rowsBefore.push(await rowsOf(A.subject));
	const ofNobody = await redeem(nobody, codeForNobody);
	assert.deepEqual(
		changedTableNames(rowsBefore[1], await rowsOf(A.subject)),
		changedByB,
		"B's redemption changed different tables of A's than nobody's",
	);

	assert.equal(ofB.status, 200, ofB.text);
	assert.equal(ofNobody.status, 200, ofNobody.text);
	// expires_in counts down from the code's own clock, so two redemptions a moment apart may differ by a second.
	const withoutTokens = (body: unknown) =>
		Object.fromEntries(
			Object.entries(body as Record<string, unknown>).filter(([key]) => !key.endsWith("_token") && key !== "expires_in"),
		);
	assert.deepEqual(withoutTokens(ofB.body), withoutTokens(ofNobody.body), "B and nobody are answered alike");
	const lifetimes = [ofB, ofNobody].map((reply) => (reply.body as { expires_in?: unknown }).expires_in);
	assert.ok(lifetimes.every((n) => typeof n === "number"), "each redemption says how long its token lasts");
	assert.ok(Math.abs((lifetimes[0] as number) - (lifetimes[1] as number)) <= 2, "B and nobody get the same token lifetime");
	const tokens = [ofB, ofNobody].map((reply) => (reply.body as { access_token: string }).access_token);
	assert.ok(
		tokens.every((token) => typeof token === "string" && token.length > 0),
		"each redemption issued a token",
	);
	assert.notEqual(tokens[0], tokens[1], "each approved code issued its own token");
	for (const token of tokens) {
		const rows = await db.all("SELECT subject_id, client_id FROM tokens WHERE token_id = ?", [accessTokenIdOf(token)]);
		assert.deepEqual(rows, [{ client_id: "pdpp_cli", subject_id: A.subject }], "the token issued belongs to A");
	}
	t.diagnostic(`People protocol backend: ${world.backend}`);
});
