// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import {
  bootstrapPostgresSchema,
  closePostgresStorage,
  getPostgresPool,
  initPostgresStorage,
} from "../server/postgres-storage.ts";
import { makeDefaultAccountConnectorInstanceId } from "../server/stores/connector-instance-store.ts";
import { createPostgresConnectorStateStore } from "../server/stores/connector-state-store.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const url = dedicatedPostgresTestUrl(configuredPostgresTestUrl);

for (const multiplePeople of [false, true]) {
  test(`Postgres legacy state backfill with ${multiplePeople ? "two people" : "one person"}`, {
    skip: url ? false : "dedicated PDPP_TEST_POSTGRES_URL unset",
  }, async () => {
    if (!url) throw new Error("Postgres test URL required");
    await withTemporaryPostgresDatabase(
      {
        connectionString: url,
        databaseName: `pdpp_people_backfill_${process.pid}_${multiplePeople ? 2 : 1}`,
        closeConnections: closePostgresStorage,
      },
      async (databaseUrl) => {
        await initPostgresStorage({ backend: "postgres", databaseUrl });
        const pool = getPostgresPool();
        const instanceId = makeDefaultAccountConnectorInstanceId("owner_local", "backfill-test");
        await pool.query("INSERT INTO connectors(connector_id, manifest) VALUES ('backfill-test', '{}'::jsonb)");
        await pool.query(
          `INSERT INTO connector_instances
        (connector_instance_id, owner_subject_id, connector_id, display_name, source_kind, source_binding_key, created_at, updated_at)
        VALUES ($1, 'owner_local', 'backfill-test', 'A', 'account', 'a', '2026-01-01', '2026-01-01')`,
          [instanceId]
        );
        await pool.query(
          "INSERT INTO people(person_id, subject_id, name, created_at) VALUES ('a', 'owner_local', 'A', 1)"
        );
        if (multiplePeople)
          await pool.query(
            "INSERT INTO people(person_id, subject_id, name, created_at) VALUES ('b', 'person_b', 'B', 1)"
          );
        await pool.query(`DROP TABLE connector_state;
        CREATE TABLE connector_state (connector_id TEXT NOT NULL, stream TEXT NOT NULL, state_json JSONB NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(connector_id, stream));
        INSERT INTO connector_state VALUES ('backfill-test', 'messages', '{"cursor":"person-b"}', '2026-01-01')`);
        await bootstrapPostgresSchema();
        const result = await pool.query<{ connector_instance_id: string }>(
          "SELECT connector_instance_id FROM connector_state WHERE connector_id = 'backfill-test'"
        );
        assert.equal(result.rows.length, 1);
        const visible = await createPostgresConnectorStateStore().getState({
          connectorId: "backfill-test",
          connectorInstanceId: instanceId,
        });
        if (multiplePeople) {
          assert.notEqual(result.rows[0]?.connector_instance_id, instanceId);
          assert.deepEqual(visible.state, {});
        } else {
          assert.equal(result.rows[0]?.connector_instance_id, instanceId);
          assert.deepEqual(visible.state, { messages: { cursor: "person-b" } });
        }
      }
    );
  });
}
