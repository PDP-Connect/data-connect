// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Route regression tests for the `_ref/dataset/*` and
 * `_ref/records/version-stats` route family.
 *
 * Exercises the routes at the HTTP level to catch wiring regressions
 * that operation-level and auth-gate tests cannot reach. Server runs in
 * open mode (no owner password) so auth does not mask routing errors.
 * Each test verifies the response status code and the top-level `object`
 * discriminator in the envelope.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { mintReadAuthority } from "./helpers/people/read-authority.ts";
import { startServer } from "../server/index.ts";
import { closePostgresStorage, initPostgresStorage, postgresQuery } from "../server/postgres-storage.ts";
import { getRetainedSizeGlobal } from "../server/retained-size-read-model.ts";
import {
  __resetRetainedSizeAutoReconcileThrottleForTest,
  __setRetainedSizeAutoReconcileNowForTest,
  type MountRefDatasetContext,
  mountRefDatasetSummary,
  type RefDatasetReads,
} from "../server/routes/ref-dataset.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

// `startServer` lives in the untyped `server/index.js`. It is not migrated
// to `.ts` yet, but it is a plain `export async function`, so TS can infer
// its real return shape via `ReturnType` — no hand-rolled interface (and no
// cast) needed to describe the `{ asServer, rsServer, asPort, rsPort, ... }`
// object it returns (see the `return { ... }` statement near the end of
// `startServer` in `server/index.js`).
type StartedServer = Awaited<ReturnType<typeof startServer>>;

// Envelope shapes returned by the routes under test. These mirror the
// `object` discriminators and fields the route handlers in
// `server/routes/ref-dataset.ts` actually write via `res.json(...)`.
interface DatasetSummaryEnvelope {
  object: "dataset_summary";
  projection: {
    computed_at?: string | null;
    state: string;
    last_error: string | null;
  };
  record_count: number;
  total_retained_bytes: number;
}

interface DatasetSummaryStreamsEnvelope {
  object: "dataset_summary_streams";
  streams: unknown[];
}

interface DatasetSummaryReconcileEnvelope {
  object: "dataset_summary_reconcile";
  reconciled: number;
}

interface RefDatasetSizeEnvelope {
  grain: string;
  object: "ref_dataset_size";
  rows: unknown[];
}

interface RefDatasetSizeRebuildEnvelope {
  object: "ref_dataset_size_rebuild";
}

interface RefDatasetSizeReconcileEnvelope {
  object: "ref_dataset_size_reconcile";
}

interface RefDatasetTopEnvelope {
  object: "ref_dataset_top";
  rows: unknown[];
}

interface PdppErrorEnvelope {
  error?: {
    code?: string;
  };
}

// `startServer`'s inferred `asServer`/`rsServer` fields (via `checkJs` over
// `server/transport.js`'s untyped `listen()`) come back as a narrower
// `http2.Server`-shaped type that omits `closeAllConnections` even though
// the real runtime object (a Node `http.Server`/`Http2SecureServer`, per the
// `return fastify.server` in `server/transport.js`) has it on Node 18.2+.
// `server/index.js` itself only ever calls it via optional chaining
// (`srv.closeAllConnections?.()`) for the same reason. Mirror that here with
// a runtime feature-detect instead of asserting a shape TS can't verify.
function closeAllConnectionsIfSupported(server: object): void {
  if ("closeAllConnections" in server && typeof server.closeAllConnections === "function") {
    server.closeAllConnections();
  }
}

async function closeServer(server: StartedServer): Promise<void> {
  closeAllConnectionsIfSupported(server.asServer);
  closeAllConnectionsIfSupported(server.rsServer);
  await Promise.allSettled([
    new Promise((resolve) => server.asServer.close(resolve)),
    new Promise((resolve) => server.rsServer.close(resolve)),
  ]);
}

async function withServer(fn: (ctx: { asUrl: string }) => Promise<void>): Promise<void> {
  const server: StartedServer = await startServer({
    asPort: 0,
    dbPath: ":memory:",
    quiet: true,
    rsPort: 0,
  });
  const asUrl = `http://localhost:${server.asPort}`;
  try {
    await fn({ asUrl });
  } finally {
    await closeServer(server);
  }
}

test("GET /_ref/dataset/summary returns dataset_summary envelope", async () => {
  await withServer(async ({ asUrl }) => {
    const resp = await fetch(`${asUrl}/_ref/dataset/summary`);
    assert.equal(resp.status, 200);
    const body = (await resp.json()) as DatasetSummaryEnvelope;
    assert.equal(body.object, "dataset_summary");
    assert.equal(typeof body.record_count, "number");
  });
});

