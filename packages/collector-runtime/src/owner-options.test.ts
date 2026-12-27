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
import { ownerOptionEnv, runCollectorConnector } from "./collector-runner.ts";

/** Two folders with one entry each. It leaves out the folders that its environment names, as a real connector does. */
const CONNECTOR_SCRIPT = `
import { appendFileSync } from "node:fs";
process.stdin.once("data", (chunk) => {
  const start = JSON.parse(String(chunk).split("\\n")[0]);
  appendFileSync(process.argv[2], JSON.stringify(start.connector_options ?? null) + "\\n");
  appendFileSync(process.argv[2] + ".streams", start.scope.streams.map((stream) => stream.name).join() + "\\n");
  const write = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
  const left = (process.env.FIXTURE_EXCLUDE ?? "").split(",");
  const folders = ["work", "private"].filter((folder) => !left.includes(folder));
  if (process.env.FIXTURE_UNASKED) {
    write({ type: "RECORD", stream: "tool_calls", key: "unasked", data: { folder: "x" }, emitted_at: new Date().toISOString() });
    write({ type: "STATE", stream: "tool_calls", cursor: { at: 1 } });
  }
  for (const folder of folders) {
    write({ type: "RECORD", stream: "messages", key: folder, data: { folder }, emitted_at: new Date().toISOString() });
  }
  write({ type: "DONE", status: "succeeded", records_emitted: folders.length + (process.env.FIXTURE_UNASKED ? 1 : 0) });
});
`;

async function startFixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "collector-owner-options-"));
  const connectorPath = join(root, "connector.mjs");
  const startsPath = join(root, "starts.jsonl");
  await writeFile(connectorPath, CONNECTOR_SCRIPT);
  await writeFile(startsPath, "");
  const server = {
    answer: {} as Record<string, unknown>,
    follows: [] as unknown[],
    places: [] as unknown[],
    sent: [] as string[],
    statuses: [] as string[],
  };
  const http = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) {
      text += String(chunk);
    }
    const body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    const url = req.url ?? "";
    if (body.state_delta) {
      server.places.push(body.state_delta);
    }
    let answer: unknown = { status: "accepted" };
    if (url.endsWith("/state")) {
      answer = { connector_instance_id: "cin-1", state: {}, ...server.answer };
    } else if (url.endsWith("/heartbeat")) {
      server.statuses.push(String(body.status));
      if (body.outbox) {
        server.follows.push((body.outbox as Record<string, unknown>).follows_settings);
      }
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
  const run = (streams: readonly string[] = ["messages"], env: Record<string, string> = {}) =>
    runCollectorConnector({
      baseUrl: `http://127.0.0.1:${(http.address() as AddressInfo).port}`,
      connector: {
        args: [connectorPath, startsPath],
        command: process.execPath,
        connector_id: "fixture-folders",
        env: { FIXTURE_EXCLUDE: "work", ...env },
        optionNames: ["FIXTURE_EXCLUDE"],
        protocol_capabilities: [],
        runtime_requirements: { bindings: {} },
        streams,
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
  /** The kinds of data each started connector was asked for, in order. */
  const asked = async () => (await readFile(`${startsPath}.streams`, "utf8")).split("\n").filter(Boolean);
  return { asked, run, server, starts };
}

test("a folder that the owner leaves out stays out, and comes when the owner takes it in again", async (t) => {
  const { run, server, starts } = await startFixture(t);

  server.answer = { connector_options: { FIXTURE_EXCLUDE: ["private"] } };
  await run();
  assert.deepEqual(server.sent, ["work"]);

  server.answer = { connector_options: { FIXTURE_EXCLUDE: [] } };
  await run();
  assert.ok(server.sent.includes("private"));
  assert.deepEqual(await starts(), [{ FIXTURE_EXCLUDE: ["private"] }, { FIXTURE_EXCLUDE: [] }]);
  assert.deepEqual([...new Set(server.follows)], [true], "the server can tell this collector from an older one");
});

test("without settings, and with an older server that does not know them, the connector keeps its own defaults", async (t) => {
  const { run, server, starts } = await startFixture(t);
  server.answer = { connector_options: null };
  await run();
  server.answer = {};
  await run();
  assert.deepEqual(await starts(), [null, null]);
  assert.deepEqual([...new Set(server.sent)], ["private"], "what this computer itself sets still applies");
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

test("a server can only set what the connector declares, and nothing is passed on in part", async (t) => {
  assert.deepEqual(
    ownerOptionEnv(["LIST", "FLAG", "COUNT", "TEXT"], { LIST: ["a", "b"], FLAG: false, COUNT: 3, TEXT: "x,y" }),
    {
      COUNT: "3",
      FLAG: "false",
      LIST: "a,b",
      TEXT: "x,y",
    }
  );
  assert.deepEqual(ownerOptionEnv(["LIST"], { LIST: [] }), { LIST: "" });
  assert.throws(() => ownerOptionEnv(["LIST"], { LIST: ["a,b"] }), /cannot be passed on/u);
  assert.throws(() => ownerOptionEnv(["LIST"], { LIST: { a: 1 } }), /cannot be passed on/u);

  const { run, server, starts } = await startFixture(t);
  for (const name of ["NODE_OPTIONS", "PATH", "LD_PRELOAD"]) {
    server.answer = { connector_options: { [name]: "--import=/tmp/anything.mjs" } };
    // biome-ignore lint/performance/noAwaitInLoops: one run at a time uses the queue.
    await assert.rejects(run(), /has a setting that DataConnect on this computer does not know/u);
  }
  assert.deepEqual(await starts(), [], "no connector was started");
});

test("a kind that the owner left out is not stored either when the connector sends it unasked", async (t) => {
  const { run, server } = await startFixture(t);
  server.answer = { connector_options: null, left_out_streams: ["tool_calls"] };
  await run(["messages", "tool_calls"], { FIXTURE_UNASKED: "1" });
  assert.deepEqual(server.sent, ["private"], "what the owner keeps still arrives");
  assert.deepEqual(
    server.places[0],
    { tool_calls: { at: 1 } },
    "a connector may keep the place of a kept kind under the left-out one"
  );
  server.answer = { connector_options: null, left_out_streams: [] };
  await run(["messages", "tool_calls"], { FIXTURE_UNASKED: "1" });
  assert.ok(server.sent.includes("unasked"));
});

test("a kind of data that the owner left out is not asked for, and comes back when the owner keeps it again", async (t) => {
  const { asked, run, server } = await startFixture(t);
  server.answer = { connector_options: null, left_out_streams: ["tool_calls"] };
  await run(["messages", "tool_calls"]);
  server.answer = { connector_options: null, left_out_streams: [] };
  await run(["messages", "tool_calls"]);
  server.answer = {};
  await run(["messages"]);
  assert.deepEqual(await asked(), ["messages", "messages,tool_calls", "messages"]);

  for (const leftOut of ["tool_calls", ["messages", "tool_calls"]]) {
    server.answer = { connector_options: null, left_out_streams: leftOut };
    // biome-ignore lint/performance/noAwaitInLoops: one run at a time uses the queue.
    await assert.rejects(run(["messages", "tool_calls"]), /the settings of this source/u);
  }
  assert.equal((await asked()).length, 3, "no connector was started");
});
