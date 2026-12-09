// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Two people, one install: an owner token revokes only its own person's grants.
 * Person B's owner token that names person A's grant gets "not found", and A's
 * grant, tokens and event subscriptions stay as they were. A's own owner token
 * still revokes it. Runs on both backends.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import express from "express";
import { revokeGrant } from "../server/auth.ts";
import { getDb } from "../server/db.ts";
import { isPostgresStorageBackend, postgresQuery } from "../server/postgres-storage.ts";
import { buildApplyGrantRevokeSideEffects, mountAsGrantRevoke } from "../server/routes/as-grant-revoke.ts";
import { getDefaultClientEventSubscriptionStore } from "../server/stores/client-event-subscription-store.ts";
import { eachBackend } from "./helpers/people/both-backends.ts";

type Row = Record<string, unknown>;

async function rows(sql: string, params: unknown[] = []): Promise<Row[]> {
	if (isPostgresStorageBackend()) {
		let index = 0;
		return (await postgresQuery<Row>(sql.replace(/\?/gu, () => `$${++index}`), params)).rows;
	}
	return getDb()
		.prepare(sql)
		.all<Row>(...params);
}

async function write(sql: string, params: unknown[] = []): Promise<void> {
	if (isPostgresStorageBackend()) {
		let index = 0;
		await postgresQuery(sql.replace(/\?/gu, () => `$${++index}`), params);
		return;
	}
	getDb()
		.prepare(sql)
		.run(...params);
}

async function seedGrant(grantId: string, subject: string): Promise<void> {
	const grant = JSON.parse(
		readFileSync(new URL("./seam-spike/fixtures/pr89/legacy-grant-v01.bytes", import.meta.url), "utf8"),
	);
	grant.grant_id = grantId;
	await write(
		"INSERT INTO grants(grant_id, subject_id, client_id, grant_json, access_mode, issued_at) VALUES (?, ?, 'client', ?, 'continuous', '2026-01-01')",
		[grantId, subject, JSON.stringify(grant)],
	);
	await write(
		"INSERT INTO tokens(token_id, grant_id, subject_id, client_id, token_kind) VALUES (?, ?, ?, 'client', 'client')",
		[grantId, grantId, subject],
	);
	await getDefaultClientEventSubscriptionStore().insertSubscription({
		authority_kind: "client_grant",
		callback_url: "https://example.invalid/hook",
		client_id: "client",
		created_at: "2026-01-01",
		disabled_at: null,
		disabled_reason: null,
		grant_id: grantId,
		scope_json: "{}",
		secret_hash: "hash",
		secret_text: "secret",
		status: "active",
		subject_id: subject,
		subscription_id: `sub_${grantId}`,
		updated_at: "2026-01-01",
		verification_challenge: null,
	});
}

async function grantState(grantId: string): Promise<{ grant: unknown; token: boolean; subscription: unknown }> {
	return {
		grant: (await rows("SELECT status FROM grants WHERE grant_id = ?", [grantId]))[0]?.status,
		token: Boolean((await rows("SELECT revoked FROM tokens WHERE token_id = ?", [grantId]))[0]?.revoked),
		subscription: (await getDefaultClientEventSubscriptionStore().getSubscriptionById(`sub_${grantId}`))?.status,
	};
}

async function withRevokeServer(
	run: (post: (grantId: string, bearer: string) => Promise<Response>) => Promise<void>,
): Promise<void> {
	const store = getDefaultClientEventSubscriptionStore();
	const app = express();
	const routeApp = {
		post: (path: string, _contract: unknown, ...handlers: unknown[]) => {
			(app.post as (...args: unknown[]) => unknown)(path, ...handlers);
			return routeApp;
		},
	};
	const send = (res: unknown, status: number, body: unknown) =>
		(res as { status: (status: number) => { json: (body: unknown) => void } }).status(status).json(body);
	mountAsGrantRevoke(routeApp as Parameters<typeof mountAsGrantRevoke>[0], {
		applyGrantRevokeSideEffects: buildApplyGrantRevokeSideEffects({
			getDeliveryWorker: () => ({ tick: async () => {} }),
			getStore: () => store,
		}),
		ensureRequestId: () => "test-request",
		handleError: (res, err) => send(res, 500, { error: String(err) }),
		// What introspection returns for each person's owner token.
		introspect: async (token) =>
			({ active: true, pdpp_token_kind: "owner", subject_id: token.replace(/^owner-of-/u, "") }) as never,
		pdppError: (res, status, code, message) => send(res, status, { code, message }),
		revokeGrant,
		setReferenceTraceId: () => {},
	});
	const server = createServer(app as unknown as RequestListener).listen(0, "127.0.0.1");
	try {
		await new Promise<void>((resolve) => server.once("listening", resolve));
		const address = server.address();
		assert.ok(address && typeof address !== "string");
		await run((grantId, bearer) =>
			fetch(`http://127.0.0.1:${address.port}/grants/${grantId}/revoke`, {
				headers: { authorization: `Bearer ${bearer}` },
				method: "POST",
			}),
		);
	} finally {
		await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
	}
}

eachBackend("grant revoke: an owner token revokes only its own person's grants", async () => {
	await seedGrant("grant_a", "person_a");
	await seedGrant("grant_b", "person_b");
	await withRevokeServer(async (post) => {
		const untouched = { grant: "active", subscription: "active", token: false };

		const crossPerson = await post("grant_a", "owner-of-person_b");
		assert.equal(crossPerson.status, 404, "B's owner token learns nothing about A's grant");
		assert.deepEqual(await grantState("grant_a"), untouched, "A's grant, token and subscription are unchanged");
		assert.deepEqual(await grantState("grant_b"), untouched, "B's own grant is unchanged too");

		const own = await post("grant_a", "owner-of-person_a");
		assert.equal(own.status, 200, await own.text());
		assert.deepEqual(await grantState("grant_a"), { grant: "revoked", subscription: "disabled_revoked", token: true });
		assert.deepEqual(await grantState("grant_b"), untouched, "revoking A's grant left B's alone");
	});
});
