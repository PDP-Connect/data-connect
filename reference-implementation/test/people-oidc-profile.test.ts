// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A person who signs in through a sign-in service gets their name and email from it.
 * Risk: a typed name is overwritten, a service name stops following the service, or a person is left on
 * the default name. Oracle: the stored name and where it came from, after each sign-in.
 */

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { MAX_PICTURE_BYTES, type OidcIdentity, profileFromClaims, startOidc } from "../server/people-oidc.ts";
import { applyServiceProfile, readServicePicture, useOwnServiceName } from "../server/stores/people-oidc-store.ts";
import { attachPeopleRoutes } from "../server/owner-people-routes.ts";
import { personScopeFromCheckedSubject } from "../server/person-scope.ts";
import { createPeopleStore, sqlAll } from "../server/stores/people-store.ts";
import { closePostgresStorage, initPostgresStorage } from "../server/postgres-storage.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { eachBackend } from "./helpers/people/both-backends.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const POSTGRES_URL = dedicatedPostgresTestUrl(configuredPostgresTestUrl);

const issuer = "https://sign-in.example.test";

function signIn(subject: string, claims: Record<string, unknown>): OidcIdentity {
	return { issuer, subject, ...profileFromClaims(claims) };
}

const revision = "revision-1";
const clientId = "client-1";

/** Link a person to the active service the way the invitation and the link step do. */
async function link(personId: string, subject: string) {
	await sqlAll(
		`INSERT INTO people_oidc_config(slot, revision, issuer, client_id, label) VALUES ('active', ?, ?, ?, 'Household')
		ON CONFLICT(slot) DO NOTHING RETURNING slot`,
		[revision, issuer, clientId],
	);
	await sqlAll(
		"INSERT INTO people_oidc_identities(issuer, oidc_subject, person_id, client_id) VALUES (?, ?, ?, ?) RETURNING person_id",
		[issuer, subject, personId, clientId],
	);
}

/** A sign-in through the service: the person it proved is the one linked to the subject, as the callback finds them. */
async function applySignIn(identity: OidcIdentity, pictureFetch?: Parameters<typeof applyServiceProfile>[3]) {
	const [linked] = await sqlAll<{ subject_id: string }>(
		"SELECT p.subject_id FROM people p JOIN people_oidc_identities i ON i.person_id = p.person_id WHERE i.issuer = ? AND i.oidc_subject = ?",
		[identity.issuer, identity.subject],
	);
	const person = linked && await createPeopleStore().findBySubject(linked.subject_id);
	assert.ok(person);
	await applyServiceProfile(identity, person, revision, pictureFetch);
}

async function stored(subject: string) {
	const [row] = await sqlAll<{ name: string; name_source: string; contact: string | null }>(
		`SELECT p.name, p.name_source, i.contact FROM people p
		JOIN people_oidc_identities i ON i.person_id = p.person_id WHERE p.subject_id = ?`,
		[subject],
	);
	assert.ok(row);
	return row;
}

test("the name and contact come from the claims: name, then username, then email", () => {
	assert.deepEqual(
		profileFromClaims({ name: "Sam Rivera", preferred_username: "sam", email: "sam@example.test" }),
		{ name: "Sam Rivera", contact: "sam@example.test", email: "sam@example.test", picture: null },
	);
	assert.deepEqual(
		profileFromClaims({ preferred_username: "sam", email: "sam@example.test" }),
		{ name: "sam", contact: "sam@example.test", email: "sam@example.test", picture: null },
	);
	assert.deepEqual(
		profileFromClaims({ email: "sam@example.test" }),
		{ name: "sam@example.test", contact: "sam@example.test", email: "sam@example.test", picture: null },
	);
	assert.deepEqual(profileFromClaims({ preferred_username: "sam" }), { name: "sam", contact: "sam", email: null, picture: null });
	assert.deepEqual(profileFromClaims({ sub: "x" }), { name: null, contact: null, email: null, picture: null });
	assert.deepEqual(profileFromClaims({ name: 7, email: ["a"] }), { name: null, contact: null, email: null, picture: null });
	assert.equal(profileFromClaims({ picture: "https://pictures.example.test/sam.png" }).picture, "https://pictures.example.test/sam.png");
	assert.equal(profileFromClaims({ picture: "http://pictures.example.test/sam.png" }).picture, null, "only https pictures are read");
});

