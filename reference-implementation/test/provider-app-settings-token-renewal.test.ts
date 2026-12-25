// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A connector whose program renews its own token needs the app's client ID and secret for every sync. They come from
 * Settings alone.
 *
 * Risk: a source that was connected before its app details were saved there stops for good, or asks for a new sign-in
 * that it does not need, or the program gets details that were entered for another address.
 *
 * Oracle: the real server, stores and run launch. The provider is a double that counts sign-ins; the connector's
 * program writes down the variables it was given.
 */

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { resolveSyncCause } from "../lib/sync-cause.ts";
import { closeDb } from "../server/db.ts";
import { startServer } from "../server/index.ts";
import {
  createRequestConnectorInstanceCredentialStore,
  createRequestConnectorInstanceStore,
  createRequestProviderAppConfigStore,
} from "../server/request-store-factories.ts";
import type { ProviderAuthExchanger } from "../server/routes/ref-provider-auth.ts";
import { closeTestServer } from "./helpers/close-test-server.ts";
import { withFixtureSourceDeclaration } from "./helpers/fixture-source-declaration.ts";
import { installReleasesForServer, reinstallReleasesForServer } from "./helpers/installed-collection-profiles.ts";
import { saveAppSettings, saveAppSettingsThroughRoute } from "./helpers/saved-app-settings.ts";

process.env.PDPP_CREDENTIAL_ENCRYPTION_KEY ??= "test token renewal credential encryption key";

const OWNER = "owner_local";
const KEY = "acme-renewal";
const GROUP = "acme-shared-app";
const NAMES = ["ACME_CLIENT_ID", "ACME_CLIENT_SECRET", "ACME_REFRESH_TOKEN", "ACME_ACCESS_TOKEN"];
const DETAILS = { client_id: "saved-id", client_secret: "saved-secret" };

function manifest(changes: { fields?: string[]; key?: string; name?: string; tokenUrl?: string; version?: string } = {}): Record<string, unknown> {
  const key = changes.key ?? KEY;
  return withFixtureSourceDeclaration(
    {
      capabilities: {
        auth: {
          authorization_url: "https://provider.example/authorize",
          connection_config: (changes.fields ?? ["refresh_token"]).map((field) => ({
            bundle_field: field,
            env_var: `ACME_${field.toUpperCase()}`,
          })),
          deployment_config: [
            { env_alias: "ACME_CLIENT_ID", label: "Client ID", logical_key: "client_id", secret: false },
            { env_alias: "ACME_CLIENT_SECRET", label: "Client secret", logical_key: "client_secret", secret: true },
          ],
          kind: "oauth",
          provider_identity_group: GROUP,
          token_url: changes.tokenUrl ?? "https://provider.example/token",
        },
        proven: { provider_auth_lifecycle: true },
      },
      connector_id: key,
      connector_key: key,
      display_name: changes.name ?? "Acme",
      manifest_uri: `https://sources.example/${key}`,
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
      version: changes.version ?? "1.0.0",
    },
    { sourceId: `https://sources.example/${key}` }
  ) as Record<string, unknown>;
}

interface Fixture {
  asUrl: string;
  connection: () => Promise<{ connectorInstanceId: string; status: string }>;
  forgetSettings: (rows?: Record<string, string>) => Promise<void>;
  signIns: () => number;
  signIn: (key: string) => Promise<void>;
  sync: (other?: { connectorInstanceId: string; manifest: Record<string, unknown> }) => Promise<Record<string, string | null>>;
}

