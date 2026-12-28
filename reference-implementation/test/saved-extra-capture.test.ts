// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A source that signs in through the browser can also declare an optional extra to save: a bundle of values that is no
 * sign-in. The server says so, stores the whole bundle for a source still being set up and for a working one, and
 * refuses any value it would otherwise drop.
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startServer } from "../server/index.ts";
import { closePostgresStorage } from "../server/postgres-storage.ts";
import { createPostgresConnectorInstanceCredentialStore, createSqliteConnectorInstanceCredentialStore } from "../server/stores/connector-instance-credential-store.ts";
import { createPostgresConnectorInstanceStore, createSqliteConnectorInstanceStore } from "../server/stores/connector-instance-store.ts";
import { CREDENTIAL_ENCRYPTION_KEY_ENV } from "../server/stores/credential-encryption.ts";
import { closeTestServer } from "./helpers/close-test-server.ts";
import { manifestOf } from "./helpers/installed-sources.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const NOW = "2026-12-28T12:00:00.000Z";
const EXTRA = "saved-extra-stand-in";
const SIGN_IN = "saved-sign-in-stand-in";
const FOLDER = "/invented/backups";

type Json = Record<string, unknown>;

async function json(url: string, body?: Json): Promise<{ body: Json; status: number }> {
  const response = await fetch(url, body ? { body: JSON.stringify(body), headers: { "Content-Type": "application/json" }, method: "POST" } : {});
  const text = await response.text();
  return { body: text ? (JSON.parse(text) as Json) : {}, status: response.status };
}

function field(name: string, secret: boolean, required: boolean) {
  return { env: [`STAND_IN_${name.toUpperCase()}`], label: name, name, required, secret, type: secret ? "password" : "text" };
}

function manifest(id: string, kind: string, fields: ReturnType<typeof field>[]) {
  return {
    ...manifestOf(id, "none", false, true),
    setup: { credential_capture: { description: "Invented values.", fields, kind, label: "Optional invented backup", required: false, submit_label: "Keep it" } },
  };
}

async function extraIsSaved(backend: { databaseUrl?: string }): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-saved-extra-"));
  const previousKey = process.env[CREDENTIAL_ENCRYPTION_KEY_ENV];
  process.env[CREDENTIAL_ENCRYPTION_KEY_ENV] = "synthetic-key-for-this-test-only";
  const server = await startServer({
    asPort: 0,
    autoEnrollEligibleSchedules: false,
    ownerAuthPassword: "",
    quiet: true,
    rsPort: 0,
    staticSecretAutoResume: false,
    ...(backend.databaseUrl ? { databaseUrl: backend.databaseUrl, storageBackend: "postgres" as const } : { dbPath: join(dir, "pdpp.sqlite") }),
  });
  try {
    const asUrl = `http://localhost:${server.asPort}`;
    for (const entry of [
      manifest(EXTRA, "secret_bundle", [field("folder", false, true), field("key", true, true)]),
      manifest(SIGN_IN, "username_password", [field("account", false, false), field("password", true, false)]),
    ]) {
      const registered = await json(`${asUrl}/connectors`, entry);
      assert.equal(registered.status, 201, JSON.stringify(registered.body));
    }
    const instances = backend.databaseUrl ? createPostgresConnectorInstanceStore() : createSqliteConnectorInstanceStore();
    const keys = backend.databaseUrl ? createPostgresConnectorInstanceCredentialStore() : createSqliteConnectorInstanceCredentialStore();
    const source = async (connectorId: string, name: string, kind: string, status: "active" | "draft"): Promise<string> => {
      const id = `cin_${name}`;
      await instances.upsert({
        connectorId, connectorInstanceId: id, createdAt: NOW, displayName: name, ownerSubjectId: "owner_local",
        sourceBinding: { kind }, sourceBindingKey: name, sourceKind: "account", status, updatedAt: NOW,
      });
      return id;
    };
    const save = (id: string, kind: string, secret: Json, setupFields: Json) =>
      json(`${asUrl}/_ref/connections/${id}/static-secret-credential`, { credential_kind: kind, secret: JSON.stringify(secret), setup_fields: setupFields });
    const code = (answer: { body: Json }) => (answer.body.error as Json | undefined)?.code;
    const present = async (id: string) => ((await json(`${asUrl}/_ref/connections/${id}/setup-status`)).body.credential as Json).present;
    const signIn = async (connectorId: string) => ((await json(`${asUrl}/_ref/connectors/${connectorId}/static-secret-setup`)).body.credential_capture as Json).sign_in;

    assert.equal(await signIn(EXTRA), false);
    assert.equal(await signIn(SIGN_IN), true);

    const values = { folder: FOLDER, key: "synthetic-key" };
    for (const [name, kind, status] of [["draft", "browser_enrollment_shell", "draft"], ["active", "browser_collector", "active"]] as const) {
      // biome-ignore lint/performance/noAwaitInLoops: one source after another
      const id = await source(EXTRA, name, kind, status);
      assert.equal(await present(id), false, `${name}: nothing saved yet`);
      const dropped = await save(id, "secret_bundle", values, { folder: "/invented/elsewhere" });
      assert.equal(code(dropped), "static_secret_setup_not_saved", JSON.stringify(dropped.body));
      assert.equal(await keys.getMetadata(id), null, `${name}: a refusal writes nothing`);
      const saved = await save(id, "secret_bundle", values, { folder: FOLDER });
      assert.equal(saved.status, 201, JSON.stringify(saved.body));
      assert.equal(await present(id), true, `${name}: the extra reads as saved`);
      assert.deepEqual((await instances.get(id))?.sourceBinding, { kind }, `${name}: the binding is left alone`);
    }

    // A username and password keeps its values apart, so a browser source would lose the one that is not secret.
    const draft = await source(SIGN_IN, "sign-in-draft", "browser_enrollment_shell", "draft");
    const passwordOnly = await save(draft, "username_password", { password: "synthetic" }, {});
    assert.equal(passwordOnly.status, 201, JSON.stringify(passwordOnly.body));
    const working = await source(SIGN_IN, "sign-in-active", "browser_collector", "active");
    const named = await save(working, "username_password", { account: "invented", password: "synthetic" }, { account: "invented" });
    assert.equal(code(named), "static_secret_setup_not_saved", JSON.stringify(named.body));
  } finally {
    await closeTestServer(server);
    if (previousKey === undefined) delete process.env[CREDENTIAL_ENCRYPTION_KEY_ENV];
    else process.env[CREDENTIAL_ENCRYPTION_KEY_ENV] = previousKey;
    rmSync(dir, { force: true, recursive: true });
  }
}

test("an optional extra is saved for a browser source, set up or not (SQLite)", async () => {
  await extraIsSaved({});
});

test("an optional extra is saved for a browser source, set up or not (PostgreSQL)", {
  skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset",
}, async () => {
  await withTemporaryPostgresDatabase({
    closeConnections: closePostgresStorage,
    connectionString: configuredPostgresTestUrl as string,
    databaseName: `dc_saved_extra_${randomUUID().replaceAll("-", "")}`,
  }, async (databaseUrl) => {
    await extraIsSaved({ databaseUrl });
  });
});
