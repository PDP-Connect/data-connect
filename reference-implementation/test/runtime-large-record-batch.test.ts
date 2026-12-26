// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The runtime sends records in groups. A group is full at 500 records or at the largest request the server accepts,
// whichever comes first. Message bodies can exceed 200 KB each.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { getDb } from "../server/db.ts";
import { MAX_REFUSED_RECORD_GAPS, refusedRecordGapKey } from "../runtime/unstorable-record-gaps.ts";
import { HOSTED_INGEST_MAX_REQUEST_BYTES } from "../server/hosted-ingest-limits.ts";
import { getSyncState } from "../server/records.ts";
import {
  closeServer,
  MINIMAL_MANIFEST,
  runTestConnector,
  setupConnector,
  startTestServer,
} from "./collection-profile.fixture.ts";

const ITEMS = MINIMAL_MANIFEST.streams[0] as (typeof MINIMAL_MANIFEST.streams)[number];
const PAGES = "pages";
// `pages` hangs from `items`, so a connector may close it with exact counts (STREAM_EVIDENCE).
const MANIFEST = {
  ...MINIMAL_MANIFEST,
  streams: [ITEMS, { ...ITEMS, coverage_strategy: "checkpoint_window", name: PAGES, state_stream: ITEMS.name }],
};

interface Sent {
  readonly id: string;
  /** The id inside the data. The server refuses a record for good when it is not the key. */
  readonly dataId?: string;
  readonly size: number;
}
const SMALL = 10;
const TOO_LARGE = HOSTED_INGEST_MAX_REQUEST_BYTES;

/** Sends these records on `pages`, the count of all it sent, a position, then DONE; exits after all output is written. */
const connectorSource = (records: readonly Sent[]) => `
import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).once("line", async () => {
  const send = (message) => new Promise((resolve) => process.stdout.write(JSON.stringify(message) + "\\n", resolve));
  const records = ${JSON.stringify(records)};
  for (const { id, size, dataId = id } of records) {
    await send({ type: "RECORD", stream: "${PAGES}", key: id, data: { id: dataId, value: "x".repeat(size) }, emitted_at: "2026-01-01T00:00:00Z" });
  }
  const considered = new Set(records.map(({ id }) => id)).size;
  const outcomes = { emitted: considered, gapped: 0, unaccounted: 0, unchanged: 0 };
  await send({ type: "STREAM_EVIDENCE", reference_only: true, stream: "${PAGES}", considered, outcomes });
  await send({ type: "STATE", stream: "${ITEMS.name}", cursor: { at: "end" } });
  await send({ type: "DONE", status: "succeeded", records_emitted: records.length });
  process.exit(0);
});
`;

/** One source on one server; each call of the returned function is one sync that sends these records. */
async function openSource(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "large-batch-"));
  const connectorPath = join(dir, "connector.mjs");
  const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
  t.after(async () => {
    await closeServer(server);
    rmSync(dir, { force: true, recursive: true });
  });
  const { connectorId, ownerToken } = await setupConnector(server, server.asPort, MANIFEST);
  return async (records: readonly Sent[]) => {
    writeFileSync(connectorPath, connectorSource(records));
    const result = await runTestConnector({
      connectorId,
      connectorPath,
      manifest: MANIFEST,
      ownerToken,
      persistState: true,
      rsUrl: `http://localhost:${server.rsPort}`,
    } as never);
    const stored = getDb()
      .prepare("SELECT connector_instance_id AS instance, record_key AS key FROM records WHERE stream = ? ORDER BY key")
      .all(PAGES) as { instance: string; key: string }[];
    const instance = (
      getDb().prepare("SELECT connector_instance_id AS id FROM connector_instances").get() as { id: string }
    ).id;
    const { state } = await getSyncState({ connector_id: connectorId, connector_instance_id: instance });
    const gaps = getDb()
      .prepare("SELECT record_key, reason, retryable, status, stream FROM connector_detail_gaps ORDER BY record_key")
      .all()
      .map((gap) => ({ ...(gap as object) }));
    const known = result.known_gaps?.map((gap) => [gap.kind, gap.stream, gap.reason]) ?? [];
    return { gaps, keys: stored.map((row) => row.key), known, result, state };
  };
}

const gapOf = (recordKey: string, status: "pending" | "recovered") => ({
  reason: "source_unrepresentable",
  record_key: recordKey,
  retryable: 0,
  status,
  stream: PAGES,
});

test("450 records that together exceed one request sync, and all are stored", async (t) => {
  const size = 120 * 1024;
  assert.ok(450 * size > HOSTED_INGEST_MAX_REQUEST_BYTES);
  const sync = await openSource(t);
  const { gaps, keys, result, state } = await sync(Array.from({ length: 450 }, (_, i) => ({ id: `r${i}`, size })));
  assert.equal(result.status, "succeeded");
  assert.equal(keys.length, 450);
  assert.deepEqual(gaps, []);
  assert.deepEqual(state, { [ITEMS.name]: { at: "end" } });
});

