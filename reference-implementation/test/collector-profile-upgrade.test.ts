// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Mixed versions of the claude-code Collection Profile.
 *
 * The collector pin and the profile this server registers move together
 * (claude-code 0.3.0 to the current release), but a device and a server do not upgrade at the
 * same moment, and the server registers a pinned profile only when a device
 * enrolls (`ensureReferenceConnectorCatalogEntry`). This test holds one enrolled
 * device across both directions:
 *
 *  - a new collector pushes `usage` to a server that still holds the previous
 *    profile: the push is refused at ingest, nothing is stored;
 *  - the server then registers the new profile: the same connection keeps its
 *    id, its checkpoint and its records, and `usage` is accepted.
 *
 * The same registration is then repeated for the other four re-pinned profiles
 * (codex, google-takeout, apple-photos, imessage), whose streams and keys do not
 * change except for the retired coverage diagnostics stream: the connection
 * id, the checkpoint and the records survive.
 *
 * The last test starts a server the way the desktop app does and leaves the
 * registration to that start.
 *
 * `fixtures/collector-profile-upgrade/<key>-<version>.json` is the verbatim
 * profile the previous pin shipped. Only the device-side process is simulated;
 * enrollment, registration, ingest, state and the health projection are the
 * production paths.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { getConnectorManifest, registerConnector } from "../server/auth.ts";
import { COLLECTOR_PROTOCOL_VERSION } from "../server/collector-protocol.ts";
import { connectorLifecycleDataDir, withConnectorLifecycleLock } from "../server/connector-lifecycle-lock.ts";
import { reconcileDirtyConnectorSummaryEvidence } from "../server/connector-summary-read-model.ts";
import { getDb } from "../server/db.ts";
import { startServer } from "../server/index.ts";
import { readLocalCollectorProfile } from "../server/local-collector-profiles.ts";
import { putSyncState } from "../server/records.ts";
import { runRecordDerivedRepairRound } from "../server/record-derived-repair.ts";
import { listConnectorSummaries } from "../server/ref-control.ts";
import { closeTestServer } from "./helpers/close-test-server.ts";
import { fetchJson, issueOwnerToken, type TestServer } from "./helpers/legacy-upgrade.ts";
import { personScopeFromCheckedSubject, systemScope } from "../server/person-scope.ts";
const defaultOwnerScope = personScopeFromCheckedSubject("owner_local", "owner_session");
const TEST_SYSTEM_SCOPE = systemScope("exercise install-wide summary evidence work in a test");

const HERE = dirname(fileURLToPath(import.meta.url));
const CONNECTOR_ID = "claude-code";
const FIXTURES = join(HERE, "fixtures", "collector-profile-upgrade");
const PROTOCOL_HEADERS = { "X-PDPP-Collector-Protocol": COLLECTOR_PROTOCOL_VERSION };

function postJson(url: string, body: unknown, headers: Record<string, string> = {}) {
  return fetchJson(url, {
    body: JSON.stringify(body),
    headers: { Accept: "application/json", "Content-Type": "application/json", ...headers },
    method: "POST",
  });
}

function canonicalValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(canonicalValue);
  }
  const record = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(record)
      .sort()
      .filter((key) => record[key] !== undefined)
      .map((key) => [key, canonicalValue(record[key])])
  );
}

function bodyHash(records: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(canonicalValue(records)))
    .digest("hex");
}

/** The manifest the server registers for a local-collector connector (see `pinnedLocalCollectorManifest`). */
function enrollmentManifest(connectorId: string, profile: Record<string, unknown>) {
  return { ...profile, connector_id: connectorId, display_name: profile.display_name || connectorId };
}

function register(connectorId: string, profile: Record<string, unknown>) {
  return registerConnector(enrollmentManifest(connectorId, profile), {
    backfillRetrievalIndexes: false,
    replaceAcceptedDigest: true,
  });
}

interface Device {
  connector_instance_id: string;
  device_id: string;
  device_token: string;
  source_instance_id: string;
}

let batchSeq = 0;
function push(asUrl: string, device: Device, connectorId: string, records: readonly Record<string, unknown>[]) {
  batchSeq += 1;
  return postJson(
    `${asUrl}/_ref/device-exporters/${encodeURIComponent(device.device_id)}/ingest-batches`,
    {
      batch_id: `profile-upgrade-${batchSeq}`,
      batch_seq: batchSeq,
      body_hash: bodyHash(records),
      connector_id: connectorId,
      device_id: device.device_id,
      records,
      source_instance_id: device.source_instance_id,
    },
    { Authorization: `Bearer ${device.device_token}`, ...PROTOCOL_HEADERS }
  );
}

