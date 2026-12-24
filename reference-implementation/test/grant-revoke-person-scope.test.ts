// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * `POST /grants/:grantId/revoke` takes an owner bearer, and every signed-in person holds one. The bearer
 * may end the grants of its own person only; an admin's bearer gets no exception. Anyone else is refused with the
 * same answer whether the grant belongs to someone else or does not exist, so a person cannot probe for ids.
 *
 * The route is mounted over the real stores on SQLite and, when a dedicated PostgreSQL listener is
 * configured, on PostgreSQL. Three people: an admin and two members, each with one active grant.
 */

import assert from "node:assert/strict";
import { createServer, type RequestListener } from "node:http";

import express from "express";

import { getGrantSubjectId, revokeGrant } from "../server/auth.ts";
import { getDb } from "../server/db.ts";
import { isPostgresStorageBackend, postgresQuery } from "../server/postgres-storage.ts";
import { buildApplyGrantRevokeSideEffects, mountAsGrantRevoke } from "../server/routes/as-grant-revoke.ts";
import { getDefaultClientEventSubscriptionStore } from "../server/stores/client-event-subscription-store.ts";
import { createPeopleStore, forPostgres, sqlAll } from "../server/stores/people-store.ts";
import { eachBackend } from "./helpers/people/both-backends.ts";

const ADMIN = "owner_admin";
const ADA = "owner_ada";
const BEA = "owner_bea";

type Reply = { json: (body: unknown) => void; status: (status: number) => Reply };

async function write(sql: string, params: unknown[] = []): Promise<void> {
	if (isPostgresStorageBackend()) await postgresQuery(forPostgres(sql), params);
	else getDb().prepare(sql).run(...params);
}

async function seed(): Promise<void> {
	const people = createPeopleStore();
	await people.createPerson({ isAdmin: true, name: "Admin", signInName: null, subjectId: ADMIN, verifier: null });
	await people.createPerson({ isAdmin: false, name: "Ada", signInName: null, subjectId: ADA, verifier: null });
	await people.createPerson({ isAdmin: false, name: "Bea", signInName: null, subjectId: BEA, verifier: null });
	for (const subject of [ADMIN, ADA, BEA]) {
		await write(
			"INSERT INTO grants(grant_id, subject_id, client_id, grant_json, access_mode, issued_at) VALUES (?, ?, 'app', '{}', 'continuous', '2026-01-01')",
			[`grant_of_${subject}`, subject],
		);
		await write(
			"INSERT INTO tokens(token_id, grant_id, subject_id, client_id, token_kind) VALUES (?, ?, ?, 'app', 'client')",
			[`app_token_of_${subject}`, `grant_of_${subject}`, subject],
		);
	}
}

/** Bearer strings name who is signed in; the route sees what `introspect` returns for them. */
function introspectFor(bearer: string): Record<string, unknown> {
	const owner = /^owner:(.*)$/u.exec(bearer);
	if (owner) return { active: true, pdpp_token_kind: "owner", ...(owner[1] ? { subject_id: owner[1] } : {}) };
	const client = /^client:(.*)$/u.exec(bearer);
	if (client) return { active: true, grant_id: client[1], pdpp_token_kind: "client" };
	return { active: false };
}

async function withRoute(body: (post: (grantId: string, bearer: string) => Promise<{ body: unknown; status: number }>) => Promise<void>) {
	const store = getDefaultClientEventSubscriptionStore();
	const app = express();
	app.use(express.json());
	const routeApp = {
		post: (path: string, _contract: unknown, ...handlers: unknown[]) => {
			(app.post as (...args: unknown[]) => unknown)(path, ...handlers);
			return routeApp;
		},
	};
	mountAsGrantRevoke(routeApp as Parameters<typeof mountAsGrantRevoke>[0], {
		applyGrantRevokeSideEffects: buildApplyGrantRevokeSideEffects({
			getDeliveryWorker: () => ({ tick: async () => {} }),
			getStore: () => store,
		}),
		ensureRequestId: () => "test-request",
		getGrantSubjectId,
		handleError: (res, err) => {
			(res as Reply).status(500).json({ error: String(err) });
		},
		introspect: async (token) => introspectFor(token),
		pdppError: (res, status, code, message) => (res as Reply).status(status).json({ code, message }),
		revokeGrant,
		setReferenceTraceId: () => {},
	});
	const server = createServer(app as unknown as RequestListener).listen(0, "127.0.0.1");
	try {
		await new Promise<void>((resolve) => server.once("listening", resolve));
		const address = server.address();
		assert.ok(address && typeof address !== "string");
		await body(async (grantId, bearer) => {
			const response = await fetch(`http://127.0.0.1:${address.port}/grants/${grantId}/revoke`, {
				body: JSON.stringify({ pdpp_disposition: "keep" }),
				headers: { authorization: `Bearer ${bearer}`, "Content-Type": "application/json" },
				method: "POST",
			});
			const text = await response.text();
			return { body: text ? JSON.parse(text) : null, status: response.status };
		});
	} finally {
		await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
	}
}

