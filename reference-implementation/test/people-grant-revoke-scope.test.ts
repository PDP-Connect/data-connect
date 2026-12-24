// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Through the real server: every signed-in person holds an owner bearer, and `POST /grants/:grantId/revoke`
 * accepts it. A bearer ends its own person's grants only, the admin's included. The refusal is
 * the same for another person's grant and for one that does not exist.
 *
 * Person A is the admin of the world and person B a member. The tests share one world and run in order; each
 * ends only the grant it names. The backend follows PDPP_TEST_POSTGRES_URL (SQLite when unset); run the file both ways.
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { sqlAll } from "../server/stores/people-store.ts";
import { type PeopleWorld, startPeopleWorld } from "./helpers/people/world.ts";

let world: PeopleWorld;
before(async () => {
	world = await startPeopleWorld();
});
after(async () => {
	await world?.close();
});

async function revoke(
	grantId: string,
	bearer: string,
	body: Record<string, unknown> = { pdpp_disposition: "keep" },
): Promise<{ body: unknown; status: number }> {
	const response = await fetch(`${world.asUrl}/grants/${encodeURIComponent(grantId)}/revoke`, {
		body: JSON.stringify(body),
		headers: { Accept: "application/json", Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" },
		method: "POST",
	});
	const text = await response.text();
	return { body: text ? JSON.parse(text) : null, status: response.status };
}

async function statusOf(grantId: string): Promise<string | undefined> {
	return (await sqlAll<{ status: string }>("SELECT status FROM grants WHERE grant_id = ?", [grantId]))[0]?.status;
}

async function appCanRead(person: "A" | "B"): Promise<boolean> {
	const { app, connectionId } = world.people[person];
	const response = await fetch(
		`${world.rsUrl}/v1/streams/messages/records?connection_id=${encodeURIComponent(connectionId)}&limit=1`,
		{ headers: { Authorization: `Bearer ${app.accessToken}` } },
	);
	await response.arrayBuffer();
	return response.status === 200;
}

test("a member's owner bearer cannot end the admin's app access", async () => {
	const { A, B } = world.people;
	assert.equal(await appCanRead("A"), true, "control: the app reads before the attempt");
	const refused = await revoke(A.app.grantId, B.ownerToken);
	assert.equal(refused.status, 403, JSON.stringify(refused.body));
	assert.equal(await statusOf(A.app.grantId), "active");
	assert.equal(await appCanRead("A"), true, "the app still reads");
	const absent = await revoke("grant_that_does_not_exist", B.ownerToken);
	assert.equal(absent.status, 403);
	const shape = (body: unknown) => {
		const { code, message, type } = (body as { error: Record<string, unknown> }).error;
		return { code, message, type };
	};
	assert.deepEqual(shape(absent.body), shape(refused.body), "a grant that does not exist answers the same");
});

test("the admin's owner bearer cannot end a member's app access", async () => {
	const { A, B } = world.people;
	const refused = await revoke(B.app.grantId, A.ownerToken);
	assert.equal(refused.status, 403, JSON.stringify(refused.body));
	assert.equal(await statusOf(B.app.grantId), "active");
	assert.equal(await appCanRead("B"), true, "B's app still reads");
	assert.equal(await statusOf(A.app.grantId), "active");
});

async function consentOf(grantId: string, cookie: string): Promise<{ body: Record<string, unknown>; status: number }> {
	const response = await fetch(`${world.asUrl}/_ref/grants/${encodeURIComponent(grantId)}/consent`, {
		headers: { Accept: "application/json", ...(cookie ? { Cookie: cookie } : {}) },
	});
	return { body: (await response.json()) as Record<string, unknown>, status: response.status };
}

test("the review a person approved is read by that person only", async () => {
	const { A, B } = world.people;
	const own = await consentOf(B.app.grantId, B.sessionCookie);
	assert.equal(own.status, 200, JSON.stringify(own.body));
	assert.equal(own.body.grant_id, B.app.grantId);
	assert.equal(typeof own.body.approved_at, "string");
	const code = (body: Record<string, unknown>) => (body.error as { code?: string }).code;
	const foreign = await consentOf(B.app.grantId, A.sessionCookie);
	const absent = await consentOf("grant_that_does_not_exist", A.sessionCookie);
	assert.equal(foreign.status, 404, "the admin does not read a member's review");
	assert.equal(absent.status, 404);
	assert.equal(code(foreign.body), code(absent.body), "a foreign grant answers the same as one that does not exist");
	assert.equal((await consentOf(B.app.grantId, "")).status, 401);
});

test("an owner who does not say what happens to the data ends nothing", async () => {
	const { B } = world.people;
	for (const body of [{}, { pdpp_disposition: "maybe" }]) {
		const refused = await revoke(B.app.grantId, B.ownerToken, body);
		assert.equal(refused.status, 400, JSON.stringify(refused.body));
		assert.equal(await statusOf(B.app.grantId), "active");
	}
	assert.equal(await appCanRead("B"), true, "the app still reads");
});

test("a member's owner bearer ends the member's own app access", async () => {
	const { A, B } = world.people;
	const ended = await revoke(B.app.grantId, B.ownerToken);
	assert.equal(ended.status, 200, JSON.stringify(ended.body));
	assert.equal(await statusOf(B.app.grantId), "revoked");
	assert.equal(await appCanRead("B"), false);
	assert.equal(await statusOf(A.app.grantId), "active");
});
