// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Repairs sources that hold history but say they are still being set up.
//
// `draft` hides a source: its records cannot be read, no app can reach them,
// and the console offers to erase it. Older versions wrote `draft` over an
// existing source when its account was added again, or when a sign-in could not
// be saved, and left it on a source whose first sync saved records and then
// failed. No current code path does that; this repairs the rows left behind.
//
// The state each row gets back:
// - The owner last disconnected it: `revoked`.
// - The owner last paused it: `paused`.
// - Neither, and it signs in with something this server did not store (a
//   browser session): `paused`. Nothing here can tell whether that sign-in
//   works, so nothing starts by itself.
// - Otherwise `active`.
// An account that was deleted and added again has the same id as before, and its runs and events survive a deletion,
// so only those newer than the source itself count.
// A stored credential that no run ever read data with is marked refused. The
// source then syncs nothing and asks for a new sign-in, and accepts one.
//
// Cost: only `draft` rows are read, and there are few. For each one it probes
// `records` in the order of its unique index with LIMIT 1, the
// lifecycle events by (connector_instance_id, event_seq), and one connector's
// runs. Nothing scans records. A repaired row is no longer a draft, so a second
// pass does not see it, and both writes of a repair are in one transaction.

import {
  execDynamicSqlAcknowledged,
  exec,
  iterateDynamicSqlAcknowledged,
  referenceQueries,
  writeTransaction,
} from "../../lib/db.ts";
import { requireSystemScope, type SystemScope } from "../person-scope.ts";
import { isPostgresStorageBackend, postgresQuery, withPostgresTransaction } from "../postgres-storage.ts";
import {
  type CredentialStateChange,
  revokePostgresConnectorInstanceCredentialsWithClient,
  serializeCredentialStateChange,
} from "./connector-instance-credential-store.ts";

const CONNECTION_REVOKED: CredentialStateChange = { cause: "connection_revoked" };
const CREDENTIAL_NOT_PROVEN = "sign_in_not_proven";
const LIFECYCLE_EVENT_TYPES = `'owner.connection.pause', 'owner.connection.resume', 'owner_agent.connection.pause', 'owner_agent.connection.resume', 'owner_agent.connection.revoke', 'owner_agent.connection.reactivate'`;
// A run that finished, or that read at least one record before it failed, proves the sign-in it ran with.
const RUN_READ_DATA = `(status IN ('succeeded', 'succeeded_with_gaps') OR records_emitted > 0)`;

interface DraftRow {
  readonly connector_id: string;
  readonly connector_instance_id: string;
  readonly created_at: string;
  readonly source_binding_json: unknown;
}

interface CredentialRow {
  readonly status: string;
  readonly stored_at: string;
}

type RepairedStatus = "active" | "paused" | "revoked";

export interface DraftHistoryRepairSummary {
  readonly examined: number;
  readonly failed: number;
  readonly repaired: number;
}

export interface DraftHistoryRepairInput {
  /** Repairs only this source. */
  readonly connectorInstanceId?: string;
  readonly logger?: { warn: (details: Record<string, unknown>, message: string) => void };
  readonly now?: () => string;
  /** The durable binding for a setup binding, or the same binding when it has none. */
  readonly promoteBinding: (binding: Record<string, unknown>, now: string) => Record<string, unknown>;
}

async function rows<R extends object>(sql: string, params: readonly string[]): Promise<R[]> {
  if (isPostgresStorageBackend()) {
    let index = 0;
    // The statements below are written once with `?`; none contains one inside a literal.
    return (await postgresQuery<R>(sql.replace(/\?/g, () => `$${++index}`), [...params])).rows;
  }
  // REVIEWED-DYNAMIC: fixed SQL shared by both databases, placeholders only. Every statement but the list of
  // drafts has LIMIT 1, and that list holds only sources still in set-up.
  return [...iterateDynamicSqlAcknowledged<R>(sql, [...params])];
}

