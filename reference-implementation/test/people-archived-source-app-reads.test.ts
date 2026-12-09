// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What an app reads from an archived data source, by the server's own read. An archived entry is the before-invite
 * check giving a removed data source back under its old id. So an app approved for that data source before it was
 * removed names its id, and reads its records again; an app approved afterwards, for every data source of that
 * service, was granted the live ones only and reads none of them. The console says the same: the first app's page
 * lists the archived entry, the second's does not (apps/app-access.ts), and "reads all your data sources" counts
 * live data sources only.
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { approveGrant, getPendingConsent, initiateGrant, parsePendingConsentRequestUri } from "../server/auth.ts";
import { createRequestConnectorInstanceStore } from "../server/request-store-factories.ts";
import { change, worldReads } from "./helpers/people/unowned-reads.ts";
import { gmailManifest, OWNER_PASSWORD, type SoloOwnerWorld, signInAs, startPeopleWorld } from "./helpers/people/world.ts";

const BEFORE = { mark: "zqarchivedbefore", secret: "zqsecretarchived" };
const LIVE = { mark: "zqlivesecond", secret: "zqsecretlive" };

let solo: SoloOwnerWorld;
let reader: ReturnType<typeof worldReads>;

before(async () => {
	solo = await startPeopleWorld({ appManagedPassword: true, soloOwner: true });
	reader = worldReads(solo);
});

after(async () => {
	await solo.close();
});

async function messages(token: string): Promise<string> {
	const response = await fetch(`${solo.rsUrl}/v1/streams/messages/records?limit=200`, { headers: { Authorization: `Bearer ${token}` } });
	return `${response.status} ${await response.text()}`;
}

/** An app approved now for every gmail data source the person has: no instance ids, so the server picks them. */
async function approveForEveryGmailSource(): Promise<{ grant: Record<string, unknown>; token: string }> {
	const A = solo.people.A;
	const init = await initiateGrant({
		authorization_details: [
			{
				access_mode: "continuous",
				purpose_code: "https://pdpp.dev/purpose/personalization",
				purpose_description: "approved after the data source was archived",
				source: { id: gmailManifest().source.id, kind: "connector" },
				streams: [{ fields: ["id", "received_at", "subject"], name: "messages" }],
				type: "https://pdpp.dev/data-access",
			},
		],
		client_id: A.app.clientId,
	});
	const code = parsePendingConsentRequestUri(init.request_uri);
	assert.ok(code);
	const review = await getPendingConsent(code, { finalizeReview: true, subjectId: A.subject });
	const approved = await approveGrant(code, A.subject, { approval_review_revision: review?.reviewRevision });
	return approved as unknown as { grant: Record<string, unknown>; token: string };
}

test("an app approved before a data source was removed reads its archived records; an app approved after reads none", async () => {
	const A = solo.people.A;
	await reader.ingestMarker("A", BEFORE.mark, BEFORE.secret);
	assert.match(await messages(A.app.accessToken), new RegExp(BEFORE.secret), "control: the app reads the data source's record");

	// A second, live gmail data source, so an app approved afterwards has something to be granted.
	const now = new Date().toISOString();
	await createRequestConnectorInstanceStore().upsert({
		connectorId: A.connectorId,
		connectorInstanceId: "cin_second_gmail",
		createdAt: now,
		displayName: "Gmail - second",
		ownerSubjectId: A.subject,
		sourceBinding: { fixture: "cin_second_gmail" },
		sourceBindingKey: "cin_second_gmail",
		sourceKind: "account",
		status: "active",
		updatedAt: now,
	});
	const query = new URLSearchParams({ connector_id: A.connectorId, connector_instance_id: "cin_second_gmail" });
	const ingest = await fetch(`${solo.rsUrl}/v1/ingest/messages?${query}`, {
		body: `${JSON.stringify({
			data: { id: `msg_${LIVE.mark}`, received_at: "2026-04-02T00:00:00Z", subject: `${LIVE.mark} ${LIVE.secret}`, thread_id: "t_live" },
			emitted_at: "2026-04-02T00:00:00Z",
			key: `msg_${LIVE.mark}`,
		})}\n`,
		headers: { Authorization: `Bearer ${A.ownerToken}`, "Content-Type": "application/x-ndjson" },
		method: "POST",
	});
	assert.equal(ingest.status, 200, await ingest.text());

	// The data source is removed, then the before-invite check gives it back as an archived entry under its old id.
	await change(`DELETE FROM connector_instances WHERE connector_instance_id = '${A.connectionId}'`);
	const cookie = await signInAs(solo.asUrl, "", OWNER_PASSWORD);
	const checked = await fetch(`${solo.asUrl}/owner/people/first-invite`, {
		body: JSON.stringify({ signInName: "ada" }),
		headers: { Accept: "application/json", "Content-Type": "application/json", Cookie: cookie },
		method: "POST",
	});
	assert.equal(checked.status, 200, await checked.clone().text());
	assert.ok(((await checked.json()) as { claimed: number }).claimed >= 1, "the check gave the removed data source back");
	const sources = await fetch(`${solo.asUrl}/_ref/connectors?limit=100`, { headers: { Accept: "application/json", Cookie: cookie } });
	const listed = ((await sources.json()) as { data: { connection_id: string; source_visibility?: string }[] }).data;
	assert.equal(listed.find((row) => row.connection_id === A.connectionId)?.source_visibility, "archived");

	// Approved before: its grant names the old id, so the server returns the archived records to it.
	assert.match(await messages(A.app.accessToken), new RegExp(BEFORE.secret), "the earlier app reads the archived records");

	// Approved after, for every gmail data source: the live one only.
	const later = await approveForEveryGmailSource();
	const granted = ((later.grant.streams ?? []) as { instance_ids?: string[] }[]).flatMap((stream) => stream.instance_ids ?? []);
	assert.deepEqual(granted, ["cin_second_gmail"], "the later grant names the live data source only");
	const read = await messages(later.token);
	assert.match(read, new RegExp(LIVE.secret), "the later app reads the live data source");
	assert.doesNotMatch(read, new RegExp(BEFORE.secret), "the later app reads nothing of the archived one");
});