test("one record too large for any request is reported and stops nothing else, until a copy that fits arrives", async (t) => {
  const sync = await openSource(t);
  const first = await sync([
    { id: "r0", size: SMALL },
    { id: "r1", size: TOO_LARGE },
    { id: "r2", size: SMALL },
  ]);
  assert.equal(first.result.status, "succeeded");
  assert.deepEqual(first.keys, ["r0", "r2"]);
  assert.deepEqual(first.gaps, [gapOf("r1", "pending")]);
  assert.deepEqual(first.known, [["detail_gap", PAGES, "source_unrepresentable"]]);
  // The gap remembers the record, so the next sync starts after it instead of failing on it again.
  assert.deepEqual(first.state, { [ITEMS.name]: { at: "end" } });

  const later = await sync([{ id: "r1", size: SMALL }]);
  assert.equal(later.result.status, "succeeded");
  assert.deepEqual(later.keys, ["r0", "r1", "r2"]);
  assert.deepEqual(later.gaps, [gapOf("r1", "recovered")], "the record is stored now, so nothing is missing");
  assert.deepEqual(later.known, []);
});

test("a gap from an earlier sync closes for a copy that fits and opens again for a later one that does not", async (t) => {
  const sync = await openSource(t);
  await sync([
    { id: "r0", size: TOO_LARGE },
    { id: "r1", size: SMALL },
  ]);
  const { gaps, keys, known, result } = await sync([
    { id: "r0", size: SMALL },
    { id: "r0", size: TOO_LARGE },
  ]);
  assert.equal(result.status, "succeeded");
  assert.deepEqual(keys, ["r0", "r1"]);
  assert.deepEqual(gaps, [gapOf("r0", "pending")], "the newest copy is not stored");
  assert.deepEqual(known, [["detail_gap", PAGES, "source_unrepresentable"]]);

  const later = await sync([{ id: "r0", size: SMALL }]);
  assert.deepEqual(later.gaps, [gapOf("r0", "recovered")]);
  assert.deepEqual(later.known, []);
});

test("in one sync, a copy that fits after one that is too large leaves nothing missing", async (t) => {
  const sync = await openSource(t);
  const { gaps, keys, known, result } = await sync([
    { id: "r0", size: TOO_LARGE },
    { id: "r0", size: SMALL },
  ]);
  assert.equal(result.status, "succeeded");
  assert.deepEqual(keys, ["r0"]);
  assert.deepEqual(gaps, [gapOf("r0", "recovered")]);
  assert.deepEqual(known, []);
});

test("in one sync, a copy that is too large after one that fits is reported, and the stored one still counts", async (t) => {
  const sync = await openSource(t);
  const { gaps, keys, result } = await sync([
    { id: "r0", size: SMALL },
    { id: "r0", size: TOO_LARGE },
    { id: "r1", size: SMALL },
  ]);
  assert.equal(result.status, "succeeded");
  assert.deepEqual(keys, ["r0", "r1"]);
  assert.deepEqual(gaps, [gapOf("r0", "pending")]);
});

const refused = (id: string): Sent => ({ dataId: "other", id, size: SMALL });

test("a record the server refuses for good is noted as missing, until a good copy of it arrives", async (t) => {
  const sync = await openSource(t);
  const first = await sync([{ id: "r0", size: SMALL }, refused("r1"), { id: "r2", size: SMALL }]);
  assert.equal(first.result.status, "succeeded");
  assert.deepEqual(first.keys, ["r0", "r2"]);
  assert.deepEqual(first.gaps, [gapOf(refusedRecordGapKey("r1"), "pending")]);
  assert.deepEqual(first.known, [["detail_gap", PAGES, "source_unrepresentable"]]);
  assert.deepEqual(first.state, { [ITEMS.name]: { at: "end" } }, "the saved place moves on");

  const later = await sync([{ id: "r1", size: SMALL }]);
  assert.equal(later.result.status, "succeeded");
  assert.deepEqual(later.keys, ["r0", "r1", "r2"]);
  assert.deepEqual(later.gaps, [gapOf(refusedRecordGapKey("r1"), "recovered")]);
  assert.deepEqual(later.known, []);
});

test("a refused copy before a good one in the same group leaves nothing missing", async (t) => {
  const sync = await openSource(t);
  const { gaps, keys, result } = await sync([refused("r0"), { id: "r0", size: SMALL }]);
  assert.equal(result.status, "succeeded");
  assert.deepEqual(keys, ["r0"]);
  assert.deepEqual(gaps, []);
});

test("a stored copy, a refused one and one that is too large of the same record count once", async (t) => {
  const sync = await openSource(t);
  const { keys, result } = await sync([
    { id: "r0", size: SMALL },
    refused("r0"),
    refused("r1"),
    { id: "r1", size: TOO_LARGE },
    { id: "r2", size: TOO_LARGE },
  ]);
  assert.equal(result.status, "succeeded");
  assert.deepEqual(keys, ["r0"]);
});

test("one sync notes a limited number of refused records, and still finishes", async (t) => {
  const sync = await openSource(t);
  const { gaps, result, state } = await sync(
    Array.from({ length: MAX_REFUSED_RECORD_GAPS + 1 }, (_, i) => refused(`r${i}`))
  );
  assert.equal(result.status, "succeeded");
  assert.equal(gaps.length, MAX_REFUSED_RECORD_GAPS);
  assert.deepEqual(state, { [ITEMS.name]: { at: "end" } });
  const evidence = getDb()
    .prepare("SELECT data_json AS data FROM spine_events WHERE event_type = 'run.stream_evidence_declared'")
    .get() as { data: string };
  assert.deepEqual(
    JSON.parse(evidence.data).outcomes,
    { emitted: 0, gapped: MAX_REFUSED_RECORD_GAPS + 1, unaccounted: 0, unchanged: 0 },
    "every refused record counts as missing, also without a gap of its own"
  );
});
