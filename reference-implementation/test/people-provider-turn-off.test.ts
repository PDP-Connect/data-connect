// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Turning the install's sign-in provider off, with two people on one install.
 * The admin (Ada) turns it off with their own password and only then; the
 * member (Bea) cannot, whatever they type, and the provider stays on. Nobody
 * is left without a way in: a person who has only the provider blocks it until
 * they have a password, and so does a person whose password the sign-in page
 * could not find them by (no sign-in name, with several people on the install). Runs on whichever backend the runner supplies.
 */

import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { closeDb, initDb } from "../server/db.ts";
import { buildAsApp } from "../server/index.ts";
import { createOwnerPasswordVerifier } from "../server/owner-password-verifier.ts";
import { closePostgresStorage, initPostgresStorage } from "../server/postgres-storage.ts";
import { createOwnerPasswordVerifierStore } from "../server/stores/owner-password-verifier-store.ts";
import { enableOidc, readOidcConfig, recordOidcTest, saveOidcDraft } from "../server/stores/people-oidc-store.ts";
import { createPeopleStore } from "../server/stores/people-store.ts";
import { TEST_INTROSPECTION_SERVER_OPTS } from "./helpers/introspection-test-credentials.ts";
import { OWNER_PASSWORD, signInAs } from "./helpers/people/world.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const OWNER_SUBJECT = "turn-off-admin";
const MEMBER_PASSWORD = "turn-off-member-password";
const ISSUER = "https://id.example.test";

async function loopbackPort() {
	const probe = createServer().listen(0, "127.0.0.1");
	await once(probe, "listening");
	const address = probe.address();
	assert.ok(address && typeof address === "object");
	await new Promise<void>((resolve, reject) => probe.close((error) => (error ? reject(error) : resolve())));
	return address.port;
}

function sessionHash(sessionCookie: string): string {
	return createHash("sha256").update(sessionCookie.slice(sessionCookie.indexOf("=") + 1)).digest("base64url");
}

