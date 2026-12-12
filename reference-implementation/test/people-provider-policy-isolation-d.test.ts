// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Signing in and joining through the install's sign-in service. Every step belongs to the browser that began it and
 * to the service account that browser signed in with. Another person's browser, another person's session and an
 * invitation that is spent or unknown each get a refusal, and nobody is added, linked or signed in by it.
 */

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

import { sqlAll } from "../server/stores/people-store.ts";
import { eachBackend } from "./helpers/people/both-backends.ts";
import {
	BROWSER_COOKIE,
	cookieOf,
	type ProviderWorld,
	SESSION_COOKIE,
	sessionIsLive,
	sessionSubject,
	withProviderWorld,
} from "./helpers/people/provider-world.ts";
import { OWNER_PASSWORD } from "./helpers/people/world.ts";
import { sameRefusal } from "./helpers/people/server-isolation.ts";

const BEA_PASSWORD = "bea has a long password";

/** Sorted here, not by the database, whose collation differs between the two stores. */
async function links(): Promise<Array<{ oidc_subject: string; person_id: string }>> {
	const rows = await sqlAll<{ oidc_subject: string; person_id: string }>(
		"SELECT oidc_subject, person_id FROM people_oidc_identities",
		[],
	);
	return rows.map(({ oidc_subject, person_id }) => ({ oidc_subject, person_id })).sort((a, b) => (a.oidc_subject < b.oidc_subject ? -1 : 1));
}

async function reply(response: Response): Promise<{ body: unknown; status: number }> {
	return { body: await response.clone().json(), status: response.status };
}

/** The browser cookie of an attempt the person did not make: another person's browser, or none at all. */
function someoneElsesBrowser(): string {
	return `${BROWSER_COOKIE}=${randomBytes(32).toString("base64url")}`;
}

/** An admin saves "anyone the service lets in may join". The first invitation (made when the world was set up) is the owner's check. */
async function anyoneMayJoin(world: ProviderWorld): Promise<void> {
	const view = (await (await world.get("/owner/provider/admission", world.admin)).json()) as { revision: string };
	const saved = await world.post(
		"/owner/provider/admission",
		{ revision: view.revision, rule: "anyone", confirmAnyone: true },
		world.admin,
	);
	assert.equal(saved.status, 204);
}

eachBackend("AS POST /owner/provider/login", async () => {
	await withProviderWorld(async (world) => {
		const maya = await world.joinThroughService("Maya", "maya");
		const ben = await world.joinThroughService("Ben", "maya-other");
		const { session: bea } = await world.member("Bea", "bea", BEA_PASSWORD);
		const mayaSubject = await sessionSubject(maya);
		const benSubject = await sessionSubject(ben);
		assert.ok(mayaSubject && benSubject && mayaSubject !== benSubject);

		// Someone already signed in cannot start a second sign-in on top of their own: nothing is started, nothing ends.
		for (const session of [bea, maya, world.admin]) {
			const started = await world.post("/owner/provider/login", {}, session);
			assert.equal(started.status, 409);
			assert.deepEqual(await started.json(), { error: { code: "already_signed_in" } });
			assert.equal(started.headers.get("location"), null);
			assert.equal(await sessionIsLive(session), true);
		}

		// A signed-out browser signs in as whoever the service says it is, and only as the person linked to that account.
		const asMaya = await world.providerSignIn("maya");
		assert.equal(asMaya.status, 303);
		assert.equal(await sessionSubject(cookieOf(asMaya, SESSION_COOKIE)!), mayaSubject, "Maya's account opens Maya's person");
		const asBen = await world.providerSignIn("maya-other");
		assert.equal(await sessionSubject(cookieOf(asBen, SESSION_COOKIE)!), benSubject, "Ben's account opens Ben's person, not Maya's");

		// An account linked to no one opens nothing and adds no one: the rule here is "by invitation".
		const people = await world.people.count();
		const before = await links();
		await world.sql("DELETE FROM people_oidc_identities WHERE oidc_subject = ?", ["household-maya-other"]);
		const stranger = await world.providerSignIn("maya-other");
		assert.equal(stranger.status, 403);
		assert.equal(cookieOf(stranger, SESSION_COOKIE), undefined, "no session for an account nobody linked");
		assert.equal(await world.people.count(), people, "and nobody was added");
		assert.equal((await links()).length, before.length - 1, "and nothing was linked");
	});
});

