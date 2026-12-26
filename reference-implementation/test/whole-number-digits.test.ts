// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// A whole number that JavaScript cannot keep is never stored as another number: the record is refused and reported.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { parseIfDigitsWouldChange } from "../lib/whole-number-digits.ts";
import { getDb } from "../server/db.ts";
import { getSyncState } from "../server/records.ts";
import {
  closeServer,
  MINIMAL_MANIFEST,
  runTestConnector,
  setupConnector,
  startTestServer,
} from "./collection-profile.fixture.ts";

test("only a whole number whose digits change is found, and it is kept as written", () => {
  for (const survives of [
    "0.1",
    "0.12345678901234567890",
    "1234567890.1234567890123456",
    "9007199254740991",
    "1000000000000000000",
    "1000000000000000000000000",
    "-1700000000000000000",
    '"1234567890123456789"',
    "1.2345678901234567e30",
  ]) {
    assert.equal(parseIfDigitsWouldChange(`{"n":[${survives}]}`), null, survives);
  }
  for (const changes of [
    "1234567890123456789",
    "-1234567890123456789",
    "9007199254740993",
    // JavaScript holds this value exactly, but writes it as 12345678901234567000.
    "12345678901234567168",
    "1234567890123456789012345",
    "9".repeat(400),
  ]) {
    const json = `{"n":[${changes},0.1]}`;
    assert.equal(JSON.stringify(parseIfDigitsWouldChange(json)), json);
  }
});

const ITEMS = MINIMAL_MANIFEST.streams[0] as (typeof MINIMAL_MANIFEST.streams)[number];
const PAGES = "pages";
const MANIFEST = {
  ...MINIMAL_MANIFEST,
  streams: [
    ITEMS,
    {
      ...ITEMS,
      coverage_strategy: "checkpoint_window",
      name: PAGES,
      schema: { ...ITEMS.schema, properties: { id: { type: "string" }, n: { type: "integer" } } },
      semantics: "mutable_state",
      state_stream: ITEMS.name,
    },
  ],
};
const EXACT = "1234567890123456789";

const recordLine = (id: string, n: string, emittedAt = "2026-01-01T00:00:00Z") =>
  `{"type":"RECORD","stream":"${PAGES}","key":"${id}","data":{"id":"${id}","n":${n}},"emitted_at":"${emittedAt}"}`;

/** A connector that writes these lines as they are, with exact counts and a position, as one in any language can. */
function connectorSource(records: readonly string[], position: string): string {
  const considered = records.filter((line) => line.includes(`"stream":"${PAGES}"`)).length;
  const outcomes = { emitted: considered, gapped: 0, unaccounted: 0, unchanged: 0 };
  const lines = [
    ...records,
    JSON.stringify({
      considered,
      outcomes,
      reference_only: true,
      stream: PAGES,
      type: "STREAM_EVIDENCE",
    }),
    JSON.stringify({ cursor: { at: position }, stream: ITEMS.name, type: "STATE" }),
    JSON.stringify({ records_emitted: records.length, status: "succeeded", type: "DONE" }),
  ];
  return `
import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).once("line", () => {
  process.stdout.write(${JSON.stringify(`${lines.join("\n")}\n`)}, () => process.exit(0));
});
`;
}

/** A server with this connector, and a way to sync these lines. */
async function openSource(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "whole-number-"));
  const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
  t.after(async () => {
    await closeServer(server);
    rmSync(dir, { force: true, recursive: true });
  });
  const { connectorId, ownerToken } = await setupConnector(server, server.asPort, MANIFEST);
  const rsUrl = `http://localhost:${server.rsPort}`;
  const sync = async (position: string, records: readonly string[]) => {
    const connectorPath = join(dir, `${position}.mjs`);
    writeFileSync(connectorPath, connectorSource(records, position));
    return await runTestConnector({
      connectorId,
      connectorPath,
      manifest: MANIFEST,
      ownerToken,
      persistState: true,
      rsUrl,
    } as never);
  };
  return { connectorId, ownerToken, rsUrl, sync };
}

