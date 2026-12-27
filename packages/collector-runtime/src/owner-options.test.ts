// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The owner's confirmed settings of a source reach the connector that a collector runs. */

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { test } from "node:test";
import { runCollectorConnector } from "./collector-runner.ts";

/** Two folders with one entry each. It leaves out the folders that START names, as a real connector does. */
const CONNECTOR_SCRIPT = `
import { appendFileSync } from "node:fs";
process.stdin.once("data", (chunk) => {
  const start = JSON.parse(String(chunk).split("\\n")[0]);
  appendFileSync(process.argv[2], JSON.stringify(start.connector_options ?? null) + "\\n");
  const write = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
  const folders = ["work", "private"].filter((folder) => !start.connector_options?.EXCLUDE?.includes(folder));
  for (const folder of folders) {
    write({ type: "RECORD", stream: "messages", key: folder, data: { folder }, emitted_at: new Date().toISOString() });
  }
  write({ type: "DONE", status: "succeeded", records_emitted: folders.length });
});
`;

async function startFixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "collector-owner-options-"));
  const connectorPath = join(root, "connector.mjs");
  const startsPath = join(root, "starts.jsonl");
  await writeFile(connectorPath, CONNECTOR_SCRIPT);
  await writeFile(startsPath, "");
  const server = { answer: {} as Record<string, unknown>, sent: [] as string[], statuses: [] as string[] };
  const http = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) {
      text += String(chunk);
    }
    const body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    const url = req.url ?? "";
    let answer: unknown = { status: "accepted" };
    if (url.endsWith("/state")) {
      answer = { connector_instance_id: "cin-1", state: {}, ...server.answer };
    } else if (url.endsWith("/heartbeat")) {
      server.statuses.push(String(body.status));
    } else if (url.includes("/ingest-batches")) {
      const records = body.records as { record_key: string }[];
      server.sent.push(...records.map((record) => record.record_key));
      answer = {
        accepted_record_count: records.length,
        object: "device_ingest_batch_result",
        rejected_record_count: 0,
        status: "accepted",
      };
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(answer));
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    http.closeAllConnections();
    http.close();
    await rm(root, { force: true, recursive: true });
  });
  const run = () =>
    runCollectorConnector({
      baseUrl: `http://127.0.0.1:${(http.address() as AddressInfo).port}`,
      connector: {
        args: [connectorPath, startsPath],
        command: process.execPath,
        connector_id: "fixture-folders",
        protocol_capabilities: [],
        runtime_requirements: { bindings: {} },
        streams: ["messages"],
      },
      deviceId: "device-1",
      deviceToken: "device-token",
      executionRoot: join(import.meta.dirname, ".."),
      outboxPolicy: { maxRetryAfterMs: 1, retryBackoffMs: 1 },
      queuePath: join(root, "outbox.sqlite"),
      sourceInstanceId: "src-1",
    });
  /** What each started connector was told, in order. */
  const starts = async () =>
    (await readFile(startsPath, "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as unknown);
  return { run, server, starts };
}

test("a folder that the owner leaves out stays out, and comes when the owner takes it in again", async (t) => {
  const { run, server, starts } = await startFixture(t);

  server.answer = { connector_options: { EXCLUDE: ["private"] } };
  await run();
  assert.deepEqual(server.sent, ["work"]);

  server.answer = { connector_options: { EXCLUDE: [] } };
  await run();
  assert.ok(server.sent.includes("private"));
  assert.deepEqual(await starts(), [{ EXCLUDE: ["private"] }, { EXCLUDE: [] }]);
});

test("without settings, and with an older server that does not know them, the connector keeps its own defaults", async (t) => {
  const { run, server, starts } = await startFixture(t);
  server.answer = { connector_options: null };
  await run();
  server.answer = {};
  await run();
  assert.deepEqual(await starts(), [null, null]);
});

test("settings that cannot be read start no connector: it would collect what the owner left out", async (t) => {
  const { run, server, starts } = await startFixture(t);
  for (const answer of [{ connector_options_blocked: "store_unreadable" }, { connector_options: ["private"] }]) {
    server.answer = answer;
    // biome-ignore lint/performance/noAwaitInLoops: one run at a time uses the queue.
    await assert.rejects(
      run(),
      /the settings of this source could not be read on the server, so nothing was collected/u
    );
    assert.equal(server.statuses.at(-1), "blocked");
  }
  assert.deepEqual(await starts(), []);
  assert.deepEqual(server.sent, []);
});