function parseBinding(value: unknown): Record<string, unknown> {
  const parsed: unknown = typeof value === "string" ? JSON.parse(value) : value;
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
}

async function readRunThatReadData(system: SystemScope, row: DraftRow, since: string): Promise<boolean> {
  requireSystemScope(system);
  const found = await rows(
    `SELECT 1 AS found FROM run_history
     WHERE connector_id = ? AND connector_instance_id = ? AND started_at >= ? AND ${RUN_READ_DATA}
     LIMIT 1`,
    [row.connector_id, row.connector_instance_id, since]
  );
  return found.length > 0;
}

async function hasHistory(system: SystemScope, row: DraftRow): Promise<boolean> {
  requireSystemScope(system);
  // The order is that of the unique index. Without it PostgreSQL may read the whole table from its start to reach the
  // first record of a source that owns many.
  const records = await rows(
    "SELECT 1 AS found FROM records WHERE connector_instance_id = ? ORDER BY stream, record_key LIMIT 1",
    [row.connector_instance_id]
  );
  return records.length > 0 || (await readRunThatReadData(system, row, row.created_at));
}

async function decideStatus(
  system: SystemScope,
  row: DraftRow,
  bindingKind: unknown,
  hasCredential: boolean
): Promise<RepairedStatus> {
  requireSystemScope(system);
  const [last] = await rows<{ event_type: string; occurred_at: string }>(
    `SELECT event_type, occurred_at FROM spine_events
     WHERE connector_instance_id = ? AND status = 'succeeded' AND event_type IN (${LIFECYCLE_EVENT_TYPES})
       AND occurred_at >= ?
     ORDER BY event_seq DESC
     LIMIT 1`,
    [row.connector_instance_id, row.created_at]
  );
  // A pause or a disconnect is over when a later run read data: a new sign-in had connected the source again by then,
  // whatever has become of that sign-in since.
  if (last && !(await readRunThatReadData(system, row, last.occurred_at))) {
    if (last.event_type.endsWith(".revoke")) return "revoked";
    if (last.event_type.endsWith(".pause")) return "paused";
  }
  // An imported file has no sign-in and nothing about it runs by itself.
  return hasCredential || bindingKind === "manual_upload_draft" ? "active" : "paused";
}

interface Repair {
  readonly binding: string;
  readonly connectorInstanceId: string;
  readonly now: string;
  readonly refuseCredential: boolean;
  readonly status: RepairedStatus;
}

const DIRTY_REASON = "connector instance left set-up with its history";

function writeSqlite(system: SystemScope, repair: Repair): boolean {
  requireSystemScope(system);
  let changed = false;
  writeTransaction(() => {
    // REVIEWED-DYNAMIC: fixed one-shot repair statements, placeholders only, each keyed by one connector instance.
    changed =
      execDynamicSqlAcknowledged(
        `UPDATE connector_instances SET status = ?, updated_at = ?, revoked_at = ?, source_binding_json = ?
         WHERE connector_instance_id = ? AND status = 'draft'`,
        [
          repair.status,
          repair.now,
          repair.status === "revoked" ? repair.now : null,
          repair.binding,
          repair.connectorInstanceId,
        ]
      ).changes > 0;
    if (!changed) return;
    if (repair.status === "revoked") {
      exec(referenceQueries.connectorInstanceCredentialsRevokeByInstance, [
        repair.now,
        serializeCredentialStateChange(CONNECTION_REVOKED),
        repair.connectorInstanceId,
      ]);
    } else if (repair.refuseCredential) {
      // REVIEWED-DYNAMIC: as above.
      execDynamicSqlAcknowledged(
        `UPDATE connector_instance_credentials SET status = 'rejected', rejected_at = ?, rejection_reason = ?
         WHERE connector_instance_id = ? AND status = 'active'`,
        [repair.now, CREDENTIAL_NOT_PROVEN, repair.connectorInstanceId]
      );
    }
    exec(referenceQueries.connectorSummaryEvidenceMarkDirtyByConnectorInstance, [
      DIRTY_REASON,
      repair.connectorInstanceId,
    ]);
  });
  return changed;
}

