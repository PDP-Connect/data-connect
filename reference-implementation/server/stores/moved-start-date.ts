// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { type PersonScope, postgresPersonConnectionFilter } from "../person-scope.ts";

interface Client {
  query: (sql: string, params: readonly unknown[]) => Promise<{ readonly rows: readonly { readonly run_id?: string }[] }>;
}

/** Refuses to move a start date back while a run is active: the run would save its old positions back. */
export function assertNoActiveRun(row: { readonly run_id?: string } | undefined): void {
  if (row) {
    throw Object.assign(new Error("This source is syncing. Stop the sync or wait for it, then change the date again."), {
      active_run_id: row.run_id,
      code: "connection_run_active",
    });
  }
}

/** Removes the positions of a person's connection, but not its start date, inside the caller's transaction. */
export async function removePostgresPositions(
  client: Client,
  person: PersonScope,
  connectorInstanceId: string
): Promise<void> {
  const own = postgresPersonConnectionFilter(person, 2);
  const active = await client.query(
    `SELECT run_id FROM controller_active_runs WHERE connector_instance_id = $1 AND ${own.sql}`,
    [connectorInstanceId, own.param]
  );
  assertNoActiveRun(active.rows[0]);
  await client.query(
    `DELETE FROM connector_state
      WHERE connector_instance_id = $1 AND stream <> '$collection_scope' AND ${own.sql}`,
    [connectorInstanceId, own.param]
  );
}
