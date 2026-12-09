// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * One drifted connection for the SQLite derived-repair tests: the manifest, the rows and what the date derivation
 * stores for them, the queue row, and readers of the stored state. Shared by the in-process tests and the
 * process-kill tests so both repair the same rows.
 */

import { registerConnector } from "../../server/auth.ts";
import { getDb } from "../../server/db.ts";
import { markRecordDerivedRepairPendingSqlite } from "../../server/stores/record-derived-repair-store.ts";

export const CONNECTOR_ID = "repair_sqlite_paged_probe";
export const INSTANCE = "cin_repair_sqlite_paged_a";
export const OTHER_INSTANCE = "cin_repair_sqlite_paged_b";
export const DRIFTED = "drifted";

export const MANIFEST = {
  capabilities: { public_listing: { tier: "supported" } },
  connector_id: CONNECTOR_ID,
  display_name: "Repair SQLite paged probe",
  protocol_version: "0.1.0",
  streams: [
    {
      consent_time_field: "received_at",
      coverage_strategy: "full_inventory",
      cursor_field: "received_at",
      name: "messages",
      primary_key: ["id"],
      schema: {
        properties: {
          id: { type: "string" },
          received_at: { format: "date-time", type: "string", x_pdpp_role: "event-time" },
        },
        required: ["id"],
        type: "object",
      },
    },
  ],
  version: "1.0.0",
};

/** Eleven rows in four value shapes the derivation treats differently, one already right, one deleted. */
export const SEED: ReadonlyArray<readonly [key: string, data: Record<string, unknown>]> = [
  ["k01", { id: "k01", received_at: "2026-02-01T00:00:00.000Z" }],
  ["k02", { id: "k02", received_at: 1_452_378_173 }],
  ["k03", { id: "k03", received_at: 0 }],
  ["k04", { id: "k04" }],
  ["k05", { id: "k05", received_at: "not a date" }],
  ["k06", { id: "k06", received_at: "2026-03-04T05:06:07.000Z" }],
  ["k07", { id: "k07", received_at: "2026-03-05T00:00:00.000Z" }],
  ["k08", { id: "k08", received_at: "2026-03-06T00:00:00.000Z" }],
  ["k10", { id: "k10", received_at: "2026-04-01T00:00:00.000Z" }],
];
export const EMITTED_AT = "2026-05-05T05:05:05.000Z";

/**
 * What the date derivation stored for each seeded row BEFORE this change (recorded by running the base commit's
 * whole-stream transaction on these exact rows). The repair must keep producing exactly these.
 */
export const EXPECTED_AFTER_REPAIR: Record<string, string> = {
  k01: "2026-02-01T00:00:00.000Z",
  k02: "2016-01-09T22:22:53.000Z",
  k03: "",
  k04: "",
  k05: "",
  k06: "2026-03-04T05:06:07.000Z",
  k07: "2026-03-05T00:00:00.000Z",
  k08: "2026-03-06T00:00:00.000Z",
  k09: DRIFTED,
  k10: "2026-04-01T00:00:00.000Z",
};

export const target = { connector_id: CONNECTOR_ID, connector_instance_id: INSTANCE };

export function insertInstance(instanceId: string): void {
  const now = new Date().toISOString();
  getDb()
    .prepare(
      `INSERT INTO connector_instances(
         connector_instance_id, owner_subject_id, connector_id, display_name, status,
         source_kind, source_binding_key, source_binding_json, created_at, updated_at, revoked_at
       ) VALUES (?, 'owner_local', ?, 'Repair SQLite paged probe', 'active', 'account', ?, '{}', ?, ?, NULL)`
    )
    .run(instanceId, CONNECTOR_ID, instanceId, now, now);
}

export function insertRow(instanceId: string, key: string, data: Record<string, unknown>, semanticTime: string, deleted = 0) {
  getDb()
    .prepare(
      `INSERT INTO records(connector_id, connector_instance_id, stream, record_key, record_json, emitted_at,
         semantic_time, version, deleted)
       VALUES (?, ?, 'messages', ?, ?, ?, ?, 1, ?)`
    )
    .run(CONNECTOR_ID, instanceId, key, JSON.stringify(data), EMITTED_AT, semanticTime, deleted);
}

/** One connection with the seeded rows, every stored date drifted, a deleted row, and `messages` queued. */
export async function seedDrifted(options: { readonly queue?: boolean } = {}): Promise<void> {
  await registerConnector(MANIFEST, { backfillRetrievalIndexes: false });
  insertInstance(INSTANCE);
  for (const [key, data] of SEED) {
    insertRow(INSTANCE, key, data, key === "k10" ? "2026-04-01T00:00:00.000Z" : DRIFTED);
  }
  insertRow(INSTANCE, "k09", { id: "k09", received_at: "2026-06-06T00:00:00.000Z" }, DRIFTED, 1);
  if (options.queue !== false) {
    markRecordDerivedRepairPendingSqlite(
      { connectorId: CONNECTOR_ID, connectorInstanceId: INSTANCE, stream: "messages" },
      new Date().toISOString()
    );
  }
}

export function semanticTimes(instanceId = INSTANCE): Record<string, string> {
  const rows = getDb()
    .prepare("SELECT record_key, semantic_time FROM records WHERE connector_instance_id = ? ORDER BY record_key")
    .all<{ record_key: string; semantic_time: string }>(instanceId);
  return Object.fromEntries(rows.map((row) => [row.record_key, row.semantic_time]));
}

export function pendingRow() {
  return (
    getDb()
      .prepare(
        "SELECT after_record_key, attempts, last_error, job_id FROM record_derived_repair_pending WHERE connector_instance_id = ? AND stream = 'messages'"
      )
      .get<{ after_record_key: string | null; attempts: number; job_id: string; last_error: string | null }>(
        INSTANCE
      ) ?? null
  );
}

