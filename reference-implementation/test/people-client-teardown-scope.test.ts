// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Through the real server: a person who deletes an app registration they own ends their own access through it and
 * nobody else's. Person A registers an app and person B, a different person, approves it; when A deletes the
 * registration, B's approval must still stand (or the delete must be refused). The client-wide security
 * revocation, which pulls an app from every person, is a separate path and is not exercised here.
 *
 * The backend follows PDPP_TEST_POSTGRES_URL (SQLite when unset); run the file both ways.
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import {
	approveGrant,
	getPendingConsent,
	initiateGrant,
	parsePendingConsentRequestUri,
	registerDynamicClient,
} from "../server/auth.ts";
import { sqlAll } from "../server/stores/people-store.ts";
import { gmailManifest, type PeopleWorld, startPeopleWorld } from "./helpers/people/world.ts";

let world: PeopleWorld;
before(async () => {
	world = await startPeopleWorld();
});
after(async () => {
	await world?.close();
});

/** A registers an app of their own (stamped with A's subject, as the owner-session route does). */
async function registerAppFor(person: "A" | "B"): Promise<string> {
	const registered = await registerDynamicClient(
		{ client_name: `App of ${person}`, token_endpoint_auth_method: "none" },
		{ issuer_subject_id: world.people[person].subject },
	);
	return registered.client_id as string;
}

/** `person` approves an app's request over their own connection; returns the grant id. */
async function approveAppFor(person: "A" | "B", clientId: string): Promise<string> {
	const { connectionId, subject } = world.people[person];
	const init = await initiateGrant({
		authorization_details: [
			{
				access_mode: "continuous",
				purpose_code: "https://pdpp.dev/purpose/personalization",
				purpose_description: `app approved by ${person}`,
				source: { id: gmailManifest().source.id, kind: "connector" },
				streams: [{ fields: ["id", "received_at", "subject"], instance_ids: [connectionId], name: "messages" }],
				type: "https://pdpp.dev/data-access",
			},
		],
		client_id: clientId,
	});
	const code = parsePendingConsentRequestUri(init.request_uri);
	assert.ok(code, "a pending request for the app");
	const review = await getPendingConsent(code, { finalizeReview: true, subjectId: subject });
	const approved = await approveGrant(code, subject, { approval_review_revision: review?.reviewRevision });
	const grantId = (approved.grant as { grant_id?: string }).grant_id;
	assert.ok(grantId, "the approval names its grant");
	return grantId;
}

async function statusOf(grantId: string): Promise<string | undefined> {
	return (await sqlAll<{ status: string }>("SELECT status FROM grants WHERE grant_id = ?", [grantId]))[0]?.status;
}

async function deleteRegistration(clientId: string, cookie: string): Promise<number> {
	const response = await fetch(`${world.asUrl}/oauth/register/${encodeURIComponent(clientId)}`, {
		headers: { Cookie: cookie },
		method: "DELETE",
	});
	await response.arrayBuffer();
	return response.status;
}

test("deleting an app registration leaves another person's approval of that app standing", async () => {
	const { A, B } = world.people;
	const clientId = await registerAppFor("A");
	const grantA = await approveAppFor("A", clientId);
	const grantB = await approveAppFor("B", clientId);
	assert.equal(await statusOf(grantA), "active", "control: A's own approval is live");
	assert.equal(await statusOf(grantB), "active", "control: B's approval is live");

	await deleteRegistration(clientId, A.sessionCookie);

	assert.equal(await statusOf(grantB), "active", "B's approval survives A's delete");
	assert.equal(B.subject === A.subject, false, "control: two different people");
});
