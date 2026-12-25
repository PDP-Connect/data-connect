// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * "Last synced" is the same on the source list and on the source's own page. The list once read run history only for
 * active sources and sources in setup, so a paused source with a good sync was listed as "Not synced yet".
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

process.env.PDPP_CREDENTIAL_ENCRYPTION_KEY ??= "test stopped-source-last-sync cursor key";

import { closeDb, getDb, initDb } from "../server/db.ts";
import { personScopeFromCheckedSubject } from "../server/person-scope.ts";
import { getConnectorSummaryForRoute, listConnectorSummaryPage } from "../server/ref-control.ts";
import { createSqliteConnectorInstanceStore } from "../server/stores/connector-instance-store.ts";

const CONNECTOR_ID = "https://test.pdpp.dev/connectors/stopped-source";
const NOW = "2026-05-20T12:00:00.000Z";
const SYNCED_AT = "2026-05-19T12:00:00.000Z";
const scope = personScopeFromCheckedSubject("owner_local", "owner_session");

async function seed(id: string, status: "active" | "paused" | "revoked", synced: boolean): Promise<void> {
  await createSqliteConnectorInstanceStore().upsert({
    connectorId: CONNECTOR_ID,
    connectorInstanceId: id,
    createdAt: NOW,
    displayName: id,
    ownerSubjectId: "owner_local",
    revokedAt: status === "revoked" ? NOW : null,
    sourceBinding: { account_id: id, kind: "account" },
    sourceBindingKey: id,
    sourceKind: "account",
    status,
    updatedAt: NOW,
  });
  if (synced) {
    getDb()
      .prepare(
        "INSERT INTO run_history (connector_instance_id, connector_id, run_id, source_json, status, started_at, completed_at, scheduler_managed) VALUES (?, ?, ?, '{}', 'succeeded', ?, ?, 1)"
      )
      .run(id, CONNECTOR_ID, `run-${id}`, SYNCED_AT, SYNCED_AT);
  }
}

test("a paused or removed source has the same last sync on the list and on its own page", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-stopped-source-last-sync-"));
  initDb(join(dir, "pdpp.sqlite"));
  try {
    const manifest = { connector_id: CONNECTOR_ID, display_name: "Stopped Source", protocol_version: "0.1.0", streams: [{ name: "items", primary_key: ["id"] }], version: "1.0.0" };
    getDb().prepare("INSERT INTO connectors(connector_id, manifest, created_at) VALUES (?, ?, ?)").run(CONNECTOR_ID, JSON.stringify(manifest), NOW);
    await seed("cin_active", "active", true);
    await seed("cin_paused", "paused", true);
    await seed("cin_removed", "revoked", true);
    await seed("cin_never", "paused", false);

    const page = await listConnectorSummaryPage(null, { includeRunSummaries: "singleton-active", limit: 10, scope });
    const lastSync = (row: { connection_health: { last_success_at: string | null }; last_successful_run: { last_at: string | null } | null }) =>
      [row.connection_health.last_success_at, row.last_successful_run?.last_at ?? null];
    for (const id of ["cin_active", "cin_paused", "cin_removed", "cin_never"]) {
      const listed = page.data.find((row) => row.connection_id === id);
      const single = await getConnectorSummaryForRoute(id);
      assert.ok(listed && single, id);
      assert.deepEqual(lastSync(listed), lastSync(single), id);
      assert.equal(listed.last_successful_run?.last_at ?? null, id === "cin_never" ? null : SYNCED_AT, id);
    }
  } finally {
    closeDb();
    rmSync(dir, { force: true, recursive: true });
  }
});
