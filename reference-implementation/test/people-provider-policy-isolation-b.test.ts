// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Who may join through the sign-in service is the admin's call alone. A member (Bea, who signs in with her own
 * password) sends each "who can join" request with a body that would work for the admin, and the install answers as it
 * does for an address that does not exist: the rule, the list of people turned away and the list of people not let back
 * in are exactly as the admin left them. Each test also sends the admin's own request, so the refusal cannot come from
 * a setup that never worked.
 */

import assert from "node:assert/strict";

import { eachBackend } from "./helpers/people/both-backends.ts";
import { memberAsks, type ProviderWorld, withProviderWorld } from "./helpers/people/provider-world.ts";
import { sameRefusal } from "./helpers/people/server-isolation.ts";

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

interface AdmissionView {
	label: string;
	notLetBack: Array<{ id: string; name: string }>;
	revision: string;
	rule: { kind: string };
	turnedAway: unknown[];
}

/** What the admin's "who can join" page shows, without the one-use form token. */
async function adminSees(world: ProviderWorld): Promise<AdmissionView> {
	const reply = await world.get("/owner/provider/admission", world.admin);
	assert.equal(reply.status, 200);
	const view = (await reply.json()) as AdmissionView & { csrfToken?: string };
	delete view.csrfToken;
	return view;
}

eachBackend("AS GET /owner/provider/admission", async () => {
	await withProviderWorld(async (world) => {
		const { session: bea } = await world.member("Bea", "bea", BEA_PASSWORD);
		const before = await adminSees(world);
		assert.equal(before.rule.kind, "invite", "the admin sees the rule that is saved");
		const refused = await refusedLikeAnUnknownRoute(world, "GET", "/owner/provider/admission", {}, bea);
		assert.equal(refused.headers.get("set-cookie"), null, "a member is handed no form token for a page she cannot use");
		assert.doesNotMatch(await refused.text(), /Household|notLetBack|turnedAway|revision/u, "nothing about who can join reaches Bea");
		assert.deepEqual(await adminSees(world), before);
	});
});

eachBackend("AS POST /owner/provider/admission", async () => {
	await withProviderWorld(async (world) => {
		const { session: bea } = await world.member("Bea", "bea", BEA_PASSWORD);
		const before = await adminSees(world);
		const body = { revision: before.revision, rule: "anyone", confirmAnyone: true };
		await refusedLikeAnUnknownRoute(world, "POST", "/owner/provider/admission", body, bea);
		assert.deepEqual(await adminSees(world), before, "the rule is still the one the admin saved: only people with an invitation join");
		// The same body from the admin does change the rule, so the refusal above was about Bea.
		assert.equal((await world.post("/owner/provider/admission", body, world.admin)).status, 204);
		assert.equal((await adminSees(world)).rule.kind, "anyone");
	});
});

eachBackend("AS POST /owner/provider/admission/preview", async () => {
	await withProviderWorld(async (world) => {
		const { session: bea } = await world.member("Bea", "bea", BEA_PASSWORD);
		const before = await adminSees(world);
		const body = { rule: "anyone" };
		const refused = await refusedLikeAnUnknownRoute(world, "POST", "/owner/provider/admission/preview", body, bea);
		assert.doesNotMatch(await refused.text(), /"preview"|suggestions/u, "no count of who would join reaches Bea");
		assert.deepEqual(await adminSees(world), before);
		// The admin's own request answers with the preview.
		const own = await world.post("/owner/provider/admission/preview", body, world.admin);
		assert.equal(own.status, 200);
		assert.ok("preview" in ((await own.json()) as object));
	});
});

eachBackend("AS POST /owner/provider/admission/allow-again", async () => {
	await withProviderWorld(async (world) => {
		const { session: bea } = await world.member("Bea", "bea", BEA_PASSWORD);
		// Someone the admin removed earlier: the rule will not let their service account back in until the admin allows it.
		await world.sql(
			"INSERT INTO people_oidc_not_let_back(issuer, oidc_subject, name, removed_at) VALUES (?, ?, ?, ?)",
			[world.fixture.issuer, "household-gone", "Gone", new Date().toISOString()],
		);
		const before = await adminSees(world);
		assert.deepEqual(before.notLetBack.map((entry) => entry.id), ["household-gone"]);
		const body = { revision: before.revision, id: "household-gone" };
		await refusedLikeAnUnknownRoute(world, "POST", "/owner/provider/admission/allow-again", body, bea);
		assert.deepEqual(await adminSees(world), before, "the removed person is still not let back in");
		// The same body from the admin lets them back, so the refusal above was about Bea.
		assert.equal((await world.post("/owner/provider/admission/allow-again", body, world.admin)).status, 204);
		assert.deepEqual((await adminSees(world)).notLetBack, []);
	});
});
