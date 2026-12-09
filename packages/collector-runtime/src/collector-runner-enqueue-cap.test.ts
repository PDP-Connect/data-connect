// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { CollectorRunConfig } from "./collector-runner.ts";
import {
  buildCollectorGapPayload,
  DEFAULT_COLLECTOR_OUTBOX_POLICY,
  runCollectorConnector,
} from "./collector-runner.ts";
import { LocalDeviceClient } from "./local-device-client.ts";
import { LocalDeviceOutbox } from "./local-device-outbox.ts";

const CAP_SETTING = "PDPP_COLLECTOR_MAX_ENQUEUED_BATCHES_PER_RUN";
const CAP_SETTING_ERROR = /PDPP_COLLECTOR_MAX_ENQUEUED_BATCHES_PER_RUN must be a positive integer/u;
const STATE_READ_REACHED = /fixture reached state read after scan admission/u;

test("only a larger configured enqueue cap lets a run past an acknowledged scan-budget gap", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "collector-enqueue-cap-"));
  const previous = process.env[CAP_SETTING];
  t.after(async () => {
    if (previous === undefined) {
      delete process.env[CAP_SETTING];
    } else {
      process.env[CAP_SETTING] = previous;
    }
    await rm(root, { force: true, recursive: true });
  });

  t.mock.method(globalThis, "fetch", () => Promise.reject(new Error("unexpected network call from the cap fixture")));
  const heartbeat = t.mock.method(LocalDeviceClient.prototype, "heartbeat", async () => ({ ok: true as const }));
  // Stop between scan admission and the connector spawn; this fixture never scans or ingests.
  const stateRead = t.mock.method(LocalDeviceClient.prototype, "getSourceInstanceState", () =>
    Promise.reject(new Error("fixture reached state read after scan admission"))
  );
  const sourceInstanceId = "cap-test-source";
  const connectorId = "cap-test-connector";
  const queuePath = join(root, "outbox.sqlite");
  const recordedCap = DEFAULT_COLLECTOR_OUTBOX_POLICY.maxEnqueuedBatchesPerRun;
  const queue = new LocalDeviceOutbox({ path: queuePath });
  try {
    queue.enqueue({
      id: "cap-test-gap",
      kind: "gap",
      payload: buildCollectorGapPayload(
        {
          connectorId,
          details: `enqueued ${recordedCap} batches >= run batch limit ${recordedCap}`,
          reason: "policy_budget",
          retryable: true,
          sourceInstanceId,
        },
        "2026-01-01T00:00:00.000Z"
      ),
      sourceInstanceId,
    });
    const [claim] = queue.claimReady({ holder: "cap-test", leaseMs: 10_000, sourceInstanceId });
    assert.ok(claim);
    queue.acknowledge({ holder: "cap-test", id: claim.id, leaseEpoch: claim.lease_epoch });
  } finally {
    queue.close();
  }
  const config: CollectorRunConfig = {
    autoPrune: { enabled: false },
    baseUrl: "https://collector.invalid",
    connector: {
      args: [],
      command: "must-not-launch",
      connector_id: connectorId,
      protocol_capabilities: [],
      runtime_requirements: { bindings: {} },
      streams: ["records"],
    },
    deviceId: "fixture",
    deviceToken: "",
    executionRoot: root,
    queuePath,
    sourceInstanceId,
  };

  delete process.env[CAP_SETTING];
  assert.equal((await runCollectorConnector(config)).skippedScanForBacklog, true);
  process.env[CAP_SETTING] = String(recordedCap - 1);
  assert.equal((await runCollectorConnector(config)).skippedScanForBacklog, true);
  process.env[CAP_SETTING] = String(recordedCap);
  assert.equal((await runCollectorConnector(config)).skippedScanForBacklog, true);
  assert.equal(stateRead.mock.callCount(), 0);

  process.env[CAP_SETTING] = String(recordedCap + 1);
  await assert.rejects(runCollectorConnector(config), STATE_READ_REACHED);
  process.env[CAP_SETTING] = String(recordedCap);
  await assert.rejects(
    runCollectorConnector({
      ...config,
      outboxPolicy: { maxEnqueuedBatchesPerRun: recordedCap + 1 },
    }),
    STATE_READ_REACHED
  );
  assert.equal(stateRead.mock.callCount(), 2);

  const heartbeats = heartbeat.mock.callCount();
  for (const invalid of ["", "0", "-1", "1.5", "not-a-number", "9007199254740992"]) {
    process.env[CAP_SETTING] = invalid;
    // biome-ignore lint/performance/noAwaitInLoops: Keep each process environment setting stable until the awaited validation returns.
    await assert.rejects(runCollectorConnector(config), CAP_SETTING_ERROR);
  }
  assert.equal(heartbeat.mock.callCount(), heartbeats);

  const readBack = new LocalDeviceOutbox({ path: queuePath });
  try {
    assert.equal(readBack.get("cap-test-gap")?.status, "succeeded");
  } finally {
    readBack.close();
  }
});
