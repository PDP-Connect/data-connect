// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Seeds registered connections for the person-scoped detail-gap read tests; works on either backend. */

import { getDb } from "../../../server/db.ts";
import { isPostgresStorageBackend, postgresQuery } from "../../../server/postgres-storage.ts";

export const GAP_TEST_CONNECTOR = "test.connector";

async function exec(sql: string, params: unknown[]): Promise<void> {
  if (isPostgresStorageBackend()) {
    let index = 0;
    await postgresQuery(
      sql.replace(/\?/gu, () => `$${++index}`),
      params
    );
    return;
  }
  getDb()
    .prepare(sql)
    .run(...params);
}

export async function addGapTestConnection(id: string, owner: string): Promise<void> {
  await exec(`INSERT INTO connectors(connector_id, manifest) VALUES(?, ?) ON CONFLICT (connector_id) DO NOTHING`, [
    GAP_TEST_CONNECTOR,
    JSON.stringify({ connector_id: GAP_TEST_CONNECTOR, streams: [{ name: "messages" }] }),
  ]);
  await exec(
    `INSERT INTO connector_instances(connector_instance_id, owner_subject_id, connector_id, display_name,
       source_kind, source_binding_key, created_at, updated_at)
     VALUES(?, ?, ?, 'Test', 'account', ?, '2026-01-01', '2026-01-01')`,
    [id, owner, GAP_TEST_CONNECTOR, `binding-${id}`]
  );
}
