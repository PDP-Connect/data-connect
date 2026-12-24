// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Through the real server: a person who leaves ends every permission they gave, so they answer keep or delete for each
 * one first, and nothing changes until they have. An admin who pauses or removes somebody is Core's security
 * revocation: nothing is chosen for the person, who is offered the choice when they are back.
 *
 * The backend follows PDPP_TEST_POSTGRES_URL (SQLite when unset); run the file both ways.
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { approvalEndingReason } from "@pdpp/display";

import { approveGrant, getPendingConsent, initiateGrant, parsePendingConsentRequestUri, registerDynamicClient } from "../server/auth.ts";
import { createRequestConnectorInstanceStore } from "../server/request-store-factories.ts";
import { createOwnerPasswordVerifier } from "../server/owner-password-verifier.ts";
import { personScopeFromCheckedSubject } from "../server/person-scope.ts";
import { listOwnerGrantsForEnding } from "../server/stores/owner-ending-storage.ts";
import { createPeopleStore, sqlAll } from "../server/stores/people-store.ts";
import { B_PASSWORD, gmailManifest, type PeopleWorld, signInAs, startPeopleWorld } from "./helpers/people/world.ts";

let world: PeopleWorld;
before(async () => {
	world = await startPeopleWorld();
});
after(async () => {
	await world?.close();
});

const statusOf = async (grantId: string) =>
	(await sqlAll<{ status: string }>("SELECT status FROM grants WHERE grant_id = ?", [grantId]))[0]?.status;

async function newMember(name: string): Promise<{ cookie: string; personId: string; subject: string }> {
	const subject = `owner_${name}`;
	const people = createPeopleStore();
	await people.createPerson({
		isAdmin: false, name, signInName: name, subjectId: subject,
		verifier: await createOwnerPasswordVerifier(B_PASSWORD),
	});
	const person = await people.findBySubject(subject);
	assert.ok(person);
	return { cookie: await signInAs(world.asUrl, name, B_PASSWORD), personId: person.personId, subject };
}

/** An app approved by a person with no data source of their own, over the server's native request form. */
async function approveFor(subject: string, connectionId: string): Promise<{ clientId: string; grantId: string }> {
	const registered = await registerDynamicClient({ client_name: "Trip planner", token_endpoint_auth_method: "none" });
	const clientId = registered.client_id as string;
	const init = await initiateGrant(
		{
			authorization_details: [{
				access_mode: "continuous",
				purpose_code: "https://pdpp.dev/purpose/personalization",
				purpose_description: "plan trips",
				source: { id: gmailManifest().source.id, kind: "connector" },
				streams: [{ fields: ["id", "received_at", "subject"], instance_ids: [connectionId], name: "messages" }],
				type: "https://pdpp.dev/data-access",
			}],
			client_id: clientId,
		},
		{ issuerBase: world.asUrl },
	);
	const code = parsePendingConsentRequestUri(init.request_uri);
	assert.ok(code);
	const review = await getPendingConsent(code, { finalizeReview: true, subjectId: subject });
	const approved = await approveGrant(code, subject, { approval_review_revision: review?.reviewRevision });
	const grantId = (approved.grant as { grant_id?: string }).grant_id;
	assert.ok(grantId);
	return { clientId, grantId };
}

function send(path: string, cookie: string, init: { accept?: string; body?: string; method?: string; type?: string } = {}) {
	return fetch(new URL(path, world.asUrl), {
		redirect: "manual",
		method: init.method ?? (init.body === undefined ? "GET" : "POST"),
		...(init.body === undefined ? {} : { body: init.body }),
		headers: {
			Accept: init.accept ?? "application/json",
			Cookie: cookie,
			...(init.body === undefined ? {} : { "Content-Type": init.type ?? "application/json" }),
		},
	});
}

const leave = (cookie: string, body: object = {}) => send("/owner/people/leave", cookie, { body: JSON.stringify(body) });

async function savedAnswer(subject: string, grantId: string): Promise<string | null | undefined> {
	const grant = (await listOwnerGrantsForEnding(personScopeFromCheckedSubject(subject, "owner_session"))).find(
		(row) => row.grant_id === grantId,
	);
	return grant?.erasure ? "delete" : grant?.disposition;
}

test("the only admin is refused before any permission of theirs ends", async () => {
	const { A } = world.people;
	const reply = await leave(A.sessionCookie, { pdpp_disposition: "delete" });
	assert.equal(reply.status, 409);
	assert.equal(((await reply.json()) as { error: { code: string } }).error.code, "last_admin");
	assert.equal(await statusOf(A.app.grantId), "active");
	assert.equal(await savedAnswer(A.subject, A.app.grantId), null);
});

