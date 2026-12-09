// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { randomUUID } from "node:crypto";
import { writeTransaction } from "../lib/db.ts";
import { connectorLifecycleDataDir, withConnectorLifecycleLock } from "./connector-lifecycle-lock.ts";
import { lockConnectorManifestPublication } from "./connector-manifest-write-fence.ts";
import { getDb } from "./db.ts";
import { isPostgresStorageBackend, type PostgresTransactionClient, postgresQuery, withPostgresTransaction } from "./postgres-storage.ts";

export type ConnectorDefinitionOrigin = "shipped" | "added_on_server" | "unknown";
type WrittenOrigin = Exclude<ConnectorDefinitionOrigin, "unknown">;
export type ConnectorDefinitionFacts = { origin: ConnectorDefinitionOrigin; removal?: "available" | "in_use" };
export type DefinitionRemovalRange = { readonly from: string | null; readonly before: string | null };
export interface DefinitionRemovalActivity {
  readonly id: string;
  readonly actor_name: string;
  readonly display_name: string;
  readonly occurred_at: string;
}
export type RemoveConnectorDefinitionResult =
  | { readonly kind: "removed"; readonly connectorId: string; readonly displayName: string }
  | { readonly kind: "not_found" | "included" | "in_use" | "not_admin" };
type DefinitionRow = { connector_id: string; manifest: unknown };
type FactRow = { connector_id: string; origin: WrittenOrigin | null; in_use: boolean | number };
type ActorRow = { person_id: string };

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function parsedManifest(value: unknown): Record<string, unknown> | null {
  try { return object(typeof value === "string" ? JSON.parse(value) : value); }
  catch { return null; }
}

export function manifestProviderIdentityGroup(value: unknown): string | null {
  const auth = object(object(parsedManifest(value)?.capabilities)?.auth);
  const group = auth?.provider_identity_group;
  return typeof group === "string" ? group.trim() || null : null;
}

/** Unknown or shared ownership is never a reason to remove settings. */
export function exclusiveProviderDefinition(rows: readonly DefinitionRow[], group: string): string | null {
  const uses = rows.filter((row) => {
    const manifest = parsedManifest(row.manifest);
    // An unreadable row might use any group, so it prevents an exclusive claim.
    return !manifest || (manifestProviderIdentityGroup(manifest) ?? row.connector_id) === group;
  });
  const first = uses[0];
  return first && uses.length === 1 && manifestProviderIdentityGroup(first.manifest) === group ? first.connector_id : null;
}

/** Serialize provenance, manifest publication and proof of exclusive settings ownership. */
export async function lockConnectorDefinitionOwnership(client: PostgresTransactionClient): Promise<void> {
  await client.query("SELECT pg_advisory_xact_lock(hashtext('connector_source_ownership'))");
}

export function recordDefinitionOriginSqlite(connectorId: string, origin: WrittenOrigin): void {
  getDb().prepare(`INSERT INTO connector_definition_origins(connector_id, origin) VALUES(?, ?)
    ON CONFLICT(connector_id) DO UPDATE SET origin=excluded.origin`).run(connectorId, origin);
}

export async function recordDefinitionOriginPostgres(client: PostgresTransactionClient, connectorId: string, origin: WrittenOrigin): Promise<void> {
  await client.query(`INSERT INTO connector_definition_origins(connector_id, origin) VALUES($1, $2)
    ON CONFLICT(connector_id) DO UPDATE SET origin=excluded.origin`, [connectorId, origin]);
}

// No record or credential values are read. Pending imports and persisted releases also keep
// us from cascading another feature's rows on a definition removal.
const IN_USE = `(
  EXISTS(SELECT 1 FROM connector_instances WHERE connector_id=c.connector_id)
  OR EXISTS(SELECT 1 FROM manual_import_sets WHERE connector_id=c.connector_id)
  OR EXISTS(SELECT 1 FROM manual_upload_artifacts WHERE connector_id=c.connector_id)
  OR EXISTS(SELECT 1 FROM acquisition_batches WHERE connector_id=c.connector_id)
  OR EXISTS(SELECT 1 FROM connector_installs WHERE connector_id=c.connector_id)
  OR EXISTS(SELECT 1 FROM connector_activations WHERE connector_id=c.connector_id)
)`;

function factsSql(admin: boolean): string {
  return `SELECT c.connector_id, o.origin, ${admin ? IN_USE : "FALSE"} AS in_use
    FROM connectors c LEFT JOIN connector_definition_origins o ON o.connector_id=c.connector_id`;
}

export async function listConnectorDefinitionFacts(admin: boolean): Promise<ReadonlyMap<string, ConnectorDefinitionFacts>> {
  const sql = factsSql(admin);
  const rows = isPostgresStorageBackend() ? (await postgresQuery<FactRow>(sql)).rows : getDb().prepare(sql).all<FactRow>();
  return new Map(rows.map((row) => {
    const origin = row.origin ?? "unknown";
    return [row.connector_id, {
      origin,
      ...(admin && origin !== "shipped" ? { removal: row.in_use ? "in_use" as const : "available" as const } : {}),
    }];
  }));
}

function removalRefusal(facts: FactRow | undefined): RemoveConnectorDefinitionResult | null {
  if (!facts) return { kind: "not_found" };
  if (facts.origin === "shipped") return { kind: "included" };
  if (facts.in_use) return { kind: "in_use" };
  return null;
}

