// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// A slow source sends few records a minute, and the first sync can take hours. What it already sent must be there to
// search while the sync goes on, not only once 500 records are together or the sync ends.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { loadSyncState } from "../runtime/index.ts";
import { longestRecordWaitMs } from "../runtime/record-wait.ts";
import { closeServer, HUMAN_INTERACTION_MANIFEST, MINIMAL_MANIFEST, runTestConnector, setupConnector, startTestServer } from "./collection-profile.fixture.ts";

const ITEMS = MINIMAL_MANIFEST.streams[0] as (typeof MINIMAL_MANIFEST.streams)[number];
const MANIFEST = { ...MINIMAL_MANIFEST, streams: [{ ...ITEMS, query: { search: { lexical_fields: ["value"] } } }] };

/** A connector whose steps are `body`; it can use `send`, `wait`, `answer` (the next line it is sent) and `existsSync`. */
const connectorSource = (body: string) => `
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const answer = () => lines.next();
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const send = (message) => new Promise((resolve) => process.stdout.write(JSON.stringify(message) + "\\n", resolve));
const record = (key) => send({ type: "RECORD", stream: "${ITEMS.name}", key, data: { id: key, value: "lighthouse" }, emitted_at: "2026-01-01T00:00:00Z" });
await answer();
${body}
process.exit(0);
`;

/** A server and one connector on it. `found` counts the stored records by searching for them. */
async function setUp(t: TestContext, body: (dir: string) => string, manifest = MANIFEST) {
  const dir = mkdtempSync(join(tmpdir(), "during-sync-"));
  const connectorPath = join(dir, "connector.mjs");
  writeFileSync(connectorPath, connectorSource(body(dir)));
  const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
  t.after(async () => {
    await closeServer(server);
    rmSync(dir, { force: true, recursive: true });
  });
  const { connectorId, ownerToken } = await setupConnector(server, server.asPort, manifest);
  const rsUrl = `http://localhost:${server.rsPort}`;
  return {
    dir,
    found: async () => {
      const response = await fetch(`${rsUrl}/v1/search?q=lighthouse`, { headers: { authorization: `Bearer ${ownerToken}` } });
      const text = await response.text();
      assert.equal(response.status, 200, text);
      return (JSON.parse(text) as { data: unknown[] }).data.length;
    },
    place: () => loadSyncState(connectorId, ownerToken, { rsUrl }),
    sync: (more: object = {}) =>
      runTestConnector({ connectorId, connectorPath, manifest, ownerToken, persistState: true, rsUrl, ...more } as never),
  };
}

test("a record of a slow source can be found while its sync still runs", async (t) => {
  // One record, then only words that it goes on, until the file "finish" is there.
  const { dir, found, sync } = await setUp(t, (folder) => `
await record("first");
while (!existsSync(${JSON.stringify(join(folder, "finish"))})) {
  await wait(200);
  await send({ type: "PROGRESS", message: "Reading" });
}
await send({ type: "DONE", status: "succeeded", records_emitted: 1 });`);
  let ended = false;
  const run = sync().finally(() => { ended = true; });
  const startedAt = performance.now();
  let hits = 0;
  try {
    while (hits === 0 && !ended && performance.now() - startedAt < 12_000) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      hits = await found();
    }
    t.diagnostic(`found after ${((performance.now() - startedAt) / 1000).toFixed(1)} s`);
    assert.equal(ended, false, "the sync still runs");
    assert.equal(hits, 1, "the record can be found during the sync");
  } finally {
    writeFileSync(join(dir, "finish"), "");
    const result = await run;
    assert.equal(result.status, "succeeded");
  }
  assert.equal(await found(), 1, "and it is stored once");
});

test("what arrived before a question to the person is stored while the question waits, and stays when nobody answers", async (t) => {
  const { found, sync } = await setUp(t, () => `
await record("first");
await send({ type: "INTERACTION", request_id: "code", kind: "otp", message: "Enter the code", timeout_seconds: 60 });
await answer();
await send({ type: "DONE", status: "failed", records_emitted: 1, error: { code: "no_code", message: "No code came", retryable: true } });`,
    { ...MANIFEST, capabilities: HUMAN_INTERACTION_MANIFEST.capabilities } as typeof MANIFEST);
  let whileWaiting: number | null = null;
  await sync({
    onInteraction: async (message: { request_id: string }) => {
      whileWaiting = await found();
      return { request_id: message.request_id, status: "timeout", type: "INTERACTION_RESPONSE" };
    },
  }).catch(() => null);
  assert.equal(whileWaiting, 1, "stored while the question waits");
  assert.equal(await found(), 1, "and still there afterwards");
});

