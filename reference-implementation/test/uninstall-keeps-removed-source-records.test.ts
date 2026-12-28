// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * "Remove and keep records", then Uninstall: the package goes, and the kept records are still opened, searched and read
 * out in pages without it, and can still be erased. A source that still syncs keeps the refusal.
 */

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createConnectorInstallService, createConnectorInstallStore } from "../server/connector-install/index.ts";
import { installedConnectorManifestRegistration } from "../server/connector-install/manifest-registration.ts";
import { canonicalConnectorKey } from "../server/connector-key.ts";
import { startServer } from "../server/index.ts";
import { closePostgresStorage } from "../server/postgres-storage.ts";
import { ingestRecord } from "../server/records.ts";
import { createPostgresConnectorInstanceStore, createSqliteConnectorInstanceStore } from "../server/stores/connector-instance-store.ts";
import { closeTestServer } from "./helpers/close-test-server.ts";
import { TEST_PRE_REGISTERED_PUBLIC_CLIENTS } from "./fixtures/demo-clients.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const DIGEST = `sha256:${"a".repeat(64)}`;
const OWNER_CLIENT_ID = "cli_longview";
const NOW = "2026-12-28T12:00:00.000Z";

const spotify = JSON.parse(
  readFileSync(new URL("../fixtures/seed-manifests/spotify.json", import.meta.url), "utf8")
) as { connector_id: string; streams: { name: string }[]; version?: string };

async function json(url: string, init: RequestInit = {}): Promise<{ body: Record<string, unknown>; status: number }> {
  const response = await fetch(url, init);
  const text = await response.text();
  return { body: text ? (JSON.parse(text) as Record<string, unknown>) : {}, status: response.status };
}

async function ownerToken(asUrl: string): Promise<string> {
  const form = { "Content-Type": "application/x-www-form-urlencoded" };
  const device = (await json(`${asUrl}/oauth/device_authorization`, { body: new URLSearchParams({ client_id: OWNER_CLIENT_ID }).toString(), headers: form, method: "POST" })).body;
  await fetch(`${asUrl}/device/approve`, { body: new URLSearchParams({ subject_id: "owner_local", user_code: String(device.user_code) }).toString(), headers: form, method: "POST" });
  const token = (await json(`${asUrl}/oauth/token`, {
    body: new URLSearchParams({ client_id: OWNER_CLIENT_ID, device_code: String(device.device_code), grant_type: "urn:ietf:params:oauth:grant-type:device_code" }).toString(),
    headers: form,
    method: "POST",
  })).body;
  assert.ok(token.access_token);
  return String(token.access_token);
}