async function twoPeopleOneProvider() {
	const people = createPeopleStore();
	await people.adoptInstallOwner(OWNER_SUBJECT);
	assert.equal(await people.setSignInName(OWNER_SUBJECT, "ada"), true);
	await people.createPerson({
		isAdmin: false,
		name: "Bea",
		signInName: "bea",
		subjectId: "turn-off-member",
		verifier: await createOwnerPasswordVerifier(MEMBER_PASSWORD),
	});
	const port = await loopbackPort();
	const origin = `http://127.0.0.1:${port}`;
	const app = buildAsApp({
		asPublicUrl: origin,
		ownerAuthPassword: OWNER_PASSWORD,
		ownerAuthSubjectId: OWNER_SUBJECT,
		ownerPasswordVerifierStore: createOwnerPasswordVerifierStore(),
		...TEST_INTROSPECTION_SERVER_OPTS,
	});
	try {
		await app.listen(port, "127.0.0.1");
		const get = (path: string, cookie = "") =>
			fetch(new URL(path, origin), { headers: { Cookie: cookie }, redirect: "manual" });
		const post = (path: string, body: Record<string, unknown>, cookie = "") =>
			fetch(new URL(path, origin), {
				method: "POST",
				body: JSON.stringify(body),
				headers: { "Content-Type": "application/json", Cookie: cookie },
				redirect: "manual",
			});
		const ada = await signInAs(origin, "ada", OWNER_PASSWORD);
		const bea = await signInAs(origin, "bea", MEMBER_PASSWORD);

		// The provider is on. It is set up through the store: this test is about turning it off, not about the
		// provider's own sign-in, so no identity provider has to run.
		const owner = await people.findBySubject(OWNER_SUBJECT);
		assert.ok(owner);
		const draft = await saveOidcDraft(OWNER_SUBJECT, { issuer: ISSUER, clientId: "dataconnect", clientSecret: "", label: "Pocket ID" });
		assert.ok(draft);
		assert.equal(
			await recordOidcTest({
				personId: owner.personId,
				sessionHash: sessionHash(ada),
				revision: draft,
				identity: { issuer: ISSUER, subject: "pocket-ada", email: null, name: null, contact: null },
				testedUntil: Date.now() + 60_000,
			}),
			true,
		);
		assert.equal(
			await enableOidc(people, { revision: draft, personId: owner.personId, sessionHash: sessionHash(ada), passwordBackedInstallOwner: OWNER_SUBJECT }),
			"enabled",
		);
		const activeRevision = async () =>
			((await (await get("/owner/provider/config", ada)).json()) as { active: { revision: string } | null }).active?.revision ?? null;
		const shownOnSignInPage = async () =>
			((await (await get("/owner/provider")).json()) as { provider: { label: string } | null }).provider?.label ?? null;
		const revision = await activeRevision();
		assert.equal(revision, draft);
		assert.equal(await shownOnSignInPage(), "Pocket ID");
		// People says how each person signs in only while a service is set up: its name, and each person's ways in.
		const peopleList = async () => (await (await get("/owner/people?view=management", ada)).json()) as {
			activeSignInService: string | null;
			people: Array<{ name: string; signInWays: { password: boolean; service: string | null } }>;
		};
		assert.equal((await peopleList()).activeSignInService, "Pocket ID");

		// The member is refused whatever they send, and the provider stays on.
		const refusedMember = await post("/owner/provider/disable", { revision, currentPassword: MEMBER_PASSWORD }, bea);
		assert.equal(refusedMember.status, 404, "an admin-only route does not answer a member");
		assert.equal((await post("/owner/provider/disable", { revision }, bea)).status, 404);
		assert.equal(await activeRevision(), revision, "the member's tries left the provider on");
		assert.equal(await shownOnSignInPage(), "Pocket ID");

		// A signed-out browser is refused too.
		assert.ok([401, 403, 404].includes((await post("/owner/provider/disable", { revision, currentPassword: OWNER_PASSWORD })).status));

		// The admin's session alone is not enough: their own password, typed again, is.
		const noPassword = await post("/owner/provider/disable", { revision }, ada);
		assert.equal(noPassword.status, 401);
		assert.deepEqual(await noPassword.json(), { error: { code: "provider_link_password_required" } });
		assert.equal((await post("/owner/provider/disable", { revision, currentPassword: "not the admin's password" }, ada)).status, 401);
		assert.equal((await post("/owner/provider/disable", { revision, currentPassword: MEMBER_PASSWORD }, ada)).status, 401, "another person's password is not the admin's");
		assert.equal(await activeRevision(), revision, "wrong passwords left the provider on");

		// Cy joined through the provider and has no password: turning it off would lock Cy out, so it is refused and
		// the page can name Cy.
		const cy = await people.createPerson({ isAdmin: false, name: "Cy", signInName: "cy", subjectId: "turn-off-cy", verifier: null });
		await people.withPeopleWriteFence(["peopleListoidc_identities"], (tx) =>
			tx.exec("INSERT INTO peopleListoidc_identities(issuer, oidc_subject, person_id, client_id) VALUES (?, ?, ?, ?)", [ISSUER, "pocket-cy", cy.personId, "dataconnect"]),
		);
		const named = (await (await get("/owner/provider/config", ada)).json()) as { providerOnlyPeople: string[] };
		assert.deepEqual(named.providerOnlyPeople, ["Cy"]);
		const blocked = await post("/owner/provider/disable", { revision, currentPassword: OWNER_PASSWORD }, ada);
		assert.equal(blocked.status, 409);
		assert.deepEqual(await blocked.json(), { error: { code: "provider_only_people" } });
		assert.equal(await activeRevision(), revision, "the provider is still on while Cy depends on it");
		await people.withPeopleWriteFence(["peopleListoidc_identities"], (tx) =>
			tx.exec("DELETE FROM peopleListoidc_identities WHERE person_id = ?", [cy.personId]),
		);

		// Dee has a password of their own but no sign-in name. With several people, the password page finds a person
		// only by sign-in name, so it could not find Dee: Dee depends on the provider too, and blocks turning it off.
		const dee = await people.createPerson({
			isAdmin: false,
			name: "Dee",
			signInName: null,
			subjectId: "turn-off-dee",
			verifier: await createOwnerPasswordVerifier("turn-off-dee-password"),
		});
		assert.equal(dee.signInName, null);
		await people.withPeopleWriteFence(["peopleListoidc_identities"], (tx) =>
			tx.exec("INSERT INTO peopleListoidc_identities(issuer, oidc_subject, person_id, client_id) VALUES (?, ?, ?, ?)", [ISSUER, "pocket-dee", dee.personId, "dataconnect"]),
		);
		const namedDee = (await (await get("/owner/provider/config", ada)).json()) as { providerOnlyPeople: string[] };
		assert.deepEqual(namedDee.providerOnlyPeople, ["Dee"]);
		const blockedByDee = await post("/owner/provider/disable", { revision, currentPassword: OWNER_PASSWORD }, ada);
		assert.equal(blockedByDee.status, 409);
		assert.deepEqual(await blockedByDee.json(), { error: { code: "provider_only_people" } });
		assert.equal(await activeRevision(), revision, "the provider is still on while Dee cannot be found by the password page");
		// Once Dee has a sign-in name, the password page can find Dee, who no longer blocks it.
		assert.equal(await people.setSignInName("turn-off-dee", "dee"), true);
		const afterName = (await (await get("/owner/provider/config", ada)).json()) as { providerOnlyPeople: string[] };
		assert.deepEqual(afterName.providerOnlyPeople, []);

		// A page that is out of date cannot turn off a provider it does not know.
		const stale = await post("/owner/provider/disable", { revision: "a-revision-nobody-has", currentPassword: OWNER_PASSWORD }, ada);
		assert.equal(stale.status, 409);
		assert.deepEqual(await stale.json(), { error: { code: "stale" } });
		assert.equal(await activeRevision(), revision);

		// With the admin's password, and nobody left without a way in, the provider goes off.
		const off = await post("/owner/provider/disable", { revision, currentPassword: OWNER_PASSWORD }, ada);
		assert.equal(off.status, 204);
		assert.equal(await readOidcConfig("active"), null);
		assert.equal(await activeRevision(), null);
		assert.equal(await shownOnSignInPage(), null, "the sign-in page no longer offers the provider");
		assert.ok(await signInAs(origin, "ada", OWNER_PASSWORD), "the admin still signs in with their password");
		assert.ok(await signInAs(origin, "bea", MEMBER_PASSWORD), "so does the member");
		// People now has no service to name, so no row has a method line. Dee, whose link to it is kept, has a password.
		const roster = await peopleList();
		assert.equal(roster.activeSignInService, null, "a password-only server again: no method line on any row");
		assert.deepEqual(roster.people.find((person) => person.name === "Dee")?.signInWays, { password: true, service: null });
		// Turning it off twice is a stale request, not a crash.
		assert.equal((await post("/owner/provider/disable", { revision, currentPassword: OWNER_PASSWORD }, ada)).status, 409);
	} finally {
		await app.fastify.close();
	}
}

