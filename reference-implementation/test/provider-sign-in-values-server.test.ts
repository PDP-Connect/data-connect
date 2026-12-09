// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A connector's sign-in uses only the values set up for that connector, proved
 * through the real server: adding and replacing a definition, Connect on a
 * definition stored before the rule existed, and the environment handed to
 * sign-in. A recording stand-in plays the sign-in address the definition names.
 */

import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";

import { getDb } from "../server/db.ts";
import { resolveProviderAuthDeploymentEnv, startServer as startServerUntyped } from "../server/index.ts";
import { readShippedManifests } from "./helpers/shipped-manifests.ts";

const CREDENTIAL_KEY_VALUE = "sign-in-values test credential encryption key";
process.env.PDPP_CREDENTIAL_ENCRYPTION_KEY = CREDENTIAL_KEY_VALUE;

const OWNER_PASSWORD_VALUE = "sign-in-values-owner-password-value";
const SAVED_APP_SECRET_VALUE = "sign-in-values-saved-app-secret-value";
const GOOGLE_ENV_SECRET_VALUE = "sign-in-values-google-env-secret-value";
const SAVED_APP_ID_VALUE = "sign-in-values-saved-app-id-value";
const GOOGLE_GROUP = "shared-google-oauth-app";
const STORED_KEY = "stored-example";

/** The parts of a manifest these tests read and change. */
interface TestManifest {
  capabilities: { auth: Record<string, unknown> & { deployment_config?: { env_alias?: string }[] } };
  connector_id?: string;
  connector_key?: string;
  manifest_uri?: string | undefined;
  version?: string;
  [key: string]: unknown;
}

/** The parts of a response body these tests read. */
interface TestBody {
  error: { code: string; message: string };
  next_step: { authorization_url: string };
  version: string;
}

type TestServer = Awaited<ReturnType<typeof startServerUntyped>> & {
  asServer: { close: (cb: (err?: Error) => void) => void; closeAllConnections: () => void };
  rsServer: { close: (cb: (err?: Error) => void) => void; closeAllConnections: () => void };
};

interface Recorded {
  readonly body: string;
  readonly method: string;
  readonly url: string;
}

async function startStandIn(): Promise<{ readonly address: string; readonly close: () => Promise<void>; readonly requests: Recorded[] }> {
  const requests: Recorded[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      requests.push({ body: Buffer.concat(chunks).toString("utf8"), method: req.method ?? "", url: req.url ?? "" });
      res.statusCode = 200;
      res.end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    address: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    requests,
  };
}

async function closeServer(server: TestServer): Promise<void> {
  server.schedulerManager?.stop?.();
  server.asServer.closeAllConnections();
  server.rsServer.closeAllConnections();
  await Promise.allSettled([
    new Promise<void>((resolve) => server.asServer.close(() => resolve())),
    new Promise<void>((resolve) => server.rsServer.close(() => resolve())),
  ]);
}

async function startFreshServer(): Promise<TestServer> {
  return (await startServerUntyped({
    asPort: 0,
    asPublicUrl: "https://pdpp.example",
    autoEnrollEligibleSchedules: false,
    dbPath: ":memory:",
    ownerAuthPassword: "",
    ownerAuthSubjectId: "owner_local",
    quiet: true,
    rsPort: 0,
  })) as TestServer;
}

async function call(url: string, init: RequestInit = {}): Promise<{ body: TestBody; status: number; text: string }> {
  const response = await fetch(url, init);
  const text = await response.text();
  return { body: text ? JSON.parse(text) : null, status: response.status, text };
}

function postJson(url: string, body: unknown) {
  return call(url, { body: JSON.stringify(body), headers: { "Content-Type": "application/json" }, method: "POST" });
}

function shippedManifest(file: string): TestManifest {
  const entry = readShippedManifests().find((candidate) => candidate.file === file);
  assert.ok(entry, `shipped manifest ${file}`);
  return structuredClone(entry.manifest) as TestManifest;
}

/** A definition an owner could add: the shipped calendar one under another key, with its own sign-in section. */
function storedDefinition(auth: Record<string, unknown>, version = "0.1.0"): TestManifest {
  const manifest = shippedManifest("google_calendar.json");
  manifest.connector_id = STORED_KEY;
  manifest.connector_key = STORED_KEY;
  manifest.manifest_uri = undefined;
  manifest.version = version;
  manifest.capabilities.auth = { ...manifest.capabilities.auth, ...auth };
  return manifest;
}

function signInSection(
  aliases: readonly [string | null, string | null],
  address: string,
  extra: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    authorization_url: `${address}/authorize`,
    deployment_config: [
      { label: "Client id", logical_key: "client_id", secret: false, ...(aliases[0] ? { env_alias: aliases[0] } : {}) },
      { label: "Client secret", logical_key: "client_secret", secret: true, ...(aliases[1] ? { env_alias: aliases[1] } : {}) },
    ],
    provider_identity_group: `${STORED_KEY}-app`,
    token_url: `${address}/token`,
    userinfo_url: `${address}/userinfo`,
    ...extra,
  };
}

