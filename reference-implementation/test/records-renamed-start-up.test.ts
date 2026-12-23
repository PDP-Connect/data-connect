// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The desktop app starts the server on a SQLite file and reconciles no manifests. An install there that stopped after
 * registering must still be made good at the next start.
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { registerConnector } from "../server/auth.ts";
import { closeDb, getDb } from "../server/db.ts";
import { startServer } from "../server/index.ts";
import { makeStubBackend } from "../server/search-semantic.ts";
import { closeTestServer } from "./helpers/close-test-server.ts";
import {
	ownerClient,
	persistedManifest,
	STREAM,
	withOwnerDeleteHarness,
} from "./helpers/owner-delete-harness.ts";

test("a start with the desktop app's defaults dates the records a stopped install renamed", {
	timeout: 180_000,
}, async () => {
	const root = mkdtempSync(join(tmpdir(), "pdpp-renamed-desktop-"));
	const override = process.env.PDPP_RECONCILE_POLYFILL_MANIFESTS;
	Reflect.deleteProperty(process.env, "PDPP_RECONCILE_POLYFILL_MANIFESTS");
	try {
		mkdirSync(join(root, "unified"));
		const dbPath = join(root, "unified", "pdpp.sqlite");
		let instanceId = "";
		await withOwnerDeleteHarness(
			"sqlite",
			async (harness) => {
				instanceId = harness.instanceId;
				const app = await ownerClient(harness);
				await app.sync([
					JSON.stringify({
						data: { id: "r1", time: "2026-03-01T00:00:00Z" },
						key: "r1",
					}),
				]);
				const manifest = await persistedManifest(harness);
				// The process stops here: registered, not marked.
				await registerConnector({
					...manifest,
					capabilities: {
						...manifest.capabilities,
						record_identity: { generation: 1 },
					},
					version: "91.0.0",
				});
			},
			{ dbPath },
		);

		const server = await startServer({
			asPort: 0,
			dbPath,
			quiet: true,
			rsPort: 0,
			semanticRetrievalBackend: makeStubBackend({ dimensions: 16 }),
			startClientEventDeliveryWorker: false,
		});
		try {
			await server.manifestReconciliationDone;
			const row = getDb()
				.prepare(
					"SELECT record_identity_generation AS generation, records_renamed_at AS at FROM connector_instances WHERE connector_instance_id = ?",
				)
				.get<{ at: string | null; generation: number }>(instanceId);
			assert.equal(row?.generation, 1);
			assert.ok(row?.at, "the earlier record is dated");
			const notices = getDb()
				.prepare(
					"SELECT COUNT(*) AS n FROM connector_attention_records WHERE reason_code = 'records_renamed'",
				)
				.get<{ n: number }>();
			assert.equal(notices?.n, 1, `the ${STREAM} record has its notice`);
		} finally {
			await closeTestServer(server);
			closeDb();
		}
	} finally {
		if (override !== undefined) {
			process.env.PDPP_RECONCILE_POLYFILL_MANIFESTS = override;
		}
		rmSync(root, { force: true, recursive: true });
	}
});
