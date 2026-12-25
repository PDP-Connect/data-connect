// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { MAX_PAGE_LIMIT, getMany } from "../../lib/db.ts";
import { jsonObject } from "../../lib/app-access.ts";
import type { OwnerGrantRecord } from "../../operations/as-owner-endings/index.ts";
import { type PersonScope, requirePersonScope } from "../person-scope.ts";
import { isPostgresStorageBackend, postgresQuery } from "../postgres-storage.ts";
import { referenceQueries } from "../queries/index.ts";
import { readOwnerGrantLifecycles } from "./grant-lifecycle-storage.ts";

type Row = {
  grant_id: string;
  client_id: string;
  issued_at: string;
  access_mode: string;
  status: string;
  grant_json: unknown;
  metadata_json: unknown;
  package_id: string | null;
};

const text = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value : null);

/**
 * Every grant of one owner with what is recorded about its ending. The set is complete or the read fails: an owner
 * who ends an app's access must see each grant that access covers.
 */
export async function listOwnerGrantsForEnding(scope: PersonScope): Promise<readonly OwnerGrantRecord[]> {
  const { personId } = requirePersonScope(scope);
  const query = referenceQueries.authGrantsListForEnding;
  let rows: readonly Row[];
  if (isPostgresStorageBackend()) {
    const sql = query.sql.replace("subject_id = ?", "subject_id = $1").replace("LIMIT ?", "LIMIT $2");
    rows = (await postgresQuery<Row>(sql, [personId, MAX_PAGE_LIMIT + 1])).rows;
    if (rows.length > MAX_PAGE_LIMIT) throw new Error("Owner grant list exceeds the read bound");
  } else {
    const page = getMany<Row>(query, [personId], { limit: MAX_PAGE_LIMIT });
    if (page.truncated) throw new Error("Owner grant list exceeds the read bound");
    rows = page.rows;
  }
  const lifecycles = await readOwnerGrantLifecycles(rows.map((row) => row.grant_id), scope);
  return rows.map((row) => {
    const grant = jsonObject(row.grant_json);
    const retention = jsonObject(grant.retention);
    const maxDuration = text(retention.max_duration);
    const lifecycle = lifecycles.get(row.grant_id);
    return {
      grant_id: row.grant_id,
      client_id: row.client_id,
      client_name: text(jsonObject(row.metadata_json).client_name),
      package_id: row.package_id,
      source_id: text(jsonObject(grant.source).id),
      purpose_code: text(grant.purpose_code),
      issued_at: row.issued_at,
      access_mode: row.access_mode,
      // A grant revoked before this server kept endings has none on record, but every read refuses it.
      read_state: row.status === "revoked" && (lifecycle?.read_state ?? "unknown") === "unknown" ? "revoked" : lifecycle?.read_state ?? "unknown",
      ended_at: lifecycle?.ended_at ?? null,
      retention: maxDuration === null ? null : { max_duration: maxDuration, on_expiry: text(retention.on_expiry) },
      erasure: lifecycle?.erasure ?? null,
      disposition: lifecycle?.disposition ?? null,
    };
  });
}
