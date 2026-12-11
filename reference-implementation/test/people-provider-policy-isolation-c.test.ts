// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A person's own sign-in with the install's sign-in service. Maya and Ben joined through the service and have no
 * password. Kit and Bea have a password and no link. Every request below acts on the person whose session sends it and
 * on nobody else: one person cannot use another's password, service account or pending approval, and the other people's
 * links, passwords and sessions are as they were.
 */

import assert from "node:assert/strict";

import { createConsentChallengeStore } from "../server/stores/consent-challenge-store.ts";
import { sqlAll } from "../server/stores/people-store.ts";
import { eachBackend } from "./helpers/people/both-backends.ts";
import {
	cookieOf,
	locationOf,
	type ProviderWorld,
	SESSION_COOKIE,
	sessionIsLive,
	sessionSubject,
	withProviderWorld,
} from "./helpers/people/provider-world.ts";
import { scopeFor } from "./helpers/scope-for.ts";
import { sameRefusal } from "./helpers/people/server-isolation.ts";

const KIT_PASSWORD = "kit has a long password";
const BEA_PASSWORD = "bea has a long password";
const NEW_PASSWORD = "a first password for a service person";

/** Every link between a service account and a person, as stored. */
async function links(): Promise<Array<{ oidc_subject: string; person_id: string }>> {
	const rows = await sqlAll<{ oidc_subject: string; person_id: string }>(
		"SELECT oidc_subject, person_id FROM people_oidc_identities",
		[],
	);
	return rows.map(({ oidc_subject, person_id }) => ({ oidc_subject, person_id })).sort((a, b) => (a.oidc_subject < b.oidc_subject ? -1 : 1));
}

async function personOf(world: ProviderWorld, session: string) {
	const subject = await sessionSubject(session);
	assert.ok(subject, "the session opens something");
	const person = await world.people.findBySubject(subject);
	assert.ok(person);
	return person;
}

/** A person with a password of their own, linked to the service account `service` (a row only the server writes). */
async function memberLinkedTo(world: ProviderWorld, name: string, signInName: string, password: string, service: string) {
	const made = await world.member(name, signInName, password);
	await world.sql(
		"INSERT INTO people_oidc_identities(issuer, oidc_subject, person_id, client_id) VALUES (?, ?, ?, ?)",
		[world.fixture.issuer, service, made.person.personId, world.fixture.clientId],
	);
	return made;
}

eachBackend("AS GET /owner/provider", async () => {
	await withProviderWorld(async (world) => {
		const maya = await world.joinThroughService("Maya", "maya");
		const { session: bea } = await world.member("Bea", "bea", BEA_PASSWORD);
		const view = async (session?: string) =>
			(await (await world.get("/owner/provider", session)).json()) as Record<string, unknown>;

		// Someone who is not signed in learns the button's label and nothing about anyone.
		const anonymous = await view();
		assert.deepEqual(Object.keys(anonymous).sort(), ["csrfToken", "provider"]);
		assert.deepEqual(anonymous.provider, { label: "Household" });

		// Each person is told about their own sign-in only: Maya has the service and no password, Bea the reverse.
		const mayas = await view(maya);
		assert.equal(mayas.linked, true);
		assert.equal(mayas.hasPassword, false);
		const beas = await view(bea);
		assert.equal(beas.linked, false, "Maya's link is not Bea's");
		assert.equal(beas.hasPassword, true);
		assert.equal(beas.waiting, false);
		assert.deepEqual(beas.provider, mayas.provider);
		// The admin's own sign-in is theirs too: their test sign-in linked them, and the install's password is theirs.
		const admins = await view(world.admin);
		assert.deepEqual({ linked: admins.linked, hasPassword: admins.hasPassword }, { linked: true, hasPassword: true });
	});
});

eachBackend("AS POST /owner/provider/unlink", async () => {
	await withProviderWorld(async (world) => {
		const maya = await world.joinThroughService("Maya", "maya");
		const kit = await memberLinkedTo(world, "Kit", "kit", KIT_PASSWORD, "household-maya-other");
		const before = await links();
		assert.ok(before.some((row) => row.person_id === kit.person.personId), "Kit starts linked");

		// Maya has only the service, and Kit's password is not hers: her link stays.
		assert.equal((await world.post("/owner/provider/unlink", { currentPassword: KIT_PASSWORD }, maya)).status, 401);
		// The admin's session with Kit's password does not take Kit's link either.
		assert.equal((await world.post("/owner/provider/unlink", { currentPassword: KIT_PASSWORD }, world.admin)).status, 401);
		assert.deepEqual(await links(), before, "nobody's link moved");

		// Kit's own password, from Kit's own session, takes Kit's link and no one else's.
		assert.equal((await world.post("/owner/provider/unlink", { currentPassword: KIT_PASSWORD }, kit.session)).status, 204);
		assert.deepEqual(
			await links(),
			before.filter((row) => row.person_id !== kit.person.personId),
			"only Kit's own link is gone; Maya's and the admin's are untouched",
		);
	});
});

