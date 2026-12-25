// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Route regression tests for the `_ref/connectors`, `_ref/connections`,
 * and `_ref/connector-instances` route family extracted to
 * `server/routes/ref-connectors.ts`.
 *
 * Exercises each mounted route at the HTTP level to catch wiring
 * regressions that operation-level and auth-gate tests cannot reach.
 * Server runs in open mode (no owner password) so auth does not mask
 * routing errors. Each test verifies the response status code and a
 * top-level envelope discriminator or error code.
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { emitSpineEvent } from "../lib/spine.ts";
import { createConnectorInstallService, createFileConnectorInstallStore } from "../server/connector-install/index.ts";
import { canonicalConnectorKeyFromManifest } from "../server/connector-key.ts";
import { getDb } from "../server/db.ts";
import { ingestRecord } from "../server/records.ts";
import { startServer } from "../server/index.ts";
import { OWNER_AUTH_DEFAULT_SUBJECT_ID } from "../server/owner-auth.ts";
import { createSqliteConnectorDetailGapStore } from "../server/stores/connector-detail-gap-store.ts";
import { createSqliteConnectorInstanceStore } from "../server/stores/connector-instance-store.ts";
import { resolveCredentialFreeFixtureRunEnv } from "./helpers/credential-free-run-fixture.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REFERENCE_IMPL_DIR = join(__dirname, "..");
const NOW = "2026-05-28T12:00:00.000Z";
const OWNER_SUBJECT_ID = "owner_local";
const SPOTIFY_INSTANCE_ID = "cin_spotify_test";

type RefTestServer = Awaited<ReturnType<typeof startServer>>;

// Manifest shape read directly from `fixtures/seed-manifests/spotify.json`. Only the
// field this suite touches (`connector_id` as a fallback for
// `canonicalConnectorKeyFromManifest`) is declared.
interface ConnectorManifest {
  readonly connector_id: string;
}

interface FetchJsonResult<T> {
  readonly body: T;
  readonly status: number;
}

// Envelope shapes below describe only the fields this suite actually reads
// off `fetchJson` responses. Response bodies are genuinely `unknown` at the
// fetch boundary (arbitrary JSON, or `null`/text on parse failure); each
// call site narrows via `fetchJson<Envelope>(...)` rather than `any`.
interface RefErrorEnvelope {
  readonly error?: {
    readonly code?: string;
    readonly connector_id?: string;
    readonly param?: string;
    readonly recovery_admission_reason?: string;
    readonly pending_pressure_gap_count?: number;
    readonly next_eligible_at?: string;
  };
}

interface RefListEnvelope {
  readonly data?: RefSourceRow[];
  readonly object?: string;
}

interface RefSourceRow {
  readonly connector_implementation?: { readonly connector_id?: string; readonly state?: string } | null;
  readonly connector_instance_id?: string;
  readonly manual_start?: { readonly admitted: boolean; readonly reason?: string; readonly until?: string | null } | null;
  readonly last_run?: {
    readonly connector_error?: unknown;
  } | null;
}

interface RefConnectorDetailEnvelope {
  readonly connector_id?: string;
  readonly object?: string;
}

interface RefConnectionRow {
  readonly connector_id?: string;
  readonly connector_instance_id?: string;
  readonly display_name?: string;
  readonly object?: string;
  readonly schedule?: unknown;
}

interface RefConnectionListEnvelope {
  readonly data?: RefConnectionRow[];
  readonly object?: string;
}

interface RefConnectionEnvelope extends RefConnectionRow, RefErrorEnvelope {
  readonly connection_id?: string;
  readonly deleted?: boolean;
  readonly deleted_record_count?: number;
  readonly revoked_at?: string;
  readonly status?: string;
}

interface RefScheduleEnvelope extends RefErrorEnvelope {
  readonly connector_id?: string;
  readonly connector_instance_id?: string;
  readonly enabled?: boolean;
}

interface RefRunEnvelope {
  readonly run_id?: string;
}

async function closeServer(server: RefTestServer): Promise<void> {
  server.schedulerManager?.stop?.();
  server.asServer.closeAllConnections();
  server.rsServer.closeAllConnections();
  await Promise.allSettled([
    new Promise((resolve) => server.asServer.close(resolve)),
    new Promise((resolve) => server.rsServer.close(resolve)),
  ]);
}

async function fetchJson<T = unknown>(url: string, opts: RequestInit = {}): Promise<FetchJsonResult<T>> {
  const resp = await fetch(url, opts);
  const text = await resp.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { body: body as T, status: resp.status };
}

async function withServer(
  fn: (ctx: { asUrl: string; server: RefTestServer }) => Promise<void>,
  connectorInstallService?: ReturnType<typeof createConnectorInstallService>
): Promise<void> {
  const server: RefTestServer = await startServer({
    asPort: 0,
    ...(connectorInstallService ? { connectorInstallService } : {}),
    connectionScopedRunEnvResolver: resolveCredentialFreeFixtureRunEnv,
    dbPath: ":memory:",
    quiet: true,
    rsPort: 0,
  });
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    await fn({ asUrl, server });
  } finally {
    await closeServer(server);
  }
}

