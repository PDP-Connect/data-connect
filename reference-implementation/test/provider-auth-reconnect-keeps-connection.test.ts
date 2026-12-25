// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Connecting an account again, when that account already has a working connection, keeps the working connection
 * until the new sign-in has saved its tokens.
 *
 * Risk: the second sign-in marks the existing connection unfinished before it saves the new tokens. If saving
 * fails, the owner's working connection stays unfinished and stops collecting.
 *
 * A sign-in that finds several accounts connects each on its own and says how many were connected when one fails.
 *
 * A new connection takes the default schedule of the connector release its sign-in started with, even when the
 * connector is updated while the connection is being saved.
 *
 * Oracle: the real server, connection store and credential store, on SQLite and on PostgreSQL, with the provider
 * replaced by a test double. The first sign-in saves its tokens in the real credential store; the second stops
 * between its two writes: after the connection's account details are written, before its tokens are. The
 * connection and its stored tokens are read from the stores after each sign-in.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { signInReturnsToConnection } from "../server/connection-setup-plan.ts";
import { closeDb } from "../server/db.ts";
import { startServer } from "../server/index.ts";
import { closePostgresStorage } from "../server/postgres-storage.ts";
import {
  createRequestConnectorInstanceCredentialStore,
  createRequestConnectorInstanceStore,
} from "../server/request-store-factories.ts";
import type { ProviderAuthExchanger } from "../server/routes/ref-provider-auth.ts";
import { closeTestServer } from "./helpers/close-test-server.ts";
import { withFixtureSourceDeclaration } from "./helpers/fixture-source-declaration.ts";
import { installReleasesForServer, reinstallReleasesForServer } from "./helpers/installed-collection-profiles.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

process.env.PDPP_CREDENTIAL_ENCRYPTION_KEY ??= "test reconnect credential encryption key";

const OWNER = "owner_local";

function providerManifest(connectorKey: string): Record<string, unknown> {
  return withFixtureSourceDeclaration(
    {
      capabilities: {
        auth: { deployment_config: ["TEST_RECONNECT_CLIENT_ID", "TEST_RECONNECT_CLIENT_SECRET"], kind: "oauth" },
        proven: { provider_auth_lifecycle: true },
        refresh_policy: {
          background_safe: true,
          interaction_posture: "credentials",
          rationale: "Synthetic provider can refresh with stored OAuth tokens.",
          recommended_interval_seconds: 900,
          recommended_mode: "automatic",
        },
      },
      connector_id: connectorKey,
      connector_key: connectorKey,
      display_name: "Reconnect Provider",
      manifest_uri: `https://sources.example/${connectorKey}`,
      protocol_version: "0.1.0",
      runtime_requirements: { bindings: { network: { required: true } } },
      setup: { modality: "provider_authorization" },
      streams: [
        {
          name: "items",
          primary_key: ["id"],
          schema: { properties: { id: { type: "string" } }, required: ["id"], type: "object" },
          selection: { fields: true, resources: true },
          semantics: "mutable_state",
        },
      ],
      version: "1.0.0",
    },
    { sourceId: `https://sources.example/${connectorKey}` }
  ) as Record<string, unknown>;
}

const FIRST_TOKENS = "first-sign-in-tokens";

/**
 * A provider double: every sign-in returns the same account, under a new name each time. The first sign-in saves
 * its tokens in the real credential store; from the second on, the token save stops before it writes.
 */
function providerDouble(): { exchanger: ProviderAuthExchanger; states: string[] } {
  const states: string[] = [];
  let saves = 0;
  const exchanger: ProviderAuthExchanger = {
    exchangeCode: ({ code }) => ({ accessToken: `token-${code}`, tokenKind: "bearer" }),
    initiateAuthorization: ({ state }) => {
      states.push(state);
      return { authorizationUrl: `https://provider.example/authorize?state=${state}` };
    },
    runInventoryOrTest: () => [{ accountId: "account-1", displayLabel: `owner ${states.length}` }],
    storeTokens: async ({ connectorInstanceId, now, ownerSubjectId }) => {
      saves += 1;
      if (saves > 1) {
        throw new Error("the app stopped before the token write");
      }
      await createRequestConnectorInstanceCredentialStore().capture({
        connectorInstanceId,
        credentialKind: "secret_bundle",
        now,
        ownerSubjectId,
        secret: FIRST_TOKENS,
      });
    },
  };
  return { exchanger, states };
}

