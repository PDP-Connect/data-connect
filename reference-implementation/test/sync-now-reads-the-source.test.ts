// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * "Sync now" through the real route handler (`POST /_ref/connections/:id/run`) into the real controller, once outside a
 * request and once inside `runAsRequest` (what the transport does for every request): it reads the source although
 * details wait, and a run for those details follows.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { __resetControllerInteractionStateForTests, createController } from "../runtime/controller.ts";
import type { RuntimeRunConnectorOptions } from "../runtime/index.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { runAsRequest } from "../server/person-scope.ts";
import type { MountRefConnectorsContext } from "../server/routes/ref-connectors.ts";
import { mountRefConnectionRun } from "../server/routes/ref-connectors.ts";
import { mintReadAuthority } from "./helpers/people/read-authority.ts";

const AMAZON = "amazon";
const CONNECTION = "cin_recovery";
const OWNER = "owner_1";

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

function freshDb(t: TestContext) {
  closeDb();
  const dir = mkdtempSync(join(tmpdir(), "pdpp-sync-now-reads-"));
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

function seedConnection() {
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
    runNow: (connectorId: string, options: Record<string, unknown>) =>
      controller.runNow(connectorId, {
        ...options,
        manifest: AMAZON_MANIFEST,
        ownerToken: "owner-token",
      } as Parameters<typeof controller.runNow>[1]),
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
  seedConnection();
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
  // The second drain waits for the run that the first one's end started.
  await controller.drainActiveRuns(1000);
  await controller.drainActiveRuns(1000);
  return { modes: calls.map((call) => call.recoveryOnly), status: res.statusCode };
}

for (const inRequest of [false, true]) {
  test(`Sync now ${inRequest ? "inside" : "outside"} a request reads, then fetches the waiting details`, async (t) => {
    assert.deepEqual(await syncNow(t, { inRequest }), { modes: [false, true], status: 202 });
  });
}
