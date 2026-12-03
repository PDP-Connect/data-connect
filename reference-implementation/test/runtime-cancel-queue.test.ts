// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Runtime cancellation tests for a connector that has already filled the
// parent runtime's ingest queue. Gmail can produce this shape while attachment
// hydration and message records are being forwarded to the resource server.

import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { runConnector } from "./helpers/run-bundled-connector.ts";
import { closeDb, initDb } from "../server/db.ts";

const STREAM = "items";
// Records the stub emits in one burst; the runtime queues one ingest per record.
const FLOOD_SIZE = 120;
const MANIFEST = {
  connector_id: "https://registry.pdpp.dev/connectors/cancel-queue-regression",
  runtime_requirements: {},
  streams: [
    {
      name: STREAM,
      primary_key: "id",
      schema: { properties: { id: { type: "string" } }, required: ["id"], type: "object" },
    },
  ],
  version: "0.1.0",
};

function freshDb(): string {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-runtime-cancel-queue-db-"));
  closeDb();
  initDb(join(dir, "pdpp.sqlite"));
  return dir;
}

function writeFloodStub({ ignoreSigterm }: { ignoreSigterm: boolean }): { path: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-runtime-cancel-queue-"));
  const path = join(dir, "stub.mjs");
  const sigtermHandler = ignoreSigterm
    ? 'process.on("SIGTERM", () => { /* force the parent runtime fallback */ });'
    : "// default SIGTERM disposition: exit immediately";
  writeFileSync(
    path,
    `
import { createInterface } from "node:readline";

${sigtermHandler}

await new Promise((resolve) => {
  const reader = createInterface({ input: process.stdin, crlfDelay: Infinity });
  reader.once("line", () => { reader.close(); resolve(); });
});

for (let i = 0; i < ${FLOOD_SIZE}; i += 1) {
  process.stdout.write(JSON.stringify({
    type: "RECORD",
    stream: "${STREAM}",
    key: String(i),
    data: { id: String(i) },
    emitted_at: new Date().toISOString(),
  }) + "\\n");
}
setInterval(() => {}, 1000);
`,
    "utf8"
  );
  chmodSync(path, 0o755);
  return { dir, path };
}