function emitted(stream: string, key: string, data: Record<string, unknown>) {
  return { data, emitted_at: "2026-11-05T10:00:00.000Z", record_key: key, stream };
}

async function projectedConnectionIds(): Promise<string[]> {
  await reconcileDirtyConnectorSummaryEvidence(TEST_SYSTEM_SCOPE, null);
  return (await listConnectorSummaries(null, { scope: defaultOwnerScope })).map((summary) => summary.connector_instance_id);
}

function readProfile(file: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(FIXTURES, file), "utf8")) as Record<string, unknown>;
}

function stateRow(connectorInstanceId: string, stream: string) {
  return getDb()
    .prepare("SELECT state_json FROM connector_state WHERE connector_instance_id = ? AND stream = ?")
    .get<{ state_json: string }>(connectorInstanceId, stream)?.state_json;
}

function recordCount(connectorInstanceId: string, stream: string): number {
  return (
    getDb()
      .prepare("SELECT COUNT(*) AS n FROM records WHERE connector_instance_id = ? AND stream = ?")
      .get<{ n: number }>(connectorInstanceId, stream)?.n ?? 0
  );
}

test("a device enrolled on the previous claude-code profile survives the server registering the new profile, in both push directions", async () => {
  const previous = readProfile("claude-code-0.3.0.json");
  const current = readLocalCollectorProfile(CONNECTOR_ID);
  assert.ok(current, "claude-code must have a pinned Collection Profile");
  const names = (profile: Record<string, unknown>) =>
    (profile.streams as { name: string }[]).map((stream) => stream.name);
  assert.equal(previous.version, "0.3.0");
  assert.equal(names(previous).includes("usage"), false);
  assert.equal(names(current).includes("usage"), true);

  const server = (await startServer({
    asPort: 0,
    dbPath: ":memory:",
    quiet: true,
    reconcilePolyfillManifests: false,
    rsPort: 0,
  })) as TestServer;
  try {
    const asUrl = `http://localhost:${server.asPort}`;
    const code = await postJson(`${asUrl}/_ref/device-exporters/enrollment-codes`, {
      connector_id: CONNECTOR_ID,
      local_binding_name: "laptop",
    });
    assert.equal(code.status, 201, JSON.stringify(code.body));
    const enrolled = await postJson(
      `${asUrl}/_ref/device-exporters/enroll`,
      { enrollment_code: code.body.enrollment_code },
      PROTOCOL_HEADERS
    );
    assert.equal(enrolled.status, 201, JSON.stringify(enrolled.body));
    const device = enrolled.body as Device;
    const connectionId = device.connector_instance_id;

    // The server a previous release left behind: it holds the previous profile.
    await register(CONNECTOR_ID, previous);

    const first = await push(asUrl, device, CONNECTOR_ID, [
      emitted("sessions", "s1", { id: "s1" }),
      emitted("messages", "m1", { id: "m1", session_id: "s1" }),
    ]);
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.equal(first.body.connector_instance_id, connectionId);
    const checkpoint = { cursor: "sessions-checkpoint-1" };
    await putSyncState({ connector_id: CONNECTOR_ID, connector_instance_id: connectionId }, { sessions: checkpoint });
    assert.deepEqual(await projectedConnectionIds(), [connectionId]);

    // New collector, previous server: `usage` is not declared, so the push is refused and stores nothing.
    const usage = emitted("usage", "usage", {
      currency: "USD",
      daily_activity: [],
      daily_model_tokens: [],
      hour_counts: {},
      id: "usage",
      models: [],
      source: "stats-cache",
      total_cost_usd_cents: 0,
    });
    const refused = await push(asUrl, device, CONNECTOR_ID, [usage]);
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
    assert.equal(refused.body.error.message, "records[0].stream is not declared by the connector manifest");
    assert.equal(recordCount(connectionId, "usage"), 0);

    // The server registers the new profile.
    await register(CONNECTOR_ID, current);

    const accepted = await push(asUrl, device, CONNECTOR_ID, [usage]);
    assert.equal(accepted.status, 201, JSON.stringify(accepted.body));
    assert.equal(accepted.body.connector_instance_id, connectionId);
    assert.equal(recordCount(connectionId, "usage"), 1);
    // Identity, checkpoint and stored records are untouched by the profile change.
    assert.equal(recordCount(connectionId, "sessions"), 1);
    assert.equal(recordCount(connectionId, "messages"), 1);
    assert.deepEqual(JSON.parse(stateRow(connectionId, "sessions") ?? "null"), checkpoint);
    assert.deepEqual(await projectedConnectionIds(), [connectionId]);
  } finally {
    await closeTestServer(server);
  }
});

