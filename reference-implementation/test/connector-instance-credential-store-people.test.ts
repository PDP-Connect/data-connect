// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { getDb } from "../server/db.ts";
import {
  personScopeFromCheckedSubject,
  systemScope,
} from "../server/person-scope.ts";
import {
  isPostgresStorageBackend,
  postgresQuery,
} from "../server/postgres-storage.ts";
import {
  CREDENTIAL_ENCRYPTION_KEY_ENV,
} from "../server/stores/credential-encryption.ts";
import {
  createPostgresConnectorInstanceCredentialStore,
  createSqliteConnectorInstanceCredentialStore,
} from "../server/stores/connector-instance-credential-store.ts";
import { eachBackend } from "./helpers/people/both-backends.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const NOW = "2026-12-08T12:00:00.000Z";
const LATER = "2026-12-08T12:05:00.000Z";
const CONNECTOR = "cred_store_people_connector";
const CONNECTION_A = "cred_store_people_conn_a";
const CONNECTION_B = "cred_store_people_conn_b";
const SECRET_A = "secret-for-person-a-do-not-use";
const SECRET_B = "secret-for-person-b-do-not-use";
const TEST_KEY = "test-cred-people-key-do-not-use";

const PERSON_A = personScopeFromCheckedSubject("cred_people_person_a", "owner_session");
const PERSON_B = personScopeFromCheckedSubject("cred_people_person_b", "owner_session");
const SYSTEM = systemScope("credential store people test");

if (process.env.PDPP_TEST_PROFILE === "postgres") {
  assert.ok(
    configuredPostgresTestUrl,
    "the PostgreSQL profile requires a PostgreSQL test database",
  );
}

function credentialEnv(): NodeJS.ProcessEnv {
  return { ...process.env, [CREDENTIAL_ENCRYPTION_KEY_ENV]: TEST_KEY };
}

function createStore() {
  const env = credentialEnv();
  return isPostgresStorageBackend()
    ? createPostgresConnectorInstanceCredentialStore({ env })
    : createSqliteConnectorInstanceCredentialStore({ env });
}

async function seedConnections(): Promise<void> {
  if (isPostgresStorageBackend()) {
    await postgresQuery(
      "INSERT INTO connectors(connector_id, manifest) VALUES ($1, '{}'::jsonb) ON CONFLICT DO NOTHING",
      [CONNECTOR],
    );
    for (const [connId, scope] of [
      [CONNECTION_A, PERSON_A],
      [CONNECTION_B, PERSON_B],
    ] as const) {
      await postgresQuery(
        `INSERT INTO connector_instances(
           connector_instance_id, connector_id, owner_subject_id,
           status, source_kind, source_binding_key, display_name,
           manifest_generation, created_at, updated_at
         ) VALUES ($1, $2, $3, 'active', 'account', $1, $1, 1, $4, $4)
         ON CONFLICT DO NOTHING`,
        [connId, CONNECTOR, scope.personId, NOW],
      );
    }
  } else {
    const db = getDb();
    db.prepare(
      "INSERT OR IGNORE INTO connectors(connector_id, manifest, created_at) VALUES (?, '{}', ?)",
    ).run(CONNECTOR, NOW);
    for (const [connId, scope] of [
      [CONNECTION_A, PERSON_A],
      [CONNECTION_B, PERSON_B],
    ] as const) {
      db.prepare(
        `INSERT OR IGNORE INTO connector_instances(
           connector_instance_id, connector_id, owner_subject_id,
           status, source_kind, source_binding_key, display_name,
           manifest_generation, created_at, updated_at
         ) VALUES (?, ?, ?, 'active', 'account', ?, ?, 1, ?, ?)`,
      ).run(connId, CONNECTOR, scope.personId, connId, connId, NOW, NOW);
    }
  }
}

async function readCredentialRows(): Promise<unknown[]> {
  const sql =
    "SELECT connector_instance_id, owner_subject_id, status FROM connector_instance_credentials ORDER BY connector_instance_id";
  return isPostgresStorageBackend()
    ? (await postgresQuery(sql)).rows
    : getDb().prepare(sql).all();
}

eachBackend(
  "credential store delete cannot remove another person's credential",
  async () => {
    await seedConnections();
    const store = createStore();
    await store.capture({ connectorInstanceId: CONNECTION_A, ownerSubjectId: PERSON_A.personId, credentialKind: "api_key", secret: SECRET_A, now: NOW });
    await store.capture({ connectorInstanceId: CONNECTION_B, ownerSubjectId: PERSON_B.personId, credentialKind: "api_key", secret: SECRET_B, now: NOW });

    const before = await readCredentialRows();
    assert.equal(before.length, 2);

    // Person B attempts to delete Person A's credential row.
    await store.delete(PERSON_B, CONNECTION_A);

    // Person A's credential must be unchanged.
    const after = await readCredentialRows();
    assert.deepEqual(after, before);
  },
);

eachBackend(
  "credential store revoke cannot revoke another person's credential",
  async () => {
    await seedConnections();
    const store = createStore();
    await store.capture({ connectorInstanceId: CONNECTION_A, ownerSubjectId: PERSON_A.personId, credentialKind: "api_key", secret: SECRET_A, now: NOW });

    const before = await readCredentialRows();
    assert.equal(before.length, 1);

    // Person B attempts to revoke Person A's credential.
    await store.revoke({ scope: PERSON_B, connectorInstanceId: CONNECTION_A, now: LATER });

    // Person A's credential status must be unchanged (still active).
    const after = await readCredentialRows();
    assert.deepEqual(after, before);
  },
);

eachBackend(
  "credential store markRejected cannot mark another person's credential rejected",
  async () => {
    await seedConnections();
    const store = createStore();
    await store.capture({ connectorInstanceId: CONNECTION_A, ownerSubjectId: PERSON_A.personId, credentialKind: "api_key", secret: SECRET_A, now: NOW });

    const before = await readCredentialRows();
    assert.equal(before.length, 1);

    // Person B attempts to mark Person A's credential as rejected.
    await store.markRejected({ scope: PERSON_B, connectorInstanceId: CONNECTION_A, rejectedAt: LATER, reason: "test isolation" });

    // Person A's credential must be unchanged (still active).
    const after = await readCredentialRows();
    assert.deepEqual(after, before);
  },
);

eachBackend(
  "credential store markActiveRejectedForLostCredentialKey requires SystemScope",
  async () => {
    await seedConnections();
    const store = createStore();
    await store.capture({ connectorInstanceId: CONNECTION_A, ownerSubjectId: PERSON_A.personId, credentialKind: "api_key", secret: SECRET_A, now: NOW });

    // SystemScope is required; a PersonScope must throw.
    await assert.rejects(
      () => store.markActiveRejectedForLostCredentialKey({ scope: PERSON_A as unknown as typeof SYSTEM, now: LATER }),
      TypeError,
    );

    // SystemScope is accepted and all active credentials are rejected.
    const changed = await store.markActiveRejectedForLostCredentialKey({ scope: SYSTEM, now: LATER });
    assert.ok(changed >= 1);

    const rows = await readCredentialRows();
    assert.ok(
      rows.every((row) => (row as { status: string }).status === "rejected"),
      "all active credentials should be rejected",
    );
  },
);
