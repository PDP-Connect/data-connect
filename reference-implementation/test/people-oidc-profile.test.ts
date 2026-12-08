// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A person who signs in through a sign-in service gets their name and email from it.
 * Risk: a typed name is overwritten, a service name stops following the service, or a person is left on
 * the default name. Oracle: the stored name and where it came from, after each sign-in.
 */

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { type OidcIdentity, profileFromClaims } from "../server/people-oidc.ts";
import { applyServiceProfile } from "../server/stores/people-oidc-store.ts";
import { createPeopleStore, sqlAll } from "../server/stores/people-store.ts";
import { eachBackend } from "./helpers/people/both-backends.ts";

const issuer = "https://sign-in.example.test";

function signIn(subject: string, claims: Record<string, unknown>): OidcIdentity {
	return { issuer, subject, ...profileFromClaims(claims) };
}

/** Link a person to the service the way the invitation and the link step do. */
async function link(personId: string, subject: string) {
	await sqlAll(
		"INSERT INTO people_oidc_identities(issuer, oidc_subject, person_id) VALUES (?, ?, ?) RETURNING person_id",
		[issuer, subject, personId],
	);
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
		{ name: "Sam Rivera", contact: "sam@example.test", email: "sam@example.test" },
	);
	assert.deepEqual(
		profileFromClaims({ preferred_username: "sam", email: "sam@example.test" }),
		{ name: "sam", contact: "sam@example.test", email: "sam@example.test" },
	);
	assert.deepEqual(
		profileFromClaims({ email: "sam@example.test" }),
		{ name: "sam@example.test", contact: "sam@example.test", email: "sam@example.test" },
	);
	assert.deepEqual(profileFromClaims({ preferred_username: "sam" }), { name: "sam", contact: "sam", email: null });
	assert.deepEqual(profileFromClaims({ sub: "x" }), { name: null, contact: null, email: null });
	assert.deepEqual(profileFromClaims({ name: 7, email: ["a"] }), { name: null, contact: null, email: null });
});

test("a claim that is blank, too long or the word Admin is not used as a name", () => {
	assert.equal(profileFromClaims({ name: "   ", preferred_username: "sam" }).name, "sam");
	assert.equal(profileFromClaims({ name: "x".repeat(101), preferred_username: "sam" }).name, "sam");
	assert.equal(profileFromClaims({ name: "Admin", email: "kim@example.test" }).name, "kim@example.test");
	assert.equal(profileFromClaims({ preferred_username: "admin" }).name, null);
	assert.equal(profileFromClaims({ name: "  Sam \n\t Rivera " }).name, "Sam Rivera");
});

eachBackend("a person on the default name takes the service's name on their next sign-in", async () => {
	const owner = await createPeopleStore().adoptInstallOwner("owner-default-name");
	assert.equal(owner.name, "Admin");
	await link(owner.personId, "sub-owner");
	await applyServiceProfile(signIn("sub-owner", { name: "Tim Nunamaker", email: "tim@example.test" }));
	assert.deepEqual(await stored("owner-default-name"), {
		name: "Tim Nunamaker", name_source: "provider", contact: "tim@example.test",
	});
});

eachBackend("a name typed in DataConnect survives every later sign-in; the contact still updates", async () => {
	const person = await createPeopleStore().createPerson({
		isAdmin: false, name: "Mom", signInName: null, subjectId: "typed-person", verifier: null,
	});
	await link(person.personId, "sub-typed");
	await applyServiceProfile(signIn("sub-typed", { name: "Maya Rivera", email: "maya@example.test" }));
	await applyServiceProfile(signIn("sub-typed", { name: "Maya R.", email: "maya.new@example.test" }));
	assert.deepEqual(await stored("typed-person"), { name: "Mom", name_source: "typed", contact: "maya.new@example.test" });
});