async function signIn(asUrl: string, connectorKey: string, states: string[]): Promise<number> {
  const started = await fetch(`${asUrl}/_ref/connectors/${connectorKey}/provider-auth-initiate`, { method: "POST" });
  assert.equal(started.status, 201, await started.text());
  const state = states.at(-1) ?? "";
  const finished = await fetch(`${asUrl}/_ref/provider-auth/callback?code=c${states.length}&state=${encodeURIComponent(state)}`);
  await finished.text();
  return finished.status;
}

async function runReconnect(
  name: string,
  databaseUrl?: string,
  state: "active" | "paused" | "revoked" = "active"
): Promise<void> {
  const connectorKey = `reconnect-${name}-${state}-${Date.now()}`;
  const manifest = providerManifest(connectorKey);
  const previousEnv = { id: process.env.TEST_RECONNECT_CLIENT_ID, secret: process.env.TEST_RECONNECT_CLIENT_SECRET };
  process.env.TEST_RECONNECT_CLIENT_ID = "client-id";
  process.env.TEST_RECONNECT_CLIENT_SECRET = "client-secret";
  const uninstall = await installReleasesForServer([manifest]);
  const { exchanger, states } = providerDouble();
  const server = await startServer({
    asPort: 0,
    autoEnrollEligibleSchedules: false,
    ...(databaseUrl ? { databaseUrl, storageBackend: "postgres" as const } : {}),
    dbPath: ":memory:",
    ownerAuthPassword: "",
    ownerAuthSubjectId: OWNER,
    providerAuthExchanger: exchanger,
    quiet: true,
    rsPort: 0,
    startClientEventDeliveryWorker: false,
  });
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    const registered = await fetch(`${asUrl}/connectors`, {
      body: JSON.stringify(manifest),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    assert.equal(registered.status, 201, await registered.text());
    const connections = async () =>
      (await createRequestConnectorInstanceStore().listByOwner(OWNER)).filter(
        (connection: { connectorId: string }) => connection.connectorId === connectorKey
      );

    assert.equal(await signIn(asUrl, connectorKey, states), 201, "the first sign-in connects");
    const [first] = await connections();
    assert.equal(first?.status, "active");

    if (state !== "active") {
      await createRequestConnectorInstanceStore().updateStatus(String(first?.connectorInstanceId), {
        status: state,
        updatedAt: new Date().toISOString(),
      });
    }

    const failed = await signIn(asUrl, connectorKey, states);
    assert.notEqual(failed, 201, "the second sign-in reports that it failed");
    const after = await connections();
    assert.deepEqual(
      after.map((connection: { connectorInstanceId: string; displayName?: string | null; status: string }) => [
        connection.connectorInstanceId,
        connection.status,
        connection.displayName,
      ]),
      // Only a working connection takes the new account details before its tokens are saved.
      [[first?.connectorInstanceId, state, state === "active" ? "owner 2" : "owner 1"]],
      "the connection keeps its state, and is not put back to unfinished"
    );
    const credentials = createRequestConnectorInstanceCredentialStore();
    const stored = await credentials.getMetadata(String(first?.connectorInstanceId));
    assert.equal(stored?.fingerprint, credentials.fingerprintCandidate(FIRST_TOKENS), "the working tokens are kept");
  } finally {
    await closeTestServer(server);
    await closePostgresStorage();
    closeDb();
    uninstall();
    for (const [key, value] of [
      ["TEST_RECONNECT_CLIENT_ID", previousEnv.id],
      ["TEST_RECONNECT_CLIENT_SECRET", previousEnv.secret],
    ] as const) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

/** A provider double whose sign-in finds two accounts; saving the second account's tokens fails. */
function twoAccountDouble(): { exchanger: ProviderAuthExchanger; states: string[] } {
  const states: string[] = [];
  const exchanger: ProviderAuthExchanger = {
    exchangeCode: ({ code }) => ({ accessToken: `token-${code}`, tokenKind: "bearer" }),
    initiateAuthorization: ({ state }) => {
      states.push(state);
      return { authorizationUrl: `https://provider.example/authorize?state=${state}` };
    },
    runInventoryOrTest: () => [
      { accountId: "account-1", displayLabel: "first account" },
      { accountId: "account-2", displayLabel: "second account" },
    ],
    storeTokens: ({ sourceBinding }) => {
      if (JSON.stringify(sourceBinding ?? {}).includes("account-2")) {
        throw new Error("the second account's tokens could not be saved");
      }
    },
  };
  return { exchanger, states };
}

async function runTwoAccounts(name: string, databaseUrl?: string): Promise<void> {
  const connectorKey = `two-accounts-${name}-${Date.now()}`;
  const manifest = providerManifest(connectorKey);
  const previousEnv = { id: process.env.TEST_RECONNECT_CLIENT_ID, secret: process.env.TEST_RECONNECT_CLIENT_SECRET };
  process.env.TEST_RECONNECT_CLIENT_ID = "client-id";
  process.env.TEST_RECONNECT_CLIENT_SECRET = "client-secret";
  const uninstall = await installReleasesForServer([manifest]);
  const { exchanger, states } = twoAccountDouble();
  const server = await startServer({
    asPort: 0,
    autoEnrollEligibleSchedules: false,
    ...(databaseUrl ? { databaseUrl, storageBackend: "postgres" as const } : {}),
    dbPath: ":memory:",
    ownerAuthPassword: "",
    ownerAuthSubjectId: OWNER,
    providerAuthExchanger: exchanger,
    quiet: true,
    rsPort: 0,
    startClientEventDeliveryWorker: false,
  });
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    const registered = await fetch(`${asUrl}/connectors`, {
      body: JSON.stringify(manifest),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    assert.equal(registered.status, 201, await registered.text());
    const started = await fetch(`${asUrl}/_ref/connectors/${connectorKey}/provider-auth-initiate`, { method: "POST" });
    assert.equal(started.status, 201, await started.text());
    const finished = await fetch(
      `${asUrl}/_ref/provider-auth/callback?code=c1&state=${encodeURIComponent(states.at(-1) ?? "")}`
    );
    const body = (await finished.json()) as { error?: { code?: string; message?: string } };
    const connections = (await createRequestConnectorInstanceStore().listByOwner(OWNER)).filter(
      (connection: { connectorId: string }) => connection.connectorId === connectorKey
    );
    assert.deepEqual(
      connections.map((connection: { displayName?: string | null; status: string }) => [connection.displayName, connection.status]),
      [["first account", "active"]],
      "the first account is connected; the second is not listed"
    );
    assert.equal(finished.status, 500);
    assert.equal(body.error?.code, "provider_auth_accounts_incomplete", JSON.stringify(body));
    assert.match(String(body.error?.message), /^1 of 2 accounts was connected; the rest could not be saved/);
  } finally {
    await closeTestServer(server);
    await closePostgresStorage();
    closeDb();
    uninstall();
    for (const [key, value] of [
      ["TEST_RECONNECT_CLIENT_ID", previousEnv.id],
      ["TEST_RECONNECT_CLIENT_SECRET", previousEnv.secret],
    ] as const) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

/** A provider double whose token save installs an update of the connector that asks for a different schedule. */
function updatingDouble(update: Record<string, unknown>): { exchanger: ProviderAuthExchanger; states: string[] } {
  const states: string[] = [];
  const exchanger: ProviderAuthExchanger = {
    exchangeCode: ({ code }) => ({ accessToken: `token-${code}`, tokenKind: "bearer" }),
    initiateAuthorization: ({ state }) => {
      states.push(state);
      return { authorizationUrl: `https://provider.example/authorize?state=${state}` };
    },
    runInventoryOrTest: () => [{ accountId: "account-1", displayLabel: "owner" }],
    storeTokens: async () => {
      await reinstallReleasesForServer([update]);
    },
  };
  return { exchanger, states };
}

async function runScheduleFromRelease(name: string, databaseUrl?: string): Promise<void> {
  const connectorKey = `schedule-${name}-${Date.now()}`;
  const manifest = providerManifest(connectorKey);
  const update = structuredClone(manifest);
  update.version = "2.0.0";
  ((update.capabilities as Record<string, unknown>).refresh_policy as Record<string, unknown>).recommended_interval_seconds = 7200;
  const previousEnv = { id: process.env.TEST_RECONNECT_CLIENT_ID, secret: process.env.TEST_RECONNECT_CLIENT_SECRET };
  process.env.TEST_RECONNECT_CLIENT_ID = "client-id";
  process.env.TEST_RECONNECT_CLIENT_SECRET = "client-secret";
  const uninstall = await installReleasesForServer([manifest]);
  const { exchanger, states } = updatingDouble(update);
  const server = await startServer({
    asPort: 0,
    autoEnrollEligibleSchedules: false,
    ...(databaseUrl ? { databaseUrl, storageBackend: "postgres" as const } : {}),
    dbPath: ":memory:",
    ownerAuthPassword: "",
    ownerAuthSubjectId: OWNER,
    providerAuthExchanger: exchanger,
    quiet: true,
    rsPort: 0,
    startClientEventDeliveryWorker: false,
  });
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    const registered = await fetch(`${asUrl}/connectors`, {
      body: JSON.stringify(manifest),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    assert.equal(registered.status, 201, await registered.text());
    assert.equal(await signIn(asUrl, connectorKey, states), 201, "the sign-in connects");
    const schedules = (await (await fetch(`${asUrl}/_ref/schedules`)).json()) as {
      data: { connector_id?: string; interval_seconds?: number }[];
    };
    assert.deepEqual(
      schedules.data.filter((schedule) => schedule.connector_id === connectorKey).map((schedule) => schedule.interval_seconds),
      [900],
      "the schedule of the release the sign-in started with, not the update's"
    );
  } finally {
    await closeTestServer(server);
    await closePostgresStorage();
    closeDb();
    uninstall();
    for (const [key, value] of [
      ["TEST_RECONNECT_CLIENT_ID", previousEnv.id],
      ["TEST_RECONNECT_CLIENT_SECRET", previousEnv.secret],
    ] as const) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

test("a new connection takes the schedule of the release its sign-in started with, on SQLite", async () => {
  await runScheduleFromRelease("sqlite");
});

test(
  "a new connection takes the schedule of the release its sign-in started with, on PostgreSQL",
  { skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL is required" },
  async () => {
    assert.ok(configuredPostgresTestUrl);
    await runScheduleFromRelease("postgres", configuredPostgresTestUrl);
  }
);

test("a sign-in that connects one of two accounts says so, on SQLite", async () => {
  await runTwoAccounts("sqlite");
});

test(
  "a sign-in that connects one of two accounts says so, on PostgreSQL",
  { skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL is required" },
  async () => {
    assert.ok(configuredPostgresTestUrl);
    await runTwoAccounts("postgres", configuredPostgresTestUrl);
  }
);

test("a reconnect stopped between its two writes keeps the working connection and its tokens, on SQLite", async () => {
  await runReconnect("sqlite");
});

test(
  "a reconnect stopped between its two writes keeps the working connection and its tokens, on PostgreSQL",
  { skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL is required" },
  async () => {
    assert.ok(configuredPostgresTestUrl);
    await runReconnect("postgres", configuredPostgresTestUrl);
  }
);

for (const state of ["paused", "revoked"] as const) {
  test(`a ${state} connection stays ${state} when a new sign-in cannot be saved, on SQLite`, async () => {
    await runReconnect("sqlite", undefined, state);
  });

  test(
    `a ${state} connection stays ${state} when a new sign-in cannot be saved, on PostgreSQL`,
    { skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL is required" },
    async () => {
      assert.ok(configuredPostgresTestUrl);
      await runReconnect("postgres", configuredPostgresTestUrl, state);
    }
  );
}

test("signing in again returns to the same connection for everything but a provider account nobody vouches for", () => {
  const provider = providerManifest("returns-provider") as Parameters<typeof signInReturnsToConnection>[1];
  const network = { runtime_requirements: { bindings: { network: {} } } } as Parameters<typeof signInReturnsToConnection>[1];
  assert.equal(signInReturnsToConnection({ kind: "static_secret" }, network), true, "a saved key");
  assert.equal(signInReturnsToConnection({ kind: "browser_collector" }, network), true, "a browser sign-in");
  assert.equal(signInReturnsToConnection({ kind: "default_account" }, network), true, "no sign-in");
  const account = { account_id: "a", kind: "provider_auth_account" };
  assert.equal(signInReturnsToConnection({ ...account, account_id_verified: true }, provider), true);
  assert.equal(signInReturnsToConnection({ ...account, account_id_verified: false }, provider), false);
  assert.equal(signInReturnsToConnection(account, provider), false, "not said");
  assert.equal(signInReturnsToConnection({ kind: "default_account" }, provider), false, "not made by a sign-in");
});

test("a removed provider source stays removed until a sign-in is finished, and that sign-in brings the same one back", async () => {
  const connectorKey = `returns-${Date.now()}`;
  const manifest = providerManifest(connectorKey);
  const previousEnv = { id: process.env.TEST_RECONNECT_CLIENT_ID, secret: process.env.TEST_RECONNECT_CLIENT_SECRET };
  process.env.TEST_RECONNECT_CLIENT_ID = "client-id";
  process.env.TEST_RECONNECT_CLIENT_SECRET = "client-secret";
  const uninstall = await installReleasesForServer([manifest]);
  const states: string[] = [];
  const exchanger: ProviderAuthExchanger = {
    exchangeCode: ({ code }) => ({ accessToken: `token-${code}`, tokenKind: "bearer" }),
    initiateAuthorization: ({ state }) => {
      states.push(state);
      return { authorizationUrl: `https://provider.example/authorize?state=${state}` };
    },
    runInventoryOrTest: () => [
      { accountId: "account-1", displayLabel: "owner", sourceBinding: { account_id_verified: true } },
    ],
    storeTokens: () => {},
  };
  const server = await startServer({
    asPort: 0,
    autoEnrollEligibleSchedules: false,
    dbPath: ":memory:",
    ownerAuthPassword: "",
    ownerAuthSubjectId: OWNER,
    providerAuthExchanger: exchanger,
    quiet: true,
    rsPort: 0,
    startClientEventDeliveryWorker: false,
  });
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    const registered = await fetch(`${asUrl}/connectors`, {
      body: JSON.stringify(manifest),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    assert.equal(registered.status, 201, await registered.text());
    const connections = async () =>
      (await createRequestConnectorInstanceStore().listByOwner(OWNER)).filter(
        (connection: { connectorId: string }) => connection.connectorId === connectorKey
      );
    assert.equal(await signIn(asUrl, connectorKey, states), 201);
    const id = String((await connections())[0]?.connectorInstanceId);
    await createRequestConnectorInstanceStore().updateStatus(id, {
      status: "revoked",
      updatedAt: new Date().toISOString(),
    });

    const listed = (await (await fetch(`${asUrl}/_ref/connectors?connection=${id}`)).json()) as {
      data: { sign_in_returns_to_this_connection?: boolean }[];
    };
    assert.equal(listed.data[0]?.sign_in_returns_to_this_connection, true, "the mark is still there after removal");
    const setup = (await (await fetch(`${asUrl}/_ref/connections/${id}/setup-status`)).json()) as {
      sign_in_returns_to_this_connection?: boolean;
    };
    assert.equal(setup.sign_in_returns_to_this_connection, true);

    // Started and left unfinished.
    const started = await fetch(`${asUrl}/_ref/connectors/${connectorKey}/provider-auth-initiate`, { method: "POST" });
    assert.equal(started.status, 201, await started.text());
    assert.deepEqual((await connections()).map((connection: { status: string }) => connection.status), ["revoked"]);

    assert.equal(await signIn(asUrl, connectorKey, states), 201);
    assert.deepEqual(
      (await connections()).map((connection: { connectorInstanceId: string; status: string }) => [
        connection.connectorInstanceId,
        connection.status,
      ]),
      [[id, "active"]]
    );
  } finally {
    await closeTestServer(server);
    await closePostgresStorage();
    closeDb();
    uninstall();
    for (const [key, value] of [
      ["TEST_RECONNECT_CLIENT_ID", previousEnv.id],
      ["TEST_RECONNECT_CLIENT_SECRET", previousEnv.secret],
    ] as const) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
});