test("choosing a different account asks for select_account only where discovery supports it", async () => {
	const start = async (prompts: string[] | undefined, signIn: "choose-account" | "reauthenticate") => {
		const realFetch = globalThis.fetch;
		globalThis.fetch = (async () => new Response(JSON.stringify({
			issuer,
			authorization_endpoint: `${issuer}/authorize`,
			token_endpoint: `${issuer}/token`,
			jwks_uri: `${issuer}/jwks`,
			id_token_signing_alg_values_supported: ["RS256"],
			...(prompts === undefined ? {} : { prompt_values_supported: prompts }),
		}), { headers: { "Content-Type": "application/json" } })) as typeof fetch;
		try {
			const oidc = await startOidc(
				{ issuer, client_id: clientId, sealed_client_secret: null },
				"https://app.example.test/owner/provider/callback",
				"a-state",
				signIn,
			);
			return new URL(oidc.authorization).searchParams;
		} finally {
			globalThis.fetch = realFetch;
		}
	};
	const listed = await start(["none", "login", "consent", "select_account"], "choose-account");
	assert.equal(listed.get("prompt"), "select_account");
	assert.equal(listed.get("max_age"), null);
	// Keycloak-style discovery: select_account would be ignored and its session reused.
	const keycloak = await start(["none", "login", "consent"], "choose-account");
	assert.equal(keycloak.get("prompt"), "login");
	assert.equal(keycloak.get("max_age"), null);
	const absent = await start(undefined, "choose-account");
	assert.equal(absent.get("prompt"), "login");
	assert.equal(absent.get("max_age"), null);
	const reauthenticate = await start(["none", "login", "consent", "select_account"], "reauthenticate");
	assert.equal(reauthenticate.get("prompt"), "login");
	assert.equal(reauthenticate.get("max_age"), "0");
});

test("C1 control characters such as U+0085 are cleaned out of a name", () => {
  assert.equal(profileFromClaims({ name: "Sam\u0085Rivera" }).name, "Sam Rivera");
  assert.equal(profileFromClaims({ name: "Sam\u009fRivera\u0080" }).name, "Sam Rivera");
});

test("a claim that is blank, too long or the word Admin is not used as a name", () => {
	assert.equal(profileFromClaims({ name: "   ", preferred_username: "sam" }).name, "sam");
	assert.equal(profileFromClaims({ name: "x".repeat(101), preferred_username: "sam" }).name, "sam");
	assert.equal(profileFromClaims({ name: "Admin", email: "kim@example.test" }).name, "kim@example.test");
	assert.equal(profileFromClaims({ preferred_username: "admin" }).name, null);
	assert.equal(profileFromClaims({ name: "  Sam \n\t Rivera " }).name, "Sam Rivera");
});

test("control characters in a claim, a NUL included, are cleaned out of the name and contact", () => {
	assert.deepEqual(
		profileFromClaims({ name: "Sam\u0000 Rivera", email: "sam\u0000@example.test" }),
		{ name: "Sam Rivera", contact: "sam @example.test", email: "sam\u0000@example.test", picture: null },
	);
	assert.equal(profileFromClaims({ name: "\u0000\u0000", preferred_username: "sam" }).name, "sam", "a name that is only control characters is blank");
});