function captureDatasetSummaryHandler(
  ctx: MountRefDatasetContext
): (
  req: { readAuthority?: Awaited<ReturnType<typeof mintReadAuthority>> },
  res: { json: (value: unknown) => unknown }
) => unknown | Promise<unknown> {
  const capture: {
    handler?: (req: unknown, res: { json: (value: unknown) => unknown }) => unknown | Promise<unknown>;
  } = {};
  mountRefDatasetSummary(
    {
      get(_path: string, ...args: unknown[]) {
        capture.handler = args.at(-1) as (
          req: unknown,
          res: { json: (value: unknown) => unknown }
        ) => unknown | Promise<unknown>;
        return this;
      },
      post(_path: string, ..._args: unknown[]) {
        return this;
      },
    },
    ctx
  );
  const { handler } = capture;
  assert.equal(typeof handler, "function");
  assert.ok(handler);
  return async (req, res) => handler({
    ...req,
    readAuthority: req.readAuthority ?? await mintReadAuthority("person_session", "owner_local"),
  }, res);
}

// Mirrors the shape `MountRefDatasetContext.getRetainedSizeGlobal` resolves
// to (`RetainedSizeGlobalRow` in `server/routes/ref-dataset.ts`, not
// exported from there). `metadata` fields are widened to `string | null`
// up front so the fresh/stale literals below are assignable to a single
// shared type without per-field casts.
interface RetainedGlobal {
  blob_bytes: number;
  computed_at: string | null;
  current_record_json_bytes: number;
  dirty: boolean;
  metadata: {
    state: string;
    stale_since: string | null;
    rebuild_status: string;
    last_error: string | null;
    source_high_watermark: string;
  };
  record_count: number;
  record_history_json_bytes: number;
}

function retainedSizeRouteContext(overrides: Partial<RefDatasetReads> = {}): {
  ctx: MountRefDatasetContext;
  dataset: RefDatasetReads;
  state: { global: RetainedGlobal; reconcileCalls: number };
} {
  const freshGlobal: RetainedGlobal = {
    blob_bytes: 0,
    computed_at: "2026-06-25T12:01:00.000Z",
    current_record_json_bytes: 11,
    dirty: false,
    metadata: {
      last_error: null,
      rebuild_status: "idle",
      source_high_watermark: "reconcile:2026-06-25T12:01:00.000Z",
      stale_since: null,
      state: "fresh",
    },
    record_count: 1,
    record_history_json_bytes: 13,
  };
  const staleGlobal: RetainedGlobal = {
    ...freshGlobal,
    computed_at: "2026-06-25T12:00:00.000Z",
    dirty: true,
    metadata: {
      last_error: "bulk write on unknown connection",
      rebuild_status: "idle",
      source_high_watermark: "delta:2026-06-25T12:00:00.000Z",
      stale_since: "2026-06-25T12:00:00.000Z",
      state: "stale",
    },
  };
  const state: { global: RetainedGlobal; reconcileCalls: number } = {
    global: staleGlobal,
    reconcileCalls: 0,
  };
  const dataset: RefDatasetReads = {
    buildRecordVersionStatsEnvelope: async () => ({}),
      // biome-ignore lint/suspicious/noEmptyBlockStatements: skipped test callback is intentionally empty
      createRequestAbortSignal: () => ({ cleanup() {}, signal: new AbortController().signal }),
      createRequestConnectorInstanceStore: () => ({}),
      ownsConnection: () => Promise.resolve(true),
      // biome-ignore lint/suspicious/useAwait: mock preserves the production Promise contract and rejection timing
      ensureDatasetSummaryProjectionHealthy: async () => {
        throw new Error("read path must not auto-heal the SQLite dataset summary projection in retained-size mode");
      },
      getDatasetBlobBytes: async () => 0,
      getDatasetRecordChangesBytes: async () => 13,
      getDatasetRecordsAggregate: async () => ({
        connector_count: 1,
        earliest_ingested_at: null,
        latest_ingested_at: null,
        record_count: 1,
        record_json_bytes: 11,
        stream_count: 1,
      }),
      getDatasetRecordTimeBounds: async () => ({ earliest: null, latest: null }),
      getDatasetSummaryProjection: () => {
        throw new Error("SQLite dataset summary projection should not be used in retained-size mode");
      },
      getDatasetSummaryStreamRecordTimeBounds: async () => ({ earliest: null, latest: null }),
      getRetainedSizeGlobal: async () => state.global,
      isPostgresStorageBackend: () => true,
      listDatasetSummaryStreamProjectionSeeds: async () => [],
      listDatasetTopConnectorCandidates: async () => [],
      listRetainedSizeConnections: async () => [
        {
          connector_id: "test.connector",
          connector_instance_id: "cin_test",
          record_count: 1,
        },
      ],
      listRetainedSizeStreams: async () => [
        {
          computed_at: state.global.computed_at,
          connector_id: "test.connector",
          current_record_json_bytes: 11,
          dirty: false,
          record_count: 1,
          stream: "messages",
        },
      ],
      listRetainedSizeTop: async () => [],
      listStreamProjections: async () => [],
      // biome-ignore lint/suspicious/useAwait: mock preserves the production Promise contract and rejection timing
      rebuildDatasetSummaryProjection: async () => {
        throw new Error("not used");
      },
      // biome-ignore lint/suspicious/useAwait: mock preserves the production Promise contract and rejection timing
      rebuildRetainedSize: async () => {
        throw new Error("read path must not rebuild retained-size projection");
      },
      reconcileDirtyDatasetSummaryRecordTimeBounds: async () => ({ deferred: 0, reconciled: 0, residual: 0 }),
      // biome-ignore lint/suspicious/useAwait: mock preserves the production Promise contract and rejection timing
      reconcileDirtyRetainedSize: async () => {
        state.reconcileCalls += 1;
        state.global = freshGlobal;
        return { connections: 0, streams: 0 };
      },
    ...overrides,
  };
  return {
    ctx: {
      forPerson: () => dataset,
      handleError(_res: unknown, err: unknown) {
        throw err;
      },
      requireReadAuthority: () => undefined,
      pdppError: () => undefined,
      requireOwnerSession: (..._args: unknown[]) => {
        // biome-ignore lint/style/useDestructuring: index access documents the asserted ordered position
        const next = _args[2];
        if (typeof next === "function") {
          (next as () => void)();
        }
      },
    },
    dataset,
    state,
  };
}