eachBackend("AS POST /owner/provider/link", async () => {
	await withProviderWorld(async (world) => {
		const kit = await world.member("Kit", "kit", KIT_PASSWORD);
		const bea = await world.member("Bea", "bea", BEA_PASSWORD);
		const before = await links();

		// Bea's session with Kit's password starts nothing: the password must be the signed-in person's own.
		const borrowed = await world.post("/owner/provider/link", { currentPassword: KIT_PASSWORD }, bea.session);
		assert.equal(borrowed.status, 401);
		assert.equal(borrowed.headers.get("location"), null, "no sign-in at the service was started");

		// Bea's own password starts one. Finished from Kit's session, it links nobody: it belongs to the browser and
		// the person it began in.
		const stolen = await world.authorize(await world.post("/owner/provider/link", { currentPassword: BEA_PASSWORD }, bea.session), "maya-other");
		const asKit = await world.get(stolen.callback, `${kit.session}; ${stolen.browser}`);
		assert.equal(asKit.status, 400);
		assert.deepEqual(await asKit.json(), { error: { code: "invalid_provider_attempt" } });
		assert.deepEqual(await links(), before, "Kit's session linked nothing to anyone");

		// Finished from Bea's own session, it links the service account to Bea, and to no one else.
		const own = await world.authorize(await world.post("/owner/provider/link", { currentPassword: BEA_PASSWORD }, bea.session), "maya-other");
		const linked = await world.get(own.callback, `${bea.session}; ${own.browser}`);
		assert.equal(linked.status, 200);
		assert.deepEqual(
			await links(),
			[...before, { oidc_subject: "household-maya-other", person_id: bea.person.personId }].sort((a, b) => (a.oidc_subject < b.oidc_subject ? -1 : 1)),
		);
	});
});

eachBackend("AS POST /owner/provider/password", async () => {
	await withProviderWorld(async (world) => {
		const maya = await world.joinThroughService("Maya", "maya");
		const ben = await world.joinThroughService("Ben", "maya-other");
		const bea = await world.member("Bea", "bea", BEA_PASSWORD);
		const verifierOf = async (session: string) => (await personOf(world, session)).hasVerifier;
		const beforeLinks = await links();
		assert.equal(await verifierOf(maya), false);
		assert.equal(await verifierOf(ben), false);

		// Bea has a password and no link to the service, so the service cannot confirm it is her: nothing starts.
		const unlinked = await world.post(
			"/owner/provider/password",
			{ newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD },
			bea.session,
		);
		assert.equal(unlinked.status, 409);
		assert.deepEqual(await unlinked.json(), { error: { code: "provider_not_linked" } });

		// Ben asks for a first password; the service answers as Maya. Neither gets one.
		const benStart = await world.post(
			"/owner/provider/password",
			{ newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD, signInName: "ben" },
			ben,
		);
		assert.equal(benStart.status, 303);
		const wrongAccount = await world.authorize(benStart, "maya");
		const refused = await world.get(wrongAccount.callback, `${ben}; ${wrongAccount.browser}`);
		assert.equal(refused.status, 403);
		assert.deepEqual(await refused.json(), { error: { code: "provider_wrong_account" } });
		assert.equal(await verifierOf(ben), false);
		assert.equal(await verifierOf(maya), false);

		// Maya's own request, confirmed by her own account, gives a password to Maya and to no one else.
		const mayaStart = await world.post(
			"/owner/provider/password",
			{ newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD, signInName: "maya" },
			maya,
		);
		assert.equal(mayaStart.status, 303);
		const own = await world.authorize(mayaStart, "maya");
		assert.equal((await world.get(own.callback, `${maya}; ${own.browser}`)).status, 200);
		assert.equal(await verifierOf(maya), true);
		assert.equal(await verifierOf(ben), false, "Ben still has only the service");
		assert.equal(await sessionIsLive(ben), true, "Maya's new password did not sign Ben out");
		assert.deepEqual(await links(), beforeLinks, "no link moved");
	});
});

eachBackend("AS POST /owner/provider/switch", async () => {
	await withProviderWorld(async (world) => {
		const maya = await world.joinThroughService("Maya", "maya");
		const ben = await world.joinThroughService("Ben", "maya-other");
		const benPerson = await personOf(world, ben);
		// An app is waiting for Ben's approval.
		const challenges = createConsentChallengeStore();
		const now = Date.now();
		await challenges.create(scopeFor(benPerson.subjectId), {
			authorizeParams: {
				client_id: "https://app.example.test/client.json",
				code_challenge: "abc",
				code_challenge_method: "S256",
				redirect_uri: "https://app.example.test/callback",
				resource: null,
				response_type: "code",
				scope: null,
				state: "ben-state",
			},
			client: { client_id: "https://app.example.test/client.json" },
			createdAt: now,
			expiresAt: now + 600_000,
			id: "cc_ben_switch",
			renderModelInputs: {},
		});

		// Maya names Ben's approval: she is told what she is told for an approval nobody has, and stays signed in.
		const asked = await world.post("/owner/provider/switch", { challenge: "cc_ben_switch" }, maya);
		const unknown = await world.post("/owner/provider/switch", { challenge: "cc_nobody_has" }, maya);
		assert.equal(asked.status, 404);
		assert.ok(
			sameRefusal(
				{ body: await asked.json(), status: asked.status },
				{ body: await unknown.json(), status: unknown.status },
				["cc_ben_switch"],
				["cc_nobody_has"],
			),
		);
		assert.equal(await sessionIsLive(maya), true);
		assert.ok(await challenges.readPending(scopeFor(benPerson.subjectId), "cc_ben_switch"), "Ben's approval is still waiting for him");

		// Ben's own request signs Ben out and sends him to the service; Maya's session is untouched.
		const own = await world.post("/owner/provider/switch", { challenge: "cc_ben_switch" }, ben);
		assert.equal(own.status, 303);
		assert.match(locationOf(own), /prompt=select_account/u);
		assert.match(
			own.headers.getSetCookie().find((cookie) => cookie.startsWith(`${SESSION_COOKIE}=`)) ?? "",
			/Max-Age=0|Expires=Thu, 01 Jan 1970/u,
		);
		assert.equal(await sessionIsLive(ben), false, "Ben's own switch signed Ben out");
		assert.equal(await sessionIsLive(maya), true);
		assert.equal(cookieOf(own, SESSION_COOKIE)?.endsWith("="), true);
	});
});