test("leaving without an answer for every permission changes nothing", async () => {
	const { B } = world.people;
	const second = await approveFor(B.subject, B.connectionId);
	for (const body of [{}, { dispositions: { [B.app.grantId]: "keep" } }, { pdpp_disposition: "later" }]) {
		const reply = await leave(B.sessionCookie, body);
		assert.equal(reply.status, 400, JSON.stringify(body));
		const { error } = (await reply.json()) as { error: { code: string; message: string } };
		assert.equal(error.code, "invalid_request");
		assert.ok(error.message.includes(second.grantId), "the reply names what is unanswered");
		assert.equal(await statusOf(B.app.grantId), "active");
		assert.equal(await statusOf(second.grantId), "active");
		assert.equal((await send("/owner/session", B.sessionCookie)).status, 204, "still signed in");
	}

	const reply = await leave(B.sessionCookie, { dispositions: { [B.app.grantId]: "delete", [second.grantId]: "keep" } });
	assert.equal(reply.status, 204, await reply.text());
	assert.equal(await statusOf(B.app.grantId), "revoked");
	assert.equal(await statusOf(second.grantId), "revoked");
	assert.equal(await savedAnswer(B.subject, B.app.grantId), "delete");
	assert.equal(await savedAnswer(B.subject, second.grantId), "keep");
	assert.equal((await send("/owner/session", B.sessionCookie)).status, 401);
});

test("a browser that leaves without answers is shown the question with nothing chosen, then leaves", async () => {
	const member = await newMember("cleo");
	const { grantId } = await approveFor(member.subject, await connectionFor(member.subject));
	const asked = await send("/owner/people/leave", member.cookie, { accept: "text/html", body: "{}" });
	const html = await asked.text();
	assert.equal(asked.status, 400, html);
	assert.match(html, /Use one answer for all/u);
	assert.match(html, /Trip planner: Gmail[^<]*, allowed /u);
	assert.match(html, /Let it keep the data/u);
	assert.match(html, /Ask it to delete the data/u);
	assert.doesNotMatch(html, /<input type="radio"[^>]*checked/u);
	assert.equal(await statusOf(grantId), "active");

	const csrf = /<input type="hidden" name="([^"]+)" value="([^"]+)"/u.exec(html);
	assert.ok(csrf, "the form carries the CSRF token");
	const cookies = [member.cookie, ...asked.headers.getSetCookie().map((value) => value.split(";")[0])].join("; ");
	const left = await send("/owner/people/leave", cookies, {
		accept: "text/html",
		body: new URLSearchParams({ [csrf[1] as string]: csrf[2] as string, pdpp_disposition: "keep" }).toString(),
		type: "application/x-www-form-urlencoded",
	});
	assert.equal(left.status, 303, await left.text());
	assert.equal(await statusOf(grantId), "revoked");
	assert.equal(await savedAnswer(member.subject, grantId), "keep");
});

for (const action of ["pause", "remove"] as const) {
	test(`after an admin's ${action} and restore, the person sees why the access ended and is offered keep or delete`, async () => {
		const member = await newMember(`dee-${action}`);
		const { clientId, grantId } = await approveFor(member.subject, await connectionFor(member.subject));
		const admin = world.people.A.sessionCookie;
		for (const step of [action, "restore"]) {
			const reply = await send(`/owner/people/${member.personId}/access`, admin, { body: JSON.stringify({ action: step }) });
			assert.equal(reply.status, 204, `${step}: ${await reply.text()}`);
		}
		assert.equal(await statusOf(grantId), "revoked");
		assert.equal(await savedAnswer(member.subject, grantId), null, "nothing was chosen for the person");

		const cookie = await signInAs(world.asUrl, `dee-${action}`, B_PASSWORD);
		const review = (await (await send(`/_ref/access-endings/review?action=disconnect_client&client_id=${clientId}`, cookie)).json()) as {
			grants: { disposition_required: boolean; grant_id: string }[];
		};
		assert.deepEqual(review.grants.map((grant) => [grant.grant_id, grant.disposition_required]), [[grantId, true]]);
		const list = (await (await send(`/_ref/app-access?include=endings&client_id=${clientId}`, cookie)).json()) as {
			data: { lifecycle_by_grant?: Record<string, { ended_by?: "server"; ended_reason?: "person_access_ended" }> }[];
		};
		const lifecycle = list.data.find((entry) => entry.lifecycle_by_grant?.[grantId])?.lifecycle_by_grant?.[grantId];
		assert.equal(
			approvalEndingReason(lifecycle?.ended_by ?? null, null, lifecycle?.ended_reason),
			"This server ended this access because the person it belonged to no longer has access to this server.",
		);
	});
}

/** A connection of the Gmail connector for a member, so an app can be approved over it. */
async function connectionFor(subject: string): Promise<string> {
	const connectionId = `cin_${subject}`;
	const now = new Date().toISOString();
	await createRequestConnectorInstanceStore().upsert({
		connectorId: world.people.B.connectorId,
		connectorInstanceId: connectionId,
		createdAt: now,
		displayName: `${subject} mailbox`,
		ownerSubjectId: subject,
		sourceBinding: { kind: "test_account", label: `${subject}@example.invalid` },
		sourceBindingKey: `${subject}@example.invalid`,
		sourceKind: "account",
		status: "active",
		updatedAt: now,
	});
	return connectionId;
}