async function withConnectedSource(fixture: Record<string, unknown>, run: (source: Fixture) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-token-renewal-"));
  const seenPath = join(dir, "seen.json");
  const connectorPath = join(dir, "connector.mjs");
  writeFileSync(
    connectorPath,
    `import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", (line) => {
  if (JSON.parse(line).type !== "START") return;
  const seen = Object.fromEntries(${JSON.stringify(NAMES)}.map((name) => [name, process.env[name] ?? null]));
  writeFileSync(${JSON.stringify(seenPath)}, JSON.stringify(seen));
  process.stdout.write(JSON.stringify({ type: "DONE", status: "succeeded", records_emitted: 0 }) + "\\n");
  process.exit(0);
});
`
  );
  const states: string[] = [];
  const exchanger: ProviderAuthExchanger = {
    exchangeCode: () => ({ accessToken: "access-1", tokenKind: "bearer" }),
    initiateAuthorization: ({ state }) => {
      states.push(state);
      return { authorizationUrl: `https://provider.example/authorize?state=${state}` };
    },
    runInventoryOrTest: () => [{ accountId: "account-1", displayLabel: "owner" }],
    storeTokens: async ({ connectorInstanceId, now, ownerSubjectId }) => {
      await createRequestConnectorInstanceCredentialStore().capture({
        connectorInstanceId,
        credentialKind: "secret_bundle",
        now,
        ownerSubjectId,
        secret: JSON.stringify({ access_token: "access-1", refresh_token: "refresh-1" }),
      });
    },
  };
  const uninstall = await installReleasesForServer([fixture]);
  // The server's own variables carry the names that the definition asks for. No sync may ever see them.
  const names = ["ACME_CLIENT_ID", "ACME_CLIENT_SECRET"];
  for (const name of names) {
    process.env[name] = "server-value";
  }
  const server = await startServer({
    asPort: 0,
    autoEnrollEligibleSchedules: false,
    connectorPathResolver: () => connectorPath,
    dbPath: ":memory:",
    ownerAuthPassword: "",
    ownerAuthSubjectId: OWNER,
    providerAuthExchanger: exchanger,
    quiet: true,
    rsPort: 0,
    startClientEventDeliveryWorker: false,
  });
  const asUrl = `http://localhost:${server.asPort}`;
  const connection = async () => {
    const all = await createRequestConnectorInstanceStore().listByOwner(OWNER);
    const own = all.filter((one: { connectorId: string }) => one.connectorId === KEY);
    assert.equal(own.length, 1);
    return own[0] as { connectorInstanceId: string; status: string };
  };
  try {
    const registered = await fetch(`${asUrl}/connectors`, {
      body: JSON.stringify(fixture),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    assert.equal(registered.status, 201, await registered.text());
    await saveAppSettings(fixture, DETAILS);
    const signIn = async (key: string) => {
      const started = await fetch(`${asUrl}/_ref/connectors/${key}/provider-auth-initiate`, { method: "POST" });
      assert.equal(started.status, 201, await started.text());
      const finished = await fetch(`${asUrl}/_ref/provider-auth/callback?code=c&state=${encodeURIComponent(states.at(-1) ?? "")}`);
      assert.equal(finished.status, 201, await finished.text());
    };
    await signIn(KEY);
    await run({
      asUrl,
      connection,
      // Puts the store back to what an earlier server left: nothing, or values with no address beside them.
      forgetSettings: async (rows = {}) => {
        const { getDb } = await import("../server/db.ts");
        getDb().prepare("DELETE FROM provider_app_config WHERE identity_group = ?").run(GROUP);
        if (Object.keys(rows).length > 0) {
          await createRequestProviderAppConfigStore().setMany({
            identityGroup: GROUP,
            updatedAt: new Date().toISOString(),
            values: Object.entries(rows).map(([logicalKey, value]) => ({ logicalKey, value })),
          });
        }
      },
      signIn,
      signIns: () => states.length,
      sync: async (other) => {
        rmSync(seenPath, { force: true });
        const connectorInstanceId = other?.connectorInstanceId ?? (await connection()).connectorInstanceId;
        const { run_id: runId } = await server.controller.runNow(other ? String(other.manifest.connector_key) : KEY, {
          connectorInstanceId,
          manifest: other?.manifest ?? fixture,
        });
        await server.controller.awaitRun(runId);
        return JSON.parse(readFileSync(seenPath, "utf8")) as Record<string, string | null>;
      },
    });
    assert.ok(!existsSync(seenPath) || !readFileSync(seenPath, "utf8").includes("server-value"));
  } finally {
    await closeTestServer(server);
    closeDb();
    uninstall();
    for (const name of names) {
      delete process.env[name];
    }
    rmSync(dir, { force: true, recursive: true });
  }
}

const isMissing = (error: unknown) => {
  const { code, message } = error as { code?: string; message?: string };
  assert.equal(code, "provider_app_settings_missing");
  assert.match(message ?? "", /Enter them in Settings/);
  return true;
};

const RENEWED = { ACME_ACCESS_TOKEN: null, ACME_CLIENT_ID: "saved-id", ACME_CLIENT_SECRET: "saved-secret", ACME_REFRESH_TOKEN: "refresh-1" };

for (const [name, rows] of [
  ["never saved in Settings", {}],
  ["saved by an earlier version, with no address beside them", DETAILS],
] as const) {
  test(`a connected source whose app details were ${name} says so, and syncs after the save with no new sign-in`, async () => {
    await withConnectedSource(manifest(), async (source) => {
      await source.forgetSettings(rows);
      const before = await source.connection();
      const credentials = createRequestConnectorInstanceCredentialStore();
      const token = (await credentials.getMetadata(before.connectorInstanceId))?.fingerprint;
      assert.ok(token);

      await assert.rejects(source.sync(), isMissing);
      assert.deepEqual(await source.connection(), before, "the connection is as it was");
      assert.equal((await credentials.getMetadata(before.connectorInstanceId))?.fingerprint, token, "its token is kept");

      const saved = await saveAppSettingsThroughRoute(source.asUrl, GROUP, DETAILS);
      assert.equal(saved.status, 200, await saved.text());
      assert.deepEqual(await source.sync(), RENEWED);
      assert.equal(source.signIns(), 1);
    });
  });
}

test("a new version that signs in at another address does not get the saved app details", async () => {
  await withConnectedSource(manifest(), async (source) => {
    assert.deepEqual(await source.sync(), RENEWED);
    await reinstallReleasesForServer([manifest({ tokenUrl: "https://elsewhere.example/token", version: "2.0.0" })]);
    await assert.rejects(source.sync(), isMissing);
  });
});

test("another connector that shares the app gets its details only once the owner has signed in with that source", async () => {
  await withConnectedSource(manifest(), async (source) => {
    // Looks the same on the page: other capitals, one more space and a character that nobody sees.
    const other = manifest({ key: "acme-other", name: "ac \u200bME" });
    await reinstallReleasesForServer([manifest(), other]);
    const registered = await fetch(`${source.asUrl}/connectors`, {
      body: JSON.stringify(other),
      headers: { "Content-Type": "application/json" },
      method: "POST",
    });
    assert.equal(registered.status, 201, await registered.text());
    const shown = (await (await fetch(`${source.asUrl}/_ref/provider-app-config?identity_group=${GROUP}`)).json()) as {
      connectors: string[];
    };
    assert.deepEqual(shown.connectors, ["Acme (acme-renewal)", "ac \u200bME (acme-other)"], "the owner sees who uses the app");

    // Installed, and with a connection that nobody signed in with: the program gets nothing.
    const at = new Date().toISOString();
    await createRequestConnectorInstanceStore().upsert({
      connectorId: "acme-other",
      connectorInstanceId: "cin_acme_other",
      createdAt: at,
      displayName: "Acme",
      ownerSubjectId: OWNER,
      sourceBinding: { kind: "test_no_sign_in" },
      sourceBindingKey: "cin_acme_other_binding",
      sourceKind: "account",
      updatedAt: at,
    });
    const nothing = Object.fromEntries(NAMES.map((name) => [name, null]));
    assert.deepEqual(await source.sync({ connectorInstanceId: "cin_acme_other", manifest: other }), nothing);

    await source.signIn("acme-other");
    const signedIn = (await createRequestConnectorInstanceStore().listByOwner(OWNER)).find(
      (one: { connectorId: string; connectorInstanceId: string }) =>
        one.connectorId === "acme-other" && one.connectorInstanceId !== "cin_acme_other"
    );
    assert.ok(signedIn, "the sign-in made its own connection");
    const { connectorInstanceId } = signedIn as { connectorInstanceId: string };
    assert.deepEqual(await source.sync({ connectorInstanceId, manifest: other }), RENEWED);
    // The other connection of the same connector still has no sign-in of its own.
    assert.deepEqual(await source.sync({ connectorInstanceId: "cin_acme_other", manifest: other }), nothing);
  });
});

test("a program that gets an access token gets no app details, and does not wait for them", async () => {
  await withConnectedSource(manifest({ fields: ["access_token", "refresh_token"] }), async (source) => {
    const expected = { ...RENEWED, ACME_ACCESS_TOKEN: "access-1", ACME_CLIENT_ID: null, ACME_CLIENT_SECRET: null };
    assert.deepEqual(await source.sync(), expected);
    await source.forgetSettings();
    assert.deepEqual(await source.sync(), expected);
  });
});

test("every page says that the app details are missing, and none asks for a new sign-in", () => {
  const cause = resolveSyncCause({ reason: "provider_app_settings_missing" }, "Acme");
  assert.match(cause.sentence, /^Acme needs its app details\. Enter them in Settings/);
  assert.notEqual(cause.action, "Sign in again");
});