test("GET /_ref/dataset/summary auto-reconciles stale retained-size projection metadata", async () => {
  const { ctx, state } = retainedSizeRouteContext();
  const handler = captureDatasetSummaryHandler(ctx);
  const captured: { body: DatasetSummaryEnvelope | null } = { body: null };

  await handler(
    {},
    {
      json(value: unknown) {
        captured.body = value as DatasetSummaryEnvelope;
      },
    }
  );

  assert.equal(state.reconcileCalls, 1);
  const { body } = captured;
  assert.ok(body);
  assert.equal(body.object, "dataset_summary");
  assert.equal(body.projection.state, "fresh");
  assert.equal(body.projection.last_error, null);
  assert.equal(body.total_retained_bytes, 24);
});

test("GET /_ref/dataset/summary leaves retained-size projection stale when auto-reconcile fails", async () => {
  const { ctx, dataset, state } = retainedSizeRouteContext();
  // biome-ignore lint/suspicious/useAwait: mock preserves the production Promise contract and rejection timing
  dataset.reconcileDirtyRetainedSize = async () => {
    state.reconcileCalls += 1;
    throw new Error("simulated reconcile failure");
  };
  const handler = captureDatasetSummaryHandler(ctx);
  const captured: { body: DatasetSummaryEnvelope | null } = { body: null };

  await handler(
    {},
    {
      json(value: unknown) {
        captured.body = value as DatasetSummaryEnvelope;
      },
    }
  );

  assert.equal(state.reconcileCalls, 1);
  const { body } = captured;
  assert.ok(body);
  assert.equal(body.object, "dataset_summary");
  assert.equal(body.projection.state, "stale");
  assert.equal(body.projection.last_error, "bulk write on unknown connection");
});

test("GET /_ref/dataset/summary reconciles each person's projection after another person's reconciliation failure", async () => {
  const failing = retainedSizeRouteContext();
  const succeeding = retainedSizeRouteContext();
  // biome-ignore lint/suspicious/useAwait: mock preserves the production Promise contract and rejection timing
  failing.dataset.reconcileDirtyRetainedSize = async () => {
    failing.state.reconcileCalls += 1;
    throw new Error("simulated reconcile failure");
  };
  const handler = captureDatasetSummaryHandler({
    ...failing.ctx,
    forPerson: (subjectId) => subjectId === "person_a" ? failing.dataset : succeeding.dataset,
  });
  const summaries: DatasetSummaryEnvelope[] = [];
  const response = { json(value: unknown) { summaries.push(value as DatasetSummaryEnvelope); } };
  await handler({ readAuthority: await mintReadAuthority("person_session", "person_a") }, response);
  await handler({ readAuthority: await mintReadAuthority("person_session", "person_b") }, response);
  assert.equal(failing.state.reconcileCalls, 1);
  assert.equal(succeeding.state.reconcileCalls, 1);
  assert.deepEqual(summaries.map((summary) => summary.projection.state), ["stale", "fresh"]);
});