eachBackend("AS POST /owner/provider/invite", async () => {
	await withProviderWorld(async (world) => {
		const { session: bea } = await world.member("Bea", "bea", BEA_PASSWORD);
		const people = await world.people.count();
		const before = await links();
		const spentToken = await world.invite("Maya");
		const joining = await world.authorize(await world.post("/owner/provider/invite", { token: spentToken }), "maya");
		const proof = (await (await world.get(joining.callback, joining.browser)).json()) as { confirmation: string };
		assert.equal((await world.post("/owner/provider/confirm", { confirmation: proof.confirmation }, joining.browser)).status, 303);
		const joined = await world.people.count();
		assert.equal(joined, people + 1);

		// A signed-in person cannot start an invitation sign-in, even with a live invitation.
		const live = await world.invite("Ben");
		const signedIn = await world.post("/owner/provider/invite", { token: live }, bea);
		assert.equal(signedIn.status, 409);
		assert.equal(signedIn.headers.get("location"), null);

		// A spent invitation and one nobody made are refused alike, and start nothing.
		const spent = await world.post("/owner/provider/invite", { token: spentToken });
		const unknown = await world.post("/owner/provider/invite", { token: randomBytes(32).toString("base64url") });
		assert.equal(spent.status, 404);
		assert.equal(spent.headers.get("location"), null);
		assert.ok(sameRefusal(await reply(spent), await reply(unknown), [spentToken], []));
		assert.equal(await world.people.count(), joined);
		assert.equal((await links()).length, before.length + 1, "only Maya's own link was made");

		// A live invitation, from a signed-out browser, starts a sign-in.
		assert.equal((await world.post("/owner/provider/invite", { token: live })).status, 303);
	});
});

eachBackend("AS POST /owner/provider/confirm", async () => {
	await withProviderWorld(async (world) => {
		const people = await world.people.count();
		const before = await links();
		const confirmationFor = async (name: string, account: "maya" | "maya-other") => {
			const attempt = await world.authorize(await world.post("/owner/provider/invite", { token: await world.invite(name) }), account);
			const proof = (await (await world.get(attempt.callback, attempt.browser)).json()) as { confirmation: string };
			return { browser: attempt.browser, confirmation: proof.confirmation };
		};
		const maya = await confirmationFor("Maya", "maya");
		const ben = await confirmationFor("Ben", "maya-other");

		// Ben's browser, a browser with no attempt and the admin's session each name Maya's confirmation: none admits her.
		for (const cookies of [ben.browser, someoneElsesBrowser(), world.admin, ""]) {
			const refused = await world.post("/owner/provider/confirm", { confirmation: maya.confirmation }, cookies);
			assert.equal(refused.status, 400, `cookies: ${cookies.slice(0, 24)}`);
			assert.deepEqual(await refused.json(), { error: { code: "invalid_provider_attempt" } });
			assert.equal(cookieOf(refused, SESSION_COOKIE), undefined);
		}
		assert.equal(await world.people.count(), people, "nobody was added");
		assert.deepEqual(await links(), before, "nothing was linked");

		// Maya's own browser admits Maya, linked to her own account only; Ben's confirmation is still his.
		const joined = await world.post("/owner/provider/confirm", { confirmation: maya.confirmation }, maya.browser);
		assert.equal(joined.status, 303);
		assert.equal(await world.people.count(), people + 1);
		const after = await links();
		assert.deepEqual(
			after.filter((row) => !before.some((old) => old.oidc_subject === row.oidc_subject)).map((row) => row.oidc_subject),
			["household-maya"],
			"only Maya's account was linked",
		);
		const mayaSubject = await sessionSubject(cookieOf(joined, SESSION_COOKIE)!);
		assert.ok(mayaSubject);
		assert.equal((await world.post("/owner/provider/confirm", { confirmation: ben.confirmation }, ben.browser)).status, 303);
	});
});