test("a sync refuses that record, keeps its older copy, stores the others and moves on", async (t) => {
  const { connectorId, sync } = await openSource(t);
  const stored = () =>
    getDb()
      .prepare("SELECT record_key AS key, record_json AS json FROM records WHERE stream = ? ORDER BY record_key")
      .all(PAGES)
      .map((row) => {
        const { json, key } = row as { json: string; key: string };
        return [key, (JSON.parse(json) as { n: number }).n];
      });

  assert.equal((await sync("first", [recordLine("a", "1"), recordLine("b", "2")])).status, "succeeded");
  // A long number outside the record's own data and key is not stored, so it refuses nothing.
  const outside = recordLine("c", "4").replace('"type"', `"sent_ns":${EXACT},"type"`);
  const second = await sync("second", [recordLine("a", EXACT), recordLine("b", "3"), outside]);

  assert.equal(second.status, "succeeded");
  assert.deepEqual(stored(), [
    ["a", 1],
    ["b", 3],
    ["c", 4],
  ]);
  // Reported as not collected, so the sync is not a complete one.
  assert.deepEqual(
    second.known_gaps?.map((gap) => [gap.kind, gap.stream, gap.reason]),
    [["detail_gap", PAGES, "source_unrepresentable"]]
  );
  // Listed under "Rejected records", with every digit.
  const refused = getDb()
    .prepare("SELECT connector_instance_id AS instance, reason_code, payload FROM record_rejections")
    .all() as { instance: string; payload: Uint8Array; reason_code: string }[];
  assert.deepEqual(
    refused.map((row) => row.reason_code),
    ["whole_number_not_exact"]
  );
  assert.match(Buffer.from(refused[0]?.payload ?? []).toString("utf8"), new RegExp(`"n":${EXACT}\\b`));
  const { state } = await getSyncState({
    connector_id: connectorId,
    connector_instance_id: refused[0]?.instance as string,
  });
  assert.deepEqual(state, { [ITEMS.name]: { at: "second" } });
});

test("the same record on every sync keeps one receipt, and a full store of receipts stops no sync", async (t) => {
  const { connectorId, ownerToken, rsUrl, sync } = await openSource(t);
  const receipts = () =>
    getDb().prepare("SELECT connector_instance_id AS instance FROM record_rejections").all() as { instance: string }[];
  const dayOf = (day: number) => new Date(Date.UTC(2026, 0, day)).toISOString();

  assert.equal((await sync("first", [recordLine("a", EXACT, dayOf(1))])).status, "succeeded");
  const instance = receipts()[0]?.instance as string;
  const account = new URLSearchParams({ connector_id: connectorId, connector_instance_id: instance });
  // What each later sync sends to the server, without starting 300 connectors.
  const send = async (lines: readonly string[]) => {
    const response = await fetch(`${rsUrl}/v1/ingest/${PAGES}?${account}`, {
      body: lines.join("\n"),
      headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/x-ndjson" },
      method: "POST",
    });
    const body = (await response.json()) as { records_rejected?: number };
    assert.equal(response.status, 200, JSON.stringify(body));
    return body.records_rejected;
  };
  for (let day = 2; day <= 300; day += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: one sync comes after another.
    assert.equal(await send([recordLine("a", EXACT, dayOf(day))]), 1);
  }
  assert.equal(receipts().length, 1);

  const many = Array.from({ length: 300 }, (_, index) => recordLine(`many-${index}`, EXACT));
  assert.equal(await send(many), 300);
  assert.equal(receipts().length, 250);
  // The server also refuses a record whose key is not the one in its data. The sync says how many were refused.
  const wrongKey = JSON.stringify({
    data: { id: "one" },
    emitted_at: dayOf(1),
    key: "other",
    stream: ITEMS.name,
    type: "RECORD",
  });
  const last = await sync("last", [recordLine("new", EXACT), recordLine("b", "2"), wrongKey]);
  assert.equal(last.status, "succeeded");
  assert.equal(last.records_permanently_rejected, 2);
  assert.deepEqual(
    last.known_gaps?.map((gap) => [gap.kind, gap.stream, gap.reason]),
    [PAGES, ITEMS.name].map((stream) => ["detail_gap", stream, "source_unrepresentable"])
  );
  assert.equal(receipts().length, 250);
});