for (const [rebuildStatus, expectedState] of [
  ["idle", "stale"],
  ["running", "rebuilding"],
] as const) {
  test(`GET /_ref/dataset/summary never reports a never-computed projection as fresh (rebuild ${rebuildStatus})`, async () => {
    __resetRetainedSizeAutoReconcileThrottleForTest();
    const { ctx, dataset, state } = retainedSizeRouteContext();
    state.global = {
      ...state.global,
      computed_at: null,
      current_record_json_bytes: 0,
      dirty: false,
      metadata: { ...state.global.metadata, rebuild_status: rebuildStatus, state: "fresh" },
      record_count: 0,
      record_history_json_bytes: 0,
    };
    // biome-ignore lint/suspicious/useAwait: mock preserves the production Promise contract and rejection timing
    dataset.reconcileDirtyRetainedSize = async () => {
      throw new Error("simulated reconcile failure");
    };
    const handler = captureDatasetSummaryHandler(ctx);
    const captured: { body: DatasetSummaryEnvelope | null } = { body: null };

    await handler(
      {},
      {
        json(value: unknown) {
          captured.body = value as DatasetSummaryEnvelope;
        },
      }
    );

    const { body } = captured;
    assert.ok(body);
    assert.equal(body.projection.computed_at, null);
    assert.equal(body.projection.state, expectedState);
    assert.equal(body.record_count, 0);
  });
}

// Same rule as the stubbed tests above, against a real retained_size_global
// row in PostgreSQL: a stored "fresh" with a NULL computed_at is not fresh.
const POSTGRES_URL = configuredPostgresTestUrl;
if (POSTGRES_URL) {
  test("GET /_ref/dataset/summary on a real never-computed PostgreSQL row is not fresh", async () => {
    __resetRetainedSizeAutoReconcileThrottleForTest();
    await initPostgresStorage({ backend: "postgres", databaseUrl: POSTGRES_URL });
    try {
      await postgresQuery("DELETE FROM retained_size_global WHERE projection_key = 'global'");
      await postgresQuery(
        `INSERT INTO retained_size_global(projection_key, dirty, computed_at, metadata_json)
         VALUES('global', 0, NULL, $1::jsonb)`,
        [JSON.stringify({ last_error: null, rebuild_status: "idle", stale_since: null, state: "fresh" })]
      );
      const { ctx } = retainedSizeRouteContext({
        getRetainedSizeGlobal: getRetainedSizeGlobal as unknown as RefDatasetReads["getRetainedSizeGlobal"],
        // biome-ignore lint/suspicious/useAwait: mock preserves the production Promise contract and rejection timing
        reconcileDirtyRetainedSize: async () => {
          throw new Error("simulated reconcile failure");
        },
      });
      const handler = captureDatasetSummaryHandler(ctx);
      const captured: { body: DatasetSummaryEnvelope | null } = { body: null };
      await handler(
        {},
        {
          json(value: unknown) {
            captured.body = value as DatasetSummaryEnvelope;
          },
        }
      );
      const { body } = captured;
      assert.ok(body);
      assert.equal(body.projection.computed_at, null);
      assert.equal(body.projection.state, "stale");
      assert.equal(body.record_count, 0);
    } finally {
      await postgresQuery("DELETE FROM retained_size_global WHERE projection_key = 'global'");
      await closePostgresStorage();
    }
  });
}

test("GET /_ref/dataset/summary throttles repeated retained-size auto-reconcile failures", async () => {
  __resetRetainedSizeAutoReconcileThrottleForTest();
  __setRetainedSizeAutoReconcileNowForTest(() => 1000);
  const { ctx, dataset, state } = retainedSizeRouteContext();
  // biome-ignore lint/suspicious/useAwait: mock preserves the production Promise contract and rejection timing
  dataset.reconcileDirtyRetainedSize = async () => {
    state.reconcileCalls += 1;
    throw new Error("simulated reconcile failure");
  };
  const handler = captureDatasetSummaryHandler(ctx);

  // biome-ignore lint/suspicious/noEmptyBlockStatements: skipped test callback is intentionally empty
  await handler({}, { json() {} });
  // biome-ignore lint/suspicious/noEmptyBlockStatements: skipped test callback is intentionally empty
  await handler({}, { json() {} });

  assert.equal(state.reconcileCalls, 1);
  __resetRetainedSizeAutoReconcileThrottleForTest();
});