eachBackend("a name with a NUL character is cleaned and stored, and the update does not fail", async () => {
	const owner = await createPeopleStore().adoptInstallOwner("owner-nul");
	await link(owner.personId, "sub-nul");
	await applySignIn(signIn("sub-nul", { name: "Sam\u0000 Rivera", email: "sam@example.test" }));
	assert.deepEqual(await stored("owner-nul"), { name: "Sam Rivera", name_source: "provider", contact: "sam@example.test" });
});

eachBackend("a person on the default name takes the service's name on their next sign-in", async () => {
	const owner = await createPeopleStore().adoptInstallOwner("owner-default-name");
	assert.equal(owner.name, "Admin");
	await link(owner.personId, "sub-owner");
	await applySignIn(signIn("sub-owner", { name: "Tim Nunamaker", email: "tim@example.test" }));
	assert.deepEqual(await stored("owner-default-name"), {
		name: "Tim Nunamaker", name_source: "provider", contact: "tim@example.test",
	});
});

eachBackend("a name typed in DataConnect survives every later sign-in; the contact still updates", async () => {
	const person = await createPeopleStore().createPerson({
		isAdmin: false, name: "Mom", signInName: null, subjectId: "typed-person", verifier: null,
	});
	await link(person.personId, "sub-typed");
	await applySignIn(signIn("sub-typed", { name: "Maya Rivera", email: "maya@example.test" }));
	await applySignIn(signIn("sub-typed", { name: "Maya R.", email: "maya.new@example.test" }));
	assert.deepEqual(await stored("typed-person"), { name: "Mom", name_source: "typed", contact: "maya.new@example.test" });
});

eachBackend("a name from the service follows the service when it changes there", async () => {
	const owner = await createPeopleStore().adoptInstallOwner("owner-follows");
	await link(owner.personId, "sub-follows");
	await applySignIn(signIn("sub-follows", { name: "Sam Rivera" }));
	await applySignIn(signIn("sub-follows", { name: "Samuel Rivera" }));
	assert.equal((await stored("owner-follows")).name, "Samuel Rivera");
	await applySignIn(signIn("sub-follows", {}));
	const kept = await stored("owner-follows");
	assert.equal(kept.name, "Samuel Rivera", "a sign-in with no claims changes nothing");
	assert.equal(kept.name_source, "provider");
});

eachBackend("with no name claim the username is the name, then the email, then the default stays", async () => {
	const store = createPeopleStore();
	const byUsername = await store.adoptInstallOwner("owner-username");
	await link(byUsername.personId, "sub-username");
	await applySignIn(signIn("sub-username", { preferred_username: "sam", email: "sam@example.test" }));
	assert.deepEqual(await stored("owner-username"), { name: "sam", name_source: "provider", contact: "sam@example.test" });

	const byEmail = await store.createPerson({ isAdmin: false, name: "Admin", signInName: null, subjectId: "by-email", verifier: null });
	await sqlAll("UPDATE people SET name_source = 'default' WHERE person_id = ? RETURNING person_id", [byEmail.personId]);
	await link(byEmail.personId, "sub-email");
	await applySignIn(signIn("sub-email", { email: "kim@example.test" }));
	assert.deepEqual(await stored("by-email"), { name: "kim@example.test", name_source: "provider", contact: "kim@example.test" });

	const nothing = await store.createPerson({ isAdmin: false, name: "Admin", signInName: null, subjectId: "nothing", verifier: null });
	await sqlAll("UPDATE people SET name_source = 'default' WHERE person_id = ? RETURNING person_id", [nothing.personId]);
	await link(nothing.personId, "sub-nothing");
	await applySignIn(signIn("sub-nothing", { preferred_username: "admin" }));
	assert.deepEqual(await stored("nothing"), { name: "Admin", name_source: "default", contact: "admin" });
});