function displayName(row: DefinitionRow): string {
  const manifest = parsedManifest(row.manifest);
  const name = manifest?.display_name ?? manifest?.name;
  return typeof name === "string" && name.trim() ? name.trim().slice(0, 200) : row.connector_id;
}

const ACTIVE_ADMIN = "is_admin=1 AND paused_at IS NULL AND removed_at IS NULL AND purged_at IS NULL";

function removeSqlite(connectorId: string, subjectId: string): RemoveConnectorDefinitionResult {
  return writeTransaction(() => {
    const db = getDb();
    const actor = db.prepare(`SELECT person_id FROM people WHERE subject_id=? AND ${ACTIVE_ADMIN}`).get<ActorRow>(subjectId);
    if (!actor) return { kind: "not_admin" };
    const refusal = removalRefusal(db.prepare(`${factsSql(true)} WHERE c.connector_id=?`).get<FactRow>(connectorId));
    if (refusal) return refusal;
    const row = db.prepare("SELECT connector_id, manifest FROM connectors WHERE connector_id=?").get<DefinitionRow>(connectorId);
    if (!row) return { kind: "not_found" };
    const group = manifestProviderIdentityGroup(row.manifest);
    if (group && exclusiveProviderDefinition(db.prepare("SELECT connector_id, manifest FROM connectors").all<DefinitionRow>(), group) === connectorId) {
      db.prepare(`DELETE FROM provider_app_config WHERE identity_group=? AND logical_key IN (
        SELECT logical_key FROM connector_definition_app_settings WHERE connector_id=? AND identity_group=?
      )`).run(group, connectorId, group);
    }
    db.prepare("DELETE FROM connectors WHERE connector_id=?").run(connectorId);
    const name = displayName(row);
    db.prepare("INSERT INTO connector_definition_removals(id, actor_person_id, display_name, occurred_at) VALUES(?, ?, ?, ?)")
      .run(randomUUID(), actor.person_id, name, new Date().toISOString());
    return { kind: "removed", connectorId, displayName: name };
  });
}

async function removePostgres(client: PostgresTransactionClient, connectorId: string, subjectId: string): Promise<RemoveConnectorDefinitionResult> {
  await lockConnectorDefinitionOwnership(client);
  await lockConnectorManifestPublication(client, connectorId);
  const actor = (await client.query<ActorRow>(`SELECT person_id FROM people WHERE subject_id=$1 AND ${ACTIVE_ADMIN} FOR SHARE`, [subjectId])).rows[0];
  if (!actor) return { kind: "not_admin" };
  // A racing connection insert must take a compatible connector FK lock.
  // It either commits first and is counted, or cannot insert the removed key.
  const row = (await client.query<DefinitionRow>("SELECT connector_id, manifest FROM connectors WHERE connector_id=$1 FOR UPDATE", [connectorId])).rows[0];
  if (!row) return { kind: "not_found" };
  const refusal = removalRefusal((await client.query<FactRow>(`${factsSql(true)} WHERE c.connector_id=$1`, [connectorId])).rows[0]);
  if (refusal) return refusal;
  const group = manifestProviderIdentityGroup(row.manifest);
  if (group && exclusiveProviderDefinition((await client.query<DefinitionRow>("SELECT connector_id, manifest FROM connectors")).rows, group) === connectorId) {
    await client.query(`DELETE FROM provider_app_config WHERE identity_group=$1 AND logical_key IN (
      SELECT logical_key FROM connector_definition_app_settings WHERE connector_id=$2 AND identity_group=$1
    )`, [group, connectorId]);
  }
  await client.query("DELETE FROM connectors WHERE connector_id=$1", [connectorId]);
  const name = displayName(row);
  await client.query("INSERT INTO connector_definition_removals(id, actor_person_id, display_name, occurred_at) VALUES($1, $2, $3, $4)",
    [randomUUID(), actor.person_id, name, new Date().toISOString()]);
  return { kind: "removed", connectorId, displayName: name };
}

export async function removeConnectorDefinition(connectorId: string, subjectId: string): Promise<RemoveConnectorDefinitionResult> {
  return withConnectorLifecycleLock(connectorLifecycleDataDir(), connectorId, async () =>
    isPostgresStorageBackend()
      ? withPostgresTransaction((client) => removePostgres(client, connectorId, subjectId))
      : removeSqlite(connectorId, subjectId)
  );
}

export async function listConnectorDefinitionRemovals({ from, before }: DefinitionRemovalRange): Promise<DefinitionRemovalActivity[]> {
  const query = (lower: string, upper: string) => `SELECT r.id, COALESCE(p.name, 'A former admin') AS actor_name, r.display_name, r.occurred_at
    FROM connector_definition_removals r LEFT JOIN people p ON p.person_id=r.actor_person_id AND p.purged_at IS NULL
    WHERE (${lower} IS NULL OR r.occurred_at>=${lower}) AND (${upper} IS NULL OR r.occurred_at<${upper})
    ORDER BY r.occurred_at DESC, r.id DESC LIMIT 100`;
  return isPostgresStorageBackend()
    ? (await postgresQuery<DefinitionRemovalActivity>(query("$1::text", "$2::text"), [from, before])).rows
    // The SQLite driver binds positional arguments only to anonymous slots.
    // Each optional date is used twice in the shared predicate.
    : getDb().prepare(query("?", "?")).all<DefinitionRemovalActivity>(from, from, before, before);
}
