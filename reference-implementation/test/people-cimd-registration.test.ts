// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";

import { startPeopleWorld } from "./helpers/people/world.ts";

interface Document {
	client_name: string;
	document_id: string;
	redirect_uris: string[];
}

test("client documents with the same app name are created for each signed-in person", async (t) => {
	const world = await startPeopleWorld();
	t.after(() => world.close());
	const { A, B } = world.people;
	const appName = "Registration fixture app";

	async function register(
		cookie: string,
		redirectUri: string,
	): Promise<string> {
		const created = await fetch(`${world.asUrl}/_ref/cimd-client-documents`, {
			body: JSON.stringify({
				client_name: appName,
				redirect_uris: [redirectUri],
			}),
			headers: { "Content-Type": "application/json", Cookie: cookie },
			method: "POST",
		});
		assert.equal(created.status, 201);
		const body = (await created.json()) as Document;
		assert.equal(body.client_name, appName);
		assert.deepEqual(body.redirect_uris, [redirectUri]);
		assert.ok(body.document_id);
		return body.document_id;
	}

	async function assertRegistration(
		cookie: string,
		id: string,
		redirectUri: string,
	): Promise<void> {
		const listed = await fetch(`${world.asUrl}/_ref/cimd-client-documents`, {
			headers: { Cookie: cookie },
		});
		assert.equal(listed.status, 200);
		const body = (await listed.json()) as { data: Document[] };
		const matching = body.data.filter((row) => row.client_name === appName);
		assert.deepEqual(
			matching.map((row) => [row.document_id, row.redirect_uris]),
			[[id, [redirectUri]]],
		);
	}

	const aRedirect = "http://localhost:1455/a-callback";
	const bRedirect = "http://localhost:1455/b-callback";
	const [aId, bId] = await Promise.all([
		register(A.sessionCookie, aRedirect),
		register(B.sessionCookie, bRedirect),
	]);
	assert.notEqual(aId, bId);
	await Promise.all([
		assertRegistration(A.sessionCookie, aId, aRedirect),
		assertRegistration(B.sessionCookie, bId, bRedirect),
	]);
});
