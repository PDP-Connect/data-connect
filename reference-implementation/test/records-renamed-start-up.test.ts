// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The desktop app starts the server on a SQLite file and reconciles no manifests. An install there that stopped halfway
 * must still be made good at the next start.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { registerConnector } from "../server/auth.ts";
import { createConnectorInstallStore } from "../server/connector-install/index.ts";
import { closeDb, getDb } from "../server/db.ts";
import { startServer } from "../server/index.ts";
import { makeStubBackend } from "../server/search-semantic.ts";
import { closeTestServer } from "./helpers/close-test-server.ts";
import {
	type Manifest,
	ownerClient,
	persistedManifest,
	STREAM,
	withOwnerDeleteHarness,
} from "./helpers/owner-delete-harness.ts";

const digest = (value: string): string =>
	`sha256:${createHash("sha256").update(value).digest("hex")}`;

/** Makes `manifest` the connector's installed package, without storing it as the registered one. */
async function switchPackage(
	dataDir: string,
	connectorId: string,
	manifest: Manifest,
): Promise<void> {
	const files = {
		"dist/collection-profile.mjs": "export {};\n",
		"profile/collection-profile.json": JSON.stringify(manifest),
		"provenance.json": "{}",
	};
	const root = join(dataDir, "connectors", connectorId, digest("package"));
	for (const [path, content] of Object.entries(files)) {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		writeFileSync(join(root, path), content);
	}
	await createConnectorInstallStore().activate({
		activatedAt: new Date().toISOString(),
		bindings: {},
		configDigest: digest("config"),
		connectorId,
		digest: digest("package"),
		entrypointPath: "dist/collection-profile.mjs",
		entrypointSha256: digest(files["dist/collection-profile.mjs"]),
		manifest,
		manifestPath: "profile/collection-profile.json",
		manifestSha256: digest(files["profile/collection-profile.json"]),
		provenancePath: "provenance.json",
		provenanceSha256: digest(files["provenance.json"]),
		registry: "ghcr.io",
		repository: `pdp-connect/connector/${connectorId}`,
		root,
		tier: null,
		version: "91.0.0",
	});
}

for (const [stopped, stopInstall] of [
	["after registering", (_dataDir, _connectorId, manifest) => registerConnector(manifest)],
	["before registering", switchPackage],
] as Array<
	[string, (dataDir: string, connectorId: string, manifest: Manifest) => Promise<unknown>]
>) test(`a start with the desktop app's defaults dates the records an install renamed that stopped ${stopped}`, {
	timeout: 180_000,
}, async () => {
	const root = mkdtempSync(join(tmpdir(), "pdpp-renamed-desktop-"));
	const override = process.env.PDPP_RECONCILE_POLYFILL_MANIFESTS;
	const dataDirBefore = process.env.PDPP_DATA_DIR;
	Reflect.deleteProperty(process.env, "PDPP_RECONCILE_POLYFILL_MANIFESTS");
	process.env.PDPP_DATA_DIR = root;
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
				// The process stops here, before the records are marked.
				await stopInstall(root, harness.connectorId, {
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
		if (dataDirBefore === undefined) {
			Reflect.deleteProperty(process.env, "PDPP_DATA_DIR");
		} else {
			process.env.PDPP_DATA_DIR = dataDirBefore;
		}
		rmSync(root, { force: true, recursive: true });
	}
});
