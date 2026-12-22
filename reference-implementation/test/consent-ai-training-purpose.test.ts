// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { canonicalConnectorKey } from "../server/connector-key.ts";
import { getDb } from "../server/db.ts";
import { startServer } from "../server/index.ts";
import { createRequestConnectorInstanceStore } from "../server/request-store-factories.ts";
import { makeDefaultAccountConnectorInstanceId } from "../server/stores/connector-instance-store.ts";
import { TEST_PRE_REGISTERED_PUBLIC_CLIENTS } from "./fixtures/demo-clients.ts";
import { closeTestServer } from "./helpers/close-test-server.ts";
import { TEST_INTROSPECTION_SERVER_OPTS } from "./helpers/introspection-test-credentials.ts";

const PURPOSE = "https://pdpp.dev/purpose/ai_training";
const SOURCE = "https://registry.pdpp.dev/connectors/github";
const SUBJECT = "owner_local";

test("AI training purpose remains visible but uses ordinary approval and owner ending", async () => {
	const server = await startServer({
		ownerAuthSubjectId: SUBJECT,
		asPort: 0,
		dbPath: ":memory:",
		preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
		quiet: true,
		rsPort: 0,
		...TEST_INTROSPECTION_SERVER_OPTS,
	});
	const as = `http://localhost:${server.asPort}`;
	const send = async (path: string, body: unknown, form = false) => {
		const response = await fetch(as + path, {
			method: "POST",
			headers: {
				Accept: "application/json",
				"Content-Type": form
					? "application/x-www-form-urlencoded"
					: "application/json",
			},
			body: form ? String(body) : JSON.stringify(body),
		});
		return {
			status: response.status,
			body: (await response.json()) as Record<string, unknown>,
		};
	};
	try {
		const registered = await fetch(`${as}/connectors`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: await readFile(
				new URL("../fixtures/seed-manifests/github.json", import.meta.url),
				"utf8",
			),
		});
		assert.equal(registered.status, 201);
		const connectorId = canonicalConnectorKey(SOURCE) ?? SOURCE;
		const connectorInstanceId = makeDefaultAccountConnectorInstanceId(
			SUBJECT,
			connectorId,
		);
		const now = new Date().toISOString();
		await createRequestConnectorInstanceStore().upsert({
			connectorId,
			connectorInstanceId,
			createdAt: now,
			displayName: "Test source",
			ownerSubjectId: SUBJECT,
			sourceBinding: { fixture: "ai-training-purpose" },
			sourceBindingKey: connectorInstanceId,
			sourceKind: "account",
			status: "active",
			updatedAt: now,
		});
		const device = await send(
			"/oauth/device_authorization",
			new URLSearchParams({ client_id: "longview" }),
			true,
		);
		await fetch(`${as}/device/approve`, {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				subject_id: SUBJECT,
				user_code: String(device.body.user_code),
			}),
		});
		const owner = await send(
			"/oauth/token",
			new URLSearchParams({
				client_id: "longview",
				device_code: String(device.body.device_code),
				grant_type: "urn:ietf:params:oauth:grant-type:device_code",
			}),
			true,
		);
		assert.equal(owner.status, 200);
		assert.ok(typeof owner.body.access_token === "string");

		for (const disposition of ["keep", "delete"] as const) {
			const staged = await send("/oauth/par", {
				client_id: "longview",
				authorization_details: [
					{
						type: "https://pdpp.dev/data-access",
						purpose_code: PURPOSE,
						purpose_description: "Suggest recipes.",
						access_mode: "continuous",
						source: { id: SOURCE, kind: "connector" },
						streams: [{ fields: ["id", "name"], name: "repositories" }],
					},
				],
			});
			assert.ok(
				staged.status === 200 || staged.status === 201,
				JSON.stringify(staged.body),
			);
			assert.ok(typeof staged.body.request_uri === "string");
			const requestUri = String(staged.body.request_uri);
			const page = await fetch(
				`${as}/consent?request_uri=${encodeURIComponent(requestUri)}`,
			);
			assert.equal(page.status, 200);
			const html = await page.text();
			assert.match(html, /Suggest recipes\./);
			assert.match(html, /does not give it permission to train AI models/i);
			assert.doesNotMatch(html, /name="ai_training_consented"/);
			const review = await send(
				"/consent/review",
				new URLSearchParams({
					request_uri: requestUri,
					subject_id: SUBJECT,
					confirm_reviewed_decision: "1",
				}),
				true,
			);
			assert.equal(review.status, 200, JSON.stringify(review.body));
			const approved = await send("/consent/approve", {
				request_uri: requestUri,
				approval_review_revision: review.body.approval_review_revision,
				confirm_reviewed_decision: "1",
			});
			assert.equal(approved.status, 200, JSON.stringify(approved.body));
			const grantId = String(approved.body.grant_id);
			const stored = getDb()
				.prepare(
					"SELECT approval_review_json FROM pending_consents WHERE grant_id = ?",
				)
				.get(grantId) as { approval_review_json: string };
			assert.ok(stored?.approval_review_json);
			assert.equal(
				JSON.parse(stored.approval_review_json).purpose_code,
				PURPOSE,
			);
			const ended = await fetch(
				`${as}/grants/${encodeURIComponent(grantId)}/revoke`,
				{
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: `Bearer ${owner.body.access_token}`,
					},
					body: JSON.stringify({ pdpp_disposition: disposition }),
				},
			);
			assert.equal(ended.status, 200, await ended.text());
			const row = getDb()
				.prepare(
					"SELECT ended_at, instruction_id FROM pdpp_lifecycle_grants WHERE grant_id = ?",
				)
				.get(grantId) as { ended_at: string; instruction_id: string | null };
			assert.ok(row?.ended_at);
			if (disposition === "delete") assert.ok(row.instruction_id);
			else assert.equal(row.instruction_id, null);
		}
	} finally {
		await closeTestServer(server);
	}
});