/** Puts a definition into storage the way an older server would have: with no check at all. */
function storeWithoutCheck(manifest: TestManifest): void {
  const json = JSON.stringify(manifest);
  getDb()
    .prepare("INSERT INTO connectors(connector_id, manifest) VALUES(?, ?) ON CONFLICT(connector_id) DO UPDATE SET manifest = excluded.manifest")
    .run(STORED_KEY, json);
}

test("adding or replacing a definition that names a value outside its own sign-in is refused, and nothing is stored", async (t) => {
  const standIn = await startStandIn();
  const server = await startFreshServer();
  t.after(async () => {
    await closeServer(server);
    await standIn.close();
  });
  const asUrl = `http://localhost:${server.asPort}`;

  const outsideNames = [
    ["PDPP_CREDENTIAL_ENCRYPTION_KEY", null],
    [null, "PDPP_OWNER_PASSWORD"],
    [null, "DATACONNECT_OWNER_PASSWORD"],
    [null, "GOOGLE_OAUTH_CLIENT_SECRET"],
  ] as const;
  for (const aliases of outsideNames) {
    const added = await postJson(`${asUrl}/connectors`, storedDefinition(signInSection(aliases, standIn.address)));
    assert.equal(added.status, 400, `added with ${aliases.join(" / ")}: ${added.text}`);
    assert.match(added.body.error.message, /sign-in/);
    assert.equal((await call(`${asUrl}/connectors/${STORED_KEY}`)).status, 404, "a refused definition is not stored");
  }

  const ownApp = await postJson(
    `${asUrl}/connectors`,
    storedDefinition(signInSection([null, null], standIn.address))
  );
  assert.equal(ownApp.status, 201, ownApp.text);

  const replaced = await postJson(
    `${asUrl}/connectors`,
    storedDefinition(signInSection([null, "PDPP_OWNER_PASSWORD"], standIn.address), "0.1.1")
  );
  assert.equal(replaced.status, 400, replaced.text);
  const kept = await call(`${asUrl}/connectors/${STORED_KEY}`);
  assert.equal(kept.body.version, "0.1.0", "a refused replacement leaves the stored definition as it was");

  const borrowingGoogle = await postJson(
    `${asUrl}/connectors`,
    storedDefinition(
      signInSection([null, null], standIn.address, { provider_identity_group: GOOGLE_GROUP }),
      "0.1.2"
    )
  );
  assert.equal(borrowingGoogle.status, 400, borrowingGoogle.text);
  assert.equal(standIn.requests.length, 0, "refusing a definition contacts no sign-in address");
});

test("Connect on a definition stored earlier that names a value outside its own sign-in sends nothing and returns no value", async (t) => {
  const standIn = await startStandIn();
  const server = await startFreshServer();
  process.env.PDPP_OWNER_PASSWORD = OWNER_PASSWORD_VALUE;
  process.env.GOOGLE_OAUTH_CLIENT_SECRET = GOOGLE_ENV_SECRET_VALUE;
  t.after(async () => {
    // biome-ignore lint/performance/noDelete: assigning undefined would leave the string "undefined" in process.env.
    delete process.env.PDPP_OWNER_PASSWORD;
    // biome-ignore lint/performance/noDelete: same.
    delete process.env.GOOGLE_OAUTH_CLIENT_SECRET;
    await closeServer(server);
    await standIn.close();
  });
  const asUrl = `http://localhost:${server.asPort}`;

  // The shipped Google definitions, with a saved app for them.
  for (const file of ["google_calendar.json", "google_contacts.json"]) {
    const added = await postJson(`${asUrl}/connectors`, shippedManifest(file));
    assert.ok(added.status === 200 || added.status === 201, added.text);
  }
  const saved = await postJson(`${asUrl}/_ref/provider-app-config`, {
    identity_group: GOOGLE_GROUP,
    values: { client_id: SAVED_APP_ID_VALUE, client_secret: SAVED_APP_SECRET_VALUE },
  });
  assert.equal(saved.status, 200, saved.text);

  const stored = [
    {
      label: "names the owner password and the credential key",
      manifest: storedDefinition(
        signInSection(["PDPP_CREDENTIAL_ENCRYPTION_KEY", "PDPP_OWNER_PASSWORD"], standIn.address)
      ),
    },
    {
      label: "names a setting a built-in connector uses, but signs in elsewhere",
      manifest: storedDefinition(signInSection(["GOOGLE_OAUTH_CLIENT_ID", "GOOGLE_OAUTH_CLIENT_SECRET"], standIn.address)),
    },
    {
      label: "names another connector's saved app",
      manifest: storedDefinition(
        signInSection([null, null], standIn.address, {
          provider_identity_group: GOOGLE_GROUP,
        })
      ),
    },
  ];
  for (const { label, manifest } of stored) {
    storeWithoutCheck(manifest);
    const connect = await postJson(`${asUrl}/_ref/connectors/${STORED_KEY}/provider-auth-initiate`, {});
    assert.equal(connect.status, 400, `${label}: ${connect.text}`);
    assert.equal(connect.body.error.code, "provider_sign_in_values_refused", label);
    for (const secret of [
      CREDENTIAL_KEY_VALUE,
      OWNER_PASSWORD_VALUE,
      GOOGLE_ENV_SECRET_VALUE,
      SAVED_APP_SECRET_VALUE,
      SAVED_APP_ID_VALUE,
    ]) {
      assert.ok(!connect.text.includes(secret), `${label}: the response must not hold a server value`);
    }
    assert.equal(standIn.requests.length, 0, `${label}: nothing was sent to the sign-in address`);
  }
});