eachBackend("AS POST /owner/provider/join", async () => {
	await withProviderWorld(async (world) => {
		await anyoneMayJoin(world);
		const people = await world.people.count();
		const before = await links();
		const arrive = async (account: "maya" | "maya-other") => {
			const attempt = await world.authorize(await world.post("/owner/provider/login", {}), account);
			const arrived = await world.get(attempt.callback, attempt.browser);
			assert.equal(arrived.status, 200);
			const { join } = (await arrived.json()) as { join?: string };
			assert.ok(join, "the rule lets this account join");
			return { browser: attempt.browser, join };
		};
		const maya = await arrive("maya");
		const ben = await arrive("maya-other");

		// Ben's browser, a browser with no attempt and the admin's session each name Maya's handle: none admits her.
		for (const cookies of [ben.browser, someoneElsesBrowser(), world.admin, ""]) {
			const refused = await world.post("/owner/provider/join", { join: maya.join }, cookies);
			assert.equal(refused.status, 400, `cookies: ${cookies.slice(0, 24)}`);
			assert.deepEqual(await refused.json(), { error: { code: "invalid_provider_attempt" } });
		}
		assert.equal(await world.people.count(), people, "nobody was added");
		assert.deepEqual(await links(), before);

		// Maya's own browser admits the account Maya signed in with, and no other.
		const joined = await world.post("/owner/provider/join", { join: maya.join }, maya.browser);
		assert.equal(joined.status, 303);
		assert.equal(await world.people.count(), people + 1);
		assert.ok(await sessionSubject(cookieOf(joined, SESSION_COOKIE)!));
		assert.deepEqual(
			(await links()).filter((row) => !before.some((old) => old.oidc_subject === row.oidc_subject)).map((row) => row.oidc_subject),
			["household-maya"],
		);

		// The rule changed back to invitations between Ben's sign-in and his Join: he is not admitted.
		const view = (await (await world.get("/owner/provider/admission", world.admin)).json()) as { revision: string };
		assert.equal((await world.post("/owner/provider/admission", { revision: view.revision, rule: "invite" }, world.admin)).status, 204);
		const late = await world.post("/owner/provider/join", { join: ben.join }, ben.browser);
		assert.equal(late.status, 403);
		assert.deepEqual(await late.json(), { error: { code: "provider_invite_required" } });
		assert.equal(await world.people.count(), people + 1, "Ben was not added");
	});
});

eachBackend("AS GET /owner/provider/callback", async () => {
	await withProviderWorld(async (world) => {
		const maya = await world.joinThroughService("Maya", "maya");
		const { session: bea } = await world.member("Bea", "bea", BEA_PASSWORD);
		const mayaSubject = await sessionSubject(maya);

		// A sign-in belongs to the browser that began it: another browser gets no session.
		const login = await world.authorize(await world.post("/owner/provider/login", {}), "maya");
		const stolen = await world.get(login.callback, someoneElsesBrowser());
		assert.equal(stolen.status, 400);
		assert.deepEqual(await stolen.json(), { error: { code: "invalid_provider_attempt" } });
		assert.equal(cookieOf(stolen, SESSION_COOKIE), undefined);

		// Its own browser, with the service's signed answer, still opens Maya's person and no other: a try from another
		// browser did not spend it.
		const real = await world.get(login.callback, login.browser);
		assert.equal(real.status, 303);
		assert.equal(await sessionSubject(cookieOf(real, SESSION_COOKIE)!), mayaSubject);

		// A setup test belongs to the admin who began it: Bea's session, or none, with the admin's browser records nothing.
		const saved = await world.post(
			"/owner/provider/config",
			{ issuer: world.fixture.issuer, clientId: world.fixture.clientId, label: "Household again" },
			world.admin,
		);
		assert.equal(saved.status, 201);
		assert.ok(((await saved.json()) as { revision: string }).revision);
		const draft = async () =>
			((await (await world.get("/owner/provider/config", world.admin)).json()) as { draft: { revision: string; tested: boolean } | null }).draft;
		const tested = async () => (await draft())?.tested;
		// Starting a test gives the draft a new revision, so each start names the revision the admin's page shows now.
		const startTest = async () =>
			world.authorize(
				await world.post("/owner/provider/test", { revision: (await draft())!.revision, currentPassword: OWNER_PASSWORD }, world.admin),
				"sam",
			);
		for (const cookies of [(attempt: { browser: string }) => `${bea}; ${attempt.browser}`, (attempt: { browser: string }) => attempt.browser]) {
			const attempt = await startTest();
			const refused = await world.get(attempt.callback, cookies(attempt));
			assert.equal(refused.status, 400);
			assert.deepEqual(await refused.json(), { error: { code: "invalid_provider_attempt" } });
			assert.equal(await tested(), false, "the draft was not tested by someone else's session");
		}
		const own = await startTest();
		assert.equal((await world.get(own.callback, `${world.admin}; ${own.browser}`)).status, 200);
		assert.equal(await tested(), true, "the admin's own session, with the admin's own browser, tests it");
	});
});
