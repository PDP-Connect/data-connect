// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A manual "Sync now" reaches the controller's forward-evidence-debt probe while the request that asked for it is still
 * being handled. The probe repairs the connection's summary evidence, and that repair acts for the connection's owner,
 * which a request may not do. If the probe ran inside the request, the repair would be refused, the connection's
 * evidence would be marked failed, and the run would divert to forward collection instead of draining recovery.
 *
 * This drives the real route handler (`POST /_ref/connections/:id/run`) into the real controller, once outside a request
 * and once inside `runAsRequest` (what the transport does for every request), and asserts the run makes the same
 * choice and the evidence stays healthy.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { __resetControllerInteractionStateForTests, createController } from "../runtime/controller.ts";
import type { RuntimeRunConnectorOptions } from "../runtime/index.ts";
import { getConnectorSummaryEvidence } from "../server/connector-summary-read-model.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { runAsRequest, systemScope } from "../server/person-scope.ts";
import type { MountRefConnectorsContext } from "../server/routes/ref-connectors.ts";
import { mountRefConnectionRun } from "../server/routes/ref-connectors.ts";
import { mintReadAuthority } from "./helpers/people/read-authority.ts";

const AMAZON = "amazon";
const CONNECTION = "cin_recovery";
const OWNER = "owner_1";
const TEST_SYSTEM_SCOPE = systemScope("read the evidence the controller probe repaired, in a test");

const AMAZON_MANIFEST = {
  connector_id: AMAZON,
  name: "Amazon",
  runtime_requirements: { bindings: { browser: { required: true } } },
  streams: [
    {
      name: "order_items",
      primary_key: ["id"],
      schema: { properties: { id: { type: "string" } }, required: ["id"], type: "object" },
    },
  ],
  version: "1.0.0",
};

function at<T>(items: readonly T[], index: number): T {
  const item = items[index];
  assert.ok(item, `expected an element at index ${index}`);
  return item;
}

