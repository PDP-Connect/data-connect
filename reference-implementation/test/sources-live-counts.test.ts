// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { reconcileConnectorSummaryEvidence } from "../server/connector-summary-evidence-engine.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { personScopeFromCheckedSubject, systemScope } from "../server/person-scope.ts";
import { seedSqliteRecordLiveCounts } from "../server/record-live-counts.ts";
import { deleteRecord, ingestRecord } from "../server/records.ts";
import {
  getConnectorSummaryForRoute,
  listConnectorSourcesSummaryPage,
  listConnectorSummaryPage,
} from "../server/ref-control.ts";
const defaultOwnerScope = personScopeFromCheckedSubject("owner_local", "owner_session");
const TEST_SYSTEM_SCOPE = systemScope("exercise install-wide summary evidence work in a test");

const OWNER = "owner_local";
const AT = "2026-08-08T00:00:00.000Z";
const CONNECTOR = "https://test.pdpp.dev/connectors/live-counts";
const SEEDED = "cin_live_counts_seeded";
const UNSEEDED = "cin_live_counts_unseeded";

test("Sources reads seeded live counts immediately but preserves the unseeded result and zero proof", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-sources-live-counts-"));
  try {
    initDb(join(dir, "pdpp.sqlite"));
    const db = getDb();
    const manifest = {
      capabilities: { public_listing: { tier: "supported" } },
      connector_id: CONNECTOR,
      display_name: "Live count fixture",
      protocol_version: "0.1.0",
      streams: ["messages", "never_observed"].map((name) => ({
        coverage_strategy: "full_inventory",
        name,
        primary_key: ["id"],
        schema: { properties: { id: { type: "string" } }, required: ["id"], type: "object" },
      })),
      version: "1.0.0",
    };
    db.prepare("INSERT INTO connectors(connector_id, manifest, created_at) VALUES (?, ?, ?)").run(
      CONNECTOR,
      JSON.stringify(manifest),
      AT
    );
    for (const id of [SEEDED, UNSEEDED]) {
      db.prepare(
        `INSERT INTO connector_instances(
           connector_instance_id, owner_subject_id, connector_id, display_name, status,
           source_kind, source_binding_key, source_binding_json, created_at, updated_at, revoked_at
         ) VALUES (?, ?, ?, ?, 'active', 'account', ?, '{}', ?, ?, NULL)`
      ).run(id, OWNER, CONNECTOR, id, id, AT, AT);
    }
    const target = (id: string) => ({ connector_id: CONNECTOR, connector_instance_id: id });
    const save = (id: string, key: string) =>
      ingestRecord(target(id), { data: { id: key }, emitted_at: AT, key, stream: "messages" });
    await save(SEEDED, "first");
    await save(UNSEEDED, "first");
    await reconcileConnectorSummaryEvidence(TEST_SYSTEM_SCOPE, null);

    const options = { includeRunSummaries: false as const, limit: 10, scope: personScopeFromCheckedSubject(OWNER, "owner_session") };
    const full = async (id: string) => {
      const page = await listConnectorSourcesSummaryPage(null, options);
      const row = page.data.find((summary) => summary.connection_id === id);
      assert.ok(row);
      return row;
    };
    const lean = async (id: string) => {
      const page = await listConnectorSummaryPage(null, { ...options, profile: "retained_count_summary" });
      const row = page.data.find((summary) => summary.connection_id === id);
      assert.ok(row);
      return row;
    };
    type Full = Awaited<ReturnType<typeof full>>;
    const counts = (row: Full) => ({
      total: row.total_records,
      state: row.total_records_state,
      streams: row.stream_count,
      entries: row.stream_records.map(({ stream, record_count, count_state, declaration_state }) => ({
        stream,
        record_count,
        count_state,
        declaration_state,
      })),
    });
    const fallbackBefore = counts(await full(UNSEEDED));
    assert.equal(fallbackBefore.total, 1);
    db.transaction(() =>
      seedSqliteRecordLiveCounts(systemScope("Sources live counts test"), db, SEEDED, AT)
    ).immediate();
    await save(SEEDED, "second");
    // The regular write marked evidence dirty; no read or sweep ran a reconciliation.
    const persisted = db
      .prepare("SELECT total_records FROM connector_summary_evidence WHERE connector_instance_id = ?")
      .get(SEEDED) as { total_records: number };
    assert.equal(persisted.total_records, 1);

    const afterSave = await full(SEEDED);
    assert.equal(afterSave.total_records, 2);
    assert.equal(afterSave.total_records_state, "known");
    assert.equal(afterSave.stream_count, 1);
    assert.equal(afterSave.stream_records.find((row) => row.stream === "messages")?.record_count, 2);
    assert.equal(afterSave.stream_records.find((row) => row.stream === "messages")?.count_state, "known");
    assert.equal((await lean(SEEDED)).total_records, 2);
    // The default page (source detail, fleet health) agrees with the Sources page.
    const detail = (await listConnectorSummaryPage(null, options)).data.find((row) => row.connection_id === SEEDED);
    assert.equal(detail && "total_records" in detail ? detail.total_records : null, 2);
    // So does the single-source route behind each source's page.
    const routed = await getConnectorSummaryForRoute(SEEDED, null);
    assert.equal(routed && "total_records" in routed ? routed.total_records : null, 2);
    assert.deepEqual(counts(await full(UNSEEDED)), fallbackBefore);
    assert.equal((await lean(UNSEEDED)).total_records, fallbackBefore.total);

    await deleteRecord(defaultOwnerScope, target(SEEDED), "messages", "second");
    assert.equal((await full(SEEDED)).total_records, 1);
    assert.equal((await lean(SEEDED)).total_records, 1);
    await deleteRecord(defaultOwnerScope, target(SEEDED), "messages", "first");
    const empty = await full(SEEDED);
    assert.equal(empty.total_records, 0);
    assert.equal(empty.stream_count, 0);
    const never = empty.stream_records.find((row) => row.stream === "never_observed");
    assert.ok(never);
    assert.equal(never.declaration_state, "declared");
    assert.equal(never.record_count, 0);
    assert.equal(never.count_state, "unobserved");
    assert.equal(empty.total_records_state, "unobserved");
    assert.equal((await lean(SEEDED)).total_records_state, "unobserved");
  } finally {
    closeDb();
    rmSync(dir, { force: true, recursive: true });
  }
});
