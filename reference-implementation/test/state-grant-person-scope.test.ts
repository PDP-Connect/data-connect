// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * `GET|PUT /v1/state/:connectorId?grant_id=` takes an owner bearer, and every signed-in person holds one. A
 * person may name only their own grant. Another person's grant and a grant nobody has get the same refusal,
 * before the grant is loaded, so no foreign grant id or trace id reaches the caller's audit events and the
 * caller learns nothing about which ids exist.
 *
 * The routes are mounted over the real grant table on SQLite and, when a dedicated PostgreSQL listener is
 * configured, on PostgreSQL. Two people, each with one grant.
 */

import assert from "node:assert/strict";
import { createServer, type RequestListener } from "node:http";

import express from "express";

import { getGrantSubjectId } from "../server/auth.ts";
import { getDb } from "../server/db.ts";
import { isPostgresStorageBackend, postgresQuery } from "../server/postgres-storage.ts";
import {
	type MountRsMutationContext,
	mountRsConnectorStateGet,
	mountRsConnectorStatePut,
} from "../server/routes/rs-mutation.ts";
import { createPeopleStore, forPostgres } from "../server/stores/people-store.ts";
import { eachBackend } from "./helpers/people/both-backends.ts";

const ADA = "owner_ada";
const BEA = "owner_bea";
const CONNECTOR = "https://registry.pdpp.org/connectors/spotify";

type Reply = { json: (body: unknown) => void; status: (status: number) => Reply };
type Seen = { auditEvents: string[]; grantsLoaded: string[]; statesRead: number; statesWritten: number };

async function write(sql: string, params: unknown[] = []): Promise<void> {
	if (isPostgresStorageBackend()) await postgresQuery(forPostgres(sql), params);
	else getDb().prepare(sql).run(...params);
}

async function seed(): Promise<void> {
	const people = createPeopleStore();
	for (const [subject, name] of [[ADA, "Ada"], [BEA, "Bea"]] as const) {
		await people.createPerson({ isAdmin: false, name, signInName: null, subjectId: subject, verifier: null });
		await write(
			"INSERT INTO grants(grant_id, subject_id, client_id, grant_json, access_mode, issued_at) VALUES (?, ?, 'app', '{}', 'continuous', '2026-01-01')",
			[`grant_of_${subject}`, subject],
		);
	}
}

/** The grant row's trace id is what a leak would copy into the caller's events. */
const TRACE_OF_GRANT = (grantId: string) => `trace_of_${grantId}`;