eachBackend("the name an admin typed on an invitation is replaced at the first service sign-in, then follows the service", async () => {
	const person = await createPeopleStore().createPerson({
		isAdmin: false, name: "Mom", nameSource: "invite", signInName: null, subjectId: "invited-person", verifier: null,
	});
	await link(person.personId, "sub-invited");
	await applySignIn(signIn("sub-invited", { name: "Maya Rivera" }));
	assert.equal((await stored("invited-person")).name, "Maya Rivera");
	await applySignIn(signIn("sub-invited", { name: "Maya R. Chen" }));
	assert.deepEqual(await stored("invited-person"), { name: "Maya R. Chen", name_source: "provider", contact: null });
});

eachBackend("the name on an invitation stays when the service gives no name", async () => {
	const person = await createPeopleStore().createPerson({
		isAdmin: false, name: "Mom", nameSource: "invite", signInName: null, subjectId: "invited-quiet", verifier: null,
	});
	await link(person.personId, "sub-quiet");
	await applySignIn(signIn("sub-quiet", {}));
	assert.deepEqual(await stored("invited-quiet"), { name: "Mom", name_source: "invite", contact: null });
});

eachBackend("a name_source that is not one of the four is refused", async () => {
	const person = await createPeopleStore().createPerson({ isAdmin: false, name: "Pat", signInName: null, subjectId: "bad-source", verifier: null });
	await assert.rejects(sqlAll("UPDATE people SET name_source = 'guess' WHERE person_id = ? RETURNING person_id", [person.personId]));
});

eachBackend("a sign-in updates only the person it belongs to", async () => {
	const store = createPeopleStore();
	const first = await store.adoptInstallOwner("owner-one");
	const second = await store.createPerson({ isAdmin: false, name: "Admin", signInName: null, subjectId: "person-two", verifier: null });
	await sqlAll("UPDATE people SET name_source = 'default' WHERE person_id = ? RETURNING person_id", [second.personId]);
	await link(first.personId, "sub-one");
	await link(second.personId, "sub-two");
	await applySignIn(signIn("sub-one", { name: "Person One", email: "one@example.test" }));
	assert.deepEqual(await stored("person-two"), { name: "Admin", name_source: "default", contact: null });
});

eachBackend("a sign-in's profile lands on nobody once its link has moved or its client has changed", async () => {
	const store = createPeopleStore();
	const first = await store.adoptInstallOwner("owner-moved");
	const second = await store.createPerson({ isAdmin: false, name: "Kim", nameSource: "invite", signInName: null, subjectId: "person-moved-to", verifier: null });
	await link(first.personId, "sub-moved");
	// The sign-in proved the subject for the first person; before its profile is written, the link moves to the second.
	const proved = signIn("sub-moved", { name: "Someone From Before", email: "before@example.test" });
	await sqlAll("UPDATE people_oidc_identities SET person_id = ? WHERE oidc_subject = 'sub-moved' RETURNING person_id", [second.personId]);
	await applyServiceProfile(proved, first, revision);
	assert.deepEqual(await stored("person-moved-to"), { name: "Kim", name_source: "invite", contact: null }, "the person the link moved to keeps their name and contact");
	assert.equal((await store.findBySubject("owner-moved"))?.name, "Admin", "the person signed in has no link now, so nothing is written for them");

	// The link is back with the first person, but the household has since changed client: the proof is for the old one.
	await sqlAll("UPDATE people_oidc_identities SET person_id = ? WHERE oidc_subject = 'sub-moved' RETURNING person_id", [first.personId]);
	await sqlAll("UPDATE people_oidc_config SET client_id = 'client-2' WHERE slot = 'active' RETURNING slot");
	await applyServiceProfile(proved, first, revision);
	assert.deepEqual(await stored("owner-moved"), { name: "Admin", name_source: "default", contact: null });
});

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

/** A picture fetch that answers without the network, counting how often it was asked. */
function fakePictureFetch(answer: () => Response, address = "93.184.216.34") {
	const state = { fetches: 0 };
	const options = {
		dnsLookupImpl: async () => [{ address }],
		fetchImpl: async () => {
			state.fetches += 1;
			return answer();
		},
	};
	return { options, state };
}

