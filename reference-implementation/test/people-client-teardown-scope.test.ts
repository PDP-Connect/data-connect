// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Through the real server: a person who deletes an app registration they own never ends another person's access
 * through it. Person A registers an app and person B, a different person, approves it. While B's approval stands,
 * A's delete is refused (409) and nothing of A's or B's changes. When nobody else holds access, A's delete ends A's
 * own access and removes the registration. The client-wide security revocation, which pulls an app from every
 * person, is a separate path and is not exercised here.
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
	const request = {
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
	};
	const init = await initiateGrant(request, { issuerBase: URL.canParse(clientId) ? new URL(clientId).origin : world.asUrl });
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

async function revokeAsOwner(grantId: string, bearer: string): Promise<number> {
	const response = await fetch(`${world.asUrl}/grants/${encodeURIComponent(grantId)}/revoke`, {
		headers: { Accept: "application/json", Authorization: `Bearer ${bearer}` },
		method: "POST",
	});
	await response.arrayBuffer();
	return response.status;
}

async function registrationExists(clientId: string): Promise<boolean> {
	return (await sqlAll("SELECT 1 FROM oauth_clients WHERE client_id = ?", [clientId])).length > 0;
}

test("deleting an app registration leaves another person's approval of that app standing", async () => {
	const { A, B } = world.people;
	const clientId = await registerAppFor("A");
	const grantA = await approveAppFor("A", clientId);
	const grantB = await approveAppFor("B", clientId);
	assert.equal(await statusOf(grantA), "active", "control: A's own approval is live");
	assert.equal(await statusOf(grantB), "active", "control: B's approval is live");

	const response = await fetch(`${world.asUrl}/oauth/register/${encodeURIComponent(clientId)}`, {
		headers: { Cookie: A.sessionCookie },
		method: "DELETE",
	});
	const body = (await response.json()) as { error: { code: string; message: string } };

	assert.equal(response.status, 409, JSON.stringify(body));
	assert.equal(body.error.code, "client_in_use");
	assert.equal(JSON.stringify(body).includes(B.subject), false, "the refusal names no one");
	assert.equal(await statusOf(grantB), "active", "B's approval survives A's delete");
	assert.equal(await statusOf(grantA), "active", "a refused delete ends none of A's approvals either");
	assert.equal(await registrationExists(clientId), true, "the registration stays");
});

test("once nobody else holds access, the person who owns the registration deletes it and ends their own approval", async () => {
	const { A, B } = world.people;
	const clientId = await registerAppFor("A");
	const grantA = await approveAppFor("A", clientId);
	const grantB = await approveAppFor("B", clientId);
	assert.equal(await deleteRegistration(clientId, A.sessionCookie), 409, "control: refused while B's approval stands");

	assert.equal(await revokeAsOwner(grantB, B.ownerToken), 200, "B ends their own approval");
	assert.equal(await deleteRegistration(clientId, A.sessionCookie), 204);

	assert.equal(await statusOf(grantA), "revoked", "A's own approval ended with the registration");
	assert.equal(await registrationExists(clientId), false);
});

test("a registration only its owner has approved is deleted as before", async () => {
	const { A } = world.people;
	const clientId = await registerAppFor("A");
	const grantA = await approveAppFor("A", clientId);
	assert.equal(await deleteRegistration(clientId, A.sessionCookie), 204);
	assert.equal(await statusOf(grantA), "revoked");
	assert.equal(await registrationExists(clientId), false);
});

test("deleting a hosted client document leaves another person's approval of that app standing", async (t) => {
	const { A, B } = world.people;
	// The in-process grant calls resolve this server's own client documents by the install's public address.
	const priorPublicUrl = process.env.AS_PUBLIC_URL;
	process.env.AS_PUBLIC_URL = "https://issuer.example";
	t.after(() => {
		if (priorPublicUrl === undefined) {
			delete process.env.AS_PUBLIC_URL;
		} else {
			process.env.AS_PUBLIC_URL = priorPublicUrl;
		}
	});
	// A client document's id is an https address, so the requests arrive as if through the install's public address.
	const viaPublicAddress = { "X-Forwarded-Host": "issuer.example", "X-Forwarded-Proto": "https" };
	const created = await fetch(`${world.asUrl}/_ref/cimd-client-documents`, {
		body: JSON.stringify({ client_name: "Hosted app of A", redirect_uris: ["http://localhost:1455/cb"] }),
		headers: { "Content-Type": "application/json", Cookie: A.sessionCookie, ...viaPublicAddress },
		method: "POST",
	});
	assert.equal(created.status, 201);
	const { client_id: clientId, document_id: documentId } = (await created.json()) as {
		client_id: string;
		document_id: string;
	};
	assert.ok(clientId.startsWith("https://issuer.example/oauth/client-metadata/"), clientId);
	const grantA = await approveAppFor("A", clientId);
	const grantB = await approveAppFor("B", clientId);

	const remove = () =>
		fetch(`${world.asUrl}/_ref/cimd-client-documents/${encodeURIComponent(documentId)}`, {
			headers: { Cookie: A.sessionCookie, ...viaPublicAddress },
			method: "DELETE",
		});
	const refused = await remove();
	const refusedBody = (await refused.json()) as { error: { code: string } };
	assert.equal(refused.status, 409, JSON.stringify(refusedBody));
	assert.equal(refusedBody.error.code, "client_in_use");
	assert.equal(await statusOf(grantB), "active", "B's approval survives A's delete");
	assert.equal(await statusOf(grantA), "active", "a refused delete ends none of A's approvals either");

	assert.equal(await revokeAsOwner(grantB, B.ownerToken), 200);
	const removed = await remove();
	await removed.arrayBuffer();
	assert.equal(removed.status, 200);
	assert.equal(await statusOf(grantA), "revoked", "A's own approval ended with the document");
});