async function writePostgres(system: SystemScope, repair: Repair): Promise<boolean> {
  requireSystemScope(system);
  return await withPostgresTransaction(
    async (client) => {
      const updated = await client.query(
        `UPDATE connector_instances SET status = $1, updated_at = $2, revoked_at = $3, source_binding_json = $4::jsonb
         WHERE connector_instance_id = $5 AND status = 'draft'
         RETURNING connector_instance_id`,
        [
          repair.status,
          repair.now,
          repair.status === "revoked" ? repair.now : null,
          repair.binding,
          repair.connectorInstanceId,
        ]
      );
      if (updated.rows.length === 0) return false;
      if (repair.status === "revoked") {
        await revokePostgresConnectorInstanceCredentialsWithClient(client, {
          connectorInstanceId: repair.connectorInstanceId,
          revokedAt: repair.now,
          stateChange: CONNECTION_REVOKED,
        });
      } else if (repair.refuseCredential) {
        await client.query(
          `UPDATE connector_instance_credentials SET status = 'rejected', rejected_at = $1, rejection_reason = $2
           WHERE connector_instance_id = $3 AND status = 'active'`,
          [repair.now, CREDENTIAL_NOT_PROVEN, repair.connectorInstanceId]
        );
      }
      await client.query(
        "UPDATE connector_summary_evidence SET dirty = 1, state = 'stale', last_error = $1 WHERE connector_instance_id = $2",
        [DIRTY_REASON, repair.connectorInstanceId]
      );
      return true;
    },
    { lockConnectorInstanceId: repair.connectorInstanceId }
  );
}

async function repairDraft(system: SystemScope, row: DraftRow, input: DraftHistoryRepairInput): Promise<boolean> {
  requireSystemScope(system);
  if (!(await hasHistory(system, row))) return false;
  const binding = parseBinding(row.source_binding_json);
  const [credential] = await rows<CredentialRow>(
    `SELECT status, COALESCE(rotated_at, captured_at) AS stored_at
     FROM connector_instance_credentials WHERE connector_instance_id = ? LIMIT 1`,
    [row.connector_instance_id]
  );
  const signInWorked = credential?.status === "active" && (await readRunThatReadData(system, row, credential.stored_at));
  const status = await decideStatus(system, row, binding.kind, credential !== undefined);
  const now = input.now?.() ?? new Date().toISOString();
  const repair: Repair = {
    binding: JSON.stringify({
      ...input.promoteBinding(binding, now),
      ...(status === "revoked" ? { revocation_reason: "connection_revoked" } : {}),
    }),
    connectorInstanceId: row.connector_instance_id,
    now,
    refuseCredential: credential?.status === "active" && !signInWorked,
    status,
  };
  return isPostgresStorageBackend() ? await writePostgres(system, repair) : writeSqlite(system, repair);
}

export async function repairDraftsWithHistory(
  system: SystemScope,
  input: DraftHistoryRepairInput
): Promise<DraftHistoryRepairSummary> {
  requireSystemScope(system);
  const drafts = await rows<DraftRow>(
    `SELECT connector_instance_id, connector_id, created_at, source_binding_json FROM connector_instances
     WHERE status = 'draft'${input.connectorInstanceId ? " AND connector_instance_id = ?" : ""}
     ORDER BY connector_instance_id`,
    input.connectorInstanceId ? [input.connectorInstanceId] : []
  );
  let failed = 0;
  let repaired = 0;
  for (const row of drafts) {
    try {
      if (await repairDraft(system, row, input)) repaired += 1;
    } catch (err) {
      // One row that cannot be repaired must not keep the server from starting. The next start tries it again.
      failed += 1;
      input.logger?.warn(
        { connector_instance_id: row.connector_instance_id, err: err instanceof Error ? err.message : String(err) },
        "could not restore a source that holds history from set-up"
      );
    }
  }
  return { examined: drafts.length, failed, repaired };
}