interface StreamSchema {
  properties?: Record<string, { enum?: unknown[]; format?: string; type?: string | string[] }>;
  required?: string[];
}

/** The smallest record the profile's own schema accepts for `stream`. */
function minimalRecord(profile: Record<string, unknown>, stream: string, key: string) {
  const declared = (profile.streams as { name: string; schema: StreamSchema }[]).find((s) => s.name === stream);
  assert.ok(declared, `${stream} is declared`);
  const data: Record<string, unknown> = {};
  for (const name of declared.schema.required ?? []) {
    const property = declared.schema.properties?.[name] ?? {};
    const type = [property.type].flat().find((t) => t !== "null");
    if (name === "id") {
      data[name] = key;
    } else if (property.enum) {
      data[name] = property.enum[0];
    } else if (property.format === "date-time") {
      data[name] = "2026-11-05T10:00:00.000Z";
    } else if (type === "integer" || type === "number") {
      data[name] = 1;
    } else if (type === "boolean") {
      data[name] = true;
    } else {
      data[name] = "x";
    }
  }
  return emitted(stream, key, data);
}

/**
 * The four other re-pinned profiles. Their streams, keys and cursors do not
 * change, so the claude-code test above carries the stream-level behaviour; this
 * one proves the registration itself is safe for each of them, against the
 * verbatim profile the previous pin shipped.
 */
const OTHER_REPINNED = [
  { id: "codex", previous: "codex-0.3.0.json" },
  { id: "google-takeout", previous: "google-takeout-0.1.0.json" },
  { id: "apple-photos", previous: "apple-photos-0.1.0.json" },
  { id: "imessage", previous: "imessage-0.1.0.json" },
];

for (const { id, previous: previousFile } of OTHER_REPINNED) {
  test(`${id}: a device enrolled on the previous profile keeps its connection, checkpoint and records when the server registers the new profile`, async () => {
    const previous = readProfile(previousFile);
    const current = readLocalCollectorProfile(id);
    assert.ok(current, `${id} must have a pinned Collection Profile`);
    assert.notEqual(previous.version, current.version);
    const streamNames = (profile: Record<string, unknown>) =>
      (profile.streams as { name: string }[]).map((stream) => stream.name).sort();
    assert.deepEqual(streamNames(previous).filter((name) => name !== "coverage_diagnostics"), streamNames(current), "the re-pin leaves the declared streams alone");
    const stream = (current.streams as { name: string }[]).find((s) => s.name !== "coverage_diagnostics")?.name;
    assert.ok(stream);

    const server = (await startServer({
      asPort: 0,
      dbPath: ":memory:",
      quiet: true,
      reconcilePolyfillManifests: false,
      rsPort: 0,
    })) as TestServer;
    try {
      const asUrl = `http://localhost:${server.asPort}`;
      const code = await postJson(`${asUrl}/_ref/device-exporters/enrollment-codes`, {
        connector_id: id,
        local_binding_name: "laptop",
      });
      assert.equal(code.status, 201, JSON.stringify(code.body));
      const enrolled = await postJson(
        `${asUrl}/_ref/device-exporters/enroll`,
        { enrollment_code: code.body.enrollment_code },
        PROTOCOL_HEADERS
      );
      assert.equal(enrolled.status, 201, JSON.stringify(enrolled.body));
      const device = enrolled.body as Device;
      const connectionId = device.connector_instance_id;

      await register(id, previous);
      const first = await push(asUrl, device, id, [minimalRecord(previous, stream, "r1")]);
      assert.equal(first.status, 201, JSON.stringify(first.body));
      assert.equal(first.body.connector_instance_id, connectionId);
      const checkpoint = { cursor: `${id}-checkpoint-1` };
      await putSyncState({ connector_id: id, connector_instance_id: connectionId }, { [stream]: checkpoint });
      assert.deepEqual(await projectedConnectionIds(), [connectionId]);

      await register(id, current);

      const second = await push(asUrl, device, id, [minimalRecord(current, stream, "r2")]);
      assert.equal(second.status, 201, JSON.stringify(second.body));
      assert.equal(second.body.connector_instance_id, connectionId);
      assert.equal(recordCount(connectionId, stream), 2);
      assert.deepEqual(JSON.parse(stateRow(connectionId, stream) ?? "null"), checkpoint);
      assert.deepEqual(await projectedConnectionIds(), [connectionId]);

    } finally {
      await closeTestServer(server);
    }
  });
}