test("an admin turns the sign-in provider off with their password; a member cannot", async () => {
	const directory = await mkdtemp(join(tmpdir(), "pdpp-provider-turn-off-"));
	const previousRequired = process.env.PDPP_OWNER_AUTH_REQUIRED;
	const previousDataDir = process.env.PDPP_DATA_DIR;
	process.env.PDPP_OWNER_AUTH_REQUIRED = "1";
	process.env.PDPP_DATA_DIR = directory;
	try {
		const postgresUrl = configuredPostgresTestUrl;
		await initDb(postgresUrl ? ":memory:" : join(directory, "pdpp.sqlite"));
		if (postgresUrl) {
			const databaseName = `pdpp_test_turn_off_${randomBytes(4).toString("hex")}`;
			await withTemporaryPostgresDatabase({ connectionString: postgresUrl, databaseName }, async (databaseUrl) => {
				await initPostgresStorage({ backend: "postgres", databaseUrl });
				try {
					await twoPeopleOneProvider();
				} finally {
					await closePostgresStorage();
				}
			});
		} else {
			await twoPeopleOneProvider();
		}
	} finally {
		closeDb();
		if (previousRequired === undefined) delete process.env.PDPP_OWNER_AUTH_REQUIRED;
		else process.env.PDPP_OWNER_AUTH_REQUIRED = previousRequired;
		if (previousDataDir === undefined) delete process.env.PDPP_DATA_DIR;
		else process.env.PDPP_DATA_DIR = previousDataDir;
		await rm(directory, { recursive: true, force: true });
	}
});
