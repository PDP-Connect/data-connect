// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A record count that is waiting for its recount must not read as current.
 *
 * On a large instance a source's recount kept failing, so the row stayed marked
 * for a recount (`dirty`) with its old figures. The row's record snapshot still
 * read `current` (the recount never finished, so it never wrote a failure), and
 * the Sources page showed the old figures as a proven count. A write marks the
 * row for a recount; the figure is stale from that moment until the recount
 * publishes. These tests drive the real list and detail surfaces.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { reconcileConnectorSummaryEvidence } from "../server/connector-summary-evidence-engine.ts";
import { markConnectorSummaryEvidenceDirty } from "../server/connector-summary-read-model.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { ingestRecord } from "../server/records.ts";
import {
  getConnectorDetail,
  invalidateConnectorSummariesCache,
  listConnectorSummaries,
} from "../server/ref-control.ts";
import { personScopeFromCheckedSubject, systemScope } from "../server/person-scope.ts";
const defaultOwnerScope = personScopeFromCheckedSubject("owner_local", "owner_session");
const TEST_SYSTEM_SCOPE = systemScope("exercise install-wide summary evidence work in a test");

const NOW = "2026-12-05T00:00:00.000Z";
const CONNECTOR_ID = "https://test.pdpp.dev/connectors/pending-recount";
const INSTANCE_ID = "cin_pending_recount";

interface JsonRecord {
  // biome-ignore lint/suspicious/noExplicitAny: summary rows are untyped JSON at this test boundary.
  [key: string]: any; // eslint-disable-line @typescript-eslint/no-explicit-any
}

async function withTempDb(fn: () => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-pending-recount-"));
  invalidateConnectorSummariesCache();
  initDb(join(dir, "pdpp.sqlite"));
  try {
    await fn();
  } finally {
    invalidateConnectorSummariesCache();
    closeDb();
    rmSync(dir, { force: true, recursive: true });
  }
}

function seed(): void {
  getDb()
    .prepare("INSERT INTO connectors(connector_id, manifest, created_at) VALUES (?, ?, ?)")
    .run(
      CONNECTOR_ID,
      JSON.stringify({
        capabilities: { public_listing: { tier: "supported" } },
        connector_id: CONNECTOR_ID,
        display_name: "Pending Recount Probe",
        protocol_version: "0.1.0",
        streams: [
          {
            coverage_strategy: "full_inventory",
            name: "messages",
            primary_key: ["id"],
            schema: { properties: { id: { type: "string" } }, required: ["id"], type: "object" },
          },
        ],
        version: "1.0.0",
      }),
      NOW
    );
  getDb()
    .prepare(
      `INSERT INTO connector_instances(
         connector_instance_id, owner_subject_id, connector_id, display_name, status,
         source_kind, source_binding_key, source_binding_json, created_at, updated_at, revoked_at
       ) VALUES (?, 'owner_local', ?, 'Pending Recount Probe', 'active', 'account', ?, '{}', ?, ?, NULL)`
    )
    .run(INSTANCE_ID, CONNECTOR_ID, INSTANCE_ID, NOW, NOW);
}

async function summary(): Promise<JsonRecord> {
  invalidateConnectorSummariesCache();
  const summaries = await listConnectorSummaries(null, { scope: defaultOwnerScope, concurrency: 1, includeRunSummaries: false });
  invalidateConnectorSummariesCache();
  const row = summaries.find((entry: JsonRecord) => entry.connector_instance_id === INSTANCE_ID);
  assert.ok(row, "the probe connection must be listed");
  return row;
}

test("a count behind a pending recount reads stale on the list and detail surfaces, and current again once it publishes", () =>
  withTempDb(async () => {
    seed();
    const target = { connector_id: CONNECTOR_ID, connector_instance_id: INSTANCE_ID };
    await ingestRecord(target, { data: { id: "m1" }, emitted_at: NOW, key: "m1", stream: "messages" });
    await reconcileConnectorSummaryEvidence(TEST_SYSTEM_SCOPE, null);

    const current = await summary();
    assert.equal(current.total_records, 1);
    assert.equal(current.total_records_state, "known", "a fresh count is not labelled stale");
    assert.deepEqual(
      current.stream_records.map((entry: JsonRecord) => entry.count_state),
      ["known"]
    );

    // A write lands under the stored count and marks the row for a recount. The recount has not run.
    await markConnectorSummaryEvidenceDirty({ connectorInstanceId: INSTANCE_ID, reason: "records changed" });

    const pending = await summary();
    assert.equal(pending.total_records, 1, "the stored figure is kept as a hint");
    assert.equal(pending.total_records_state, "stale", "a count waiting for its recount must read stale");
    assert.deepEqual(
      pending.stream_records.map((entry: JsonRecord) => entry.count_state),
      ["stale"],
      "each stream's count reads stale with it"
    );
    invalidateConnectorSummariesCache();
    const detail = await getConnectorDetail(CONNECTOR_ID, null, { scope: personScopeFromCheckedSubject("owner_local", "owner_session") });
    assert.equal(detail.total_records_state, "stale", "the detail surface agrees with the list");

    // The recount publishes: the words go away.
    await reconcileConnectorSummaryEvidence(TEST_SYSTEM_SCOPE, null);
    const recounted = await summary();
    assert.equal(recounted.total_records_state, "known");
  }));

test("a row with no source revision reads stale: it cannot prove its figure is current", () =>
  withTempDb(async () => {
    seed();
    const target = { connector_id: CONNECTOR_ID, connector_instance_id: INSTANCE_ID };
    await ingestRecord(target, { data: { id: "m1" }, emitted_at: NOW, key: "m1", stream: "messages" });
    await reconcileConnectorSummaryEvidence(TEST_SYSTEM_SCOPE, null);
    assert.equal((await summary()).total_records_state, "known");

    // The row is clean (`dirty = 0`, fresh) but carries no source revision to compare against the source.
    getDb()
      .prepare(
        "UPDATE connector_summary_evidence SET source_revision = NULL, dirty = 0, state = 'fresh' WHERE connector_instance_id = ?"
      )
      .run(INSTANCE_ID);

    const row = await summary();
    assert.equal(row.total_records, 1, "the stored figure is kept as a hint");
    assert.equal(row.total_records_state, "stale", "no revision means the figure cannot be vouched for");
  }));