async function enroll(asUrl: string, binding: string): Promise<Device> {
  const code = await postJson(`${asUrl}/_ref/device-exporters/enrollment-codes`, {
    connector_id: CONNECTOR_ID,
    local_binding_name: binding,
  });
  assert.equal(code.status, 201, JSON.stringify(code.body));
  const enrolled = await postJson(
    `${asUrl}/_ref/device-exporters/enroll`,
    { enrollment_code: code.body.enrollment_code },
    PROTOCOL_HEADERS
  );
  assert.equal(enrolled.status, 201, JSON.stringify(enrolled.body));
  return enrolled.body as Device;
}

test("a restarted server that reconciles no installs, as in the desktop app, takes over the built-in profile and hides nothing", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-device-profile-restart-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  // Neither the option nor the environment switches reconciliation on or off, and the path is not a deployment's.
  assert.equal(process.env.PDPP_RECONCILE_POLYFILL_MANIFESTS, undefined);
  const start = () =>
    startServer({ asPort: 0, dbPath: join(dir, "pdpp.sqlite"), quiet: true, rsPort: 0 }) as Promise<TestServer>;
  const previous = readProfile("claude-code-0.3.0.json");
  const current = readLocalCollectorProfile(CONNECTOR_ID);
  assert.ok(current);
  const retired = "coverage_diagnostics";
  const names = (profile: Record<string, unknown>) =>
    (profile.streams as { name: string }[]).map((stream) => stream.name);
  assert.ok(names(previous).includes(retired) && !names(current).includes(retired));

  let server = await start();
  let connectionId = "";
  try {
    const asUrl = `http://localhost:${server.asPort}`;
    const device = await enroll(asUrl, "laptop");
    connectionId = device.connector_instance_id;
    await register(CONNECTOR_ID, previous);
    const stored = await push(asUrl, device, CONNECTOR_ID, [
      emitted("sessions", "s1", { id: "s1" }),
      minimalRecord(previous, retired, "d1"),
    ]);
    assert.equal(stored.status, 201, JSON.stringify(stored.body));
  } finally {
    await closeTestServer(server);
  }

  server = await start();
  try {
    await server.manifestReconciliationDone;
    const manifest = await getConnectorManifest(CONNECTOR_ID);
    assert.equal(manifest?.version, current.version, "the start replaced the previous profile");
    assert.deepEqual(names(manifest as Record<string, unknown>), [...names(current), retired]);
    const asUrl = `http://localhost:${server.asPort}`;
    const authorization = `Bearer ${await issueOwnerToken(asUrl)}`;
    const assertAllReadable = async (when: string) => {
      for (const [stream, key] of [["sessions", "s1"], [retired, "d1"]] as const) {
        const read = await fetchJson(
          `http://localhost:${server.rsPort}/v1/streams/${stream}/records?connection_id=${connectionId}`,
          { headers: { Authorization: authorization } }
        );
        assert.equal(read.status, 200, `${when}, ${stream}: ${JSON.stringify(read.body)}`);
        assert.deepEqual(read.body.data.map((record: { id: string }) => record.id), [key]);
      }
    };
    await assertAllReadable("after the start");

    await enroll(asUrl, "second-computer");
    await assertAllReadable("after a second computer was paired");

    // The owner goes back to an older server: pairing there leaves the later release alone.
    await register(CONNECTOR_ID, { ...current, version: "999.0.0" });
    await enroll(asUrl, "third-computer");
    assert.equal((await getConnectorManifest(CONNECTOR_ID))?.version, "999.0.0");

    // Pairing reads what is stored and then writes, so it waits for an install of the same connector.
    let pairing: Promise<unknown> = Promise.resolve();
    await withConnectorLifecycleLock(connectorLifecycleDataDir(), CONNECTOR_ID, async () => {
      pairing = enroll(asUrl, "fourth-computer").then(() => "paired");
      assert.equal(await Promise.race([pairing, delay(500, "waiting")]), "waiting");
    });
    assert.equal(await pairing, "paired");
  } finally {
    await closeTestServer(server);
  }
});