/** The scope a signed-in session for this subject would carry. */
function as(subjectId: string) {
	return personScopeFromCheckedSubject(subjectId, "owner_session");
}

function pngResponse(bytes: Buffer = PNG_BYTES): Response {
	return new Response(new Uint8Array(bytes), { headers: { "content-type": "image/png" } });
}

eachBackend("a picture claim is fetched once, stored, and kept when later sign-ins cannot replace it", async () => {
	const owner = await createPeopleStore().adoptInstallOwner("owner-picture");
	await link(owner.personId, "sub-picture");
	const good = fakePictureFetch(() => pngResponse());
	await applySignIn(signIn("sub-picture", { name: "Sam", picture: "https://pictures.example.test/sam.png" }), good.options);
	assert.deepEqual(await readServicePicture(as("owner-picture"), owner.personId), { bytes: PNG_BYTES, contentType: "image/png" }, "the stored picture is what the route serves");
	const store = createPeopleStore();
	const member = await store.createPerson({ isAdmin: false, name: "Kim", signInName: null, subjectId: "picture-member", verifier: null });
	assert.equal(await readServicePicture(as("picture-member"), owner.personId), null, "another person who is not an admin sees no picture");
	await link(member.personId, "sub-picture-member");
	await applySignIn(signIn("sub-picture-member", { name: "Kim", picture: "https://pictures.example.test/kim.png" }), fakePictureFetch(() => pngResponse()).options);
	assert.deepEqual((await readServicePicture(as("owner-picture"), member.personId))?.bytes, PNG_BYTES, "an admin sees anyone's picture");
	assert.deepEqual((await readServicePicture(as("picture-member"), member.personId))?.bytes, PNG_BYTES, "a person sees their own picture");

	await applySignIn(signIn("sub-picture", { name: "Sam", picture: "https://pictures.example.test/sam.png" }), good.options);
	assert.equal(good.state.fetches, 1, "the same picture URL is not fetched twice");

	await applySignIn(signIn("sub-picture", { name: "Sam" }), good.options);
	assert.deepEqual((await readServicePicture(as("owner-picture"), owner.personId))?.bytes, PNG_BYTES, "a missing claim keeps the last picture");

	const oversize = Buffer.alloc(MAX_PICTURE_BYTES + 1);
	PNG_BYTES.copy(oversize);
	const failures = [
		fakePictureFetch(() => pngResponse(oversize)),
		fakePictureFetch(() => new Response("<html>not a picture</html>", { headers: { "content-type": "text/html" } })),
		fakePictureFetch(() => pngResponse(), "10.0.0.1"),
		fakePictureFetch(() => { throw new Error("the service is unreachable"); }),
	];
	for (const [index, failure] of failures.entries()) {
		// Each failure must keep the previous picture and must not block the sign-in.
		await applySignIn(
			signIn("sub-picture", { name: "Sam", picture: `https://pictures.example.test/other-${index}.png` }),
			failure.options,
		);
		assert.deepEqual((await readServicePicture(as("owner-picture"), owner.personId))?.bytes, PNG_BYTES, `failed picture ${index} keeps the previous picture`);
	}
	assert.equal(failures[2]?.state.fetches, 0, "a private address is refused before any fetch");
});

test("the picture route refuses a caller with no session", async () => {
	const handlers = new Map<string, (req: never, res: never) => Promise<void>>();
	const app = {
		get: (path: string, ...args: unknown[]) => handlers.set(path, args.at(-1) as never),
		post: () => undefined,
	};
	attachPeopleRoutes(app as never, {
		requireSignedIn: async (_req: never, res: { status: (code: number) => { json: (body: unknown) => void } }) => {
			res.status(401).json({ error: { code: "signed_out" } });
			return null;
		},
	} as never);
	const handler = handlers.get("/owner/people/:personId/picture");
	assert.ok(handler, "the picture route is registered");
	const seen: { status?: number; sent?: unknown } = {};
	const res = {
		end: () => undefined,
		json: (body: unknown) => { seen.sent = body; return res; },
		send: (body: unknown) => { seen.sent = body; return res; },
		sendNotFound: () => undefined,
		setHeader: () => res,
		status: (code: number) => { seen.status = code; return res; },
	};
	await handler({ headers: {}, params: { personId: "someone" } } as never, res as never);
	assert.equal(seen.status, 401, "no session, no picture");
	assert.ok(!Buffer.isBuffer(seen.sent), "no picture bytes are sent");
});

