// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A source whose saved key is missing, refused or withdrawn cannot be started, so its `manual_start` answer refuses
 * with the code the start itself refuses with.
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildConnectionScopedRunEnvResolver } from "../server/connection-scoped-run-env.ts";
import { startServer } from "../server/index.ts";
import { closePostgresStorage } from "../server/postgres-storage.ts";
import { createPostgresConnectorInstanceCredentialStore, createSqliteConnectorInstanceCredentialStore } from "../server/stores/connector-instance-credential-store.ts";
import { createPostgresConnectorInstanceStore, createSqliteConnectorInstanceStore } from "../server/stores/connector-instance-store.ts";
import { CREDENTIAL_ENCRYPTION_KEY_ENV } from "../server/stores/credential-encryption.ts";
import { TEST_PRE_REGISTERED_PUBLIC_CLIENTS } from "./fixtures/demo-clients.ts";
import { closeTestServer } from "./helpers/close-test-server.ts";
import { manifestOf } from "./helpers/installed-sources.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const CONNECTOR = "saved-key-stand-in";
const NOW = "2026-12-28T12:00:00.000Z";

type Json = Record<string, unknown>;

async function json(url: string, init: RequestInit = {}): Promise<{ body: Json; status: number }> {
  const response = await fetch(url, init);
  const text = await response.text();
  return { body: text ? (JSON.parse(text) as Json) : {}, status: response.status };
}

async function ownerToken(asUrl: string): Promise<string> {
  const form = { "Content-Type": "application/x-www-form-urlencoded" };
  const device = (await json(`${asUrl}/oauth/device_authorization`, { body: new URLSearchParams({ client_id: "cli_longview" }).toString(), headers: form, method: "POST" })).body;
  await fetch(`${asUrl}/device/approve`, { body: new URLSearchParams({ subject_id: "owner_local", user_code: String(device.user_code) }).toString(), headers: form, method: "POST" });
  const token = (await json(`${asUrl}/oauth/token`, {
    body: new URLSearchParams({ client_id: "cli_longview", device_code: String(device.device_code), grant_type: "urn:ietf:params:oauth:grant-type:device_code" }).toString(),
    headers: form,
    method: "POST",
  })).body;
  assert.ok(token.access_token);
  return String(token.access_token);
}