test("enrollment queues a changed profile's repair, then identical enrollments do not read retained records", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-enroll-repair-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const start = () => startServer({
    asPort: 0, rsPort: 0, dbPath: join(dir, "pdpp.sqlite"), quiet: true, reconcilePolyfillManifests: false,
  }) as Promise<TestServer>;
  let server = await start();
  try {
    const asUrl = `http://localhost:${server.asPort}`;
    const first = await enroll(asUrl, "first-computer");
    const previous = readProfile("claude-code-0.3.0.json");
    const earlier = {
      ...previous,
      streams: (previous.streams as Record<string, unknown>[]).map(stream =>
        stream.name === "messages" ? { ...stream, cursor_field: "id" } : stream),
    };
    await register(CONNECTOR_ID, earlier);
    const retained = await push(asUrl, first, CONNECTOR_ID, [
      emitted("sessions", "s1", { id: "s1" }),
      emitted("messages", "m1", { id: "m1", session_id: "s1", timestamp: "2026-10-01T09:00:00.000Z" }),
    ]);
    assert.equal(retained.status, 201, JSON.stringify(retained.body));
    const pending = () => getDb().prepare(
      "SELECT stream, job_id FROM record_derived_repair_pending WHERE connector_instance_id = ? ORDER BY stream"
    ).all<{ stream: string; job_id: string }>(first.connector_instance_id);
    // The owner has just paired another computer. A changed declaration must
    // leave a durable repair obligation for the first computer, not run it inline.
    await enroll(asUrl, "second-computer");
    const queued = pending();
    assert.ok(queued.some(row => row.stream === "messages"), JSON.stringify(queued));

    // Observe execution, not only preparation: statements are cached by SQL.
    const proto = Object.getPrototypeOf(getDb().prepare("SELECT 1"));
    const methods = ["get", "all", "iterate"] as const;
    const originals = methods.map(method => proto[method]);
    const reads: string[] = [];
    for (const [index, method] of methods.entries()) {
      proto[method] = function observed(this: { source: string }, ...args: unknown[]) {
        if (/\bFROM\s+records\b/i.test(this.source)) reads.push(this.source);
        return originals[index].apply(this, args);
      };
    }
    try {
      const two = await Promise.all([enroll(asUrl, "third-computer"), enroll(asUrl, "fourth-computer")]);
      assert.notEqual(two[0].connector_instance_id, two[1].connector_instance_id);
    } finally {
      for (const [index, method] of methods.entries()) proto[method] = originals[index];
    }
    assert.deepEqual(reads, [], "unchanged enrollment did not query retained records");
    assert.deepEqual(pending(), queued, "unchanged enrollment preserves existing queued repair");
    assert.equal(recordCount(first.connector_instance_id, "messages"), 1);
    // The queue is durable even if a restart happens before the first repair
    // round. Give the historical row a stale derived value, not changed content.
    const data = () => getDb().prepare(
      "SELECT semantic_time, record_json FROM records WHERE connector_instance_id = ? AND stream = 'messages' AND record_key = 'm1'"
    ).get<{ semantic_time: string; record_json: string }>(first.connector_instance_id);
    const original = data()?.record_json;
    getDb().prepare("UPDATE records SET semantic_time = ? WHERE connector_instance_id = ? AND stream = 'messages' AND record_key = 'm1'")
      .run("2000-01-01T00:00:00.000Z", first.connector_instance_id);
    await closeTestServer(server);
    server = await start();
    assert.deepEqual(pending(), queued);
    assert.equal(data()?.semantic_time, "2000-01-01T00:00:00.000Z");
    const round = await runRecordDerivedRepairRound(TEST_SYSTEM_SCOPE, { connectorId: CONNECTOR_ID });
    assert.equal(round.failed, 0);
    assert.deepEqual(pending(), []);
    assert.equal(data()?.semantic_time, "2026-10-01T09:00:00.000Z");
    assert.equal(data()?.record_json, original);
  } finally {
    await closeTestServer(server);
  }
});