async function runCancelQueueScenario(
  t: TestContext,
  { abortReason = "owner_cancelled", ignoreSigterm, runId }: { abortReason?: string | null; ignoreSigterm: boolean; runId: string }
): Promise<{ ingestCount: number; requestCountAtCancel: number | null; result: unknown }> {
  if (!ignoreSigterm) {
    // The runtime escalates to SIGKILL on its own 250 ms timer if the child has
    // not exited. The cooperative scenario is about the child exiting on
    // SIGTERM, not about how fast the host lets it: freeze the timer and never
    // tick it, so a loaded host cannot turn `owner_cancelled` into
    // `owner_cancel_forced`. The mock server below waits on events, not timers.
    t.mock.timers.enable({ apis: ["setTimeout"] });
  }
  const dbDir = freshDb();
  t.after(() => {
    closeDb();
    rmSync(dbDir, { force: true, recursive: true });
  });
  const previousBatchSize = process.env.PDPP_RUNTIME_BATCH_SIZE;
  process.env.PDPP_RUNTIME_BATCH_SIZE = "1";
  t.after(() => {
    if (previousBatchSize === undefined) {
      delete process.env.PDPP_RUNTIME_BATCH_SIZE;
    } else {
      process.env.PDPP_RUNTIME_BATCH_SIZE = previousBatchSize;
    }
  });

  let ingestCount = 0;
  let requestCountAtCancel: number | null = null;
  let resolveFirstIngest!: () => void;
  const firstIngest = new Promise<void>((resolve) => {
    resolveFirstIngest = resolve;
  });
  const cancellation = new AbortController();
  const cancelled = new Promise<void>((resolve) => {
    cancellation.signal.addEventListener("abort", () => resolve(), { once: true });
  });
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      const { method, url } = req;
      const { pathname } = new URL(url ?? "/", "http://localhost");
      if (method === "POST" && pathname === `/v1/ingest/${STREAM}`) {
        ingestCount += 1;
        if (ingestCount === 1) {
          resolveFirstIngest();
        }
        // The first ingest stays in flight until the run is cancelled, so the
        // rest of the flood is provably queued behind it when cancellation lands.
        const respond = () => {
          res.writeHead(200, { "content-type": "application/json" });
          // Mirror the real hosted RS envelope (server/routes/rs-mutation.ts
          // always sets hostedRejectionReceipts: true), which the runtime's
          // strict readIngestResponse (runtime/ingest-failure.ts) requires.
          const lineCount = body.split("\\n").filter(Boolean).length;
          res.end(
            JSON.stringify({
              records_accepted: lineCount,
              records_attempted: lineCount,
              records_rejected: 0,
              rejections: [],
            })
          );
        };
        if (ingestCount === 1) {
          void cancelled.then(respond);
        } else {
          respond();
        }
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const { dir, path } = writeFloodStub({ ignoreSigterm });
  t.after(() => rmSync(dir, { force: true, recursive: true }));

  cancellation.signal.addEventListener("abort", () => {
    requestCountAtCancel = ingestCount;
  });
  firstIngest.then(() => cancellation.abort(abortReason ?? undefined));
  const result = await runConnector({
    admitRunConnection: async ({ connectorId, ownerSubjectId }) => ({
      connectorId,
      connectorInstanceId: "cin_cancel_queue_regression",
      ownerSubjectId: ownerSubjectId ?? "owner_local",
    }),
    cancelSignal: cancellation.signal,
    collectionMode: "full_refresh",
    connectorId: MANIFEST.connector_id,
    connectorPath: path,
    detailGapStore: {
      listPendingGaps: async () => [],
      markGapStatus: async () => null,
      upsertPendingGap: async () => null,
    },
    manifest: MANIFEST,
    onInteraction: () => ({ status: "cancelled", type: "INTERACTION_RESPONSE" }),
    onProgress: () => undefined,
    ownerToken: "test-owner-token",
    persistState: true,
    rsUrl: `http://127.0.0.1:${address.port}`,
    runId,
    state: null,
  });

  return { ingestCount, requestCountAtCancel, result };
}

test("runtime cancellation drops queued ingest work for a cooperative child", async (t) => {
  const { ingestCount, requestCountAtCancel, result } = await runCancelQueueScenario(t, {
    ignoreSigterm: false,
    runId: "run_cancel_queue_graceful",
  });
  assert.equal((result as { status: string }).status, "cancelled");
  assert.equal((result as { terminal_reason: string }).terminal_reason, "owner_cancelled");
  assert.equal(ingestCount, requestCountAtCancel, "no queued ingest starts after cooperative cancellation");
  assert.ok(ingestCount >= 1, "the first already-started ingest is preserved");
  assert.ok(ingestCount < FLOOD_SIZE, "terminalization does not drain the queued flood");
});

test("runtime cancellation drops queued ingest work for an uncooperative child", async (t) => {
  const { ingestCount, requestCountAtCancel, result } = await runCancelQueueScenario(t, {
    ignoreSigterm: true,
    runId: "run_cancel_queue_forced",
  });
  assert.equal((result as { status: string }).status, "cancelled");
  assert.equal((result as { terminal_reason: string }).terminal_reason, "owner_cancel_forced");
  assert.equal(ingestCount, requestCountAtCancel, "no queued ingest starts after forced cancellation");
  assert.ok(ingestCount >= 1, "the first already-started ingest is preserved");
  assert.ok(ingestCount < FLOOD_SIZE, "forced terminalization does not drain the queued flood");
});

// A cancel DataConnect requests itself (a browser view it could not restore) is not the owner's Stop. The
// controller aborts the run's signal with the reason `system_cancelled`; the run must not be recorded as
// `owner_cancelled`, which the pages word as "You stopped this sync."
for (const ignoreSigterm of [false, true]) {
  test(`a cancel DataConnect requested ends as system_cancelled (${ignoreSigterm ? "forced" : "cooperative"} child)`, async (t) => {
    const { result } = await runCancelQueueScenario(t, {
      abortReason: "system_cancelled",
      ignoreSigterm,
      runId: `run_cancel_queue_system_${ignoreSigterm ? "forced" : "graceful"}`,
    });
    assert.equal((result as { status: string }).status, "cancelled");
    assert.equal((result as { terminal_reason: string }).terminal_reason, "system_cancelled");
  });
}

// Owner attribution needs the owner's explicit tag. An abort with no reason, or one the runtime does not know, stops the
// run but must not be recorded as the owner's Stop; the terminal is the neutral, non-owner one.
for (const [label, abortReason] of [["no reason", null], ["an unknown reason", "something_else"]] as const) {
  test(`an abort with ${label} stops the run without reading as the owner's Stop`, async (t) => {
    const { result } = await runCancelQueueScenario(t, {
      abortReason,
      ignoreSigterm: false,
      runId: `run_cancel_queue_untagged_${abortReason ?? "none"}`,
    });
    assert.equal((result as { status: string }).status, "cancelled");
    assert.notEqual((result as { terminal_reason: string }).terminal_reason, "owner_cancelled");
    assert.notEqual((result as { terminal_reason: string }).terminal_reason, "owner_cancel_forced");
    assert.equal((result as { terminal_reason: string }).terminal_reason, "system_cancelled");
  });
}