async function serviceNameOnLink(subject: string) {
	const [row] = await sqlAll<{ name: string | null }>(
		`SELECT i.name FROM people p JOIN people_oidc_identities i ON i.person_id = p.person_id WHERE p.subject_id = ?`,
		[subject],
	);
	return row?.name ?? null;
}

eachBackend("sign-in records the service's name on the link, under a typed name, and a missing claim keeps it", async () => {
	const person = await createPeopleStore().createPerson({
		isAdmin: false, name: "Mom", signInName: null, subjectId: "typed-keeps-service", verifier: null,
	});
	await link(person.personId, "sub-typed-keeps");
	await applySignIn(signIn("sub-typed-keeps", { name: "Maya Rivera", email: "maya@example.test" }));
	assert.equal(await serviceNameOnLink("typed-keeps-service"), "Maya Rivera");
	assert.deepEqual(await stored("typed-keeps-service"), { name: "Mom", name_source: "typed", contact: "maya@example.test" });
	await applySignIn(signIn("sub-typed-keeps", {}));
	assert.equal(await serviceNameOnLink("typed-keeps-service"), "Maya Rivera", "no name claim keeps the last service name");
});

eachBackend("'Use that name' restores the service's name and the next sign-in with a new one updates it", async () => {
	const store = createPeopleStore();
	const person = await store.createPerson({
		isAdmin: false, name: "Mom", signInName: null, subjectId: "back-to-service", verifier: null,
	});
	await link(person.personId, "sub-back");
	await applySignIn(signIn("sub-back", { name: "Maya Rivera" }));
	assert.equal((await stored("back-to-service")).name, "Mom", "typed name survives the sign-in");
	assert.equal(
		await useOwnServiceName(as("back-to-service")),
		"ok",
	);
	assert.deepEqual(
		{ name: (await stored("back-to-service")).name, source: (await stored("back-to-service")).name_source },
		{ name: "Maya Rivera", source: "provider" },
	);
	await applySignIn(signIn("sub-back", { name: "Maya R. Chen" }));
	assert.equal((await stored("back-to-service")).name, "Maya R. Chen", "the name follows the service again");
});

eachBackend("going back is refused when the service has given no name", async () => {
	const store = createPeopleStore();
	const person = await store.createPerson({
		isAdmin: false, name: "Mom", signInName: null, subjectId: "no-service-name", verifier: null,
	});
	assert.equal(
		await useOwnServiceName(as("no-service-name")),
		"no_service_name",
		"no link at all",
	);
	await link(person.personId, "sub-no-name");
	await applySignIn(signIn("sub-no-name", {}));
	assert.equal(
		await useOwnServiceName(as("no-service-name")),
		"no_service_name",
		"a link whose service never gave a name",
	);
	assert.equal((await stored("no-service-name")).name, "Mom");
});

/**
 * A database as an earlier release left it, started again. The install owner is still called Admin, another
 * person chose "Admin" for themself, and a third has an ordinary name.
 */
