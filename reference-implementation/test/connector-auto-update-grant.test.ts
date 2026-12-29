// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * An update that installs on its own never drops an app's access. A client grant is issued over HTTP and reads
 * records; a declaration-only update then installs through the automatic updater and the install service's own
 * registration path; the same grant token reads the same records. A renamed stream is held and stays uninstalled.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { registerConnector } from "../server/auth.ts";
import { createAutoUpdater, type SettledRun } from "../server/connector-install/auto-updater.ts";
import {
  type ConnectorCatalogEntry,
  createConnectorInstallService,
  createFileConnectorInstallStore,
} from "../server/connector-install/index.ts";
import { startServer } from "../server/index.ts";
import { ingestRecord } from "../server/records.ts";
import { createRequestConnectorInstanceStore } from "../server/request-store-factories.ts";
import { TEST_PRE_REGISTERED_PUBLIC_CLIENTS } from "./fixtures/demo-clients.ts";
import { closeTestServer } from "./helpers/close-test-server.ts";

interface Manifest extends Record<string, unknown> {
  connector_id: string;
  connector_key: string;
  source?: { display: { name: string }; id: string };
  streams: [GrantFixtureStream];
  version: string;
}

interface GrantFixtureStream extends Record<string, unknown> {
  display: { detail: string; label: string };
  name: string;
  schema: { properties: Record<string, { format?: string; type: string | string[] }>; required: string[]; type: string };
}

interface ReadPage {
  data: { data: Record<string, unknown>; id: string }[];
}

function origin(server: unknown): string {
  const address = (server as { address: () => AddressInfo }).address();
  return `http://${address.family === "IPv6" ? `[${address.address}]` : address.address}:${address.port}`;
}