test("GET /_ref/dataset/summary/streams returns dataset_summary_streams envelope", async () => {
  await withServer(async ({ asUrl }) => {
    const resp = await fetch(`${asUrl}/_ref/dataset/summary/streams`);
    assert.equal(resp.status, 200);
    const body = (await resp.json()) as DatasetSummaryStreamsEnvelope;
    assert.equal(body.object, "dataset_summary_streams");
    assert.ok(Array.isArray(body.streams));
  });
});

test("GET /_ref/dataset/size defaults to global grain", async () => {
  await withServer(async ({ asUrl }) => {
    const resp = await fetch(`${asUrl}/_ref/dataset/size`);
    assert.equal(resp.status, 200);
    const body = (await resp.json()) as RefDatasetSizeEnvelope;
    assert.equal(body.object, "ref_dataset_size");
    assert.equal(body.grain, "global");
    assert.ok(Array.isArray(body.rows));
  });
});

test("GET /_ref/dataset/size rejects unsupported grain with 400", async () => {
  await withServer(async ({ asUrl }) => {
    const resp = await fetch(`${asUrl}/_ref/dataset/size?grain=nonsense`);
    assert.equal(resp.status, 400);
    const body = (await resp.json()) as PdppErrorEnvelope;
    // biome-ignore lint/suspicious/noUnnecessaryConditions: assertion retains its defensive runtime boundary
    assert.equal(body?.error?.code, "invalid_request");
  });
});

test("GET /_ref/dataset/top returns ref_dataset_top envelope", async () => {
  await withServer(async ({ asUrl }) => {
    const resp = await fetch(`${asUrl}/_ref/dataset/top`);
    assert.equal(resp.status, 200);
    const body = (await resp.json()) as RefDatasetTopEnvelope;
    assert.equal(body.object, "ref_dataset_top");
    assert.ok(Array.isArray(body.rows));
  });
});

test("GET /_ref/records/version-stats returns envelope", async () => {
  await withServer(async ({ asUrl }) => {
    const resp = await fetch(`${asUrl}/_ref/records/version-stats`);
    assert.equal(resp.status, 200);
    const body = await resp.json();
    assert.ok(body !== null && typeof body === "object");
  });
});

test("POST /_ref/dataset/summary/rebuild returns dataset_summary envelope", async () => {
  await withServer(async ({ asUrl }) => {
    const resp = await fetch(`${asUrl}/_ref/dataset/summary/rebuild`, { method: "POST" });
    assert.equal(resp.status, 200);
    const body = (await resp.json()) as DatasetSummaryEnvelope;
    assert.equal(body.object, "dataset_summary");
  });
});

test("POST /_ref/dataset/summary/reconcile returns dataset_summary_reconcile envelope", async () => {
  await withServer(async ({ asUrl }) => {
    const resp = await fetch(`${asUrl}/_ref/dataset/summary/reconcile`, { method: "POST" });
    assert.equal(resp.status, 200);
    const body = (await resp.json()) as DatasetSummaryReconcileEnvelope;
    assert.equal(body.object, "dataset_summary_reconcile");
    assert.equal(typeof body.reconciled, "number");
  });
});

test("POST /_ref/dataset/size/rebuild returns ref_dataset_size_rebuild envelope", async () => {
  await withServer(async ({ asUrl }) => {
    const resp = await fetch(`${asUrl}/_ref/dataset/size/rebuild`, { method: "POST" });
    assert.equal(resp.status, 200);
    const body = (await resp.json()) as RefDatasetSizeRebuildEnvelope;
    assert.equal(body.object, "ref_dataset_size_rebuild");
  });
});

test("POST /_ref/dataset/size/reconcile returns ref_dataset_size_reconcile envelope", async () => {
  await withServer(async ({ asUrl }) => {
    const resp = await fetch(`${asUrl}/_ref/dataset/size/reconcile`, { method: "POST" });
    assert.equal(resp.status, 200);
    const body = (await resp.json()) as RefDatasetSizeReconcileEnvelope;
    assert.equal(body.object, "ref_dataset_size_reconcile");
  });
});