function freshDb(t: TestContext) {
  closeDb();
  const dir = mkdtempSync(join(tmpdir(), "pdpp-probe-in-request-"));
  t.after(() => {
    try {
      __resetControllerInteractionStateForTests();
      closeDb();
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });
  initDb(join(dir, "pdpp.sqlite"));
  __resetControllerInteractionStateForTests();
}

/**
 * A connection with a fresh terminal event and a pending recovery gap, but no repaired evidence yet: the probe's own
 * repair is what makes the evidence current, so a refused repair changes the debt answer.
 */
function seedUnrepairedRecoveryConnection() {
  const now = new Date().toISOString();
  getDb()
    .prepare("INSERT OR IGNORE INTO connectors(connector_id, manifest, created_at) VALUES (?, ?, ?)")
    .run(AMAZON, JSON.stringify(AMAZON_MANIFEST), now);
  getDb()
    .prepare(
      `INSERT OR IGNORE INTO connector_instances(
         connector_instance_id, owner_subject_id, connector_id, display_name, status,
         source_kind, source_binding_key, source_binding_json, created_at, updated_at, revoked_at
       ) VALUES (?, ?, ?, 'x', 'active', 'account', ?, '{}', ?, ?, NULL)`
    )
    .run(CONNECTION, OWNER, AMAZON, CONNECTION, now, now);
  getDb()
    .prepare(
      `INSERT INTO spine_events(
         event_id, event_seq, event_type, occurred_at, recorded_at, scenario_id, trace_id,
         actor_type, actor_id, object_type, object_id, status, run_id, connector_instance_id, manifest_generation, data_json, version
       ) VALUES ('evt_seed_probe_in_request', (SELECT COALESCE(MAX(event_seq),0)+1 FROM spine_events), 'run.completed', ?, ?, 'test', 'trace_seed_probe_in_request', 'runtime', 'test-connector', 'run', 'run_seed_probe_in_request', 'succeeded', 'run_seed_probe_in_request', ?, 0, ?, '1')`
    )
    .run(
      now,
      now,
      CONNECTION,
      JSON.stringify({
        collection_facts: {
          reference_only: true,
          schema_version: 1,
          streams: [{ checkpoint: "committed", collected: 1, considered: 1, stream: "order_items" }],
        },
        connection_id: CONNECTION,
        connector_instance_id: CONNECTION,
      })
    );
}

const pendingGap = {
  attempt_count: 1,
  connector_id: AMAZON,
  connector_instance_id: CONNECTION,
  last_error: { class: "run_cap_deferred" },
  next_attempt_after: null,
  reason: "retry_exhausted",
  status: "pending",
  stream: "order_items",
  updated_at: "2026-07-07T21:00:00.000Z",
};

interface FakeResponse {
  body: unknown;
  end: () => void;
  getHeader: (name: string) => string | undefined;
  readonly headers: Map<string, string>;
  json: (value: unknown) => unknown;
  setHeader: (name: string, value: string) => void;
  status: (code: number) => FakeResponse;
  statusCode: number | null;
}

type FakeRouteHandler = (req: unknown, res: FakeResponse) => unknown;

function newResponse(): FakeResponse {
  return {
    body: null,
    end() {
      // nothing to flush
    },
    getHeader(name) {
      return this.headers.get(name);
    },
    headers: new Map(),
    json(value) {
      this.body = value;
      return value;
    },
    setHeader(name, value) {
      this.headers.set(name, value);
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    statusCode: null,
  };
}

/** The real controller behind the real "run this connection now" route handler. */
function runRouteHandler(controller: ReturnType<typeof createController>): FakeRouteHandler {
  const ctx = {
    canonicalConnectorKey: (value: string | null | undefined) => value ?? null,
    createTraceContext: () => ({ request_id: "req_test", scenario_id: "scn_test", trace_id: "trc_test" }),
    emitSpineEvent: () => Promise.resolve(undefined),
    ensureRequestId: () => "req_test",
    handleError(_res: unknown, err: unknown) {
      throw err;
    },
    pdppError(_res: unknown, status: number, code: string, message: string) {
      throw Object.assign(new Error(message), { code, status });
    },
    requireOwnerSession: (_req: unknown, _res: unknown, next: unknown) =>
      typeof next === "function" ? next() : undefined,
    requireReadAuthority: (_req: unknown, _res: unknown, next: unknown) =>
      typeof next === "function" ? next() : undefined,
    resolveOwnerConnectorNamespace: (
      _req: unknown,
      connectorId: string | null,
      options: { connectorInstanceId?: string | null } = {}
    ) =>
      Promise.resolve({
        connectorId: connectorId ?? AMAZON,
        connectorInstanceId: options.connectorInstanceId ?? CONNECTION,
      }),
    runNow: (
      connectorId: string,
      { connectorInstanceId, ...options }: Parameters<MountRefConnectorsContext["runNow"]>[1]
    ) =>
      controller.runNow(connectorId, {
        ...options,
        ...(connectorInstanceId == null ? {} : { connectorInstanceId }),
        manifest: AMAZON_MANIFEST,
        ownerToken: "owner-token",
      }),
    setReferenceTraceId: () => undefined,
  } as unknown as MountRefConnectorsContext;
  let handler: FakeRouteHandler | null = null;
  const app = {
    post(_path: string, ...handlers: unknown[]) {
      handler = handlers.at(-1) as FakeRouteHandler;
      return app;
    },
  };
  mountRefConnectionRun(app as unknown as Parameters<typeof mountRefConnectionRun>[0], ctx);
  assert.ok(handler, "the route must register its handler");
  return handler;
}

async function syncNow(t: TestContext, { inRequest }: { inRequest: boolean }) {
  freshDb(t);
  seedUnrepairedRecoveryConnection();
  const calls: RuntimeRunConnectorOptions[] = [];
  const controller = createController({
    admitRunConnection: ({ connectorId, connectorInstanceId, ownerSubjectId }) =>
      Promise.resolve({
        connectorId,
        connectorInstanceId: connectorInstanceId ?? CONNECTION,
        ownerSubjectId: ownerSubjectId ?? OWNER,
      }),
    connectorPathResolver: () => "/tmp/connector.ts",
    detailGapStore: {
      listPendingGapsForConnector: () => [pendingGap],
      listPendingGapsForConnectorInstance: () => [pendingGap],
    } as unknown as NonNullable<NonNullable<Parameters<typeof createController>[0]>["detailGapStore"]>,
    logger: { error: () => undefined, warn: () => undefined },
    ownerSubjectId: OWNER,
    runConnectorImpl: (opts) => {
      calls.push(opts);
      return Promise.resolve({ records_emitted: 0, status: "succeeded" });
    },
  });
  const handler = runRouteHandler(controller);
  const readAuthority = await mintReadAuthority("person_session", OWNER);
  const request = { body: {}, params: { connectorInstanceId: CONNECTION }, query: {}, readAuthority };
  const res = newResponse();
  await (inRequest ? runAsRequest(() => handler(request, res)) : handler(request, res));
  await controller.drainActiveRuns(1000);
  const evidence = await getConnectorSummaryEvidence(TEST_SYSTEM_SCOPE, CONNECTION);
  return { calls, evidence, res };
}

test("Sync now outside a request: a recovery backlog with healthy evidence runs recovery-only", async (t) => {
  const { calls, evidence, res } = await syncNow(t, { inRequest: false });
  assert.equal(res.statusCode, 202);
  assert.equal(calls.length, 1);
  assert.equal(at(calls, 0).recoveryOnly, true);
  assert.equal(evidence?.terminal_facts.state, "current");
});

test("Sync now handled inside a request makes the same choice, and the evidence is not marked failed", async (t) => {
  const outside = await syncNow(t, { inRequest: false });
  const inside = await syncNow(t, { inRequest: true });
  assert.equal(inside.res.statusCode, 202);
  assert.equal(inside.calls.length, 1);
  assert.equal(
    at(inside.calls, 0).recoveryOnly,
    at(outside.calls, 0).recoveryOnly,
    "the debt answer inside a request matches the one outside"
  );
  assert.equal(inside.evidence?.terminal_facts.state, "current", "the repair was not refused and marked failed");
  assert.notEqual(inside.evidence?.state, "failed");
});