eachBackend("a name from the service follows the service when it changes there", async () => {
	const owner = await createPeopleStore().adoptInstallOwner("owner-follows");
	await link(owner.personId, "sub-follows");
	await applyServiceProfile(signIn("sub-follows", { name: "Sam Rivera" }));
	await applyServiceProfile(signIn("sub-follows", { name: "Samuel Rivera" }));
	assert.equal((await stored("owner-follows")).name, "Samuel Rivera");
	await applyServiceProfile(signIn("sub-follows", {}));
	const kept = await stored("owner-follows");
	assert.equal(kept.name, "Samuel Rivera", "a sign-in with no claims changes nothing");
	assert.equal(kept.name_source, "provider");
});

eachBackend("with no name claim the username is the name, then the email, then the default stays", async () => {
	const store = createPeopleStore();
	const byUsername = await store.adoptInstallOwner("owner-username");
	await link(byUsername.personId, "sub-username");
	await applyServiceProfile(signIn("sub-username", { preferred_username: "sam", email: "sam@example.test" }));
	assert.deepEqual(await stored("owner-username"), { name: "sam", name_source: "provider", contact: "sam@example.test" });

	const byEmail = await store.createPerson({ isAdmin: false, name: "Admin", signInName: null, subjectId: "by-email", verifier: null });
	await sqlAll("UPDATE people SET name_source = 'default' WHERE person_id = ? RETURNING person_id", [byEmail.personId]);
	await link(byEmail.personId, "sub-email");
	await applyServiceProfile(signIn("sub-email", { email: "kim@example.test" }));
	assert.deepEqual(await stored("by-email"), { name: "kim@example.test", name_source: "provider", contact: "kim@example.test" });

	const nothing = await store.createPerson({ isAdmin: false, name: "Admin", signInName: null, subjectId: "nothing", verifier: null });
	await sqlAll("UPDATE people SET name_source = 'default' WHERE person_id = ? RETURNING person_id", [nothing.personId]);
	await link(nothing.personId, "sub-nothing");
	await applyServiceProfile(signIn("sub-nothing", { preferred_username: "admin" }));
	assert.deepEqual(await stored("nothing"), { name: "Admin", name_source: "default", contact: "admin" });
});

eachBackend("a sign-in updates only the person it belongs to", async () => {
	const store = createPeopleStore();
	const first = await store.adoptInstallOwner("owner-one");
	const second = await store.createPerson({ isAdmin: false, name: "Admin", signInName: null, subjectId: "person-two", verifier: null });
	await sqlAll("UPDATE people SET name_source = 'default' WHERE person_id = ? RETURNING person_id", [second.personId]);
	await link(first.personId, "sub-one");
	await link(second.personId, "sub-two");
	await applyServiceProfile(signIn("sub-one", { name: "Person One", email: "one@example.test" }));
	assert.deepEqual(await stored("person-two"), { name: "Admin", name_source: "default", contact: null });
});

test("names that existed before the source was kept are typed, except the install owner's placeholder (SQLite upgrade)", async () => {
	const dir = await mkdtemp(join(tmpdir(), "pdpp-name-source-"));
	const path = join(dir, "pdpp.sqlite");
	try {
		initDb(path);
		const store = createPeopleStore();
		await store.adoptInstallOwner("upgrade-owner");
		await store.createPerson({ isAdmin: false, name: "Blake Chen", signInName: null, subjectId: "upgrade-blake", verifier: null });
		// Put the database back the way an earlier release left it, then start it again.
		getDb().exec("ALTER TABLE people DROP COLUMN name_source");
		getDb().exec("ALTER TABLE people_oidc_identities DROP COLUMN contact");
		closeDb();
		initDb(path);
		const rows = await sqlAll<{ subject_id: string; name_source: string }>("SELECT subject_id, name_source FROM people ORDER BY subject_id");
		assert.deepEqual(rows, [
			{ subject_id: "upgrade-blake", name_source: "typed" },
			{ subject_id: "upgrade-owner", name_source: "default" },
		]);
		await sqlAll("SELECT contact FROM people_oidc_identities LIMIT 1");
	} finally {
		closeDb();
		await rm(dir, { force: true, recursive: true });
	}
});
