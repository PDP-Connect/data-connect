// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Setting up the install's sign-in service is the admin's alone. A member (Bea, who signs in with her own password)
 * sends each setup request with a body that would work for the admin, and the install answers as it does for an address
 * that does not exist: the admin's service, its draft and its test are exactly as they were. Each test also sends the
 * admin's own request, so the refusal cannot come from a setup that never worked.
 */

import assert from "node:assert/strict";

import { eachBackend } from "./helpers/people/both-backends.ts";
import {
	BROWSER_COOKIE,
	cookieOf,
	type ProviderWorld,
	memberAsks,
	withProviderWorld,
} from "./helpers/people/provider-world.ts";
import { sameRefusal } from "./helpers/people/server-isolation.ts";
import { OWNER_PASSWORD } from "./helpers/people/world.ts";

const BEA_PASSWORD = "bea has a long password";

/**
 * A member's request to an admin-only route gets exactly what an address that does not exist gives: the same status and
 * the same body, bar the path each names. Returns the response, so a test can look at its headers.
 */
async function refusedLikeAnUnknownRoute(
	world: ProviderWorld,
	method: "GET" | "POST",
	path: string,
	body: Record<string, unknown>,
	session: string,
): Promise<Response> {
	const { asked, askedReply, unknownPath, unknownReply } = await memberAsks(world, method, path, body, session);
	assert.equal(askedReply.status, 404, `${method} ${path}: a member is told nothing is there`);
	assert.ok(
		sameRefusal(askedReply, unknownReply, [path], [unknownPath]),
		`${method} ${path}: a member's refusal is the one an unknown route gives; got ${JSON.stringify(askedReply)} against ${JSON.stringify(unknownReply)}`,
	);
	return asked;
}

interface ConfigView {
	active: { clientId: string; label: string; revision: string; tested: boolean } | null;
	draft: { clientId: string; label: string; revision: string; tested: boolean } | null;
	providerOnlyPeople: string[];
}

/** What the admin's setup page shows, without the one-use form token. */
async function adminSees(world: ProviderWorld): Promise<ConfigView> {
	const reply = await world.get("/owner/provider/config", world.admin);
	assert.equal(reply.status, 200);
	const view = (await reply.json()) as ConfigView & { callback?: string; csrfToken?: string };
	delete view.csrfToken;
	delete view.callback;
	return view;
}

/** The admin saves a draft for the service; returns its revision. */
async function adminSavesDraft(world: ProviderWorld, label: string): Promise<string> {
	const saved = await world.post(
		"/owner/provider/config",
		{ issuer: world.fixture.issuer, clientId: world.fixture.clientId, label },
		world.admin,
	);
	assert.equal(saved.status, 201);
	return ((await saved.json()) as { revision: string }).revision;
}

eachBackend("AS GET /owner/provider/config", async () => {
	await withProviderWorld(async (world) => {
		const { session: bea } = await world.member("Bea", "bea", BEA_PASSWORD);
		const before = await adminSees(world);
		assert.equal(before.active?.label, "Household", "the admin sees the service that is on");
		const refused = await refusedLikeAnUnknownRoute(world, "GET", "/owner/provider/config", {}, bea);
		assert.equal(refused.headers.get("set-cookie"), null, "a member is handed no form token for a page she cannot use");
		assert.doesNotMatch(await refused.text(), /household-fixture|Household|revision/u, "nothing about the service reaches Bea");
		assert.deepEqual(await adminSees(world), before);
	});
});

eachBackend("AS POST /owner/provider/config", async () => {
	await withProviderWorld(async (world) => {
		const { session: bea } = await world.member("Bea", "bea", BEA_PASSWORD);
		const before = await adminSees(world);
		assert.equal(before.draft, null, "no draft yet");
		await refusedLikeAnUnknownRoute(
			world,
			"POST",
			"/owner/provider/config",
			{ issuer: world.fixture.issuer, clientId: "bea-client", label: "Bea's service" },
			bea,
		);
		assert.deepEqual(await adminSees(world), before, "Bea saved no draft, and the service that is on is untouched");
		// The same body from the admin does save a draft, so the refusal above was about Bea.
		await adminSavesDraft(world, "Household again");
		assert.equal((await adminSees(world)).draft?.label, "Household again");
	});
});

