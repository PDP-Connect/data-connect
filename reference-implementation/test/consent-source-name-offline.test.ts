// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { registerConnector, seedPreRegisteredClients } from "../server/auth.ts";
import { canonicalConnectorKey } from "../server/connector-key.ts";
import { createConnectorInstallService } from "../server/connector-install/index.ts";
import { installedConnectorManifestRegistration } from "../server/connector-install/manifest-registration.ts";
import { closeDb } from "../server/db.ts";
import { startServer } from "../server/index.ts";
import { createSqliteConnectorInstanceStore } from "../server/stores/connector-instance-store.ts";

// The approval page names each source. When the source is not registered under its
// declared ID, that lookup must not wait on the signed connector catalog registry.

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLIENT_ID = "consent_source_name_offline_client";
const INSTANCE_ID = "cin_consent_source_name_offline";
const SOURCE_ID = "https://sources.example.test/offline-name/spotify";
const RENDER_BOUND_MS = 5000;
const BDI_TAG_RE = /<\/?bdi>/gu;
const DECLARED_NAME_RE = /Offline Spotify/;

interface TestHttpServer {
  close: (callback: () => void) => void;
  closeAllConnections?: () => void;
}

interface TestServerHandle {
  abortStartupBackfill: (reason: string) => void;
  asPort: number;
  asServer: TestHttpServer;
  rsServer: TestHttpServer;
  schedulerManager?: { stop: () => void };
  startupBackfillDone: Promise<unknown>;
  startupRunHistoryBackfillDone: Promise<unknown>;
  startupSummaryEvidenceSweepDone: Promise<unknown>;
  stopBrowserSurfaceLeaseSweep: () => void;
  stopClientEventDeliveryWorker: () => Promise<void>;
  stopConnectorMaintenanceSweep: () => void;
}

async function closeServer(server: TestServerHandle): Promise<void> {
  server.abortStartupBackfill("consent source name offline test shutdown");
  server.schedulerManager?.stop();
  server.stopBrowserSurfaceLeaseSweep();
  server.stopConnectorMaintenanceSweep();
  server.asServer.closeAllConnections?.();
  server.rsServer.closeAllConnections?.();
  const closeOne = (target: TestHttpServer) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 2000);
      target.close(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  await Promise.allSettled([
    closeOne(server.asServer),
    closeOne(server.rsServer),
    server.startupBackfillDone,
    server.startupRunHistoryBackfillDone,
    server.startupSummaryEvidenceSweepDone,
    server.stopClientEventDeliveryWorker(),
  ]);
}

function spotifyWithDeclaredSource(): Record<string, unknown> & { connector_id: string } {
  const manifest = JSON.parse(readFileSync(join(__dirname, "../fixtures/seed-manifests/spotify.json"), "utf8"));
  const topArtists = (manifest.streams as Array<Record<string, unknown> & { name: string }>).find(
    (stream) => stream.name === "top_artists"
  );
  assert.ok(topArtists);
  const { coverage_strategy: _c, freshness_strategy: _f, incremental: _i, ...declarationStream } = topArtists as Record<string, unknown>;
  return {
    ...manifest,
    source_declaration: {
      declaration_version: "consent-name-offline-v1",
      display: { name: "Offline Spotify" },
      protocol_version: "0.1.0",
      publisher: { id: "https://publishers.example.test/offline-name" },
      source: { id: SOURCE_ID, kind: "connector" },
      streams: [{ ...declarationStream, display: { label: "Artists" } }],
    },
  };
}

test.afterEach(() => {
  closeDb();
});

for (const [label, catalogLoader] of [
  ["never resolves", () => new Promise<never>(() => undefined)],
  ["always fails", () => Promise.reject(new Error("registry unreachable"))],
] as const) {
  test(`approval page renders without the connector catalog when the loader ${label}`, async () => {
    let catalogCalls = 0;
    const dataDir = mkdtempSync(join(tmpdir(), "consent-name-offline-"));
    const connectorInstallService = createConnectorInstallService({
      ...installedConnectorManifestRegistration,
      dataDir,
      catalogLoader: () => {
        catalogCalls += 1;
        return catalogLoader();
      },
    });
    const server = (await startServer({
      asPort: 0,
      connectorInstallService,
      dbPath: ":memory:",
      quiet: true,
      rsPort: 0,
    })) as TestServerHandle;
    try {
      const asUrl = `http://localhost:${server.asPort}`;
      const manifest = spotifyWithDeclaredSource();
      const registered = await fetch(`${asUrl}/connectors`, {
        body: JSON.stringify(manifest),
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        method: "POST",
      });
      assert.equal(registered.status, 201, await registered.text());
      await registerConnector(spotifyWithDeclaredSource());
      await seedPreRegisteredClients([
        { client_id: CLIENT_ID, client_name: "Offline client", client_uri: "https://client.example.test/offline", registration_mode: "pre_registered_public" },
      ]);
      const now = new Date().toISOString();
      await createSqliteConnectorInstanceStore().upsert({
        connectorId: canonicalConnectorKey(manifest.connector_id) ?? manifest.connector_id,
        connectorInstanceId: INSTANCE_ID,
        createdAt: now,
        displayName: "Offline account",
        ownerSubjectId: "owner_local",
        sourceBinding: { fixture: INSTANCE_ID },
        sourceBindingKey: INSTANCE_ID,
        sourceKind: "account",
        status: "active",
        updatedAt: now,
      });
      const par = await fetch(`${asUrl}/oauth/par`, {
        body: JSON.stringify({
          authorization_details: [
            {
              access_mode: "continuous",
              purpose_code: "https://pdpp.dev/purpose/personalization",
              purpose_description: "Offline name check",
              retention: { max_duration: "P30D", on_expiry: "delete" },
              source: { id: SOURCE_ID, kind: "connector" },
              streams: [{ fields: ["id", "name"], instance_ids: [INSTANCE_ID], name: "top_artists" }],
              type: "https://pdpp.dev/data-access",
            },
          ],
          client_id: CLIENT_ID,
        }),
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        method: "POST",
      });
      assert.equal(par.status, 201);
      const { request_uri: requestUri } = (await par.json()) as { request_uri: string };

      const response = await fetch(`${asUrl}/consent?request_uri=${encodeURIComponent(requestUri)}`, {
        signal: AbortSignal.timeout(RENDER_BOUND_MS),
      });
      const html = (await response.text()).replace(BDI_TAG_RE, "");
      assert.equal(response.status, 200, html);
      assert.match(html, DECLARED_NAME_RE, "the page names the source from what is already known");
      assert.equal(catalogCalls, 0, "a page render never asks the catalog loader");
    } finally {
      await closeServer(server);
      rmSync(dataDir, { force: true, recursive: true });
    }
  });
}
