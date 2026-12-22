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
	cimdDocumentIdOfClientId,
	getPendingConsent,
	initiateGrant,
	parsePendingConsentRequestUri,
	registerDynamicClient,
	resolveOAuthClient,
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
		body: JSON.stringify({ pdpp_disposition: "keep" }),
		headers: { Accept: "application/json", Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" },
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
	const text = await response.text();
	assert.equal(response.status, 409, text);
	const body = JSON.parse(text) as { error: { code: string; message: string } };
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

/**
 * A hosted client document as the install's public address knows it. The in-process grant calls resolve this
 * server's own client documents by that address, so it is set for the length of the test.
 */
async function createHostedApp(t: { after: (fn: () => void) => void }, creator: "A" | "B"): Promise<{
	clientId: string;
	documentId: string;
}> {
	const priorPublicUrl = process.env.AS_PUBLIC_URL;
	process.env.AS_PUBLIC_URL = "https://issuer.example";
	t.after(() => {
		if (priorPublicUrl === undefined) {
			delete process.env.AS_PUBLIC_URL;
		} else {
			process.env.AS_PUBLIC_URL = priorPublicUrl;
		}
	});
	const created = await fetch(`${world.asUrl}/_ref/cimd-client-documents`, {
		body: JSON.stringify({ client_name: `Hosted app of ${creator}`, redirect_uris: ["http://localhost:1455/cb"] }),
		headers: {
			"Content-Type": "application/json",
			Cookie: world.people[creator].sessionCookie,
			"X-Forwarded-Host": "issuer.example",
			"X-Forwarded-Proto": "https",
		},
		method: "POST",
	});
	assert.equal(created.status, 201);
	const { client_id: clientId, document_id: documentId } = (await created.json()) as {
		client_id: string;
		document_id: string;
	};
	assert.ok(clientId.startsWith("https://issuer.example/oauth/client-metadata/"), clientId);
	return { clientId, documentId };
}

test("deleting a hosted client document leaves another person's approval of that app standing", async (t) => {
	const { A, B } = world.people;
	const { clientId, documentId } = await createHostedApp(t, "A");
	const grantA = await approveAppFor("A", clientId);
	const grantB = await approveAppFor("B", clientId);

	// A client document's id is an https address, so the requests arrive as if through the install's public address.
	const remove = (headers: Record<string, string> = { "X-Forwarded-Host": "issuer.example", "X-Forwarded-Proto": "https" }) =>
		fetch(`${world.asUrl}/_ref/cimd-client-documents/${encodeURIComponent(documentId)}`, {
			headers: { Cookie: A.sessionCookie, ...headers },
			method: "DELETE",
		});
	const refused = await remove();
	const refusedText = await refused.text();
	assert.equal(refused.status, 409, refusedText);
	assert.equal((JSON.parse(refusedText) as { error: { code: string } }).error.code, "client_in_use");
	assert.equal(await statusOf(grantB), "active", "B's approval survives A's delete");
	assert.equal(await statusOf(grantA), "active", "a refused delete ends none of A's approvals either");

	assert.equal(await revokeAsOwner(grantB, B.ownerToken), 200);
	const removed = await remove();
	await removed.arrayBuffer();
	assert.equal(removed.status, 200);
	assert.equal(await statusOf(grantA), "revoked", "A's own approval ended with the document");
});

test("a hosted client document's delete is refused by what is stored, not by the address the request came through", async (t) => {
	const { A, B } = world.people;
	const { clientId, documentId } = await createHostedApp(t, "A");
	const grantA = await approveAppFor("A", clientId);
	const grantB = await approveAppFor("B", clientId);

	// The install is now reached under another name (no public address is configured, as on a desktop), so the id the
	// request's address implies is not the id B's approval was made under.
	delete process.env.AS_PUBLIC_URL;
	const viaAnotherName = await fetch(`${world.asUrl}/_ref/cimd-client-documents/${encodeURIComponent(documentId)}`, {
		headers: { Cookie: A.sessionCookie, "X-Forwarded-Host": "elsewhere.example", "X-Forwarded-Proto": "https" },
		method: "DELETE",
	});
	const text = await viaAnotherName.text();

	assert.equal(viaAnotherName.status, 409, text);
	assert.equal((JSON.parse(text) as { error: { code: string } }).error.code, "client_in_use");
	assert.equal(await statusOf(grantB), "active", "B's approval survives");
	assert.equal(await statusOf(grantA), "active", "a refused delete ends none of A's approvals either");
	assert.equal(
		(await sqlAll("SELECT 1 FROM cimd_client_documents WHERE document_id = ?", [documentId])).length,
		1,
		"the document stays, so B's app still resolves"
	);

	// With nobody else holding access, the same request through another name ends A's own approval too.
	assert.equal(await revokeAsOwner(grantB, B.ownerToken), 200);
	const removed = await fetch(`${world.asUrl}/_ref/cimd-client-documents/${encodeURIComponent(documentId)}`, {
		headers: { Cookie: A.sessionCookie, "X-Forwarded-Host": "elsewhere.example", "X-Forwarded-Proto": "https" },
		method: "DELETE",
	});
	await removed.arrayBuffer();
	assert.equal(removed.status, 200);
	assert.equal(await statusOf(grantA), "revoked", "A's own approval ended with the document");
});

/** Ways a hosted document's client id can be written, beyond the canonical one the console shows. */
const issuer = "https://issuer.example";
function variantsOf(documentId: string): Record<string, string> {
	const path = `${issuer}/oauth/client-metadata`;
	return {
		"a query string": `${path}/${documentId}?v=1`,
		"a bare question mark": `${path}/${documentId}?`,
		"a second slash before the id": `${path}//${documentId}`,
		"the default port": `https://issuer.example:443/oauth/client-metadata/${documentId}`,
		"an upper-case host": `https://ISSUER.example/oauth/client-metadata/${documentId}`,
		"a backslash for the slash": `${issuer}\\oauth\\client-metadata\\${documentId}`,
		"a tab inside the id": `${path}/${documentId.slice(0, 6)}\t${documentId.slice(6)}`,
		"a newline inside the path": `${issuer}/oauth/client-\nmetadata/${documentId}`,
		"an encoded slash": `${issuer}/oauth%2Fclient-metadata/${documentId}`,
		"an encoded letter in the id": `${path}/%63${documentId.slice(1)}`,
		"a dot segment": `${issuer}/oauth/./client-metadata/${documentId}`,
		"an encoded dot segment": `${issuer}/oauth/%2e/client-metadata/${documentId}`,
		"a dot-dot segment": `${issuer}/oauth/x/../client-metadata/${documentId}`,
		"a third slash before the id": `${path}///${documentId}`,
		"a trailing slash": `${path}/${documentId}/`,
		"an upper-case id": `${path}/${documentId.toUpperCase()}`,
		"a fragment": `${path}/${documentId}#x`,
		"a leading space": ` ${path}/${documentId}`,
		"a trailing space": `${path}/${documentId} `,
		"a backslash before the id": `${path}/\\${documentId}`,
		"several query parameters": `${path}/${documentId}?a=b&c`,
		"an upper-case scheme": `HTTPS://issuer.example/oauth/client-metadata/${documentId}`,
	};
}

test("the delete reads a client id as the server's own lookup does: every id the lookup resolves to the document is one the delete counts", async (t) => {
	const { documentId } = await createHostedApp(t, "A");
	const canonical = `${issuer}/oauth/client-metadata/${documentId}`;
	assert.equal(cimdDocumentIdOfClientId(canonical), documentId);
	const variants = variantsOf(documentId);
	const resolved: string[] = [];
	for (const [how, clientId] of Object.entries(variants)) {
		const lookup = await resolveOAuthClient(clientId, { issuerBase: issuer }).then(
			(client) => client,
			() => null
		);
		const named = cimdDocumentIdOfClientId(clientId) === documentId;
		if (lookup) {
			resolved.push(how);
			assert.equal(named, true, `${how}: the lookup finds the document, so the delete must too (${clientId})`);
		}
	}
	// Control: the ones this test is about do resolve, so the loop above is not vacuous.
	for (const how of ["a query string", "a bare question mark", "a second slash before the id", "the default port", "a leading space", "a backslash before the id", "an upper-case scheme"]) {
		assert.ok(resolved.includes(how), `${how} resolves to the document`);
	}
	// Other documents, other paths and things that are not URLs name nothing.
	assert.equal(cimdDocumentIdOfClientId("cimd_abc"), null);
	assert.equal(cimdDocumentIdOfClientId(`${issuer}/oauth/other/${documentId}`), null);
	assert.equal(cimdDocumentIdOfClientId(`${issuer}/oauth/client-metadata/${documentId}x`), `${documentId}x`);
});

for (const [how, suffix] of [
	["a query string", (id: string) => `/oauth/client-metadata/${id}?v=1`],
	["a bare question mark", (id: string) => `/oauth/client-metadata/${id}?`],
	["a second slash before the id", (id: string) => `/oauth/client-metadata//${id}`],
	["an upper-case scheme", (id: string) => `/oauth/client-metadata/${id}`],
	["a leading space", (id: string) => `/oauth/client-metadata/${id}`],
] as const) {
	test(`a hosted client document's delete is refused while another person approved the app under an id with ${how}`, async (t) => {
		const { A, B } = world.people;
		const { clientId, documentId } = await createHostedApp(t, "A");
		const grantA = await approveAppFor("A", clientId);
		const variant =
			how === "an upper-case scheme"
				? `HTTPS://issuer.example${suffix(documentId)}`
				: how === "a leading space"
					? ` ${issuer}${suffix(documentId)}`
					: `${issuer}${suffix(documentId)}`;
		const grantB = await approveAppFor("B", variant);
		assert.equal(await statusOf(grantB), "active", "control: B's approval under the variant is live");

		const remove = () =>
			fetch(`${world.asUrl}/_ref/cimd-client-documents/${encodeURIComponent(documentId)}`, {
				headers: { Cookie: A.sessionCookie, "X-Forwarded-Host": "issuer.example", "X-Forwarded-Proto": "https" },
				method: "DELETE",
			});
		const refused = await remove();
		const text = await refused.text();
		assert.equal(refused.status, 409, text);
		assert.equal(await statusOf(grantB), "active", "B's approval survives");
		assert.equal(await statusOf(grantA), "active", "a refused delete ends none of A's approvals either");
		assert.equal(
			(await sqlAll("SELECT 1 FROM cimd_client_documents WHERE document_id = ?", [documentId])).length,
			1,
			"the document stays, so B's app still resolves"
		);

		assert.equal(await revokeAsOwner(grantB, B.ownerToken), 200);
		const removed = await remove();
		await removed.arrayBuffer();
		assert.equal(removed.status, 200);
		assert.equal(await statusOf(grantA), "revoked", "A's own approval ended with the document");
	});
}
