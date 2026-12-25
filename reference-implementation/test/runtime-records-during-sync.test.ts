// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// A slow source sends few records a minute, and the first sync can take hours. What it already sent must be there to
// search while the sync goes on, not only once 500 records are together or the sync ends.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { longestRecordWaitMs } from "../runtime/record-wait.ts";
import { closeServer, MINIMAL_MANIFEST, runTestConnector, setupConnector, startTestServer } from "./collection-profile.fixture.ts";

const ITEMS = MINIMAL_MANIFEST.streams[0] as (typeof MINIMAL_MANIFEST.streams)[number];
const MANIFEST = { ...MINIMAL_MANIFEST, streams: [{ ...ITEMS, query: { search: { lexical_fields: ["value"] } } }] };

/** Sends one record, then only says that it goes on, until the file at `finish` is there. */
const connectorSource = (finish: string) => `
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).once("line", async () => {
  const send = (message) => new Promise((resolve) => process.stdout.write(JSON.stringify(message) + "\\n", resolve));
  await send({ type: "RECORD", stream: "${ITEMS.name}", key: "first", data: { id: "first", value: "lighthouse" }, emitted_at: "2026-01-01T00:00:00Z" });
  while (!existsSync(${JSON.stringify(finish)})) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    await send({ type: "PROGRESS", message: "Reading" });
  }
  await send({ type: "DONE", status: "succeeded", records_emitted: 1 });
  process.exit(0);
});
`;

test("a record of a slow source can be found while its sync still runs", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "during-sync-"));
  const finish = join(dir, "finish");
  const connectorPath = join(dir, "connector.mjs");
  writeFileSync(connectorPath, connectorSource(finish));
  const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
  t.after(async () => {
    await closeServer(server);
    rmSync(dir, { force: true, recursive: true });
  });
  const { connectorId, ownerToken } = await setupConnector(server, server.asPort, MANIFEST);
  const rsUrl = `http://localhost:${server.rsPort}`;
  let ended = false;
  const run = runTestConnector({ connectorId, connectorPath, manifest: MANIFEST, ownerToken, persistState: true, rsUrl } as never)
    .finally(() => { ended = true; });
  const found = async () => {
    const response = await fetch(`${rsUrl}/v1/search?q=lighthouse`, { headers: { authorization: `Bearer ${ownerToken}` } });
    const body = await response.text();
    assert.equal(response.status, 200, body);
    return (JSON.parse(body) as { data: unknown[] }).data.length;
  };
  const startedAt = performance.now();
  let hits = 0;
  try {
    while (hits === 0 && !ended && performance.now() - startedAt < 12_000) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      hits = await found();
    }
    t.diagnostic(`found after ${((performance.now() - startedAt) / 1000).toFixed(1)} s`);
    assert.equal(ended, false, "the sync still runs");
    assert.equal(hits, 1, "the record can be found during the sync");
  } finally {
    writeFileSync(finish, "");
    const result = await run;
    assert.equal(result.status, "succeeded");
  }
  assert.equal(await found(), 1, "and it is stored once");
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