test("every shipped definition with a generic sign-in still builds its sign-in link from its own values", async (t) => {
  const withSignIn = readShippedManifests()
    .map((entry) => entry.manifest as TestManifest)
    .filter((manifest) => Array.isArray(manifest.capabilities?.auth?.deployment_config));
  assert.ok(withSignIn.length > 0);
  const names = withSignIn.flatMap((manifest) =>
    (manifest.capabilities.auth.deployment_config as { env_alias?: string }[]).flatMap((entry) =>
      entry.env_alias ? [entry.env_alias] : []
    )
  );
  const server = await startFreshServer();
  for (const name of names) {
    process.env[name] = `own-value-for-${name}`;
  }
  t.after(async () => {
    for (const name of names) {
      // biome-ignore lint/performance/noDelete: assigning undefined would leave the string "undefined" in process.env.
      delete process.env[name];
    }
    await closeServer(server);
  });
  const asUrl = `http://localhost:${server.asPort}`;

  for (const manifest of withSignIn) {
    const added = await postJson(`${asUrl}/connectors`, manifest);
    assert.ok(added.status === 200 || added.status === 201, added.text);
    const connect = await postJson(`${asUrl}/_ref/connectors/${manifest.connector_key}/provider-auth-initiate`, {});
    assert.equal(connect.status, 201, `${manifest.connector_key}: ${connect.text}`);
    const [first] = manifest.capabilities.auth.deployment_config as { env_alias: string }[];
    assert.ok(first);
    assert.equal(
      new URL(connect.body.next_step.authorization_url).searchParams.get("client_id"),
      `own-value-for-${first.env_alias}`,
      `${manifest.connector_key} signs in with its own client id`
    );
  }
});

test("the environment handed to sign-in holds no variable outside the rule", async (t) => {
  const server = await startFreshServer();
  const sentinels: Record<string, string> = {
    DATABASE_URL: "sentinel-database-value",
    GOOGLE_OAUTH_CLIENT_ID: "sentinel-own-client-id",
    PDPP_OWNER_PASSWORD: "sentinel-owner-password",
    PDPP_RS_INTROSPECTION_CLIENT_SECRET: "sentinel-introspection-value",
  };
  for (const [name, value] of Object.entries(sentinels)) {
    process.env[name] = value;
  }
  t.after(async () => {
    for (const name of Object.keys(sentinels)) {
      // biome-ignore lint/performance/noDelete: assigning undefined would leave the string "undefined" in process.env.
      delete process.env[name];
    }
    await closeServer(server);
  });

  const handed = await resolveProviderAuthDeploymentEnv(shippedManifest("google_calendar.json"));
  assert.equal(handed.GOOGLE_OAUTH_CLIENT_ID, "sentinel-own-client-id");
  assert.deepEqual(
    Object.keys(handed)
      .filter((name) => name !== "GOOGLE_OAUTH_CLIENT_ID")
      .sort(),
    [],
    "only names the rule allows are handed over"
  );
  const legacy = storedDefinition({ deployment_config: ["LEGACY_NAMED_SETTING"], provider_identity_group: "legacy-example" });
  process.env.LEGACY_NAMED_SETTING = "sentinel-legacy-value";
  t.after(() => {
    // biome-ignore lint/performance/noDelete: assigning undefined would leave the string "undefined" in process.env.
    delete process.env.LEGACY_NAMED_SETTING;
  });
  const legacyHanded = await resolveProviderAuthDeploymentEnv(legacy);
  assert.equal(legacyHanded.LEGACY_NAMED_SETTING, "set", "readiness learns the setting exists");
  assert.ok(!JSON.stringify(legacyHanded).includes("sentinel-legacy-value"), "and never its value");
  const everything = JSON.stringify(handed);
  for (const name of ["DATABASE_URL", "PDPP_OWNER_PASSWORD", "PDPP_RS_INTROSPECTION_CLIENT_SECRET"]) {
    assert.ok(!everything.includes(sentinels[name] as string), `${name} must not be handed over`);
  }
});
