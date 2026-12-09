// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// A sync never stops because DataConnect is busy saving.
//
// The live stop this pins (a first ChatGPT sync of about 181,000 records): the
// server answered one batch with 503 (its writer gate was held by index upkeep for the
// same source) four times in a row. The answer now says `connector_instance_busy` when busy is the
// only cause; a storage failure keeps `ingest_batch_storage_error` and stays bounded. The
// runtime counted four attempts and ended the run as `ingest_endpoint_saturated`,
// so a person had to press "Sync again" to make DataConnect's own waiting for it.
// Each attempt had already saved part of the batch, so every attempt moved forward.
//
// These tests drive the real `runConnector` at the live volume against a stub
// resource server. The stub saves a prefix of a batch on every busy answer, as
// the real server does (each record is its own write), and never sleeps for real:
// `ingestRetrySleep` is injected so the waits are asserted, not waited through.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { runConnector } from "./helpers/run-bundled-connector.ts";
import { closeDb, initDb } from "../server/db.ts";

before(() => {
  initDb(":memory:");
});

after(() => {
  closeDb();
});

const CONNECTOR_ID = "busy-wait-test";
const OWNER_TOKEN = "owner-token-for-stub";
/** Records in the live sync that stopped (181,121 on the page). */
const LIVE_RECORD_COUNT = 181_121;
/** Four was the live bound; the stub stays busy for more answers than that. */
const BUSY_ANSWERS_ON_ONE_BATCH = 9;
const BATCH_SIZE = 500;
const MAX_DELAY_MS = 8000;

function manifest() {
  return {
    connector_id: CONNECTOR_ID,
    display_name: "Busy Wait Test Connector",
    protocol_version: "0.1.0",
    streams: [
      {
        name: "items",
        primary_key: ["id"],
        schema: { properties: { id: { type: "string" } }, required: ["id"], type: "object" },
        semantics: "append_only",
      },
    ],
    version: "1.0.0",
  };
}

/** A connector child that emits `count` records, then DONE. */
function createVolumeConnector(count: number) {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-busy-wait-connector-"));
  const connectorPath = join(dir, "connector.mjs");
  writeFileSync(
    connectorPath,
    `
import { createInterface } from 'readline';
const rl = createInterface({ input: process.stdin, terminal: false });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type !== 'START') return;
  const at = new Date().toISOString();
  let chunk = '';
  for (let i = 0; i < ${count}; i += 1) {
    chunk += JSON.stringify({ data: { id: 'r' + i }, emitted_at: at, key: 'r' + i, stream: 'items', type: 'RECORD' }) + '\\n';
    if (i % 2000 === 1999) { process.stdout.write(chunk); chunk = ''; }
  }
  process.stdout.write(chunk + JSON.stringify({ records_emitted: ${count}, status: 'succeeded', type: 'DONE' }) + '\\n', () => process.exit(0));
  rl.close();
});
`,
    "utf-8"
  );
  return { cleanup: () => rmSync(dir, { force: true, recursive: true }), connectorPath };
}

interface BusyStub {
  /** Distinct record keys the stub durably saved. */
  readonly saved: Set<string>;
  readonly busyAnswers: () => number;
  readonly attempts: () => number;
  close: () => Promise<void>;
  url: string;
}

/**
 * Stub server. The batch whose first key is `busyBatchStart` is answered busy
 * (503, the server's own code) `busyAnswers` times; each busy answer first saves
 * the next third of the batch, like the real per-record writes.
 */
async function startBusyStub(busyBatchStart: string, busyAnswers: number): Promise<BusyStub> {
  const saved = new Set<string>();
  let answered = 0;
  let attempts = 0;
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const url = req.url ?? "";
      if (url.startsWith("/v1/state/")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(req.method === "GET" ? { state: {} } : { ok: true }));
        return;
      }
      if (!url.startsWith("/v1/ingest/")) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end("{}");
        return;
      }
      attempts += 1;
      const lines = Buffer.concat(chunks).toString("utf-8").split("\n").filter((l) => l.trim());
      const keys = lines.map((l) => (JSON.parse(l) as { key: string }).key);
      if (keys[0] === busyBatchStart && answered < busyAnswers) {
        answered += 1;
        const upTo = Math.min(keys.length, Math.ceil((keys.length * answered) / 3));
        for (const key of keys.slice(0, upTo)) saved.add(key);
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "connector_instance_busy", message: "busy" } }));
        return;
      }
      for (const key of keys) saved.add(key);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          errors: [],
          records_accepted: keys.length,
          records_attempted: keys.length,
          records_rejected: 0,
          rejections: [],
        })
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    attempts: () => attempts,
    busyAnswers: () => answered,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
    saved,
    url: `http://127.0.0.1:${port}`,
  };
}

test(
  "a 181,121-record sync that gets nine busy answers in a row on one batch waits and finishes by itself",
  { timeout: 180_000 },
  async () => {
    // The 14th batch, as in the live run's late stall.
    const busyBatchStart = `r${13 * BATCH_SIZE}`;
    const rs = await startBusyStub(busyBatchStart, BUSY_ANSWERS_ON_ONE_BATCH);
    const { cleanup, connectorPath } = createVolumeConnector(LIVE_RECORD_COUNT);
    const sleeps: number[] = [];
    let thrown: unknown = null;
    let result: Awaited<ReturnType<typeof runConnector>> | null = null;
    try {
      result = await runConnector({
        admitRunConnection: async ({ connectorId, connectorInstanceId, ownerSubjectId }) => ({
          connectorId,
          connectorInstanceId: connectorInstanceId ?? `${connectorId}:default`,
          ownerSubjectId: ownerSubjectId ?? "owner_local",
        }),
        collectionMode: "full_refresh",
        connectorId: CONNECTOR_ID,
        connectorPath,
        ingestRetryPolicy: { baseDelayMs: 100, maxAttempts: 4, maxDelayMs: MAX_DELAY_MS, maxRetryAfterMs: 15_000 },
        ingestRetryRandom: () => 0.5,
        ingestRetrySleep: (ms: number) => {
          sleeps.push(ms);
          return Promise.resolve();
        },
        manifest: manifest(),
        onInteraction: async () => ({}),
        onProgress: () => undefined,
        ownerToken: OWNER_TOKEN,
        persistState: false,
        rsUrl: rs.url,
        scope: { streams: [{ name: "items" }] },
        state: null,
      });
    } catch (err) {
      thrown = err;
    } finally {
      cleanup();
      await rs.close();
    }

    const failure = thrown ?? (result as { error?: unknown } | null)?.error ?? null;
    assert.equal(
      result?.status,
      "succeeded",
      `a busy server must not end the run (got ${JSON.stringify(failure ?? result)?.slice(0, 400)}; ${String((thrown as Error | null)?.message ?? "")})`
    );
    assert.equal(rs.busyAnswers(), BUSY_ANSWERS_ON_ONE_BATCH, "the stub must have been busy for the whole stretch");
    assert.equal(rs.saved.size, LIVE_RECORD_COUNT, "every record must be saved without a second sync");
    assert.ok(sleeps.length >= BUSY_ANSWERS_ON_ONE_BATCH, "each busy answer is followed by a wait");
    assert.ok(
      sleeps.every((ms) => ms <= MAX_DELAY_MS),
      "a wait is capped, however long the server stays busy"
    );
  }
);