async function withRoutes(
	body: (call: (method: "GET" | "PUT", grantId: string | null, bearer: string) => Promise<{ body: unknown; status: number }>, seen: Seen) => Promise<void>,
) {
	const seen: Seen = { auditEvents: [], grantsLoaded: [], statesRead: 0, statesWritten: 0 };
	const ctx = {
		buildStateContext: (_req: unknown, _res: unknown, opts: { grantId: string | null }) => ({ grantId: opts.grantId, traceId: "trace_new" }),
		emitStateEvent: async (_req: unknown, context: { grantId: string | null; traceId: string }, type: string) => {
			seen.auditEvents.push(`${type} ${context.grantId} ${context.traceId}`);
		},
		emitStateRequested: async (_req: unknown, context: { grantId: string | null; traceId: string }) => {
			seen.auditEvents.push(`state.requested ${context.grantId} ${context.traceId}`);
		},
		getGrantSubjectId,
		getOwnerTokenSubjectId: (req: { tokenInfo?: { subject_id?: string } }) => req.tokenInfo?.subject_id ?? "",
		getSyncState: async () => {
			seen.statesRead += 1;
			return { state: {}, updated_at: null };
		},
		handleError: (res: unknown, err: unknown) => (res as Reply).status(500).json({ error: String(err) }),
		pdppError: (res: unknown, status: number, code: string, message: string) => (res as Reply).status(status).json({ code, message }),
		putSyncState: async () => {
			seen.statesWritten += 1;
			return { state: {}, updated_at: null };
		},
		rejectState: async (res: unknown, _req: unknown, context: { grantId: string | null; traceId: string }, err: Error) => {
			seen.auditEvents.push(`state.rejected ${context.grantId} ${context.traceId}`);
			return (res as Reply).status(400).json({ error: String(err) });
		},
		requireOwner: (_req: unknown, _res: unknown, next: () => void) => next(),
		requireToken: (req: { headers: Record<string, string>; tokenInfo?: unknown }, _res: unknown, next: () => void) => {
			req.tokenInfo = { subject_id: req.headers.authorization?.slice("Bearer ".length) };
			next();
		},
		resolveGrantScopedStateGrant: async (_connectorId: string, grantId: string) => {
			seen.grantsLoaded.push(grantId);
			return { grantedStreams: new Set<string>(), grantId, traceId: TRACE_OF_GRANT(grantId) };
		},
		resolveOwnerConnectorNamespace: async () => ({}),
		resolveRegisteredConnectorManifest: async () => ({ streams: [] }),
		setReferenceTraceId: () => {},
		storageTargetForConnectorNamespace: () => ({}),
		toPublicConnectorStateProjection: (state: unknown) => state,
	} as unknown as MountRsMutationContext;
	const app = express();
	app.use(express.json());
	const verbs = app as unknown as Record<"get" | "put", (...args: unknown[]) => unknown>;
	// A route may give its options (a body limit) before its handlers; plain Express takes only handlers.
	const onlyHandlers = (args: unknown[]) => args.filter((arg) => typeof arg === "function");
	const routeApp = {
		get: (path: string, ...args: unknown[]) => verbs.get(path, ...onlyHandlers(args)),
		put: (path: string, ...args: unknown[]) => verbs.put(path, ...onlyHandlers(args)),
	};
	mountRsConnectorStateGet(routeApp as unknown as Parameters<typeof mountRsConnectorStateGet>[0], ctx);
	mountRsConnectorStatePut(routeApp as unknown as Parameters<typeof mountRsConnectorStatePut>[0], ctx);
	const server = createServer(app as unknown as RequestListener).listen(0, "127.0.0.1");
	try {
		await new Promise<void>((resolve) => server.once("listening", resolve));
		const address = server.address();
		assert.ok(address && typeof address !== "string");
		await body(async (method, grantId, bearer) => {
			const query = grantId === null ? "" : `?grant_id=${encodeURIComponent(grantId)}`;
			const response = await fetch(`http://127.0.0.1:${address.port}/v1/state/${encodeURIComponent(CONNECTOR)}${query}`, {
				...(method === "PUT" ? { body: JSON.stringify({ state: {} }) } : {}),
				headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
				method,
			});
			const text = await response.text();
			return { body: text ? JSON.parse(text) : null, status: response.status };
		}, seen);
	} finally {
		await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
	}
}

for (const method of ["GET", "PUT"] as const)
	eachBackend(`${method} state refuses another person's grant and a missing one the same way, before loading either`, async () => {
		await seed();
		await withRoutes(async (call, seen) => {
			const foreign = await call(method, `grant_of_${BEA}`, ADA);
			const missing = await call(method, "grant_that_does_not_exist", ADA);
			assert.equal(foreign.status, 403);
			assert.deepEqual(foreign.body, missing.body, "another person's grant and a missing one answer the same");
			assert.deepEqual(foreign.body, { code: "permission_error", message: "Not permitted to use this grant" });
			assert.deepEqual(seen.grantsLoaded, [], "neither grant was loaded");
			assert.deepEqual(seen.auditEvents, [], "no event carries a foreign grant id or trace id");
			assert.equal(seen.statesRead + seen.statesWritten, 0, "nothing was read or written");
		});
	});

for (const method of ["GET", "PUT"] as const)
	eachBackend(`${method} state still serves a person's own grant, and a call with no grant`, async () => {
		await seed();
		await withRoutes(async (call, seen) => {
			assert.equal((await call(method, `grant_of_${ADA}`, ADA)).status, 200);
			assert.deepEqual(seen.grantsLoaded, [`grant_of_${ADA}`]);
			assert.ok(seen.auditEvents.every((event) => event.includes(`grant_of_${ADA}`)));
			assert.equal((await call(method, null, ADA)).status, 200);
		});
	});
