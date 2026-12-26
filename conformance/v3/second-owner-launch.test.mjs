// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { retryPortStartup, startupBindError } from "../../scripts/retry-port-startup.mjs";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const launcher = fileURLToPath(new URL("./launch", import.meta.url));
const kit = new URL("./parts/routes.json", import.meta.url);

async function freePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function waitForReceipt(child, path) {
  for (let attempt = 0; attempt < 600; attempt++) {
    assert.equal(child.exitCode, null, "launcher exited before its private receipt");
    try {
      return JSON.parse(await readFile(path, "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    await sleep(250);
  }
  assert.fail("launcher did not write a receipt before the deadline");
}

test("second fixture owner writes and reads its own record; restarting keeps both fixture ids", {
  skip: process.platform !== "linux",
  timeout: 330_000,
}, async () => retryPortStartup(runSecondOwner));

async function runSecondOwner() {
  const state = await mkdtemp(join(tmpdir(), "pdpp-second-owner-"));
  const receipt = join(state, "fixture-env.json");
  const secondReceipt = join(state, "instance", "second-owner-connection.json");
  let child;
  async function stop() {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const ended = once(child, "exit");
    child.kill("SIGTERM");
    await ended;
  }
  try {
    const ports = new Set();
    while (ports.size < 3) ports.add(await freePort());
    const [as, rs, callback] = [...ports];
    const origin = `http://127.0.0.1:${rs}`;
    const env = { ...process.env, PDPP_STATE_DIR: state, PDPP_ENV_FILE: receipt,
      PDPP_LISTEN_AS: String(as), PDPP_LISTEN_RS: String(rs), PDPP_LISTEN_CALLBACK: String(callback) };
    async function start() {
      const log = join(state, "instance", "server.log");
      const oldLog = existsSync(log) ? (await readFile(log)).length : 0;
      child = spawn(launcher, ["up", "--config", '{"secondOwner":true}'], { env, stdio: "ignore" });
      try {
        return await waitForReceipt(child, receipt);
      } catch (error) {
        // The launcher keeps its ownership receipt if teardown cannot be confirmed.
        if (child.exitCode !== null && child.exitCode !== 0 && !existsSync(join(state, "active-server")) && existsSync(log)) {
          // Inspect only this start's output; never print the private log.
          throw startupBindError(error, (await readFile(log)).subarray(oldLog).toString("utf8"));
        }
        throw error;
      }
    }
    const before = await start();
    const second = JSON.parse(await readFile(secondReceipt, "utf8")).SECOND_OWNER_FIXTURE_CONNECTION;
    assert.equal(typeof second, "string");
    assert.notEqual(second, before.FIXTURE_CONNECTION);
    assert.notEqual(second, before.FIXTURE_SECOND_CONNECTION);
    assert.equal(before.SECOND_OWNER_FIXTURE_CONNECTION, second);
    assert.notEqual(before.SELECTION_SECOND_CONNECTION, before.SELECTION_CONNECTION);

    const declaration = JSON.parse(await readFile(kit, "utf8")).routes.ingest;
    const connector = "pdpp-conformance-fixture";
    const stream = "placeholder";
    const record = "second-fixture-owner-positive";
    const ingestPath = declaration.url.replace("{rs}", origin).replace("{stream}", stream)
      .replace("{sourceAlias}", encodeURIComponent(connector)).replace("{instance}", encodeURIComponent(second));
    const auth = (receipt) => ({ Authorization: `Bearer ${receipt.SECOND_OWNER_TOKEN}` });
    const ingest = await fetch(ingestPath, {
      method: declaration.method,
      headers: { ...auth(before), "content-type": "application/x-ndjson" },
      body: JSON.stringify({ type: "RECORD", stream, key: record, data: { id: record }, emitted_at: new Date().toISOString() }) + "\n",
    });
    assert.ok(ingest.ok, `second owner's declared ingest returned HTTP ${ingest.status}`);

    async function readOwn(current) {
      const readPath = `${origin}/v1/streams/${stream}/records/${record}?connector_id=${connector}`;
      const reply = await fetch(readPath, { headers: auth(current) });
      assert.ok(reply.ok, `second owner's record read returned HTTP ${reply.status}`);
      assert.match(await reply.text(), /second-fixture-owner-positive/);
    }
    await readOwn(before);

    await stop();
    await rm(receipt);
    const after = await start();
    assert.deepEqual(
      [after.FIXTURE_CONNECTION, after.FIXTURE_SECOND_CONNECTION, after.SELECTION_CONNECTION, after.ALTERNATE_CONNECTION],
      [before.FIXTURE_CONNECTION, before.FIXTURE_SECOND_CONNECTION, before.SELECTION_CONNECTION, before.ALTERNATE_CONNECTION],
    );
    assert.equal(JSON.parse(await readFile(secondReceipt, "utf8")).SECOND_OWNER_FIXTURE_CONNECTION, second);
    await readOwn(after);
  } finally {
    await stop();
    await rm(state, { recursive: true, force: true });
  }
}