async function keptRecordsOutliveThePackage(backend: { databaseUrl?: string }): Promise<void> {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-uninstall-kept-"));
  const previous = process.env.PDPP_DATA_DIR;
  process.env.PDPP_DATA_DIR = dataDir;
  const server = await startServer({
    asPort: 0,
    autoEnrollEligibleSchedules: false,
    ownerAuthPassword: "",
    preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
    quiet: true,
    rsPort: 0,
    ...(backend.databaseUrl ? { databaseUrl: backend.databaseUrl, storageBackend: "postgres" as const } : { dbPath: join(dataDir, "pdpp.sqlite") }),
  });
  try {
    const asUrl = `http://localhost:${server.asPort}`;
    const rsUrl = `http://localhost:${server.rsPort}`;
    const connectorId = canonicalConnectorKey(spotify.connector_id);
    assert.ok(connectorId);
    const stream = "saved_tracks";
    const manifest = {
      ...spotify,
      connector_key: connectorId,
      // The seed manifest declares no searchable field.
      streams: spotify.streams.map((entry) => (entry.name === stream ? { ...entry, query: { search: { lexical_fields: ["name"] } } } : entry)),
      version: "1.0.0",
    };
    const service = createConnectorInstallService({
      ...installedConnectorManifestRegistration,
      catalogLoader: async () => [{ bindings: {}, config_digest: `sha256:${"c".repeat(64)}`, connector_id: connectorId, connector_key: connectorId, digest: DIGEST, tier: "supported", version: "1.0.0" }],
      dataDir,
      installArtifact: (root) => {
        mkdirSync(join(root, "profile"), { recursive: true });
        mkdirSync(join(root, "dist"), { recursive: true });
        writeFileSync(join(root, "profile", "collection-profile.json"), JSON.stringify(manifest));
        writeFileSync(join(root, "dist", "collection-profile.mjs"), "export {};\n");
        writeFileSync(join(root, "provenance.json"), "{}\n");
      },
      store: createConnectorInstallStore(),
    });
    await service.install(connectorId, DIGEST);

    const instances = backend.databaseUrl ? createPostgresConnectorInstanceStore() : createSqliteConnectorInstanceStore();
    const instanceId = "cin_spotify_kept";
    await instances.upsert({
      connectorId, connectorInstanceId: instanceId, createdAt: NOW, displayName: "My Spotify", ownerSubjectId: "owner_local",
      sourceBinding: { account_hint: "kept" }, sourceBindingKey: "kept", sourceKind: "account", status: "active", updatedAt: NOW,
    });
    await ingestRecord(
      { connector_id: connectorId, connector_instance_id: instanceId },
      { data: { artist_name: "Somebody", id: "t1", name: "Heliotrope" }, key: "t1", stream }
    );

    const bearer = { Authorization: `Bearer ${await ownerToken(asUrl)}` };
    const uninstall = () => json(`${rsUrl}/v1/owner/connector-install/uninstall`, { body: JSON.stringify({ connector_key: connectorId }), headers: { "Content-Type": "application/json" }, method: "POST" });

    const searched = async () => (await json(`${rsUrl}/v1/search?q=Heliotrope`, { headers: bearer })).body.data;
    assert.match(JSON.stringify(await searched()), /"record_key":"t1"/, "found before removal");
    const stillSyncing = await uninstall();
    assert.match(JSON.stringify(stillSyncing.body), /connector_in_use/);

    assert.equal((await json(`${rsUrl}/v1/owner/connections/${instanceId}/revoke`, { headers: bearer, method: "POST" })).status, 200);
    assert.match(JSON.stringify(await searched()), /"record_key":"t1"/, "found after removal, package still installed");
    const removed = await uninstall();
    assert.equal(removed.status, 200, JSON.stringify(removed.body));
    assert.equal(existsSync(join(dataDir, "connectors", connectorId, DIGEST)), false, "the package is gone");

    const page = await json(`${rsUrl}/v1/streams/${stream}/records?connector_instance_id=${instanceId}&limit=10`, { headers: bearer });
    assert.equal(page.status, 200, JSON.stringify(page.body));
    assert.match(JSON.stringify(page.body.data), /Heliotrope/);
    const one = await json(`${rsUrl}/v1/streams/${stream}/records/t1?connection_id=${instanceId}`, { headers: bearer });
    assert.equal(one.status, 200, JSON.stringify(one.body));
    const search = await json(`${rsUrl}/v1/search?q=Heliotrope`, { headers: bearer });
    assert.equal(search.status, 200, JSON.stringify(search.body));
    assert.match(JSON.stringify(search.body.data), /"record_key":"t1"/);

    // The kept records can still be erased without it.
    const erased = await json(`${rsUrl}/v1/owner/connections/${instanceId}`, { headers: bearer, method: "DELETE" });
    assert.equal(erased.status, 200, JSON.stringify(erased.body));
    assert.doesNotMatch(JSON.stringify((await json(`${rsUrl}/v1/search?q=Heliotrope`, { headers: bearer })).body), /"record_key":"t1"/);
  } finally {
    await closeTestServer(server);
    if (previous === undefined) delete process.env.PDPP_DATA_DIR;
    else process.env.PDPP_DATA_DIR = previous;
    rmSync(dataDir, { force: true, recursive: true });
  }
}

test("Uninstall leaves a removed source's records readable (SQLite)", async () => {
  await keptRecordsOutliveThePackage({});
});

test("Uninstall leaves a removed source's records readable (PostgreSQL)", {
  skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset",
}, async () => {
  await withTemporaryPostgresDatabase({
    closeConnections: closePostgresStorage,
    connectionString: configuredPostgresTestUrl as string,
    databaseName: `dc_uninstall_${randomUUID().replaceAll("-", "")}`,
  }, async (databaseUrl) => {
    await keptRecordsOutliveThePackage({ databaseUrl });
  });
});