async function registerSpotifyManifest(asUrl: string): Promise<ConnectorManifest> {
  const manifest = JSON.parse(
    readFileSync(join(REFERENCE_IMPL_DIR, "fixtures/seed-manifests/spotify.json"), "utf8")
  ) as ConnectorManifest;
  const resp = await fetch(`${asUrl}/connectors`, {
    body: JSON.stringify(manifest),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
  assert.equal(resp.status, 201, `register spotify failed: ${resp.status}`);
  return manifest;
}

/**
 * Registers the Spotify fixture manifest with a version the reference fixture
 * does not carry. The seed resolver only runs a manifest whose fingerprint
 * matches the fixture, so with no install record this connector has no
 * runnable implementation — the production state of every catalog connector
 * before the owner installs it.
 */
async function registerUninstalledSpotifyManifest(asUrl: string): Promise<ConnectorManifest> {
  const manifest = {
    ...(JSON.parse(readFileSync(join(REFERENCE_IMPL_DIR, "fixtures/seed-manifests/spotify.json"), "utf8")) as Record<
      string,
      unknown
    >),
    version: "99.0.0-catalog",
  } as unknown as ConnectorManifest;
  const resp = await fetch(`${asUrl}/connectors`, {
    body: JSON.stringify(manifest),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
  assert.equal(resp.status, 201, `register uninstalled spotify failed: ${resp.status}`);
  return manifest;
}

function connectorKeyForManifest(manifest: ConnectorManifest): string {
  return canonicalConnectorKeyFromManifest(manifest) ?? manifest.connector_id;
}

async function seedSpotifyInstance(connectorId: string, status?: string): Promise<void> {
  const store = createSqliteConnectorInstanceStore();
  await store.upsert({
    connectorId,
    connectorInstanceId: SPOTIFY_INSTANCE_ID,
    createdAt: NOW,
    displayName: "Spotify - test",
    ownerSubjectId: OWNER_SUBJECT_ID,
    sourceBinding: { account_hint: "test" },
    sourceBindingKey: "acct_test",
    sourceKind: "account",
    ...(status ? { status } : {}),
    updatedAt: NOW,
  });
}

async function seedProviderPressureGap(connectorId: string, retryInMs = 10 * 60 * 1000): Promise<string> {
  const store = createSqliteConnectorDetailGapStore();
  const now = new Date().toISOString();
  const nextAttemptAfter = new Date(Date.now() + retryInMs).toISOString();
  await store.upsertPendingGap({
    connectorId,
    connectorInstanceId: SPOTIFY_INSTANCE_ID,
    detailLocator: { route_template: "GET /v1/tracks/{id}" },
    discoveredRunId: "run_route_discovery",
    gapId: "gap_route_provider_pressure",
    lastRunId: "run_route_prior",
    nextAttemptAfter,
    now,
    reason: "upstream_pressure",
    recordKey: "track_1",
    stream: "tracks",
  });
  return nextAttemptAfter;
}

test("GET /_ref/connectors with limit returns a bounded list envelope", async () => {
  await withServer(async ({ asUrl }) => {
    const { status, body } = await fetchJson<RefListEnvelope>(`${asUrl}/_ref/connectors?limit=50`);
    assert.equal(status, 200);
    assert.equal(body.object, "list");
    assert.ok(Array.isArray(body.data));
  });
});

test("GET /_ref/connectors exposes the bounded runtime connector error on the owner Sources surface", async () => {
  await withServer(async ({ asUrl }) => {
    const manifest = await registerSpotifyManifest(asUrl);
    const connectorId = connectorKeyForManifest(manifest);
    await seedSpotifyInstance(connectorId);
    await emitSpineEvent({
      actor_id: connectorId,
      actor_type: "runtime",
      data: {
        connector_instance_id: SPOTIFY_INSTANCE_ID,
        failure_message: "fetch failed",
        failure_origin: "runtime",
        runtime_failure: {
          cause_chain: [
            { address: "203.0.113.8", code: "UND_ERR_CONNECT_TIMEOUT", port: 443, syscall: "connect" },
            { address: "not-an-ip-address", code: "not_a_runtime_code", syscall: "not_a_syscall" },
          ],
          code: "UND_ERR_CONNECT_TIMEOUT",
          retryable: true,
        },
        source: { id: connectorId, kind: "connector" },
      },
      event_type: "run.failed",
      object_id: "run_owner_sources_runtime_error",
      object_type: "run",
      run_id: "run_owner_sources_runtime_error",
      status: "failed",
    });

    const { status, body } = await fetchJson<RefListEnvelope>(`${asUrl}/_ref/connectors?limit=50`);
    assert.equal(status, 200);
    const source = body.data?.find((row) => row.connector_instance_id === SPOTIFY_INSTANCE_ID);
    assert.deepEqual(source?.last_run?.connector_error, {
      cause_chain: [{ address: "203.0.113.8", code: "UND_ERR_CONNECT_TIMEOUT", port: 443, syscall: "connect" }],
      code: "UND_ERR_CONNECT_TIMEOUT",
      message: "fetch failed",
      origin: "runtime",
      retryable: true,
    });
  });
});

test("GET /_ref/connectors without limit fails explicitly instead of scanning the fleet", async () => {
  await withServer(async ({ asUrl }) => {
    const { status, body } = await fetchJson<RefErrorEnvelope>(`${asUrl}/_ref/connectors`);
    assert.equal(status, 400);
    assert.equal(body.error?.code, "invalid_request");
    assert.equal(body.error?.param, "limit");
  });
});

test("GET /_ref/connectors/:connectorId returns not_found for unknown connector", async () => {
  await withServer(async ({ asUrl }) => {
    const { status, body } = await fetchJson<RefErrorEnvelope>(`${asUrl}/_ref/connectors/does_not_exist`);
    assert.equal(status, 404);
    assert.equal(body?.error?.code, "not_found");
  });
});

test("GET /_ref/connectors/:connectorId returns ref_connector_detail for registered connector", async () => {
  await withServer(async ({ asUrl }) => {
    const manifest = await registerSpotifyManifest(asUrl);
    const connectorId = connectorKeyForManifest(manifest);
    const { status, body } = await fetchJson<RefConnectorDetailEnvelope>(
      `${asUrl}/_ref/connectors/${encodeURIComponent(connectorId)}`
    );
    assert.equal(status, 200);
    assert.equal(body.object, "ref_connector_detail");
    assert.equal(body.connector_id, connectorId);
  });
});

test("GET /_ref/connectors/:connectorId/schedule returns not_found when no schedule exists", async () => {
  await withServer(async ({ asUrl }) => {
    const manifest = await registerSpotifyManifest(asUrl);
    const connectorId = connectorKeyForManifest(manifest);
    await seedSpotifyInstance(connectorId);
    const { status, body } = await fetchJson<RefErrorEnvelope>(
      `${asUrl}/_ref/connectors/${encodeURIComponent(connectorId)}/schedule`
    );
    assert.equal(status, 404);
    assert.equal(body?.error?.code, "not_found");
  });
});

test("GET /_ref/connections returns list envelope", async () => {
  await withServer(async ({ asUrl }) => {
    const { status, body } = await fetchJson<RefListEnvelope>(`${asUrl}/_ref/connections`);
    assert.equal(status, 200);
    assert.equal(body.object, "list");
    assert.ok(Array.isArray(body.data));
  });
});

test("GET /_ref/connector-instances returns list envelope", async () => {
  await withServer(async ({ asUrl }) => {
    const { status, body } = await fetchJson<RefListEnvelope>(`${asUrl}/_ref/connector-instances`);
    assert.equal(status, 200);
    assert.equal(body.object, "list");
    assert.ok(Array.isArray(body.data));
  });
});

test("GET /_ref/connections projects display_name and schedule for seeded instance", async () => {
  await withServer(async ({ asUrl }) => {
    const manifest = await registerSpotifyManifest(asUrl);
    const connectorId = connectorKeyForManifest(manifest);
    await seedSpotifyInstance(connectorId);
    const { status, body } = await fetchJson<RefConnectionListEnvelope>(
      `${asUrl}/_ref/connections?connector_id=${encodeURIComponent(connectorId)}`
    );
    assert.equal(status, 200);
    const rows = body.data;
    assert.ok(rows);
    assert.equal(rows.length, 1);
    const [row] = rows;
    assert.ok(row);
    assert.equal(row.object, "ref_connection");
    assert.equal(row.connector_instance_id, SPOTIFY_INSTANCE_ID);
    assert.equal(row.display_name, "Spotify - test");
    assert.equal(row.schedule, null);
  });
});

test("GET /_ref/connections/:connectorInstanceId returns ref_connection envelope", async () => {
  await withServer(async ({ asUrl }) => {
    const manifest = await registerSpotifyManifest(asUrl);
    await seedSpotifyInstance(connectorKeyForManifest(manifest));
    const { status, body } = await fetchJson<RefConnectionRow>(`${asUrl}/_ref/connections/${SPOTIFY_INSTANCE_ID}`);
    assert.equal(status, 200);
    assert.equal(body.object, "ref_connection");
    assert.equal(body.connector_instance_id, SPOTIFY_INSTANCE_ID);
  });
});

test("GET /_ref/connector-instances/:connectorInstanceId returns ref_connection envelope (alias)", async () => {
  await withServer(async ({ asUrl }) => {
    const manifest = await registerSpotifyManifest(asUrl);
    await seedSpotifyInstance(connectorKeyForManifest(manifest));
    const { status, body } = await fetchJson<RefConnectionRow>(
      `${asUrl}/_ref/connector-instances/${SPOTIFY_INSTANCE_ID}`
    );
    assert.equal(status, 200);
    assert.equal(body.object, "ref_connection");
    assert.equal(body.connector_instance_id, SPOTIFY_INSTANCE_ID);
  });
});

test("PATCH /_ref/connections/:connectorInstanceId rejects empty display_name with invalid_request", async () => {
  await withServer(async ({ asUrl }) => {
    const manifest = await registerSpotifyManifest(asUrl);
    await seedSpotifyInstance(connectorKeyForManifest(manifest));
    const { status, body } = await fetchJson<RefErrorEnvelope>(`${asUrl}/_ref/connections/${SPOTIFY_INSTANCE_ID}`, {
      body: JSON.stringify({ display_name: "   " }),
      headers: { "Content-Type": "application/json" },
      method: "PATCH",
    });
    assert.equal(status, 400);
    assert.equal(body?.error?.code, "invalid_request");
    assert.equal(body?.error?.param, "display_name");
  });
});

test("PATCH /_ref/connections/:connectorInstanceId updates owner-facing display_name", async () => {
  await withServer(async ({ asUrl }) => {
    const manifest = await registerSpotifyManifest(asUrl);
    await seedSpotifyInstance(connectorKeyForManifest(manifest));
    const { status, body } = await fetchJson<RefConnectionRow>(`${asUrl}/_ref/connections/${SPOTIFY_INSTANCE_ID}`, {
      body: JSON.stringify({ display_name: "Renamed" }),
      headers: { "Content-Type": "application/json" },
      method: "PATCH",
    });
    assert.equal(status, 200);
    assert.equal(body.object, "ref_connection");
    assert.equal(body.connector_instance_id, SPOTIFY_INSTANCE_ID);
    assert.equal(body.display_name, "Renamed");
  });
});

test("PATCH /_ref/connections/:connectorInstanceId renames a paused and a disconnected source, and leaves its state", async () => {
  await withServer(async ({ asUrl }) => {
    const manifest = await registerSpotifyManifest(asUrl);
    await seedSpotifyInstance(connectorKeyForManifest(manifest));
    for (const status of ["paused", "revoked"]) {
      createSqliteConnectorInstanceStore().updateStatus(SPOTIFY_INSTANCE_ID, { status, updatedAt: new Date().toISOString() });
      const renamed = await fetchJson<RefConnectionEnvelope>(`${asUrl}/_ref/connections/${SPOTIFY_INSTANCE_ID}`, {
        body: JSON.stringify({ display_name: `Music, ${status}` }),
        headers: { "Content-Type": "application/json" },
        method: "PATCH",
      });
      assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
      assert.deepEqual([renamed.body.display_name, renamed.body.status], [`Music, ${status}`, status]);
    }
  });
});

test("POST /_ref/connections/:connectorInstanceId/run returns 202 (started run)", async () => {
  await withServer(async ({ asUrl, server }) => {
    const manifest = await registerSpotifyManifest(asUrl);
    await seedSpotifyInstance(connectorKeyForManifest(manifest));
    const resp = await fetchJson<RefRunEnvelope>(`${asUrl}/_ref/connections/${SPOTIFY_INSTANCE_ID}/run`, {
      method: "POST",
    });
    assert.equal(resp.status, 202);
    assert.ok(resp.body.run_id);
    await server.controller.cancelRun(resp.body.run_id, OWNER_AUTH_DEFAULT_SUBJECT_ID);
    await server.controller.awaitRun(resp.body.run_id);
  });
});

test("POST /_ref/connections/:connectorInstanceId/run returns recovery admission fields during provider-pressure cooldown", async () => {
  await withServer(async ({ asUrl }) => {
    const manifest = await registerSpotifyManifest(asUrl);
    const connectorId = connectorKeyForManifest(manifest);
    await seedSpotifyInstance(connectorId);
    const nextAttemptAfter = await seedProviderPressureGap(connectorId);

    const { status, body } = await fetchJson<RefErrorEnvelope>(`${asUrl}/_ref/connections/${SPOTIFY_INSTANCE_ID}/run`, {
      method: "POST",
    });

    assert.equal(status, 425);
    assert.equal(body?.error?.code, "provider_pressure_cooldown");
    assert.equal(body?.error?.recovery_admission_reason, "cooldown");
    assert.equal(body?.error?.pending_pressure_gap_count, 1);
    const nextEligibleAt = body?.error?.next_eligible_at;
    assert.ok(nextEligibleAt);
    assert.ok(
      Date.parse(nextEligibleAt) >= Date.parse(nextAttemptAfter),
      `next_eligible_at should honor the connector retry floor: ${nextEligibleAt}`
    );
  });
});

test("POST /_ref/connections/:connectorInstanceId/run refuses an uninstalled connector with connector_not_installed", async () => {
  await withServer(async ({ asUrl }) => {
    const manifest = await registerUninstalledSpotifyManifest(asUrl);
    const connectorId = connectorKeyForManifest(manifest);
    await seedSpotifyInstance(connectorId);

    const { status, body } = await fetchJson<RefErrorEnvelope>(`${asUrl}/_ref/connections/${SPOTIFY_INSTANCE_ID}/run`, {
      method: "POST",
    });

    assert.equal(status, 409);
    assert.equal(body?.error?.code, "connector_not_installed");
    assert.equal(body?.error?.connector_id, connectorId);
  });
});

// `manual_start` is the server's one answer to "would a manual start be admitted now?", computed by the controller from the
// same preconditions `runNow` runs. Each test reads it through the real list route and then presses Sync now through the
// real run route, so the two can only agree.
// The page of connections skips the controller's per-connection check where batched reads show nothing in the way,
// and the single-connection read always asks the controller: both must give the same answer in every state.
async function manualStartOf(asUrl: string): Promise<RefSourceRow["manual_start"]> {
  const answers: Array<RefSourceRow["manual_start"]> = [];
  for (const query of [`connection=${SPOTIFY_INSTANCE_ID}`, "limit=50"]) {
    const { status, body } = await fetchJson<RefListEnvelope>(`${asUrl}/_ref/connectors?${query}`);
    assert.equal(status, 200, query);
    const row = body.data?.find((candidate) => candidate.connector_instance_id === SPOTIFY_INSTANCE_ID);
    assert.ok(row, `the seeded connection is listed (${query})`);
    answers.push(row.manual_start);
  }
  assert.deepEqual(answers[1], answers[0], "the page of connections and the single-connection read give one answer");
  return answers[0];
}

async function failedRunWithoutSchedule(connectorId: string): Promise<void> {
  await emitSpineEvent({
    actor_id: connectorId,
    actor_type: "runtime",
    data: {
      connector_instance_id: SPOTIFY_INSTANCE_ID,
      failure_message: "fetch failed",
      failure_origin: "runtime",
      runtime_failure: { code: "UND_ERR_CONNECT_TIMEOUT", retryable: true },
      source: { id: connectorId, kind: "connector" },
    },
    event_type: "run.failed",
    object_id: "run_manual_start_failed",
    object_type: "run",
    run_id: "run_manual_start_failed",
    status: "failed",
  });
}

test("an installed connection whose last run failed and that has no schedule is admitted, and Sync now starts", async () => {
  await withServer(async ({ asUrl, server }) => {
    const manifest = await registerSpotifyManifest(asUrl);
    const connectorId = connectorKeyForManifest(manifest);
    await seedSpotifyInstance(connectorId);
    await failedRunWithoutSchedule(connectorId);

    const schedule = await fetchJson<RefErrorEnvelope>(`${asUrl}/_ref/connectors/${encodeURIComponent(connectorId)}/schedule`);
    assert.equal(schedule.status, 404, "no schedule is armed");
    assert.deepEqual(await manualStartOf(asUrl), { admitted: true });

    const run = await fetchJson<RefRunEnvelope>(`${asUrl}/_ref/connections/${SPOTIFY_INSTANCE_ID}/run`, { method: "POST" });
    assert.equal(run.status, 202, "the run route admits what the summary said it would");
    assert.ok(run.body.run_id);
    await server.controller.cancelRun(run.body.run_id, OWNER_AUTH_DEFAULT_SUBJECT_ID);
    await server.controller.awaitRun(run.body.run_id);
  });
});

test("a provider-pressure cooldown refuses with the reason and the time, and the run route refuses with the same", async () => {
  await withServer(async ({ asUrl }) => {
    const manifest = await registerSpotifyManifest(asUrl);
    const connectorId = connectorKeyForManifest(manifest);
    await seedSpotifyInstance(connectorId);
    await seedProviderPressureGap(connectorId);

    const answer = await manualStartOf(asUrl);
    assert.equal(answer?.admitted, false);
    assert.equal(answer?.reason, "provider_pressure_cooldown");
    assert.ok(answer?.until, "the refusal names when it ends");

    const run = await fetchJson<RefErrorEnvelope>(`${asUrl}/_ref/connections/${SPOTIFY_INSTANCE_ID}/run`, { method: "POST" });
    assert.equal(run.status, 425);
    assert.equal(run.body.error?.code, answer?.reason);
    assert.equal(run.body.error?.next_eligible_at, answer?.until);
  });
});

test("a provider-pressure floor that has passed refuses nothing, and Sync now starts", async () => {
  await withServer(async ({ asUrl, server }) => {
    const manifest = await registerSpotifyManifest(asUrl);
    const connectorId = connectorKeyForManifest(manifest);
    await seedSpotifyInstance(connectorId);
    await seedProviderPressureGap(connectorId, -10 * 60 * 1000);

    assert.deepEqual(await manualStartOf(asUrl), { admitted: true });
    const run = await fetchJson<RefRunEnvelope>(`${asUrl}/_ref/connections/${SPOTIFY_INSTANCE_ID}/run`, { method: "POST" });
    assert.equal(run.status, 202);
    assert.ok(run.body.run_id);
    await server.controller.cancelRun(run.body.run_id, OWNER_AUTH_DEFAULT_SUBJECT_ID);
    await server.controller.awaitRun(run.body.run_id);
  });
});

test("a connection with a run going refuses a manual start with run_already_active, and a second press is refused the same", async () => {
  await withServer(async ({ asUrl, server }) => {
    const manifest = await registerSpotifyManifest(asUrl);
    const connectorId = connectorKeyForManifest(manifest);
    await seedSpotifyInstance(connectorId);
    const first = await fetchJson<RefRunEnvelope>(`${asUrl}/_ref/connections/${SPOTIFY_INSTANCE_ID}/run`, { method: "POST" });
    assert.equal(first.status, 202);
    assert.ok(first.body.run_id);

    assert.deepEqual(await manualStartOf(asUrl), { admitted: false, reason: "run_already_active", until: null });
    const second = await fetchJson<RefErrorEnvelope>(`${asUrl}/_ref/connections/${SPOTIFY_INSTANCE_ID}/run`, { method: "POST" });
    assert.equal(second.status, 409);
    assert.equal(second.body.error?.code, "run_already_active");

    await server.controller.cancelRun(first.body.run_id, OWNER_AUTH_DEFAULT_SUBJECT_ID);
    await server.controller.awaitRun(first.body.run_id);
    assert.deepEqual(await manualStartOf(asUrl), { admitted: true }, "the answer follows the run ending");
  });
});

test("a connector with no implementation refuses a manual start with connector_not_installed, as the run route does", async () => {
  await withServer(async ({ asUrl }) => {
    const manifest = await registerUninstalledSpotifyManifest(asUrl);
    const connectorId = connectorKeyForManifest(manifest);
    await seedSpotifyInstance(connectorId);

    assert.deepEqual(await manualStartOf(asUrl), { admitted: false, reason: "connector_not_installed", until: null });
    const run = await fetchJson<RefErrorEnvelope>(`${asUrl}/_ref/connections/${SPOTIFY_INSTANCE_ID}/run`, { method: "POST" });
    assert.equal(run.body.error?.code, "connector_not_installed");
  });
});

test("a paused connection has no admission answer: unknown, neither admitted nor refused", async () => {
  await withServer(async ({ asUrl }) => {
    const manifest = await registerSpotifyManifest(asUrl);
    const connectorId = connectorKeyForManifest(manifest);
    await seedSpotifyInstance(connectorId, "paused");
    assert.equal(await manualStartOf(asUrl), null);
  });
});

test("a draft connection has an admission answer: its first sync is admitted by the same checks, so its retry is not guessed", async () => {
  await withServer(async ({ asUrl }) => {
    const manifest = await registerSpotifyManifest(asUrl);
    const connectorId = connectorKeyForManifest(manifest);
    await seedSpotifyInstance(connectorId, "draft");
    assert.deepEqual(await manualStartOf(asUrl), { admitted: true });
  });
  await withServer(async ({ asUrl }) => {
    const manifest = await registerUninstalledSpotifyManifest(asUrl);
    const connectorId = connectorKeyForManifest(manifest);
    await seedSpotifyInstance(connectorId, "draft");
    assert.deepEqual(await manualStartOf(asUrl), { admitted: false, reason: "connector_not_installed", until: null });
  });
});

test("GET /_ref/connectors reports that a connector is unpublished before any run is attempted", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "ref-summary-catalog-"));
  const service = createConnectorInstallService({
    catalogLoader: async () => [],
    dataDir,
    registerManifest: () => Promise.resolve(),
    store: createFileConnectorInstallStore(dataDir),
  });
  try {
    await withServer(async ({ asUrl }) => {
      const uninstalled = await registerUninstalledSpotifyManifest(asUrl);
      const connectorId = connectorKeyForManifest(uninstalled);
      await seedSpotifyInstance(connectorId);

      const url = `${asUrl}/_ref/connectors?limit=50`;
      const unchecked = await fetchJson<RefListEnvelope>(url);
      const uncheckedRow = unchecked.body.data?.find((row) => row.connector_instance_id === SPOTIFY_INSTANCE_ID);
      assert.deepEqual(uncheckedRow?.connector_implementation, { connector_id: connectorId, state: "catalog_unavailable" });

      await service.catalog();
      const before = await fetchJson<RefListEnvelope>(url);
      assert.equal(before.status, 200);
      const uninstalledRow = before.body.data?.find((row) => row.connector_instance_id === SPOTIFY_INSTANCE_ID);
      assert.deepEqual(uninstalledRow?.connector_implementation, { connector_id: connectorId, state: "not_published" });

      // Re-registering the reference fixture manifest makes the seed connector
      // runnable again; the summary must follow without a run in between.
      await registerSpotifyManifest(asUrl);
      const after = await fetchJson<RefListEnvelope>(`${asUrl}/_ref/connectors?limit=50`);
      const fixtureRow = after.body.data?.find((row) => row.connector_instance_id === SPOTIFY_INSTANCE_ID);
      assert.deepEqual(fixtureRow?.connector_implementation, { connector_id: connectorId, state: "built_in" });
    }, service);
  } finally {
    rmSync(dataDir, { force: true, recursive: true });
  }
});

test("PUT /_ref/connections/:connectorInstanceId/schedule upserts and returns schedule", async () => {
  await withServer(async ({ asUrl }) => {
    const manifest = await registerSpotifyManifest(asUrl);
    const connectorId = connectorKeyForManifest(manifest);
    await seedSpotifyInstance(connectorId);
    const { status, body } = await fetchJson<RefScheduleEnvelope>(
      `${asUrl}/_ref/connections/${SPOTIFY_INSTANCE_ID}/schedule`,
      {
        body: JSON.stringify({ enabled: true, interval_seconds: 3600 }),
        headers: { "Content-Type": "application/json" },
        method: "PUT",
      }
    );
    assert.equal(status, 200);
    assert.equal(body.connector_id, connectorId);
    assert.equal(body.connector_instance_id, SPOTIFY_INSTANCE_ID);
    assert.equal(body.enabled, true);
  });
});

test("POST /_ref/connections/:connectorInstanceId/schedule/pause disables an existing schedule", async () => {
  await withServer(async ({ asUrl }) => {
    const manifest = await registerSpotifyManifest(asUrl);
    await seedSpotifyInstance(connectorKeyForManifest(manifest));
    await fetchJson(`${asUrl}/_ref/connections/${SPOTIFY_INSTANCE_ID}/schedule`, {
      body: JSON.stringify({ enabled: true, interval_seconds: 3600 }),
      headers: { "Content-Type": "application/json" },
      method: "PUT",
    });
    const { status, body } = await fetchJson<RefScheduleEnvelope>(
      `${asUrl}/_ref/connections/${SPOTIFY_INSTANCE_ID}/schedule/pause`,
      { method: "POST" }
    );
    assert.equal(status, 200);
    assert.equal(body.enabled, false);
  });
});

test("POST /_ref/connections/:connectorInstanceId/schedule/resume enables a paused schedule", async () => {
  await withServer(async ({ asUrl }) => {
    const manifest = await registerSpotifyManifest(asUrl);
    await seedSpotifyInstance(connectorKeyForManifest(manifest));
    await fetchJson(`${asUrl}/_ref/connections/${SPOTIFY_INSTANCE_ID}/schedule`, {
      body: JSON.stringify({ enabled: false, interval_seconds: 3600 }),
      headers: { "Content-Type": "application/json" },
      method: "PUT",
    });
    const { status, body } = await fetchJson<RefScheduleEnvelope>(
      `${asUrl}/_ref/connections/${SPOTIFY_INSTANCE_ID}/schedule/resume`,
      { method: "POST" }
    );
    assert.equal(status, 200);
    assert.equal(body.enabled, true);
  });
});

test("DELETE /_ref/connections/:connectorInstanceId/schedule returns 204 after deletion", async () => {
  await withServer(async ({ asUrl }) => {
    const manifest = await registerSpotifyManifest(asUrl);
    await seedSpotifyInstance(connectorKeyForManifest(manifest));
    await fetchJson(`${asUrl}/_ref/connections/${SPOTIFY_INSTANCE_ID}/schedule`, {
      body: JSON.stringify({ enabled: true, interval_seconds: 3600 }),
      headers: { "Content-Type": "application/json" },
      method: "PUT",
    });
    const resp = await fetch(`${asUrl}/_ref/connections/${SPOTIFY_INSTANCE_ID}/schedule`, {
      method: "DELETE",
    });
    assert.equal(resp.status, 204);
  });
});

test("each schedule change on the source page leaves one entry for Activity", async () => {
  await withServer(async ({ asUrl }) => {
    const manifest = await registerSpotifyManifest(asUrl);
    const connectorKey = connectorKeyForManifest(manifest);
    await seedSpotifyInstance(connectorKey);
    const url = `${asUrl}/_ref/connections/${SPOTIFY_INSTANCE_ID}/schedule`;
    const set = await fetch(url, {
      body: JSON.stringify({ enabled: true, interval_seconds: 86_400 }),
      headers: { "Content-Type": "application/json" },
      method: "PUT",
    });
    assert.equal(set.status, 200, await set.text());
    assert.equal((await fetch(`${url}/pause`, { method: "POST" })).status, 200);
    assert.equal((await fetch(`${url}/resume`, { method: "POST" })).status, 200);
    assert.equal((await fetch(url, { method: "DELETE" })).status, 204);
    assert.equal((await fetch(url, { method: "DELETE" })).status, 404, "nothing changed, so nothing to log");
    const rows = getDb()
      .prepare("SELECT object_id, status, data_json FROM spine_events WHERE event_type = 'owner_agent.connection.schedule' ORDER BY rowid")
      .all() as { data_json: string; object_id: string; status: string }[];
    assert.deepEqual(
      rows.map((row) => [row.object_id, row.status, (JSON.parse(row.data_json) as { operation: string }).operation]),
      ["set_schedule", "pause_schedule", "resume_schedule", "delete_schedule"].map((operation) => [SPOTIFY_INSTANCE_ID, "succeeded", operation])
    );
  });
});

test("DELETE /_ref/connections/:connectorInstanceId/schedule returns 404 when nothing to delete", async () => {
  await withServer(async ({ asUrl }) => {
    const manifest = await registerSpotifyManifest(asUrl);
    await seedSpotifyInstance(connectorKeyForManifest(manifest));
    const { status, body } = await fetchJson<RefErrorEnvelope>(
      `${asUrl}/_ref/connections/${SPOTIFY_INSTANCE_ID}/schedule`,
      { method: "DELETE" }
    );
    assert.equal(status, 404);
    assert.equal(body?.error?.code, "not_found");
  });
});

// ─── Owner-session connection revoke / delete (shared-cascade siblings) ──────
//
// These pin that the cookie-authed `/_ref/connections/:id/revoke` and
// `DELETE /_ref/connections/:id` routes delegate to the SAME connector-instance
// store primitives the owner-agent bearer routes use (no Console-only cascade),
// and that the shared typed refusals flow through unchanged. The server runs in
// open mode, so the owner-session gate does not mask routing here; a dedicated
// auth-gate boundary test would cover the non-owner-session rejection.

test("POST /_ref/connections/:id/revoke flips one instance to revoked via the shared store primitive", async () => {
  await withServer(async ({ asUrl }) => {
    const manifest = await registerSpotifyManifest(asUrl);
    await seedSpotifyInstance(connectorKeyForManifest(manifest));
    const { status, body } = await fetchJson<RefConnectionEnvelope>(
      `${asUrl}/_ref/connections/${SPOTIFY_INSTANCE_ID}/revoke`,
      { method: "POST" }
    );
    assert.equal(status, 200);
    assert.equal(body.object, "ref_connection_revoke");
    assert.equal(body.connection_id, SPOTIFY_INSTANCE_ID);
    assert.equal(body.status, "revoked");
    assert.ok(body.revoked_at, "revoke response carries revoked_at");
    // The flip is durable in the shared store: the instance now reads revoked.
    const store = createSqliteConnectorInstanceStore();
    const after = await store.get(SPOTIFY_INSTANCE_ID);
    assert.ok(after, "instance must still exist in the store after the route");
    assert.equal(after.status, "revoked", "instance must be revoked in the store after the route");
  });
});

test("POST /_ref/connections/:id/revoke disconnects a paused source too", async () => {
  await withServer(async ({ asUrl }) => {
    const manifest = await registerSpotifyManifest(asUrl);
    await seedSpotifyInstance(connectorKeyForManifest(manifest));
    const store = createSqliteConnectorInstanceStore();
    await store.updateStatus(SPOTIFY_INSTANCE_ID, { status: "paused", updatedAt: new Date().toISOString() });
    const { status, body } = await fetchJson<RefConnectionEnvelope>(
      `${asUrl}/_ref/connections/${SPOTIFY_INSTANCE_ID}/revoke`,
      { method: "POST" }
    );
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal((await store.get(SPOTIFY_INSTANCE_ID))?.status, "revoked");
  });
});

test("POST /_ref/connections/:id/revoke is a zero-cascade soft flip: the row is preserved (not deleted), repeat returns connector_instance_inactive", async () => {
  await withServer(async ({ asUrl }) => {
    const manifest = await registerSpotifyManifest(asUrl);
    await seedSpotifyInstance(connectorKeyForManifest(manifest));
    const first = await fetchJson(`${asUrl}/_ref/connections/${SPOTIFY_INSTANCE_ID}/revoke`, {
      method: "POST",
    });
    assert.equal(first.status, 200);
    // Revoke is NOT delete: the connector_instances row is preserved in the
    // shared store (soft flip to `revoked`), so already-collected records,
    // grants, and audit are retained. The active-status resolver gates the
    // detail/revoke routes for a revoked instance, which is exactly why a second
    // revoke surfaces the shared store's typed already-inactive error rather
    // than re-revoking or 404'ing.
    const store = createSqliteConnectorInstanceStore();
    const preserved = await store.get(SPOTIFY_INSTANCE_ID);
    assert.ok(preserved, "revoke preserves the connector_instances row (soft flip, not delete)");
    assert.equal(preserved.status, "revoked");
    const second = await fetchJson<RefErrorEnvelope>(`${asUrl}/_ref/connections/${SPOTIFY_INSTANCE_ID}/revoke`, {
      method: "POST",
    });
    assert.equal(second.status, 400);
    assert.equal(second.body?.error?.code, "connector_instance_inactive");
  });
});

test("DELETE /_ref/connections/:id delegates to the shared deleteConnection cascade and removes the row", async () => {
  await withServer(async ({ asUrl }) => {
    const manifest = await registerSpotifyManifest(asUrl);
    await seedSpotifyInstance(connectorKeyForManifest(manifest));
    const { status, body } = await fetchJson<RefConnectionEnvelope>(
      `${asUrl}/_ref/connections/${SPOTIFY_INSTANCE_ID}`,
      {
        method: "DELETE",
      }
    );
    assert.equal(status, 200);
    assert.equal(body.object, "ref_connection_delete");
    assert.equal(body.connection_id, SPOTIFY_INSTANCE_ID);
    assert.equal(body.deleted, true);
    assert.equal(typeof body.deleted_record_count, "number");
    // The connector_instances row is gone: detail no longer resolves to a stored row,
    // and a repeat delete is a clean typed not-found (no existence leak).
    const repeat = await fetchJson<RefErrorEnvelope>(`${asUrl}/_ref/connections/${SPOTIFY_INSTANCE_ID}`, {
      method: "DELETE",
    });
    assert.equal(repeat.status, 404);
    assert.equal(repeat.body?.error?.code, "connector_instance_not_found");
  });
});

test("DELETE /_ref/connections/:id returns connector_instance_not_found for an unknown connection", async () => {
  await withServer(async ({ asUrl }) => {
    await registerSpotifyManifest(asUrl);
    const { status, body } = await fetchJson<RefErrorEnvelope>(`${asUrl}/_ref/connections/cin_does_not_exist`, {
      method: "DELETE",
    });
    assert.equal(status, 404);
    assert.equal(body?.error?.code, "connector_instance_not_found");
  });
});

// ─── Source-identity boundary: canonical key on the wire ─────────────────
//
// These tests pin the invariant that `/_ref/connections` and
// `/_ref/connections/:id` MUST NOT expose URL-shaped connector_id values
// in their responses even when the storage row carries a registry URL (a
// pre-migration state). The `projectRefConnection` function canonicalizes
// via `ctx.canonicalConnectorKey` at the response boundary so downstream
// consumers (dashboard, MCP tools, clients) never see URL-shaped IDs.

const SPOTIFY_URL_ID = "https://registry.pdpp.dev/connectors/spotify";
const PRE_MIGRATION_INSTANCE_ID = "cin_spotify_pre_migration";

function seedSpotifyInstanceWithUrlId(): void {
  // Bypass the normalizing store to simulate a pre-migration row that carries
  // a URL-shaped connector_id. The connectors FK must be satisfied first, so
  // we INSERT OR IGNORE a raw connectors row under the URL id before inserting
  // the instance. In production this situation arises when the migration has
  // not yet run; the projection boundary must canonicalize regardless.
  const db = getDb();
  db.prepare("INSERT OR IGNORE INTO connectors(connector_id, manifest, created_at) VALUES (?, ?, ?)").run(
    SPOTIFY_URL_ID,
    JSON.stringify({ connector_id: SPOTIFY_URL_ID }),
    NOW
  );
  db.prepare(
    `INSERT OR IGNORE INTO connector_instances(
      connector_instance_id, owner_subject_id, connector_id, display_name,
      status, source_kind, source_binding_key, source_binding_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, 'active', 'account', 'acct_pre', '{}', ?, ?)`
  ).run(PRE_MIGRATION_INSTANCE_ID, OWNER_SUBJECT_ID, SPOTIFY_URL_ID, "Spotify pre-migration", NOW, NOW);
}

test("GET /_ref/connections projects canonical connector_key even when storage row carries a URL-shaped connector_id", async () => {
  await withServer(async ({ asUrl }) => {
    // Register Spotify so the connector row exists (required by the FK and
    // namespace resolver). The manifest carries the URL connector_id;
    // registerConnector normalizes it to the canonical key. The instance
    // is then seeded with the raw URL id to simulate a pre-migration row.
    await registerSpotifyManifest(asUrl);
    seedSpotifyInstanceWithUrlId();

    const { status, body } = await fetchJson<RefConnectionListEnvelope>(`${asUrl}/_ref/connections`);
    assert.equal(status, 200);
    const row = body.data?.find((r) => r.connector_instance_id === PRE_MIGRATION_INSTANCE_ID);
    assert.ok(row, "pre-migration instance must appear in list");
    assert.equal(row.connector_id, "spotify", "URL-shaped connector_id must be projected as the canonical short key");
    assert.ok(row.connector_id);
    assert.ok(!row.connector_id.startsWith("https://"), "connector_id MUST NOT start with https:// on the wire");
  });
});

test("GET /_ref/connections canonical connector_id filter matches pre-migration URL-id instance", async () => {
  await withServer(async ({ asUrl }) => {
    await registerSpotifyManifest(asUrl);
    seedSpotifyInstanceWithUrlId();

    const { status, body } = await fetchJson<RefConnectionListEnvelope>(
      `${asUrl}/_ref/connections?connector_id=spotify`
    );
    assert.equal(status, 200);
    const row = body.data?.find((r) => r.connector_instance_id === PRE_MIGRATION_INSTANCE_ID);
    assert.ok(row, "canonical connector_id filter must match pre-migration instance");
    assert.equal(row.connector_id, "spotify");
  });
});

test("GET /_ref/connections/:id projects canonical connector_key for pre-migration URL-id instance", async () => {
  await withServer(async ({ asUrl }) => {
    await registerSpotifyManifest(asUrl);
    seedSpotifyInstanceWithUrlId();

    const { status, body } = await fetchJson<RefConnectionRow>(
      `${asUrl}/_ref/connections/${PRE_MIGRATION_INSTANCE_ID}`
    );
    assert.equal(status, 200);
    assert.equal(body.object, "ref_connection");
    assert.equal(
      body.connector_id,
      "spotify",
      "URL-shaped connector_id must be projected as the canonical short key on detail"
    );
  });
});

test("GET /_ref/connector-instances projects canonical connector_key for pre-migration URL-id instance", async () => {
  await withServer(async ({ asUrl }) => {
    await registerSpotifyManifest(asUrl);
    seedSpotifyInstanceWithUrlId();

    const { status, body } = await fetchJson<RefConnectionListEnvelope>(`${asUrl}/_ref/connector-instances`);
    assert.equal(status, 200);
    const row = body.data?.find((r) => r.connector_instance_id === PRE_MIGRATION_INSTANCE_ID);
    assert.ok(row, "pre-migration instance must appear in connector-instances list");
    assert.equal(
      row.connector_id,
      "spotify",
      "URL-shaped connector_id must be projected as the canonical short key on connector-instances list"
    );
  });
});

test("GET /_ref/connector-instances canonical connector_id filter matches pre-migration URL-id instance", async () => {
  await withServer(async ({ asUrl }) => {
    await registerSpotifyManifest(asUrl);
    seedSpotifyInstanceWithUrlId();

    const { status, body } = await fetchJson<RefConnectionListEnvelope>(
      `${asUrl}/_ref/connector-instances?connector_id=spotify`
    );
    assert.equal(status, 200);
    const row = body.data?.find((r) => r.connector_instance_id === PRE_MIGRATION_INSTANCE_ID);
    assert.ok(row, "canonical connector_id filter must match pre-migration instance");
    assert.equal(row.connector_id, "spotify");
  });
});

// ─── Canonical connection id through delete and revoke ──────────────────────
//
// The console posts the `connection_id` it read from the connection list to
// `DELETE /_ref/connections/:id` and `POST /_ref/connections/:id/revoke`. With
// two connections, the id taken from the wire for one of them must act on that
// connection only; the other keeps its row, status and records.

const OTHER_SPOTIFY_INSTANCE_ID = "cin_spotify_other";

async function seedTwoSpotifyConnections(asUrl: string): Promise<{
  connectorKey: string;
  keepId: string;
  targetId: string;
}> {
  const manifest = await registerSpotifyManifest(asUrl);
  const connectorKey = connectorKeyForManifest(manifest);
  const store = createSqliteConnectorInstanceStore();
  for (const [id, hint] of [
    [OTHER_SPOTIFY_INSTANCE_ID, "other"],
    [SPOTIFY_INSTANCE_ID, "target"],
  ] as const) {
    await store.upsert({
      connectorId: connectorKey,
      connectorInstanceId: id,
      createdAt: NOW,
      displayName: `Spotify - ${hint}`,
      ownerSubjectId: OWNER_SUBJECT_ID,
      sourceBinding: { account_hint: hint },
      sourceBindingKey: `acct_${hint}`,
      sourceKind: "account",
      updatedAt: NOW,
    });
    await ingestRecord(
      { connector_id: connectorKey, connector_instance_id: id },
      { data: { id: `${id}_rec`, name: "track" }, key: `${id}_rec`, stream: "tracks" }
    );
  }
  // Take both ids from the wire, the way the console does.
  const list = await fetchJson<{ data?: Array<{ connection_id?: string; connector_instance_id?: string; display_name?: string }> }>(
    `${asUrl}/_ref/connectors?limit=50`
  );
  const target = list.body.data?.find((row) => row.display_name === "Spotify - target");
  const keep = list.body.data?.find((row) => row.display_name === "Spotify - other");
  assert.ok(target?.connection_id && keep?.connection_id, "the list carries connection_id for both connections");
  assert.equal(
    target.connection_id,
    target.connector_instance_id,
    "the wire's connection_id and connector_instance_id name the same connection"
  );
  return { connectorKey, keepId: keep.connection_id, targetId: target.connection_id };
}

function recordCount(connectorInstanceId: string): number {
  return (
    getDb().prepare("SELECT COUNT(*) AS n FROM records WHERE connector_instance_id = ?").get(connectorInstanceId) as {
      n: number;
    }
  ).n;
}

test("DELETE /_ref/connections/:connection_id erases that connection and leaves the other with its records", async () => {
  await withServer(async ({ asUrl }) => {
    const { keepId, targetId } = await seedTwoSpotifyConnections(asUrl);
    assert.equal(recordCount(targetId), 1);
    assert.equal(recordCount(keepId), 1);
    const del = await fetchJson<RefConnectionEnvelope>(`${asUrl}/_ref/connections/${encodeURIComponent(targetId)}`, {
      method: "DELETE",
    });
    assert.equal(del.status, 200);
    assert.equal(del.body.connection_id, targetId);
    const store = createSqliteConnectorInstanceStore();
    assert.equal(await store.get(targetId), null, "the deleted connection's row is gone");
    assert.equal(recordCount(targetId), 0, "the deleted connection's records are gone");
    const kept = await store.get(keepId);
    assert.ok(kept, "the other connection still exists");
    assert.equal(kept.status, "active");
    assert.equal(recordCount(keepId), 1, "the other connection's records are untouched");
  });
});

test("POST /_ref/connections/:connection_id/revoke revokes that connection only and keeps every record", async () => {
  await withServer(async ({ asUrl }) => {
    const { keepId, targetId } = await seedTwoSpotifyConnections(asUrl);
    const res = await fetchJson<RefConnectionEnvelope>(
      `${asUrl}/_ref/connections/${encodeURIComponent(targetId)}/revoke`,
      { method: "POST" }
    );
    assert.equal(res.status, 200);
    assert.equal(res.body.connection_id, targetId);
    const store = createSqliteConnectorInstanceStore();
    assert.equal((await store.get(targetId))?.status, "revoked");
    assert.equal(recordCount(targetId), 1, "revoke keeps the revoked connection's records");
    assert.equal((await store.get(keepId))?.status, "active", "the other connection is still active");
    assert.equal(recordCount(keepId), 1, "the other connection's records are untouched");
  });
});