async function statusOf(grantId: string): Promise<string | undefined> {
	return (await sqlAll<{ status: string }>("SELECT status FROM grants WHERE grant_id = ?", [grantId]))[0]?.status;
}

async function appTokenRevoked(subject: string): Promise<boolean> {
	const row = (await sqlAll<{ revoked: unknown }>("SELECT revoked FROM tokens WHERE token_id = ?", [`app_token_of_${subject}`]))[0];
	return row?.revoked === true || Number(row?.revoked) === 1;
}

eachBackend("a member's owner bearer cannot end another person's grant, and the refusal does not say whether it exists", async () => {
	await seed();
	await withRoute(async (post) => {
		const other = await post(`grant_of_${BEA}`, `owner:${ADA}`);
		const absent = await post("grant_that_does_not_exist", `owner:${ADA}`);
		assert.equal(other.status, 403);
		assert.deepEqual(other.body, absent.body, "another person's grant and a missing one answer the same");
		assert.equal(absent.status, 403);
		assert.equal(await statusOf(`grant_of_${BEA}`), "active");
		assert.equal(await appTokenRevoked(BEA), false, "the app's token still works");
		const adminGrant = await post(`grant_of_${ADMIN}`, `owner:${BEA}`);
		assert.equal(adminGrant.status, 403, "a member cannot end the admin's grant either");
		assert.equal(await statusOf(`grant_of_${ADMIN}`), "active");
		// An owner bearer with no person on it is not an admin of anyone.
		assert.equal((await post(`grant_of_${BEA}`, "owner:")).status, 403);
		assert.equal(await statusOf(`grant_of_${BEA}`), "active");
	});
});

eachBackend("a person's owner bearer ends that person's own grant", async () => {
	await seed();
	await withRoute(async (post) => {
		const own = await post(`grant_of_${BEA}`, `owner:${BEA}`);
		assert.equal(own.status, 200);
		assert.deepEqual(own.body, { ...(own.body as object), revoked: true });
		assert.equal(await statusOf(`grant_of_${BEA}`), "revoked");
		assert.equal(await appTokenRevoked(BEA), true);
		assert.equal(await statusOf(`grant_of_${ADA}`), "active", "no other grant changed");
	});
});

eachBackend("an admin's owner bearer cannot end another person's grant either, and ends its own", async () => {
	await seed();
	await withRoute(async (post) => {
		const other = await post(`grant_of_${ADA}`, `owner:${ADMIN}`);
		const absent = await post("grant_that_does_not_exist", `owner:${ADMIN}`);
		assert.equal(other.status, 403);
		assert.deepEqual(other.body, absent.body);
		assert.equal(await statusOf(`grant_of_${ADA}`), "active");
		assert.equal(await appTokenRevoked(ADA), false);
		assert.equal((await post(`grant_of_${ADMIN}`, `owner:${ADMIN}`)).status, 200);
		assert.equal(await statusOf(`grant_of_${ADMIN}`), "revoked");
		assert.equal(await statusOf(`grant_of_${BEA}`), "active");
	});
});

for (const standing of ["paused_at", "removed_at"] as const)
	eachBackend(`a ${standing === "paused_at" ? "paused" : "removed"} admin's owner bearer is refused on another person's grant`, async () => {
		await seed();
		await write(`UPDATE people SET ${standing} = 1 WHERE subject_id = ?`, [ADMIN]);
		await withRoute(async (post) => {
			assert.equal((await post(`grant_of_${ADA}`, `owner:${ADMIN}`)).status, 403);
			assert.equal(await statusOf(`grant_of_${ADA}`), "active");
		});
	});

eachBackend("an app's own token still ends its own grant and no other", async () => {
	await seed();
	await withRoute(async (post) => {
		assert.equal((await post(`grant_of_${ADA}`, `client:grant_of_${BEA}`)).status, 403);
		assert.equal(await statusOf(`grant_of_${ADA}`), "active");
		assert.equal((await post(`grant_of_${ADA}`, `client:grant_of_${ADA}`)).status, 200);
		assert.equal(await statusOf(`grant_of_${ADA}`), "revoked");
	});
});