async function assertLegacyNamesUpgrade(options: {
	adopted: boolean;
	dropColumns: () => Promise<void>;
	reopen: () => Promise<void>;
}) {
	const store = createPeopleStore();
	await store.adoptInstallOwner("upgrade-owner");
	// Before adoption an install has only its owner; invitations come after.
	if (options.adopted) {
		await store.createPerson({ isAdmin: false, name: "Admin", signInName: null, subjectId: "upgrade-also-admin", verifier: null });
		await store.createPerson({ isAdmin: false, name: "Blake Chen", signInName: null, subjectId: "upgrade-blake", verifier: null });
		const invited = await store.createPerson({ isAdmin: false, name: "Mom", signInName: null, subjectId: "upgrade-invited", verifier: null });
		await link(invited.personId, "sub-upgrade-invited");
	} else {
		await sqlAll("UPDATE people_install_state SET adopted_subject_id = NULL RETURNING singleton");
	}
	await options.dropColumns();
	await options.reopen();
	const rows = await sqlAll<{ subject_id: string; name_source: string }>("SELECT subject_id, name_source FROM people ORDER BY subject_id");
	assert.deepEqual(rows, [
		...(options.adopted ? [
			{ subject_id: "upgrade-also-admin", name_source: "typed" },
			{ subject_id: "upgrade-blake", name_source: "typed" },
			{ subject_id: "upgrade-invited", name_source: "invite" },
		] : []),
		{ subject_id: "upgrade-owner", name_source: "default" },
	], "only the install owner's placeholder is the default name; a person who chose Admin keeps it; a person with no password who signs in through a service has an invitation name");
	await sqlAll("SELECT contact FROM people_oidc_identities LIMIT 1");
	await sqlAll("SELECT name FROM people_oidc_identities LIMIT 1");
	if (options.adopted) {
		// A name that upgraded to 'typed' survives the first sign-in through a service.
		const [blake] = await sqlAll<{ person_id: string }>("SELECT person_id FROM people WHERE subject_id = 'upgrade-blake'");
		assert.ok(blake);
		await link(blake.person_id, "sub-upgrade-blake");
		await applySignIn(signIn("sub-upgrade-blake", { name: "Someone Else" }));
		assert.equal((await stored("upgrade-blake")).name, "Blake Chen");
	}
}

for (const adopted of [true, false]) {
	const when = adopted ? "after" : "before";
	test(`names that existed before the source was kept are typed, except the install owner's placeholder, ${when} adoption (SQLite upgrade)`, async () => {
		const dir = await mkdtemp(join(tmpdir(), "pdpp-name-source-"));
		const path = join(dir, "pdpp.sqlite");
		try {
			initDb(path);
			await assertLegacyNamesUpgrade({
				adopted,
				dropColumns: async () => {
					getDb().exec("ALTER TABLE people DROP COLUMN name_source");
					getDb().exec("ALTER TABLE people_oidc_identities DROP COLUMN contact");
					getDb().exec("ALTER TABLE people_oidc_identities DROP COLUMN name");
				},
				reopen: async () => {
					closeDb();
					initDb(path);
				},
			});
		} finally {
			closeDb();
			await rm(dir, { force: true, recursive: true });
		}
	});

	test(`names that existed before the source was kept are typed, except the install owner's placeholder, ${when} adoption (PostgreSQL upgrade)`, { skip: POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset" }, async () => {
		assert.ok(POSTGRES_URL);
		const databaseName = `pdpp_test_names_${randomBytes(4).toString("hex")}_1`;
		await withTemporaryPostgresDatabase({ connectionString: POSTGRES_URL, databaseName }, async (databaseUrl) => {
			await initDb(":memory:");
			try {
				await initPostgresStorage({ backend: "postgres", databaseUrl });
				await assertLegacyNamesUpgrade({
					adopted,
					dropColumns: async () => {
						await sqlAll("ALTER TABLE people DROP COLUMN name_source");
						await sqlAll("ALTER TABLE people_oidc_identities DROP COLUMN contact");
						await sqlAll("ALTER TABLE people_oidc_identities DROP COLUMN name");
					},
					reopen: async () => {
						await closePostgresStorage();
						await initPostgresStorage({ backend: "postgres", databaseUrl });
					},
				});
			} finally {
				await closePostgresStorage();
				closeDb();
			}
		});
	});
}