async function answersMatchTheStart(backend: { databaseUrl?: string }): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-saved-key-start-"));
  const previousKey = process.env[CREDENTIAL_ENCRYPTION_KEY_ENV];
  process.env[CREDENTIAL_ENCRYPTION_KEY_ENV] = "synthetic-key-for-this-test-only";
  const standIn = join(dir, "stand-in.mjs");
  writeFileSync(standIn, "process.exit(1);\n");
  const manifest = manifestOf(CONNECTOR, "none", true);
  const newKeys = () => (backend.databaseUrl ? createPostgresConnectorInstanceCredentialStore() : createSqliteConnectorInstanceCredentialStore());
  // The list must open no key. Only an active row has one to open: the read refuses the others before it opens anything.
  const opened: string[] = [];
  const server = await startServer({
    connectionScopedRunEnvResolver: buildConnectionScopedRunEnvResolver({
      createConnectorInstanceCredentialStore: () => {
        const real = newKeys();
        return {
          ...real,
          recoverSecret: async (args: { connectorInstanceId: string; ownerSubjectId: string }) => {
            if ((await real.getMetadata(args.connectorInstanceId))?.status === "active") {
              opened.push(args.connectorInstanceId);
              throw new Error("a saved key was opened");
            }
            return real.recoverSecret(args);
          },
        };
      },
      createConnectorInstanceStore: () => (backend.databaseUrl ? createPostgresConnectorInstanceStore() : createSqliteConnectorInstanceStore()),
      resolveRegisteredConnectorManifest: async () => manifest,
    }),
    asPort: 0,
    autoEnrollEligibleSchedules: false,
    connectorPathResolver: () => standIn,
    ownerAuthPassword: "",
    preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
    quiet: true,
    rsPort: 0,
    ...(backend.databaseUrl ? { databaseUrl: backend.databaseUrl, storageBackend: "postgres" as const } : { dbPath: join(dir, "pdpp.sqlite") }),
  });
  try {
    const asUrl = `http://localhost:${server.asPort}`;
    const rsUrl = `http://localhost:${server.rsPort}`;
    const registered = await fetch(`${asUrl}/connectors`, { body: JSON.stringify(manifest), headers: { "Content-Type": "application/json" }, method: "POST" });
    assert.equal(registered.status, 201, await registered.text());

    const instances = backend.databaseUrl ? createPostgresConnectorInstanceStore() : createSqliteConnectorInstanceStore();
    const keys = backend.databaseUrl ? createPostgresConnectorInstanceCredentialStore() : createSqliteConnectorInstanceCredentialStore();
    const source = async (name: string): Promise<string> => {
      const id = `cin_${name}`;
      await instances.upsert({
        connectorId: CONNECTOR, connectorInstanceId: id, createdAt: NOW, displayName: name, ownerSubjectId: "owner_local",
        sourceBinding: { account_hint: name }, sourceBindingKey: name, sourceKind: "account", status: "active", updatedAt: NOW,
      });
      return id;
    };
    const save = (connectorInstanceId: string) => keys.capture({ connectorInstanceId, credentialKind: "api_key", now: NOW, ownerSubjectId: "owner_local", secret: "synthetic-key" });
    const missing = await source("missing");
    const refused = await source("refused");
    await save(refused);
    await keys.markRejected({ connectorInstanceId: refused, fingerprint: (await keys.getMetadata(refused))?.fingerprint ?? null, reason: "credential_rejected", rejectedAt: NOW });
    const withdrawn = await source("withdrawn");
    await save(withdrawn);
    await keys.revoke({ connectorInstanceId: withdrawn, now: NOW });
    const good = await source("good");
    await save(good);

    const listed = await json(`${asUrl}/_ref/connectors?limit=50`);
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
    const rows = (listed.body.data ?? []) as Json[];
    const answer = (id: string) => rows.find((row) => JSON.stringify(row).includes(`"${id}"`))?.manual_start;
    const headers = { Authorization: `Bearer ${await ownerToken(asUrl)}`, "Content-Type": "application/json" };
    for (const [id, reason] of [[missing, "credential_not_found"], [refused, "credential_rejected"], [withdrawn, "credential_revoked"]] as const) {
      assert.deepEqual(answer(id), { admitted: false, reason, until: null }, id);
      // biome-ignore lint/performance/noAwaitInLoops: one start after another
      const start = await json(`${rsUrl}/v1/owner/connections/${id}/run`, { body: "{}", headers, method: "POST" });
      assert.equal((start.body.error as Json | undefined)?.code, reason, `the start refuses the same way: ${JSON.stringify(start.body)}`);
    }
    assert.deepEqual(answer(good), { admitted: true });
    assert.deepEqual(opened, [], "the list opened no key");
  } finally {
    await closeTestServer(server);
    if (previousKey === undefined) delete process.env[CREDENTIAL_ENCRYPTION_KEY_ENV];
    else process.env[CREDENTIAL_ENCRYPTION_KEY_ENV] = previousKey;
    rmSync(dir, { force: true, recursive: true });
  }
}

test("a saved key that cannot be used refuses the start in the list's answer too (SQLite)", async () => {
  await answersMatchTheStart({});
});

test("a saved key that cannot be used refuses the start in the list's answer too (PostgreSQL)", {
  skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset",
}, async () => {
  await withTemporaryPostgresDatabase({
    closeConnections: closePostgresStorage,
    connectionString: configuredPostgresTestUrl as string,
    databaseName: `dc_saved_key_${randomUUID().replaceAll("-", "")}`,
  }, async (databaseUrl) => {
    await answersMatchTheStart({ databaseUrl });
  });
});