eachBackend("AS POST /owner/provider/test", async () => {
	await withProviderWorld(async (world) => {
		const { session: bea } = await world.member("Bea", "bea", BEA_PASSWORD);
		const revision = await adminSavesDraft(world, "Household again");
		const before = await adminSees(world);
		const refused = await refusedLikeAnUnknownRoute(
			world,
			"POST",
			"/owner/provider/test",
			{ revision, currentPassword: BEA_PASSWORD },
			bea,
		);
		assert.equal(refused.headers.get("location"), null, "no sign-in at the service was started for her");
		assert.equal(cookieOf(refused, BROWSER_COOKIE), undefined);
		const after = await adminSees(world);
		assert.deepEqual(after, before, "the draft's revision and test are unchanged");
		assert.equal(after.draft?.tested, false);
		// The admin's own request, with the admin's password, does start a test.
		const started = await world.post("/owner/provider/test", { revision, currentPassword: OWNER_PASSWORD }, world.admin);
		assert.equal(started.status, 303);
	});
});

eachBackend("AS POST /owner/provider/enable", async () => {
	await withProviderWorld(async (world) => {
		const { session: bea } = await world.member("Bea", "bea", BEA_PASSWORD);
		const revision = await adminSavesDraft(world, "Household again");
		const started = await world.authorize(
			await world.post("/owner/provider/test", { revision, currentPassword: OWNER_PASSWORD }, world.admin),
			"sam",
		);
		const tested = await world.get(started.callback, `${world.admin}; ${started.browser}`);
		assert.equal(tested.status, 200);
		const testedRevision = ((await tested.json()) as { revision: string }).revision;
		const before = await adminSees(world);
		assert.equal(before.draft?.tested, true, "the admin's draft is tested and ready to turn on");
		await refusedLikeAnUnknownRoute(world, "POST", "/owner/provider/enable", { revision: testedRevision }, bea);
		assert.deepEqual(await adminSees(world), before, "Bea turned nothing on: the service that is on is the one before");
		assert.equal((await adminSees(world)).active?.label, "Household");
		// The admin's own request turns the tested draft on.
		assert.equal((await world.post("/owner/provider/enable", { revision: testedRevision }, world.admin)).status, 204);
		assert.equal((await adminSees(world)).active?.label, "Household again");
	});
});

eachBackend("AS POST /owner/provider/disable", async () => {
	await withProviderWorld(async (world) => {
		const { session: bea } = await world.member("Bea", "bea", BEA_PASSWORD);
		const before = await adminSees(world);
		assert.ok(before.active);
		await refusedLikeAnUnknownRoute(
			world,
			"POST",
			"/owner/provider/disable",
			{ revision: before.active.revision, currentPassword: BEA_PASSWORD },
			bea,
		);
		assert.deepEqual(await adminSees(world), before, "the service stays on for everyone");
		const offered = (await (await world.get("/owner/provider")).json()) as { provider: { label: string } | null };
		assert.equal(offered.provider?.label, "Household", "the sign-in page still offers it");
		// The admin's own request, with the admin's password, turns it off (Sam has the admin's password and a link, so the
		// store may refuse for another reason: only that the admin is not the one refused matters here).
		const own = await world.post(
			"/owner/provider/disable",
			{ revision: before.active.revision, currentPassword: OWNER_PASSWORD },
			world.admin,
		);
		assert.notEqual(own.status, 404, "the admin is not told nothing is there");
		assert.notEqual(own.status, 403);
	});
});