// While the save's request runs, Stop interrupts it. Once the server has answered, the save goes on to its end, and the
// question comes right after it: Stop is pressed in between.
for (const [kind, question] of [
  ["INTERACTION", { type: "INTERACTION", request_id: "code", kind: "otp", message: "Enter the code", timeout_seconds: 60 }],
  ["ASSISTANCE", { type: "ASSISTANCE", progress_posture: "blocked", owner_action: "act_elsewhere", response_contract: "none", message: "Approve on your phone" }],
] as const) {
  test(`a stop during the save before a question ends the sync without asking (${kind})`, async (t) => {
    const { found, sync } = await setUp(t, () => `
await record("first");
await send(${JSON.stringify(question)});
await answer();`,
      { ...MANIFEST, capabilities: HUMAN_INTERACTION_MANIFEST.capabilities } as typeof MANIFEST);
    const stop = new AbortController();
    const asked: string[] = [];
    const result = await sync({
      cancelSignal: stop.signal,
      onAssistanceRequestRecordedForTest: () => asked.push("recorded"),
      onInteraction: async (message: { request_id: string }) => {
        asked.push("person");
        return { request_id: message.request_id, status: "timeout", type: "INTERACTION_RESPONSE" };
      },
      onProgress: (message: { type: string }) => {
        if (message.type === "ingest") stop.abort("owner_cancelled");
      },
    });
    assert.equal(stop.signal.aborted, true, "the stop came during the save");
    assert.deepEqual(asked, []);
    assert.equal(result.status, "cancelled");
    assert.match(String(result.terminal_reason), /^owner_cancel/);
    assert.equal(await found(), 1, "what was saved stays");
  });
}

test("a broken line sent together with a question ends the sync with the reason, not with an internal word", async (t) => {
  // One write, so the broken line is there while the save before the question still runs.
  const { found, sync } = await setUp(t, () => `
await record("first");
process.stdout.write(JSON.stringify({ type: "INTERACTION", request_id: "code", kind: "otp", message: "Enter the code", timeout_seconds: 60 }) + "\\n{not json}\\n");
await answer();`,
    { ...MANIFEST, capabilities: HUMAN_INTERACTION_MANIFEST.capabilities } as typeof MANIFEST);
  await assert.rejects(sync({ onInteraction: () => new Promise(() => undefined) }), {
    failure_reason: "connector_protocol_violation",
    message: "Connector emitted invalid JSONL while waiting for INTERACTION_RESPONSE: not valid JSON (line_length=10)",
  });
  assert.equal(await found(), 1, "what was saved stays");
});

test("a code that the connector settles itself, sent together with its question, lets the sync end well", async (t) => {
  const { found, sync } = await setUp(t, () => `
await record("first");
process.stdout.write([
  { type: "INTERACTION", request_id: "code", kind: "otp", message: "Enter the code", timeout_seconds: 60 },
  { type: "ASSISTANCE_STATUS", assistance_request_id: "code", status: "resolved" },
  { type: "DONE", status: "succeeded", records_emitted: 1 },
].map((message) => JSON.stringify(message) + "\\n").join(""));
await answer();`,
    { ...MANIFEST, capabilities: HUMAN_INTERACTION_MANIFEST.capabilities } as typeof MANIFEST);
  const result = await sync({ onInteraction: () => new Promise(() => undefined) });
  assert.equal(result.status, "succeeded");
  assert.equal(await found(), 1);
});

test("a crash after an early save leaves the place where it was, and the next sync is complete", async (t) => {
  const { dir, found, place, sync } = await setUp(t, (folder) => `
const again = existsSync(${JSON.stringify(join(folder, "again"))});
await record("a");
await send({ type: "STATE", stream: "${ITEMS.name}", cursor: { last: "a" } });
await record("b");
if (!again) {
  for (let step = 0; step < 20; step += 1) {
    await wait(200);
    await send({ type: "PROGRESS", message: "Reading" });
  }
  process.exit(1);
}
await record("c");
await send({ type: "STATE", stream: "${ITEMS.name}", cursor: { last: "c" } });
await send({ type: "DONE", status: "succeeded", records_emitted: 3 });`);
  const crashed = await sync();
  assert.equal(crashed.status, "failed");
  assert.equal(crashed.terminal_reason, "connector_exit_without_done");
  assert.equal(await found(), 2, "both records were saved before the crash");
  assert.equal((await place())?.[ITEMS.name], undefined, "the place did not move");
  writeFileSync(join(dir, "again"), "");
  assert.equal((await sync()).status, "succeeded");
  assert.equal(await found(), 3, "every record is there once");
  assert.deepEqual((await place())?.[ITEMS.name], { last: "c" });
});

test("records wait seconds at the start of a sync and five minutes at most, so a long sync adds few extra saves", () => {
  assert.equal(longestRecordWaitMs(0), 3000);
  assert.equal(longestRecordWaitMs(30_000), 3000);
  assert.equal(longestRecordWaitMs(5 * 60_000), 30_000);
  assert.equal(longestRecordWaitMs(24 * 3_600_000), 300_000);
  let saves = 0;
  for (let at = 0; at < 3 * 3_600_000; at += longestRecordWaitMs(at)) saves += 1;
  assert.ok(saves < 90, `${saves} saves in three hours`);
});