test("a grant's reads still succeed after a declaration-only update installs on its own; a rename is held", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-auto-update-grant-"));
  const native = JSON.parse(readFileSync(new URL("../fixtures/seed-manifests/northstar-hr.json", import.meta.url), "utf8"));
  const runtime: Manifest = JSON.parse(readFileSync(new URL("../fixtures/seed-manifests/spotify.json", import.meta.url), "utf8"));
  const stream: GrantFixtureStream = {
    consent_time_field: "time",
    display: { detail: "Items.", label: "Your items" },
    name: "grant_items",
    primary_key: ["id"],
    schema: {
      properties: { id: { type: "string" }, status: { type: ["string", "null"] }, time: { format: "date-time", type: "string" } },
      required: ["id"],
      type: "object",
    },
    selection: { fields: true, resources: true },
    semantics: "mutable_state",
  };
  runtime.connector_id = runtime.connector_key;
  runtime.streams = [stream];
  for (const key of ["source_declaration", "selection_presets", "profiles"]) Reflect.deleteProperty(runtime, key);
  Reflect.deleteProperty(native.source_declaration, "selection_presets");
  native.storage_binding.connector_id = runtime.connector_id;
  native.streams = [stream];
  native.source_declaration.streams = [stream];
  const instance = "cin_auto_update_grant";
  const server = await startServer({
    asPort: 0,
    dbPath: ":memory:",
    nativeManifest: native,
    preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
    quiet: true,
    reconcilePolyfillManifests: false,
    rsPort: 0,
    startClientEventDeliveryWorker: false,
  });
  try {
    await registerConnector(runtime);
    const now = new Date().toISOString();
    await createRequestConnectorInstanceStore().upsert({
      connectorId: runtime.connector_id,
      connectorInstanceId: instance,
      createdAt: now,
      displayName: "Grant fixture",
      ownerSubjectId: "owner_local",
      sourceBinding: { fixture: instance },
      sourceBindingKey: instance,
      sourceKind: "manual",
      status: "active",
      updatedAt: now,
    });
    await ingestRecord(
      { connector_id: runtime.connector_id, connector_instance_id: instance },
      { data: { id: "a", status: "active", time: "2026-02-01T00:00:00Z" }, key: "a", stream: stream.name }
    );
    const asUrl = origin(server.asServer);
    const rsUrl = origin(server.rsServer);
    const request = async <Body>(url: string, token?: string, payload?: unknown) => {
      const response = await fetch(url, {
        ...(payload ? { body: JSON.stringify(payload), method: "POST" } : {}),
        headers: { Accept: "application/json", "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      });
      return { body: (await response.json()) as Body, status: response.status };
    };
    const client = TEST_PRE_REGISTERED_PUBLIC_CLIENTS.at(-1);
    assert.ok(client);
    const initiated = await request<{ request_uri: string }>(`${asUrl}/oauth/par`, undefined, {
      authorization_details: [{
        access_mode: "continuous",
        purpose_code: "https://pdpp.dev/purpose/personalization",
        source: { id: native.source_declaration.source.id },
        streams: [{ fields: ["id", "status", "time"], instance_ids: [instance], name: stream.name, time_range: { since: "2026-01-01T00:00:00Z" } }],
        type: "https://pdpp.dev/data-access",
      }],
      client_id: client.client_id,
    });
    assert.equal(initiated.status, 201, JSON.stringify(initiated.body));
    const review = await request<{ approval_review_revision: string }>(`${asUrl}/consent/review`, undefined, { request_uri: initiated.body.request_uri, subject_id: "owner_local" });
    const approved = await request<{ token: string }>(`${asUrl}/consent/approve`, undefined, {
      approval_review_revision: review.body.approval_review_revision,
      confirm_reviewed_decision: "1",
      request_uri: initiated.body.request_uri,
    });
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    const token: string = approved.body.token;
    const read = () => request<ReadPage>(`${rsUrl}/v1/streams/${stream.name}/records`, token);
    const before = await read();
    assert.equal(before.status, 200, JSON.stringify(before.body));
    assert.deepEqual(before.body.data.map((r) => r.id), ["a"]);

    // The install service registers through the production registration, as the server does.
    const manifests = new Map<string, Manifest>();
    const entries: ConnectorCatalogEntry[] = [];
    const publish = (version: string, edit: (m: Manifest) => void): ConnectorCatalogEntry => {
      const manifest: Manifest = JSON.parse(JSON.stringify(runtime));
      manifest.version = version;
      edit(manifest);
      const bytes = JSON.stringify(manifest);
      const entry: ConnectorCatalogEntry = {
        config_digest: `sha256:${"c".repeat(64)}`,
        connector_id: runtime.connector_key,
        connector_key: runtime.connector_key,
        digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
        latest: true,
        tier: "supported",
        version,
      };
      manifests.set(entry.digest, manifest);
      return entry;
    };
    const v1 = publish("1.0.0", () => undefined);
    entries.splice(0, entries.length, v1);
    const service = createConnectorInstallService({
      catalogLoader: async () => entries,
      dataDir,
      installArtifact: (root, target) => {
        mkdirSync(join(root, "profile"), { recursive: true });
        mkdirSync(join(root, "dist"), { recursive: true });
        writeFileSync(join(root, "profile", "collection-profile.json"), JSON.stringify(manifests.get(target.digest)));
        writeFileSync(join(root, "dist", "collection-profile.mjs"), "export {};\n");
        writeFileSync(join(root, "provenance.json"), "{}\n");
      },
      registerManifest: (manifest) => registerConnector(manifest),
      store: createFileConnectorInstallStore(dataDir),
    });
    await service.install(runtime.connector_key, v1.digest);
    const syncs: SettledRun[] = [];
    const updater = createAutoUpdater({
      candidateManifest: async (_id, digest) => manifests.get(digest) ?? null,
      catalog: async () => ({ entries, fetchedAt: null, fresh: true }),
      installed: () => service.status(),
      reconcile: () => service.reconcileAutoUpdate!(),
      rollback: (id, fromDigest) => service.rollbackToPrevious!(id, fromDigest),
      settledRuns: async (_id, since) => syncs.filter((run) => since === null || Date.parse(run.startedAt) >= Date.parse(since)),
      state: service.autoUpdateState!,
      update: (id, expectDigest, unattended) => service.update(id, { expectDigest, unattended }),
    });

    // A declaration-only update: the stream's label and detail change, a field is added.
    entries.splice(0, 1, publish("1.1.0", (m) => {
      m.streams[0].display = { detail: "Edited detail.", label: "Your items, renamed in words" };
      m.streams[0].schema.properties.note = { type: ["string", "null"] };
    }));
    assert.deepEqual((await updater.runOnce()).map((r) => r.outcome), ["installed"]);
    assert.equal((await service.status())[0]?.version, "1.1.0");
    const after = await read();
    assert.equal(after.status, 200, JSON.stringify(after.body));
    assert.deepEqual(after.body.data.map((r) => ({ data: r.data, id: r.id })), before.body.data.map((r) => ({ data: r.data, id: r.id })));

    // The first sync after the update works, so the update is settled.
    syncs.push({ runId: "run_1", sourceId: instance, startedAt: new Date(Date.now() + 1000).toISOString(), status: "succeeded" });
    await updater.runOnce();
    // A renamed stream is held, never installed on its own.
    entries.splice(0, 1, publish("1.1.0", (m) => { m.streams[0].name = "grant_items_renamed"; }));
    assert.deepEqual((await updater.runOnce()).map((r) => r.outcome), ["held"]);
    assert.equal((await service.status())[0]?.version, "1.1.0");
    assert.equal((await read()).status, 200);
  } finally {
    await closeTestServer(server);
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("an approval made before an unattended update keeps its date field, and one for everything gains no new kind", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "pdpp-auto-update-frozen-"));
  const runtime: Manifest = JSON.parse(readFileSync(new URL("../fixtures/seed-manifests/spotify.json", import.meta.url), "utf8"));
  const date = { format: "date-time", type: "string" };
  const stream: GrantFixtureStream = {
    consent_time_field: "created_at",
    display: { detail: "Items.", label: "Your items" },
    name: "grant_items",
    primary_key: ["id"],
    schema: { properties: { created_at: date, id: { type: "string" } }, required: ["id"], type: "object" },
    selection: { fields: true, resources: true },
    semantics: "mutable_state",
  };
  runtime.connector_id = runtime.connector_key;
  runtime.streams = [stream];
  runtime.source = { display: { name: "Grant fixture" }, id: "https://registry.pdpp.dev/sources/grant-fixture" };
  for (const key of ["source_declaration", "selection_presets", "profiles"]) Reflect.deleteProperty(runtime, key);
  const instance = "cin_auto_update_frozen";
  const server = await startServer({
    asPort: 0,
    dbPath: ":memory:",
    preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
    quiet: true,
    reconcilePolyfillManifests: false,
    rsPort: 0,
    startClientEventDeliveryWorker: false,
  });
  try {
    await registerConnector(runtime);
    const now = new Date().toISOString();
    await createRequestConnectorInstanceStore().upsert({
      connectorId: runtime.connector_id,
      connectorInstanceId: instance,
      createdAt: now,
      displayName: "Grant fixture",
      ownerSubjectId: "owner_local",
      sourceBinding: { fixture: instance },
      sourceBindingKey: instance,
      sourceKind: "manual",
      status: "active",
      updatedAt: now,
    });
    const target = { connector_id: runtime.connector_id, connector_instance_id: instance };
    const asUrl = origin(server.asServer);
    const rsUrl = origin(server.rsServer);
    const request = async <Body>(url: string, token?: string, payload?: unknown) => {
      const response = await fetch(url, {
        ...(payload ? { body: JSON.stringify(payload), method: "POST" } : {}),
        headers: { Accept: "application/json", "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      });
      return { body: (await response.json()) as Body, status: response.status };
    };
    const client = TEST_PRE_REGISTERED_PUBLIC_CLIENTS.at(-1);
    assert.ok(client);
    const approve = async (selection: Record<string, unknown>) => {
      const initiated = await request<{ request_uri: string }>(`${asUrl}/oauth/par`, undefined, {
        authorization_details: [{
          access_mode: "continuous",
          purpose_code: "https://pdpp.dev/purpose/personalization",
          source: { id: "https://registry.pdpp.dev/sources/grant-fixture" },
          streams: [{ instance_ids: [instance], ...selection }],
          type: "https://pdpp.dev/data-access",
        }],
        client_id: client.client_id,
      });
      assert.equal(initiated.status, 201, JSON.stringify(initiated.body));
      const review = await request<{ approval_review_revision: string }>(`${asUrl}/consent/review`, undefined, { request_uri: initiated.body.request_uri, subject_id: "owner_local" });
      const approved = await request<{ token: string }>(`${asUrl}/consent/approve`, undefined, {
        approval_review_revision: review.body.approval_review_revision,
        confirm_reviewed_decision: "1",
        request_uri: initiated.body.request_uri,
      });
      assert.equal(approved.status, 200, JSON.stringify(approved.body));
      return approved.body.token;
    };
    const limited = await approve({ fields: ["id", "created_at"], name: stream.name, time_range: { since: "2026-01-01T00:00:00Z" } });
    const everything = await approve({ fields: ["*"], name: "*" });

    const manifests = new Map<string, Manifest>();
    const entries: ConnectorCatalogEntry[] = [];
    const publish = (version: string, edit: (m: Manifest) => void): ConnectorCatalogEntry => {
      const manifest: Manifest = JSON.parse(JSON.stringify(runtime));
      manifest.version = version;
      edit(manifest);
      const entry: ConnectorCatalogEntry = {
        config_digest: `sha256:${"c".repeat(64)}`,
        connector_id: runtime.connector_key,
        connector_key: runtime.connector_key,
        digest: `sha256:${createHash("sha256").update(JSON.stringify(manifest)).digest("hex")}`,
        latest: true,
        tier: "supported",
        version,
      };
      manifests.set(entry.digest, manifest);
      return entry;
    };
    const v1 = publish("1.0.0", () => undefined);
    entries.push(v1);
    const service = createConnectorInstallService({
      catalogLoader: async () => entries,
      dataDir,
      installArtifact: (root, installing) => {
        mkdirSync(join(root, "profile"), { recursive: true });
        mkdirSync(join(root, "dist"), { recursive: true });
        writeFileSync(join(root, "profile", "collection-profile.json"), JSON.stringify(manifests.get(installing.digest)));
        writeFileSync(join(root, "dist", "collection-profile.mjs"), "export {};\n");
        writeFileSync(join(root, "provenance.json"), "{}\n");
      },
      registerManifest: (manifest) => registerConnector(manifest),
      store: createFileConnectorInstallStore(dataDir),
    });
    await service.install(runtime.connector_key, v1.digest);
    const updater = createAutoUpdater({
      candidateManifest: async (_id, digest) => manifests.get(digest) ?? null,
      catalog: async () => ({ entries, fetchedAt: null, fresh: true }),
      installed: () => service.status(),
      reconcile: () => service.reconcileAutoUpdate!(),
      rollback: (id, fromDigest) => service.rollbackToPrevious!(id, fromDigest),
      settledRuns: async () => [],
      state: service.autoUpdateState!,
      update: (id, expectDigest, unattended) => service.update(id, { expectDigest, unattended }),
    });

    // The new version limits by another field and copies a second kind of data.
    entries.splice(0, 1, publish("1.1.0", (m) => {
      const [first] = m.streams;
      first.consent_time_field = "updated_at";
      first.schema.properties.updated_at = date;
      (m.streams as GrantFixtureStream[]).push({ ...structuredClone(first), name: "grant_notes" });
    }));
    assert.deepEqual((await updater.runOnce()).map((r) => r.outcome), ["installed"]);

    // "old" was made before the approval's date and changed after it; "new" the other way round.
    for (const [id, created_at, updated_at] of [
      ["old", "2025-06-01T00:00:00Z", "2026-06-01T00:00:00Z"],
      ["new", "2026-06-01T00:00:00Z", "2025-06-01T00:00:00Z"],
    ] as const) {
      await ingestRecord(target, { data: { created_at, id, updated_at }, key: id, stream: "grant_items" });
    }
    await ingestRecord(target, { data: { created_at: "2026-06-01T00:00:00Z", id: "note" }, key: "note", stream: "grant_notes" });
    const ids = async (token: string) => {
      const page = await request<ReadPage>(`${rsUrl}/v1/streams/grant_items/records`, token);
      assert.equal(page.status, 200, JSON.stringify(page.body));
      return page.body.data.map((r) => r.id).sort();
    };
    assert.deepEqual(await ids(limited), ["new"], "the date limit still reads the field it was approved with");
    assert.deepEqual(await ids(everything), ["new", "old"]);
    const added = await request<unknown>(`${rsUrl}/v1/streams/grant_notes/records`, everything);
    assert.notEqual(added.status, 200, JSON.stringify(added.body));
  } finally {
    await closeTestServer(server);
    rmSync(dataDir, { force: true, recursive: true });
  }
});
