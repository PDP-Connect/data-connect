// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
	INTERNAL_A,
	makeFixture,
	OWNER_A,
} from "./helpers/pairwise-rs-read-fixture.ts";

for (const mode of ["retained", "active", "missing"] as const) {
	test(`owner reads record by listed handle with source declaration: ${mode}`, async (t) => {
		const dataDir = mkdtempSync(join(tmpdir(), "pdpp-owner-detail-"));
		const previous = process.env.PDPP_DATA_DIR;
		process.env.PDPP_DATA_DIR = dataDir;
		try {
			const connectorId = `owner-detail-${mode}`;
			const fx = await makeFixture(t, { connectorKey: connectorId, installedDeclaration: mode });
			t.after(() => rmSync(dataDir, { force: true, recursive: true }));
			const listing = await fx.owner(`/v1/owner/connections?connector_id=${connectorId}`);
			assert.equal(listing.status, 200, listing.text);
			assert.ok(Array.isArray(listing.body.data), listing.text);
			const row = listing.body.data.find((item) => item.connection_id === INTERNAL_A);
			assert.equal(row?.instance_id, OWNER_A, listing.text);

			const query = new URLSearchParams({ connector_id: connectorId, instance_id: row.instance_id });
			const reply = await fx.owner(`/v1/streams/top_artists/records/shared?${query}`);
			if (mode === "missing") {
				assert.equal(reply.status, 404, reply.text);
				assert.equal((reply.body.error as Record<string, unknown>)?.code, "not_found");
			} else {
				assert.equal(reply.status, 200, reply.text);
				assert.equal(reply.body.instance_id, row.instance_id);
				assert.equal((reply.body.data as Record<string, unknown>)?.name, "application A");
			}
		} finally {
			if (previous === undefined) delete process.env.PDPP_DATA_DIR;
			else process.env.PDPP_DATA_DIR = previous;
		}
	});
}
