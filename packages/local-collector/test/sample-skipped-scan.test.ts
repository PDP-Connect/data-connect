// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runCollectorSample } from "../bin/pdpp-local-collector.ts";
import { ALLOW_CUSTOM_COMMAND_ENV } from "../src/errors.ts";
import { LocalDeviceOutbox } from "../src/runner.ts";

const COMPLETE_PASS = /complete pass/u;

test("a sample whose scan was skipped is not called a complete pass", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "collector-sample-skip-"));
  const previous = process.env[ALLOW_CUSTOM_COMMAND_ENV];
  process.env[ALLOW_CUSTOM_COMMAND_ENV] = "1";
  t.after(async () => {
    if (previous === undefined) {
      delete process.env[ALLOW_CUSTOM_COMMAND_ENV];
    } else {
      process.env[ALLOW_CUSTOM_COMMAND_ENV] = previous;
    }
    await rm(root, { force: true, recursive: true });
  });

  // A batch of an earlier run that the server refused for good. The next run does not read the source.
  const queuePath = join(root, "outbox.sqlite");
  const sourceInstanceId = "fixture-source";
  const outbox = new LocalDeviceOutbox({ path: queuePath });
  outbox.enqueue({
    id: "earlier-batch",
    kind: "record_batch",
    payload: { connectorId: "fixture-sample", records: [] },
    sourceInstanceId,
  });
  const [claim] = outbox.claimReady({ holder: "earlier", leaseMs: 60_000 });
  assert.ok(claim);
  outbox.deadLetter({
    error: "local device request failed: 400 invalid_request",
    holder: "earlier",
    id: claim.id,
    leaseEpoch: claim.lease_epoch,
  });
  outbox.close();

  t.mock.method(globalThis, "fetch", (url: URL) => {
    assert.ok(url.pathname.endsWith("/heartbeat"), `unexpected fixture request: ${url.pathname}`);
    return Promise.resolve(Response.json({ status: "accepted" }));
  });

  const output = await runCollectorSample({
    args: [join(root, "must-not-start.mjs")],
    baseUrl: "https://collector.invalid",
    command: "run",
    connector: "fixture-sample",
    deviceId: "fixture",
    deviceToken: "fixture",
    entrypointCommand: process.execPath,
    queuePath,
    quiet: true,
    sample: 5,
    sourceInstanceId,
    streams: ["records"],
  });

  assert.equal(output.records_seen, 0);
  assert.equal(output.status.outbox.counts.dead_letter, 1, "the earlier batch still blocks the scan");
  assert.doesNotMatch(output.note, COMPLETE_PASS);
});
