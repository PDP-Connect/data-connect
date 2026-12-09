// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Real-PostgreSQL parity for the registry a connector's sign-in is judged
 * against: the definitions registered on the server are read from PostgreSQL
 * and a definition that shares a saved app with them must sign in at the same
 * addresses. The SQLite path runs in provider-sign-in-values-server.test.ts.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { providerSignInRegistry } from "../server/auth.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import {
  assertProviderSignInValues,
  providerSignInRefusalFromRegistry,
  type SignInDefinitionLike,
} from "../server/provider-auth/provider-sign-in-values.ts";
import { dedicatedPostgresTestUrl } from "./helpers/dedicated-postgres-test-url.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";
import { readShippedManifests } from "./helpers/shipped-manifests.ts";

const POSTGRES_URL = dedicatedPostgresTestUrl(configuredPostgresTestUrl);
const POSTGRES_SKIP = POSTGRES_URL ? false : "PDPP_TEST_POSTGRES_URL unset";
const KEYS = ["sign-in-pg-first", "sign-in-pg-second"] as const;
const GROUP = "sign-in-pg-app";

function definition(key: string, host: string): { capabilities: { auth: Record<string, unknown> }; connector_id?: string; connector_key?: string; manifest_uri?: string | undefined } {
  const entry = readShippedManifests().find((candidate) => candidate.file === "google_calendar.json");
  assert.ok(entry);
  const manifest = structuredClone(entry.manifest) as { capabilities: { auth: Record<string, unknown> }; connector_id?: string; connector_key?: string; manifest_uri?: string | undefined };
  manifest.connector_id = key;
  manifest.connector_key = key;
  manifest.manifest_uri = undefined;
  manifest.capabilities.auth = {
    ...manifest.capabilities.auth,
    authorization_url: `https://${host}/authorize`,
    deployment_config: [{ logical_key: "client_id" }, { logical_key: "client_secret", secret: true }],
    provider_identity_group: GROUP,
    token_url: `https://${host}/token`,
  };
  return manifest;
}

async function cleanup(): Promise<void> {
  await postgresQuery("DELETE FROM connectors WHERE connector_id = ANY($1)", [KEYS]);
}

test("real PostgreSQL: a definition must sign in at the addresses of the registered definitions it shares a saved app with", {
  skip: POSTGRES_SKIP,
}, async () => {
  assert.ok(POSTGRES_URL);
  await initPostgresStorage({ backend: "postgres", databaseUrl: POSTGRES_URL });
  try {
    await cleanup();
    await postgresQuery("INSERT INTO connectors(connector_id, manifest, created_at) VALUES ($1, $2::jsonb, $3)", [
      KEYS[0],
      JSON.stringify(definition(KEYS[0], "sign-in.example.test")),
      "2026-12-09T00:00:00.000Z",
    ]);

    const registered = await providerSignInRegistry.loadRegistered();
    assert.ok(registered.some((other) => (other as { connector_key?: string }).connector_key === KEYS[0]));

    const sameAddresses = definition(KEYS[1], "sign-in.example.test") as SignInDefinitionLike;
    assert.equal(await providerSignInRefusalFromRegistry(sameAddresses, providerSignInRegistry), null);

    const otherAddresses = definition(KEYS[1], "elsewhere.example.test") as SignInDefinitionLike;
    assert.ok(await providerSignInRefusalFromRegistry(otherAddresses, providerSignInRegistry));
    await assert.rejects(() => assertProviderSignInValues(otherAddresses, providerSignInRegistry), {
      code: "invalid_request",
    });
  } finally {
    await cleanup();
    await closePostgresStorage();
  }
});
