// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after as afterTest, test } from "node:test";

import { buildAgentVersion } from "./collector-build-info.ts";
import {
  buildCollectorStartMessage,
  COLLECTOR_STDERR_MAX_BYTES,
  type CollectorConnectorSpec,
  CollectorStateReadError,
  collectorScopeFingerprint,
  DEFAULT_COLLECTOR_OUTBOX_POLICY,
  drainCollectorOutbox,
  recoverAndSummarizeOutbox,
  runCollectorConnector,
  transformRecordsToCollectorEnvelopes,
} from "./collector-runner.ts";
import {
  type AckLocalCollectorGapRequest,
  type AckLocalCollectorGapResponse,
  type IngestBatchRequest,
  type LocalDeviceClient,
  LocalDeviceHttpError,
  type PutSourceInstanceStateRequest,
  type SourceInstanceStateResponse,
  type TerminalRunCommitRequest,
} from "./local-device-client.ts";
import { canonicalTerminalRunCommitEnvelope, hashCanonicalJson } from "./local-device-envelope.ts";
import { buildLocalDeviceOutboxId, LocalDeviceOutbox } from "./local-device-outbox.ts";
import {
  RUNTIME_CAPABILITY_UNDECLARED_CODE,
  RuntimeCapabilityMismatchError,
  RuntimeCapabilityUndeclaredError,
} from "./runtime-capabilities.ts";
import { scanScopeBoundary } from "./scan-progress.ts";
import { attestVerifiedRelease } from "./verified-release.ts";

/**
 * Test-only stand-in for the composition layer's resolved `executionRoot`
 * (see `CollectorRunConfig.executionRoot`). Most fixtures here spawn `node`
 * against an absolute fixture-script path, so this directory only matters as
 * a valid `cwd`/`.bin`-PATH base, not for entrypoint resolution — mirroring
 * this package's own root, the same value the removed `PACKAGE_ROOT =
 * process.cwd()` module constant produced when tests ran from here.
 */
const TEST_EXECUTION_ROOT = join(import.meta.dirname, "..");
const RUN_COVERAGE_DECLARATION = {
  collectionProfileVersion: "0.2.0",
  coverageStoreStreams: ["messages"],
  declaresCoverageStores: true,
  protocol_capabilities: ["RUN_COVERAGE_V1"],
} as const;

async function assertCoverageFixtureRejected(input: {
  coverage: unknown;
  expectedError?: RegExp;
  requestedStreams?: readonly string[];
  resources?: CollectorConnectorSpec["resources"];
  scope?: CollectorConnectorSpec["scope"];
}): Promise<void> {
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const fixture = await writeFixtureConnector({
      script: `
        await new Promise((resolve) => {
          let input = "";
          process.stdin.on("data", (chunk) => { input += chunk; if (input.includes("\\n")) resolve(); });
        });
        process.stdout.write(JSON.stringify({ type: "DONE", status: "succeeded", records_emitted: 0,
          coverage: ${JSON.stringify(input.coverage)} }) + "\\n");
      `,
    });
    const requestedStreams = input.requestedStreams ?? ["messages"];
    await assert.rejects(
      runCollectorConnector({
        baseUrl: harness.url,
        connector: {
          args: [fixture],
          artifactDigest: `sha256:${"b".repeat(64)}`,
          command: "node",
          connector_id: "fixture-invalid-done-coverage",
          manifestFingerprint: "a".repeat(64),
          ...(input.resources ? { resources: input.resources } : {}),
          ...RUN_COVERAGE_DECLARATION,
          runCoverageVersion: 1,
          runtime_requirements: { bindings: {} },
          ...(input.scope ? { scope: input.scope, timeScopableStreams: requestedStreams } : {}),
          streams: requestedStreams,
        },
        deviceId: "device-1",
        deviceToken: "device-token",
        executionRoot: TEST_EXECUTION_ROOT,
        queuePath: await tempQueuePath(),
        sourceInstanceId: "src-invalid-done-coverage",
      }),
      input.expectedError ?? /DONE coverage/
    );
    assert.equal(harness.terminalCommits.length, 0, "invalid assertions must not reach terminal persistence");
  } finally {
    await harness.close();
  }
}

test("buildCollectorStartMessage emits a stream-only START with no owner credentials", () => {
  const start = buildCollectorStartMessage(["sessions", "messages"]);
  assert.deepEqual(start, {
    scope: { streams: [{ name: "sessions" }, { name: "messages" }] },
    type: "START",
  });
  assert.equal(JSON.stringify(start).includes("owner"), false);
  assert.equal(JSON.stringify(start).includes("token"), false);
});

test("buildCollectorStartMessage can request explicit stream backfills", () => {
  const start = buildCollectorStartMessage(["messages"], ["attachments"]);
  assert.deepEqual(start, {
    scope: { streams: [{ name: "messages" }] },
    streamsToBackfill: ["attachments"],
    type: "START",
  });
});

test("buildCollectorStartMessage can scope a stream to explicit resources", () => {
  const start = buildCollectorStartMessage(["messages", "users"], [], null, {
    messages: ["C07JYF0U8BY"],
  });
  assert.deepEqual(start, {
    scope: {
      streams: [{ name: "messages", resources: ["C07JYF0U8BY"] }, { name: "users" }],
    },
    type: "START",
  });
});

test("buildCollectorStartMessage populates START.state only when prior state is non-empty", () => {
  const empty = buildCollectorStartMessage(["messages"], [], {});
  assert.equal("state" in empty, false);

  const noPriorState = buildCollectorStartMessage(["messages"]);
  assert.equal("state" in noPriorState, false);

  const withState = buildCollectorStartMessage(["messages"], [], {
    messages: { cursor: "m-1" },
  });
  assert.deepEqual(withState.state, { messages: { cursor: "m-1" } });
  assert.equal(withState.type, "START");
});

// Collection Profile Section 5.1: a runtime that requests version 1 evidence
// supplies a non-empty collection_scope. A request without one would bind the
// proof to no boundary, so the builder refuses it instead of sending it.
test("buildCollectorStartMessage refuses a version 1 request without a collection scope", () => {
  for (const collectionScope of [undefined, "", "  "]) {
    assert.throws(
      () => buildCollectorStartMessage(["messages"], [], null, {}, {}, [], collectionScope, 1),
      /collection_scope/,
      JSON.stringify(collectionScope)
    );
  }
  assert.deepEqual(buildCollectorStartMessage(["messages"], [], null, {}, {}, [], "unscoped", 1), {
    collection_scope: "unscoped",
    run_coverage_version: 1,
    scope: { streams: [{ name: "messages" }] },
    type: "START",
  });
  assert.deepEqual(
    buildCollectorStartMessage(["messages"], [], null, {}, {}, []),
    { scope: { streams: [{ name: "messages" }] }, type: "START" },
    "a START that requests no evidence needs no scope"
  );
});

test("transformRecordsToCollectorEnvelopes uses the given connector id", () => {
  const envelopes = transformRecordsToCollectorEnvelopes({
    batchId: "batch-1",
    batchSeq: 1,
    connectorId: "imessage",
    deviceId: "device-1",
    messages: [
      { message: "working", type: "PROGRESS" },
      {
        data: { id: "msg-1", text: "hi" },
        emitted_at: "2026-04-30T12:00:00.000Z",
        key: "msg-1",
        stream: "messages",
        type: "RECORD",
      },
      { records_emitted: 1, status: "succeeded", type: "DONE" },
    ],
    sourceInstanceId: "src-1",
  });

  assert.equal(envelopes.length, 1);
  assert.equal(envelopes[0]?.connector_id, "imessage");
  assert.equal(envelopes[0]?.device_id, "device-1");
  assert.equal(envelopes[0]?.source_instance_id, "src-1");
  assert.equal(envelopes[0]?.stream, "messages");
});

test("runCollectorConnector gives changed emitted_at records a distinct local batch identity", async () => {
  const harness = await startCollectorHarness({ priorState: {} });
  const runOnce = async (emittedAt: string): Promise<{ batchId: string; bodyHash: string }> => {
    const batchOffset = harness.ingestedBatches.length;
    const fixture = await writeFixtureConnector({
      script: `
        let buf = "";
        await new Promise((r) => process.stdin.on("data", (c) => {
          buf += c;
          if (buf.includes("\\n")) r();
        }));
        process.stdout.write(JSON.stringify({
          type: "RECORD",
          stream: "messages",
          key: "same-record",
          data: { id: "same-record", value: 1 },
          emitted_at: ${JSON.stringify(emittedAt)},
        }) + "\\n");
        process.stdout.write(JSON.stringify({
          type: "DONE",
          status: "succeeded",
          records_emitted: 1,
        }) + "\\n");
      `,
    });

    await runCollectorConnector({
      baseUrl: harness.url,
      batchSize: 1,
      connector: {
        args: [fixture],
        command: "node",
        connector_id: "fixture-batch-identity",
        protocol_capabilities: [],
        runtime_requirements: { bindings: {} },
        streams: ["messages"],
      },
      deviceId: "device-1",
      deviceToken: "device-token",
      executionRoot: TEST_EXECUTION_ROOT,
      queuePath: await tempQueuePath(),
      sourceInstanceId: "src-batch-identity",
    });

    const batch = harness.ingestedBatches.at(batchOffset);
    assert.ok(batch, "expected one ingested batch");
    assert.equal(typeof batch.batch_id, "string");
    assert.equal(typeof batch.body_hash, "string");
    return {
      batchId: batch.batch_id as string,
      bodyHash: batch.body_hash as string,
    };
  };

  try {
    const first = await runOnce("2026-05-20T00:00:00.000Z");
    const second = await runOnce("2026-05-20T00:00:01.000Z");

    assert.notEqual(first.bodyHash, second.bodyHash, "server idempotency hash changes when emitted_at changes");
    assert.notEqual(first.batchId, second.batchId, "batch id must change with the body hash to avoid false conflicts");
  } finally {
    await harness.close();
  }
});

test("runCollectorConnector reads a raw U+2029 inside a connector's RECORD line as one record", async () => {
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    // Written raw, as a connector that skips the safe writer would: the
    // collector's reader must not cut the line at U+2029.
    const fixture = await writeFixtureConnector({
      script: `
        await new Promise((r) => process.stdin.once("data", r));
        const raw = JSON.stringify({
          type: "RECORD", stream: "messages", key: "m-1",
          data: { id: "m-1", text: "before\\u2029after" },
          emitted_at: "2026-11-30T00:00:00.000Z",
        });
        if (!raw.includes("\\u2029")) throw new Error("fixture must write a raw separator");
        process.stdout.write(raw + "\\n");
        process.stdout.write(JSON.stringify({ type: "DONE", status: "succeeded", records_emitted: 1 }) + "\\n");
      `,
    });
    await runCollectorConnector({
      baseUrl: harness.url,
      connector: {
        args: [fixture],
        command: "node",
        connector_id: "fixture-raw-u2029",
        protocol_capabilities: [],
        runtime_requirements: { bindings: {} },
        streams: ["messages"],
      },
      deviceId: "device-1",
      deviceToken: "device-token",
      executionRoot: TEST_EXECUTION_ROOT,
      queuePath: await tempQueuePath(),
      sourceInstanceId: "src-raw-u2029",
    });
    assert.equal(harness.ingestedBatches[0]?.records?.[0]?.data?.text, "before\u2029after");
  } finally {
    await harness.close();
  }
});

test("runCollectorConnector delivers a START whose state holds U+2028 whole to a connector that reads with readline", async () => {
  const harness = await startCollectorHarness({ priorState: { messages: { cursor: "a\u2028b" } } });
  try {
    const fixture = await writeFixtureConnector({
      script: `
        const { createInterface } = await import("node:readline");
        const line = await new Promise((resolve) =>
          createInterface({ input: process.stdin, terminal: false }).once("line", resolve));
        const start = JSON.parse(line);
        process.stdout.write(JSON.stringify({
          type: "RECORD", stream: "messages", key: "m-1",
          data: { id: "m-1", cursor: start.state.messages.cursor },
          emitted_at: "2026-11-30T00:00:00.000Z",
        }) + "\\n");
        process.stdout.write(JSON.stringify({ type: "DONE", status: "succeeded", records_emitted: 1 }) + "\\n");
      `,
    });
    await runCollectorConnector({
      baseUrl: harness.url,
      connector: {
        args: [fixture],
        command: "node",
        connector_id: "fixture-start-u2028",
        protocol_capabilities: [],
        runtime_requirements: { bindings: {} },
        streams: ["messages"],
      },
      deviceId: "device-1",
      deviceToken: "device-token",
      executionRoot: TEST_EXECUTION_ROOT,
      queuePath: await tempQueuePath(),
      sourceInstanceId: "src-start-u2028",
    });
    assert.equal(harness.ingestedBatches[0]?.records?.[0]?.data?.cursor, "a\u2028b");
  } finally {
    await harness.close();
  }
});

test("runCollectorConnector commits a typed DONE coverage verdict without a diagnostics stream", async () => {
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const fixture = await writeFixtureConnector({
      script: `
        await new Promise((resolve) => {
          let input = "";
          process.stdin.on("data", (chunk) => { input += chunk; if (input.includes("\\n")) resolve(); });
        });
        process.stdout.write(JSON.stringify({
          type: "DONE", status: "succeeded", records_emitted: 0,
          coverage: {
            version: 1, collection_scope: "unscoped",
            streams: [{ stream: "messages", scoped: true,
              stores: [{ store: "messages", status: "collected" }] }],
          },
        }) + "\\n");
      `,
    });
    const result = await runCollectorConnector({
      baseUrl: harness.url,
      connector: {
        args: [fixture],
        artifactDigest: `sha256:${"b".repeat(64)}`,
        command: "node",
        connector_id: "fixture-typed-coverage",
        manifestFingerprint: "a".repeat(64),
        ...RUN_COVERAGE_DECLARATION,
        runCoverageVersion: 1,
        runtime_requirements: { bindings: {} },
        streams: ["messages"],
      },
      deviceId: "device-1",
      deviceToken: "device-token",
      executionRoot: TEST_EXECUTION_ROOT,
      queuePath: await tempQueuePath(),
      sourceInstanceId: "src-typed-coverage",
    });
    assert.equal(result.done?.status, "succeeded");
    assert.equal(harness.terminalCommits.length, 1);
    assert.equal(harness.terminalCommits[0]?.version, 2);
    assert.deepEqual(harness.terminalCommits[0]?.terminal_facts, [
      {
        artifact_digest: `sha256:${"b".repeat(64)}`,
        manifest_fingerprint: "a".repeat(64),
        runtime_accounting: {
          checkpoint_eligible: true,
          detail_complete: true,
          durable_admission: true,
          outstanding_debt: 0,
          stream_evidence_consistent: true,
        },
        scoped: true,
        stores: [{ status: "collected", store: "messages" }],
        stream: "messages",
      },
    ]);
  } finally {
    await harness.close();
  }
});

test("a later successful DONE without coverage replaces an acknowledged typed verdict", async () => {
  const harness = await startCollectorHarness({ priorState: {} });
  const queuePath = await tempQueuePath();
  const run = async (coverage: boolean) => {
    const fixture = await writeFixtureConnector({
      script: `
        await new Promise((resolve) => {
          let input = "";
          process.stdin.on("data", (chunk) => { input += chunk; if (input.includes("\\n")) resolve(); });
        });
        process.stdout.write(JSON.stringify({
          type: "DONE", status: "succeeded", records_emitted: 0,
          ${coverage ? 'coverage: { version: 1, collection_scope: "unscoped", streams: [{ stream: "messages", scoped: true, stores: [{ store: "messages", status: "collected" }] }] },' : ""}
        }) + "\\n");
      `,
    });
    await runCollectorConnector({
      baseUrl: harness.url,
      connector: {
        args: [fixture],
        artifactDigest: `sha256:${"b".repeat(64)}`,
        command: "node",
        connector_id: "fixture-coverage-replacement",
        manifestFingerprint: "a".repeat(64),
        protocol_capabilities: [],
        // A negotiated run that omits coverage is an empty typed verdict (v2).
        // An unnegotiated run commits a no-evidence v2 record, which replaces the receipt.
        ...(coverage ? { ...RUN_COVERAGE_DECLARATION, runCoverageVersion: 1 } : {}),
        runtime_requirements: { bindings: {} },
        streams: ["messages"],
      },
      deviceId: "device-1",
      deviceToken: "device-token",
      executionRoot: TEST_EXECUTION_ROOT,
      queuePath,
      sourceInstanceId: "src-coverage-replacement",
    });
  };
  try {
    await run(true);
    await run(false);
    assert.deepEqual(
      harness.terminalCommits.map((commit) => commit.version),
      [2, 2]
    );
    assert.deepEqual(harness.terminalCommits[1]?.terminal_facts, [], "the replacement carries no evidence");
    const outbox = new LocalDeviceOutbox({ path: queuePath });
    try {
      assert.equal(outbox.latestTerminalCoverageReceipt({ sourceInstanceId: "src-coverage-replacement" }), null);
    } finally {
      outbox.close();
    }
  } finally {
    await harness.close();
  }
});

test("runCollectorConnector lets SKIP_RESULT defeat a collected DONE assertion", async () => {
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const fixture = await writeFixtureConnector({
      script: `
        await new Promise((resolve) => {
          let input = "";
          process.stdin.on("data", (chunk) => { input += chunk; if (input.includes("\\n")) resolve(); });
        });
        process.stdout.write(JSON.stringify({ type: "SKIP_RESULT", stream: "messages", reason: "not_served",
          message: "the source omitted one required item", boundary_claim: "provider_history_boundary" }) + "\\n");
        process.stdout.write(JSON.stringify({ type: "STATE", stream: "messages", cursor: "after-skip" }) + "\\n");
        process.stdout.write(JSON.stringify({ type: "DONE", status: "succeeded", records_emitted: 0,
          coverage: { version: 1, collection_scope: "unscoped", streams: [{ stream: "messages", scoped: true,
            stores: [{ store: "messages", status: "collected" }] }] } }) + "\\n");
      `,
    });
    await runCollectorConnector({
      baseUrl: harness.url,
      connector: {
        args: [fixture],
        artifactDigest: `sha256:${"b".repeat(64)}`,
        command: "node",
        connector_id: "fixture-skip-overrides-coverage",
        manifestFingerprint: "a".repeat(64),
        ...RUN_COVERAGE_DECLARATION,
        runCoverageVersion: 1,
        runtime_requirements: { bindings: {} },
        streams: ["messages"],
      },
      deviceId: "device-1",
      deviceToken: "device-token",
      executionRoot: TEST_EXECUTION_ROOT,
      queuePath: await tempQueuePath(),
      sourceInstanceId: "src-skip-overrides-coverage",
    });
    const fact = (harness.terminalCommits[0]?.terminal_facts as Record<string, unknown>[] | undefined)?.[0];
    assert.ok(fact, "successful run must leave an inspectable terminal verdict");
    assert.deepEqual(fact.stores, [{ status: "partial", store: "messages" }]);
    const accounting = fact.runtime_accounting as Record<string, unknown>;
    assert.equal(accounting.detail_complete, false);
    assert.equal(
      accounting.checkpoint_eligible,
      true,
      "a coverage downgrade alone does not make an eligible checkpoint ineligible"
    );
    assert.ok(Number(accounting.outstanding_debt) > 0);
    assert.deepEqual(harness.terminalCommits[0]?.state_delta, { messages: "after-skip" });
  } finally {
    await harness.close();
  }
});

test("runCollectorConnector keeps a resolved rejected ingest receipt unacknowledged", async () => {
  const queuePath = await tempQueuePath();
  const sourceInstanceId = "src-rejected-receipt";
  const batchId = `${sourceInstanceId}:batch-1`;
  const records = transformRecordsToCollectorEnvelopes({
    batchId,
    batchSeq: 1,
    connectorId: "fixture-rejected-receipt",
    deviceId: "device-1",
    messages: [
      {
        data: { id: "m-1" },
        emitted_at: "2026-10-21T12:00:00.000Z",
        key: "m-1",
        stream: "messages",
        type: "RECORD",
      },
    ],
    sourceInstanceId,
  });
  const outbox = new LocalDeviceOutbox({ path: queuePath });
  try {
    outbox.enqueue({
      id: buildLocalDeviceOutboxId({ kind: "record_batch", parts: [batchId], sourceInstanceId }),
      kind: "record_batch",
      payload: {
        batchId,
        batchSeq: 1,
        connectorId: "fixture-rejected-receipt",
        deviceId: "device-1",
        records,
        sourceInstanceId,
      },
      sourceInstanceId,
    });
    const client = {
      ackLocalCollectorGap: async () => ({ ok: true }),
      ingestBatch: async () => ({
        accepted_record_count: 0,
        object: "device_ingest_batch_result",
        rejected_record_count: 1,
        status: "accepted",
      }),
      putSourceInstanceState: async () => ({ ok: true }),
    } as unknown as LocalDeviceClient;
    const result = await drainCollectorOutbox({
      client,
      connectorId: "fixture-rejected-receipt",
      holderId: "receipt-test",
      outbox,
      policy: { ...DEFAULT_COLLECTOR_OUTBOX_POLICY, maxDrainIterations: 1 },
      sourceInstanceId,
    });
    assert.equal(result.sent, 0, "a resolved receipt with rejections is not durable admission");
    assert.equal(outbox.summary({ sourceInstanceId }).succeeded, 0, "the rejected batch must not be acknowledged");
    assert.ok(outbox.summary({ sourceInstanceId }).ready + outbox.summary({ sourceInstanceId }).deadLetter > 0);
  } finally {
    outbox.close();
  }
});

test("runCollectorConnector withholds collected coverage after an HTTP receipt rejects a record", async () => {
  const harness = await startCollectorHarness({ ingestFailureMode: "rejected-receipt", priorState: {} });
  const queuePath = await tempQueuePath();
  try {
    const fixture = await writeFixtureConnector({
      script: `
        await new Promise((resolve) => {
          let input = "";
          process.stdin.on("data", (chunk) => { input += chunk; if (input.includes("\\n")) resolve(); });
        });
        process.stdout.write(JSON.stringify({ type: "RECORD", stream: "messages", key: "m-1",
          data: { id: "m-1" }, emitted_at: new Date().toISOString() }) + "\\n");
        process.stdout.write(JSON.stringify({ type: "STATE", stream: "messages", cursor: "m-1" }) + "\\n");
        process.stdout.write(JSON.stringify({ type: "DONE", status: "succeeded", records_emitted: 1,
          coverage: { version: 1, collection_scope: "unscoped", streams: [{ stream: "messages", scoped: true,
            stores: [{ store: "messages", status: "collected" }] }] } }) + "\\n");
      `,
    });
    await runCollectorConnector({
      baseUrl: harness.url,
      connector: {
        args: [fixture],
        artifactDigest: `sha256:${"b".repeat(64)}`,
        command: "node",
        connector_id: "fixture-rejected-http-receipt",
        manifestFingerprint: "a".repeat(64),
        ...RUN_COVERAGE_DECLARATION,
        runCoverageVersion: 1,
        runtime_requirements: { bindings: {} },
        streams: ["messages"],
      },
      deviceId: "device-1",
      deviceToken: "device-token",
      executionRoot: TEST_EXECUTION_ROOT,
      outboxPolicy: { ...DEFAULT_COLLECTOR_OUTBOX_POLICY, maxAttempts: 1, retryBackoffMs: 60_000 },
      queuePath,
      sourceInstanceId: "src-rejected-http-receipt",
    });
    const verify = new LocalDeviceOutbox({ path: queuePath });
    try {
      const terminal = verify
        .list({ sourceInstanceId: "src-rejected-http-receipt" })
        .find((item) => item.kind === "terminal_run_commit");
      assert.ok(terminal, "failed admission must retain an inspectable terminal result");
      const payload = terminal.payload as TerminalRunCommitRequest;
      const fact = payload.terminal_facts[0] as unknown as Record<string, unknown>;
      const accounting = fact.runtime_accounting as Record<string, unknown>;
      assert.equal(accounting.durable_admission, false);
      assert.equal(accounting.checkpoint_eligible, false);
      assert.ok(Number(accounting.outstanding_debt) > 0);
      assert.deepEqual(payload.state_delta, {});
      assert.equal(harness.terminalCommits.length, 0);
      assert.equal(harness.stateOps.filter((operation) => operation.method === "PUT").length, 0);
      assert.equal(harness.ingestedBatches.length, 0);
      assert.equal(verify.summary({ sourceInstanceId: "src-rejected-http-receipt" }).succeeded, 0);
    } finally {
      verify.close();
    }
  } finally {
    await harness.close();
  }
});

test("runCollectorConnector records withheld checkpoint accounting before a typed terminal commit", async () => {
  const harness = await startCollectorHarness({ ingestFailureMode: "always-503", priorState: {} });
  try {
    const fixture = await writeFixtureConnector({
      script: `
        await new Promise((resolve) => {
          let input = "";
          process.stdin.on("data", (chunk) => { input += chunk; if (input.includes("\\n")) resolve(); });
        });
        process.stdout.write(JSON.stringify({ type: "RECORD", stream: "messages", key: "m-1",
          data: { id: "m-1" }, emitted_at: new Date().toISOString() }) + "\\n");
        process.stdout.write(JSON.stringify({ type: "STATE", stream: "messages", cursor: "m-1" }) + "\\n");
        process.stdout.write(JSON.stringify({ type: "DONE", status: "succeeded", records_emitted: 1,
          coverage: { version: 1, collection_scope: "unscoped", streams: [{ stream: "messages", scoped: true,
            stores: [{ store: "messages", status: "collected" }] }] } }) + "\\n");
      `,
    });
    const queuePath = await tempQueuePath();
    await runCollectorConnector({
      baseUrl: harness.url,
      connector: {
        args: [fixture],
        artifactDigest: `sha256:${"b".repeat(64)}`,
        command: "node",
        connector_id: "fixture-withheld-coverage-checkpoint",
        manifestFingerprint: "a".repeat(64),
        ...RUN_COVERAGE_DECLARATION,
        runCoverageVersion: 1,
        runtime_requirements: { bindings: {} },
        streams: ["messages"],
      },
      deviceId: "device-1",
      deviceToken: "device-token",
      executionRoot: TEST_EXECUTION_ROOT,
      outboxPolicy: { ...DEFAULT_COLLECTOR_OUTBOX_POLICY, maxDrainDurationMs: 100, retryBackoffMs: 60_000 },
      queuePath,
      sourceInstanceId: "src-withheld-coverage-checkpoint",
    });
    const verify = new LocalDeviceOutbox({ path: queuePath });
    try {
      const terminal = verify
        .list({ sourceInstanceId: "src-withheld-coverage-checkpoint" })
        .find((item) => item.kind === "terminal_run_commit");
      assert.ok(terminal, "the terminal evidence must remain durable while its predecessor retries");
      const payload = terminal.payload as TerminalRunCommitRequest;
      const fact = payload.terminal_facts[0] as unknown as Record<string, unknown>;
      const accounting = fact.runtime_accounting as Record<string, unknown>;
      assert.equal(accounting.checkpoint_eligible, false);
      assert.equal(accounting.durable_admission, false);
      assert.ok(Number(accounting.outstanding_debt) > 0);
      assert.deepEqual(payload.state_delta, {}, "withheld stream state must not enter the terminal commit");
      assert.equal(harness.terminalCommits.length, 0, "an unacknowledged commit is not published proof");
      assert.equal(harness.stateOps.filter((operation) => operation.method === "PUT").length, 0);
    } finally {
      verify.close();
    }
  } finally {
    await harness.close();
  }
});

for (const [label, scope, expectedScope] of [
  [
    "bounded",
    { since: "2026-10-01T00:00:00.000Z", source_roots: ["/notes"] },
    "since=2026-10-01T00:00:00.000Z;roots=/notes",
  ],
  ["unscoped", undefined, "unscoped"],
] as const) {
  test(`runCollectorConnector sends version 1 and exact ${label} scope in the actual START`, async () => {
    const harness = await startCollectorHarness({ priorState: {} });
    try {
      const startPath = join(await createTempDir("pdpp-coverage-start-"), "start.json");
      const fixture = await writeFixtureConnector({
        script: `
          const fs = await import("node:fs/promises");
          let input = "";
          await new Promise((resolve) => process.stdin.on("data", (chunk) => {
            input += chunk;
            if (input.includes("\\n")) resolve();
          }));
          const start = JSON.parse(input.split("\\n")[0]);
          await fs.writeFile(${JSON.stringify(startPath)}, JSON.stringify(start));
          const done = { type: "DONE", status: "succeeded", records_emitted: 0 };
          if (start.run_coverage_version === 1) {
            done.coverage = { version: 1, collection_scope: start.collection_scope,
              streams: [{ stream: "messages", scoped: true, stores: [{ store: "messages", status: "collected" }] }] };
          }
          process.stdout.write(JSON.stringify(done) + "\\n");
        `,
      });
      await runCollectorConnector({
        baseUrl: harness.url,
        connector: {
          args: [fixture],
          artifactDigest: `sha256:${"b".repeat(64)}`,
          command: "node",
          connector_id: "fixture-coverage-negotiation",
          enforcesSourceRoots: true,
          manifestFingerprint: "a".repeat(64),
          ...RUN_COVERAGE_DECLARATION,
          runCoverageVersion: 1,
          runtime_requirements: { bindings: {} },
          ...(scope ? { scope } : {}),
          sourceRootScopableStreams: ["messages"],
          streams: ["messages"],
          timeScopableStreams: ["messages"],
        },
        deviceId: "device-1",
        deviceToken: "device-token",
        executionRoot: TEST_EXECUTION_ROOT,
        queuePath: await tempQueuePath(),
        sourceInstanceId: `src-coverage-negotiation-${label}`,
      });
      const start = JSON.parse(await readFile(startPath, "utf8")) as Record<string, unknown>;
      assert.equal(start.run_coverage_version, 1);
      assert.equal(start.collection_scope, expectedScope);
      assert.equal(harness.terminalCommits[0]?.collection_boundary, expectedScope);
    } finally {
      await harness.close();
    }
  });
}

test("a connector that does not request coverage cannot submit a positive DONE verdict", async () => {
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const fixture = await writeFixtureConnector({
      script: `
        await new Promise((resolve) => {
          let input = "";
          process.stdin.on("data", (chunk) => { input += chunk; if (input.includes("\\n")) resolve(); });
        });
        process.stdout.write(JSON.stringify({ type: "DONE", status: "succeeded", records_emitted: 0,
          coverage: { version: 1, collection_scope: "unscoped", streams: [{ stream: "messages", scoped: true,
            stores: [{ store: "messages", status: "collected" }] }] } }) + "\\n");
      `,
    });
    await assert.rejects(
      runCollectorConnector({
        baseUrl: harness.url,
        connector: {
          args: [fixture],
          command: "node",
          connector_id: "fixture-unrequested-coverage",
          protocol_capabilities: [],
          runtime_requirements: { bindings: {} },
          streams: ["messages"],
        },
        deviceId: "device-1",
        deviceToken: "device-token",
        executionRoot: TEST_EXECUTION_ROOT,
        queuePath: await tempQueuePath(),
        sourceInstanceId: "src-unrequested-coverage",
      }),
      /emitted unrequested DONE coverage/
    );
    assert.equal(harness.terminalCommits.length, 0);
  } finally {
    await harness.close();
  }
});

for (const [versionLabel, coverageVersion] of [
  ["numeric v2", 2],
  ["future string", "future"],
  ["missing", undefined],
] as const) {
  test(`runCollectorConnector rejects ${versionLabel} DONE coverage versions`, async () => {
    const harness = await startCollectorHarness({ priorState: {} });
    try {
      const fixture = await writeFixtureConnector({
        script: `
          await new Promise((resolve) => {
            let input = "";
            process.stdin.on("data", (chunk) => { input += chunk; if (input.includes("\\n")) resolve(); });
          });
          const coverage = { ${coverageVersion === undefined ? "" : `version: ${JSON.stringify(coverageVersion)},`}
            collection_scope: "unscoped", streams: [{ stream: "messages", scoped: true,
              stores: [{ store: "messages", status: "collected" }] }] };
          process.stdout.write(JSON.stringify({ type: "DONE", status: "succeeded", records_emitted: 0, coverage }) + "\\n");
        `,
      });
      await assert.rejects(
        runCollectorConnector({
          baseUrl: harness.url,
          connector: {
            args: [fixture],
            artifactDigest: `sha256:${"b".repeat(64)}`,
            command: "node",
            connector_id: "fixture-unknown-coverage-version",
            manifestFingerprint: "a".repeat(64),
            ...RUN_COVERAGE_DECLARATION,
            runCoverageVersion: 1,
            runtime_requirements: { bindings: {} },
            streams: ["messages"],
          },
          deviceId: "device-1",
          deviceToken: "device-token",
          executionRoot: TEST_EXECUTION_ROOT,
          queuePath: await tempQueuePath(),
          sourceInstanceId: "src-unknown-coverage-version",
        }),
        /DONE coverage version or collection scope is invalid/
      );
      assert.equal(harness.terminalCommits.length, 0);
    } finally {
      await harness.close();
    }
  });
}

const validCoverageStream = {
  scoped: true,
  stores: [{ status: "collected", store: "messages" }],
  stream: "messages",
};

for (const [label, coverage] of [
  ["null payload", null],
  ["array payload", []],
  ["non-array stream list", { collection_scope: "unscoped", streams: "messages", version: 1 }],
  ["empty store list", { collection_scope: "unscoped", streams: [{ ...validCoverageStream, stores: [] }], version: 1 }],
  [
    "unknown store status",
    {
      collection_scope: "unscoped",
      streams: [{ ...validCoverageStream, stores: [{ status: "unknown", store: "messages" }] }],
      version: 1,
    },
  ],
  [
    "nonboolean scoped flag",
    { collection_scope: "unscoped", streams: [{ ...validCoverageStream, scoped: "yes" }], version: 1 },
  ],
  [
    "empty store identifier",
    {
      collection_scope: "unscoped",
      streams: [{ ...validCoverageStream, stores: [{ status: "collected", store: " " }] }],
      version: 1,
    },
  ],
  [
    "duplicate stream",
    { collection_scope: "unscoped", streams: [validCoverageStream, validCoverageStream], version: 1 },
  ],
  [
    "duplicate store",
    {
      collection_scope: "unscoped",
      streams: [{ ...validCoverageStream, stores: [validCoverageStream.stores[0], validCoverageStream.stores[0]] }],
      version: 1,
    },
  ],
] as const) {
  test(`runCollectorConnector rejects malformed DONE coverage: ${label}`, async () => {
    await assertCoverageFixtureRejected({ coverage });
  });
}

test("runCollectorConnector rejects a DONE coverage scope echo that differs from actual START scope", async () => {
  await assertCoverageFixtureRejected({
    coverage: { collection_scope: "not-the-start-scope", streams: [validCoverageStream], version: 1 },
    scope: { since: "2026-10-01T00:00:00.000Z" },
  });
});

test("runCollectorConnector rejects missing and extra DONE coverage streams", async () => {
  await assertCoverageFixtureRejected({
    coverage: { collection_scope: "unscoped", streams: [validCoverageStream], version: 1 },
    requestedStreams: ["messages", "sessions"],
  });
  await assertCoverageFixtureRejected({
    coverage: {
      collection_scope: "unscoped",
      streams: [
        validCoverageStream,
        { scoped: true, stores: [{ status: "collected", store: "extra" }], stream: "unexpected" },
      ],
      version: 1,
    },
    requestedStreams: ["messages"],
  });
});

test("a negotiation-aware connector omits DONE coverage when START has no feature request", async () => {
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const startPath = join(await createTempDir("pdpp-legacy-coverage-start-"), "start.json");
    const fixture = await writeFixtureConnector({
      script: `
        const fs = await import("node:fs/promises");
        let input = "";
        await new Promise((resolve) => process.stdin.on("data", (chunk) => {
          input += chunk;
          if (input.includes("\\n")) resolve();
        }));
        const start = JSON.parse(input.split("\\n")[0]);
        await fs.writeFile(${JSON.stringify(startPath)}, JSON.stringify(start));
        const done = { type: "DONE", status: "succeeded", records_emitted: 0 };
        if (start.run_coverage_version === 1) {
          done.coverage = { version: 1, collection_scope: start.collection_scope,
            streams: [{ stream: "messages", scoped: true, stores: [{ store: "messages", status: "collected" }] }] };
        }
        process.stdout.write(JSON.stringify(done) + "\\n");
      `,
    });
    const result = await runCollectorConnector({
      baseUrl: harness.url,
      connector: {
        args: [fixture],
        command: "node",
        connector_id: "fixture-legacy-runtime-negotiation",
        protocol_capabilities: [],
        runtime_requirements: { bindings: {} },
        streams: ["messages"],
      },
      deviceId: "device-1",
      deviceToken: "device-token",
      executionRoot: TEST_EXECUTION_ROOT,
      queuePath: await tempQueuePath(),
      sourceInstanceId: "src-legacy-runtime-negotiation",
    });
    const start = JSON.parse(await readFile(startPath, "utf8")) as Record<string, unknown>;
    assert.equal("run_coverage_version" in start, false);
    assert.equal("collection_scope" in start, false, "legacy START shape must not add an unnegotiated field");
    assert.equal(result.done?.status, "succeeded", "legacy collection remains usable");
    const facts = harness.terminalCommits[0]?.terminal_facts;
    assert.equal(Array.isArray(facts) && facts.length > 0, false, "omission cannot produce positive facts");
  } finally {
    await harness.close();
  }
});

// Collection Profile Section 5.1: `unscoped` must not remove a restriction in
// START.scope. The scope string binds the time bound and the source roots, not
// per-stream resources, so a START that narrows a stream to named resources
// requests no store evidence.
test("runCollectorConnector requests no coverage when START restricts a stream to named resources", async () => {
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const startPath = join(await createTempDir("pdpp-coverage-resources-start-"), "start.json");
    const fixture = await writeFixtureConnector({
      script: `
        const fs = await import("node:fs/promises");
        let input = "";
        await new Promise((resolve) => process.stdin.on("data", (chunk) => {
          input += chunk;
          if (input.includes("\\n")) resolve();
        }));
        const start = JSON.parse(input.split("\\n")[0]);
        await fs.writeFile(${JSON.stringify(startPath)}, JSON.stringify(start));
        const done = { type: "DONE", status: "succeeded", records_emitted: 0 };
        if (start.run_coverage_version === 1) {
          done.coverage = { version: 1, collection_scope: start.collection_scope,
            streams: [{ stream: "messages", scoped: true, stores: [{ store: "messages", status: "collected" }] }] };
        }
        process.stdout.write(JSON.stringify(done) + "\\n");
      `,
    });
    const result = await runCollectorConnector({
      baseUrl: harness.url,
      connector: {
        args: [fixture],
        artifactDigest: `sha256:${"b".repeat(64)}`,
        command: "node",
        connector_id: "fixture-resource-restricted-coverage",
        manifestFingerprint: "a".repeat(64),
        resources: { messages: ["C07JYF0U8BY"] },
        ...RUN_COVERAGE_DECLARATION,
        runCoverageVersion: 1,
        runtime_requirements: { bindings: {} },
        streams: ["messages"],
      },
      deviceId: "device-1",
      deviceToken: "device-token",
      executionRoot: TEST_EXECUTION_ROOT,
      queuePath: await tempQueuePath(),
      sourceInstanceId: "src-resource-restricted-coverage",
    });
    const start = JSON.parse(await readFile(startPath, "utf8")) as Record<string, unknown>;
    assert.deepEqual(start.scope, { streams: [{ name: "messages", resources: ["C07JYF0U8BY"] }] });
    assert.equal("run_coverage_version" in start, false, "a resource-restricted START requests no evidence");
    assert.equal("collection_scope" in start, false);
    assert.equal(result.done?.status, "succeeded", "the restricted run still collects");
    assert.equal(harness.terminalCommits.length, 1, "the run still commits its terminal record");
    assert.deepEqual(harness.terminalCommits[0]?.terminal_facts, [], "with no positive facts");
  } finally {
    await harness.close();
  }
});

test("runCollectorConnector rejects coverage sent for a START restricted to named resources", async () => {
  await assertCoverageFixtureRejected({
    coverage: { collection_scope: "unscoped", streams: [validCoverageStream], version: 1 },
    expectedError: /emitted unrequested DONE coverage/,
    resources: { messages: ["C07JYF0U8BY"] },
  });
});

/**
 * A connector that records that it started, then answers START the way a
 * conforming RUN_COVERAGE_V1 connector does: with coverage when START asks.
 */
async function writeEvidenceRequiringConnector(spawnedPath: string): Promise<string> {
  const startPath = `${spawnedPath}.start`;
  return await writeFixtureConnector({
    script: `
      const fs = await import("node:fs/promises");
      await fs.writeFile(${JSON.stringify(spawnedPath)}, "spawned");
      let input = "";
      await new Promise((resolve) => process.stdin.on("data", (chunk) => {
        input += chunk;
        if (input.includes("\\n")) resolve();
      }));
      const start = JSON.parse(input.split("\\n")[0]);
      await fs.writeFile(${JSON.stringify(startPath)}, JSON.stringify(start));
      const done = { type: "DONE", status: "succeeded", records_emitted: 0 };
      if (start.run_coverage_version === 1) {
        done.coverage = { version: 1, collection_scope: start.collection_scope,
          streams: [{ stream: "messages", scoped: true, stores: [{ store: "messages", status: "collected" }] }] };
      }
      process.stdout.write(JSON.stringify(done) + "\\n");
    `,
  });
}

// RUN_COVERAGE_V1 is elective. A run that cannot request evidence still starts
// and writes no positive terminal fact.
test("runCollectorConnector starts a RUN_COVERAGE_V1 connector when this run requests no evidence", async () => {
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const spawnedPath = join(await createTempDir("pdpp-run-coverage-elective-"), "spawned");
    const fixture = await writeEvidenceRequiringConnector(spawnedPath);
    for (const [label, evidence] of [
      ["no store evidence configured", {}],
      [
        "START narrowed to named resources",
        {
          artifactDigest: `sha256:${"b".repeat(64)}`,
          manifestFingerprint: "a".repeat(64),
          resources: { messages: ["C07JYF0U8BY"] },
          ...RUN_COVERAGE_DECLARATION,
          runCoverageVersion: 1,
        },
      ],
    ] as const) {
      // biome-ignore lint/performance/noAwaitInLoops: each case is one isolated run against the same harness.
      const result = await runCollectorConnector({
        baseUrl: harness.url,
        connector: {
          args: [fixture],
          command: "node",
          connector_id: "fixture-run-coverage-required",
          ...RUN_COVERAGE_DECLARATION,
          runtime_requirements: { bindings: {} },
          streams: ["messages"],
          ...evidence,
        },
        deviceId: "device-1",
        deviceToken: "device-token",
        executionRoot: TEST_EXECUTION_ROOT,
        queuePath: await tempQueuePath(),
        sourceInstanceId: "src-run-coverage-required",
      });
      assert.equal(await readFile(spawnedPath, "utf8"), "spawned", `${label}: the connector started`);
      const start = JSON.parse(await readFile(`${spawnedPath}.start`, "utf8")) as Record<string, unknown>;
      assert.equal("run_coverage_version" in start, false, label);
      assert.equal(result.done?.status, "succeeded", label);
      const facts = harness.terminalCommits.at(-1)?.terminal_facts as Record<string, unknown>[] | undefined;
      assert.equal(
        facts?.some((fact) => Array.isArray(fact.stores)) ?? false,
        false,
        `${label}: no store evidence was recorded`
      );
    }
    assert.equal(harness.terminalCommits.length, 2);
  } finally {
    await harness.close();
  }
});

test("runCollectorConnector refuses coverage_stores without RUN_COVERAGE_V1 before spawn", async () => {
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const spawnedPath = join(await createTempDir("pdpp-coverage-stores-capability-refused-"), "spawned");
    const fixture = await writeEvidenceRequiringConnector(spawnedPath);
    await assert.rejects(
      runCollectorConnector({
        baseUrl: harness.url,
        connector: {
          args: [fixture],
          collectionProfileVersion: "0.2.0",
          command: "node",
          connector_id: "fixture-coverage-stores-capability-refused",
          coverageStoreStreams: ["messages"],
          declaresCoverageStores: true,
          protocol_capabilities: [],
          runtime_requirements: { bindings: {} },
          streams: ["messages"],
        },
        deviceId: "device-1",
        deviceToken: "device-token",
        executionRoot: TEST_EXECUTION_ROOT,
        queuePath: await tempQueuePath(),
        sourceInstanceId: "src-coverage-stores-capability-refused",
      }),
      /coverage_stores requires protocol_capabilities RUN_COVERAGE_V1/
    );
    await assert.rejects(readFile(spawnedPath, "utf8"));
    assert.equal(harness.heartbeats.length, 0);
  } finally {
    await harness.close();
  }
});

test("runCollectorConnector refuses Collection Profile 0.3.0 before spawn", async () => {
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const spawnedPath = join(await createTempDir("pdpp-profile-030-refused-"), "spawned");
    const fixture = await writeEvidenceRequiringConnector(spawnedPath);
    await assert.rejects(
      runCollectorConnector({
        baseUrl: harness.url,
        connector: {
          args: [fixture],
          command: "node",
          ...RUN_COVERAGE_DECLARATION,
          collectionProfileVersion: "0.3.0",
          connector_id: "fixture-profile-030-refused",
          runCoverageVersion: 1,
          runtime_requirements: { bindings: {} },
          streams: ["messages"],
        },
        deviceId: "device-1",
        deviceToken: "device-token",
        executionRoot: TEST_EXECUTION_ROOT,
        queuePath: await tempQueuePath(),
        sourceInstanceId: "src-profile-030-refused",
      }),
      /protocol_version must be one of 0\.1\.0, 0\.2\.0/
    );
    await assert.rejects(readFile(spawnedPath, "utf8"));
    assert.equal(harness.heartbeats.length, 0);
  } finally {
    await harness.close();
  }
});

test("runCollectorConnector runs a RUN_COVERAGE_V1 connector when its START requests evidence", async () => {
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const spawnedPath = join(await createTempDir("pdpp-run-coverage-capability-ok-"), "spawned");
    const result = await runCollectorConnector({
      baseUrl: harness.url,
      connector: {
        args: [await writeEvidenceRequiringConnector(spawnedPath)],
        artifactDigest: `sha256:${"b".repeat(64)}`,
        command: "node",
        connector_id: "fixture-run-coverage-required",
        manifestFingerprint: "a".repeat(64),
        ...RUN_COVERAGE_DECLARATION,
        runCoverageVersion: 1,
        runtime_requirements: { bindings: {} },
        streams: ["messages"],
      },
      deviceId: "device-1",
      deviceToken: "device-token",
      executionRoot: TEST_EXECUTION_ROOT,
      queuePath: await tempQueuePath(),
      sourceInstanceId: "src-run-coverage-supplied",
    });
    assert.equal(await readFile(spawnedPath, "utf8"), "spawned");
    assert.equal(result.done?.status, "succeeded");
    const facts = harness.terminalCommits[0]?.terminal_facts as Record<string, unknown>[] | undefined;
    assert.deepEqual(facts?.[0]?.stores, [{ status: "collected", store: "messages" }]);
  } finally {
    await harness.close();
  }
});

for (const includeState of [false, true]) {
  test(`successful DONE without coverage retires earlier proof ${includeState ? "with" : "without"} STATE`, async () => {
    const harness = await startCollectorHarness({ priorState: {} });
    try {
      const fixture = await writeFixtureConnector({
        script: `
          await new Promise((resolve) => {
            let input = "";
            process.stdin.on("data", (chunk) => { input += chunk; if (input.includes("\\n")) resolve(); });
          });
          ${includeState ? 'process.stdout.write(JSON.stringify({ type: "STATE", stream: "messages", cursor: "run-b" }) + "\\n");' : ""}
          process.stdout.write(JSON.stringify({ type: "DONE", status: "succeeded", records_emitted: 0 }) + "\\n");
        `,
      });
      await runCollectorConnector({
        baseUrl: harness.url,
        connector: {
          args: [fixture],
          artifactDigest: `sha256:${"b".repeat(64)}`,
          command: "node",
          connector_id: "fixture-coverage-retirement",
          manifestFingerprint: "a".repeat(64),
          ...RUN_COVERAGE_DECLARATION,
          runCoverageVersion: 1,
          runtime_requirements: { bindings: {} },
          streams: ["messages"],
        },
        deviceId: "device-1",
        deviceToken: "device-token",
        executionRoot: TEST_EXECUTION_ROOT,
        queuePath: await tempQueuePath(),
        runId: "run-b-no-coverage",
        sourceInstanceId: "src-coverage-retirement",
      });
      assert.equal(harness.terminalCommits.length, 1, "successful omission must enqueue an explicit replacement");
      const replacement = harness.terminalCommits[0] as unknown as TerminalRunCommitRequest;
      assert.equal(replacement.version, 2);
      assert.deepEqual(replacement.terminal_facts, []);
      assert.deepEqual(replacement.state_delta, includeState ? { messages: "run-b" } : {});
    } finally {
      await harness.close();
    }
  });
}

// A runtime implementing this profile version commits an orderable terminal
// run record for every successful run, negotiated or not, with or without
// STATE. Without negotiated coverage it carries no evidence (version 2, empty
// facts), which the server stores as unknown and which retires earlier proof.
for (const includeState of [false, true]) {
  test(`an unnegotiated successful run commits a no-evidence terminal record ${includeState ? "with" : "without"} STATE`, async () => {
    const harness = await startCollectorHarness({ priorState: {} });
    try {
      const fixture = await writeFixtureConnector({
        script: `
          await new Promise((resolve) => {
            let input = "";
            process.stdin.on("data", (chunk) => { input += chunk; if (input.includes("\\n")) resolve(); });
          });
          ${includeState ? 'process.stdout.write(JSON.stringify({ type: "STATE", stream: "messages", cursor: "run-b" }) + "\\n");' : ""}
          process.stdout.write(JSON.stringify({ type: "DONE", status: "succeeded", records_emitted: 0 }) + "\\n");
        `,
      });
      const result = await runCollectorConnector({
        baseUrl: harness.url,
        connector: {
          args: [fixture],
          command: "node",
          connector_id: "fixture-unnegotiated-terminal-record",
          protocol_capabilities: [],
          runtime_requirements: { bindings: {} },
          streams: ["messages"],
        },
        deviceId: "device-1",
        deviceToken: "device-token",
        executionRoot: TEST_EXECUTION_ROOT,
        queuePath: await tempQueuePath(),
        runId: "run-b-unnegotiated",
        sourceInstanceId: "src-unnegotiated-terminal-record",
      });
      assert.equal(result.done?.status, "succeeded");
      assert.equal(harness.terminalCommits.length, 1, "every successful run commits one terminal run record");
      const record = harness.terminalCommits[0] as unknown as TerminalRunCommitRequest;
      assert.equal(record.run_id, "run-b-unnegotiated");
      assert.equal(record.version, 2);
      assert.deepEqual(record.terminal_facts, [], "an unnegotiated run carries no coverage evidence");
      assert.deepEqual(record.state_delta, includeState ? { messages: "run-b" } : {});
      assert.deepEqual(
        harness.stateOps.filter((op) => op.method === "PUT"),
        [],
        "STATE travels in the terminal record, not a separate checkpoint"
      );
    } finally {
      await harness.close();
    }
  });
}

// A caller may reuse one run id across passes (for example a fixed
// PDPP_RUN_ID). The server binds one terminal record to one run identity, so a
// second pass of the same run must not send a second, different record.
test("a pass that reuses an acknowledged run id commits no second terminal record", async () => {
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const passScript = (emitState: boolean) => `
      await new Promise((resolve) => {
        let input = "";
        process.stdin.on("data", (chunk) => { input += chunk; if (input.includes("\\n")) resolve(); });
      });
      ${emitState ? 'process.stdout.write(JSON.stringify({ type: "STATE", stream: "messages", cursor: "pass-1" }) + "\\n");' : ""}
      process.stdout.write(JSON.stringify({ type: "DONE", status: "succeeded", records_emitted: 0 }) + "\\n");
    `;
    const withState = await writeFixtureConnector({ script: passScript(true) });
    const withoutState = await writeFixtureConnector({ script: passScript(false) });
    const queuePath = await tempQueuePath();
    const config = (fixture: string) => ({
      baseUrl: harness.url,
      connector: {
        args: [fixture],
        command: "node",
        connector_id: "fixture-reused-run-id",
        protocol_capabilities: [],
        runtime_requirements: { bindings: {} },
        streams: ["messages"],
      },
      deviceId: "device-1",
      deviceToken: "device-token",
      executionRoot: TEST_EXECUTION_ROOT,
      queuePath,
      runId: "run-reused",
      sourceInstanceId: "src-reused-run-id",
    });
    const first = await runCollectorConnector(config(withState));
    assert.equal(first.statePutFailed, false);
    // The second pass of the same run differs from the first, so its record
    // would be a second, conflicting record for one run identity.
    const second = await runCollectorConnector(config(withoutState));
    assert.equal(second.statePutFailed, false);
    assert.equal(harness.terminalCommits.length, 1, "one run identity carries one terminal record");
  } finally {
    await harness.close();
  }
});

for (const effectType of ["DETAIL_GAP", "DETAIL_COVERAGE"] as const) {
  test(`runCollectorConnector records no 0.2.0 positive when it cannot account for ${effectType}`, async () => {
    const harness = await startCollectorHarness({ priorState: {} });
    try {
      const startPath = join(await createTempDir(`pdpp-${effectType.toLowerCase()}-start-`), "start.json");
      const fixture = await writeFixtureConnector({
        script: `
          const fs = await import("node:fs/promises");
          let input = "";
          await new Promise((resolve) => process.stdin.on("data", (chunk) => {
            input += chunk;
            if (input.includes("\\n")) resolve();
          }));
          const start = JSON.parse(input.split("\\n")[0]);
          await fs.writeFile(${JSON.stringify(startPath)}, JSON.stringify(start));
          process.stdout.write(JSON.stringify({ type: ${JSON.stringify(effectType)}, stream: "messages" }) + "\\n");
          process.stdout.write(JSON.stringify({ type: "DONE", status: "succeeded", records_emitted: 0,
            coverage: { version: 1, collection_scope: start.collection_scope, streams: [{ stream: "messages", scoped: true,
              stores: [{ store: "messages", status: "collected" }] }] } }) + "\\n");
        `,
      });
      await assert.rejects(
        runCollectorConnector({
          baseUrl: harness.url,
          connector: {
            args: [fixture],
            artifactDigest: `sha256:${"b".repeat(64)}`,
            command: "node",
            connector_id: "fixture-detail-no-admission",
            manifestFingerprint: "a".repeat(64),
            ...RUN_COVERAGE_DECLARATION,
            runCoverageVersion: 1,
            runtime_requirements: { bindings: {} },
            streams: ["messages"],
          },
          deviceId: "device-1",
          deviceToken: "device-token",
          executionRoot: TEST_EXECUTION_ROOT,
          queuePath: await tempQueuePath(),
          sourceInstanceId: "src-detail-no-admission",
        }),
        new RegExp(`unsupported ${effectType}`)
      );
      const start = JSON.parse(await readFile(startPath, "utf8")) as Record<string, unknown>;
      assert.equal(start.run_coverage_version, 1, "the extension was requested for this 0.2.0 run");
      assert.equal(harness.terminalCommits.length, 0);
    } finally {
      await harness.close();
    }
  });
}

for (const effectType of ["DETAIL_GAP", "DETAIL_COVERAGE"] as const) {
  test(`runCollectorConnector rejects a valid concrete ${effectType} before terminal coverage`, async () => {
    const harness = await startCollectorHarness({ priorState: {} });
    try {
      const detailMessage =
        effectType === "DETAIL_GAP"
          ? {
              detail_locator: { id: "m-1", kind: "message" },
              reason: "rate_limited",
              record_key: "m-1",
              reference_only: true,
              retryable: true,
              status: "pending",
              stream: "messages",
              type: effectType,
            }
          : {
              empty_keys: [],
              gap_keys: ["b"],
              hydrated_keys: ["a"],
              reference_only: true,
              required_keys: ["a", "b"],
              state_stream: "messages",
              stream: "message_details",
              type: effectType,
            };
      const fixture = await writeFixtureConnector({
        script: `
          process.stdout.write(JSON.stringify(${JSON.stringify(detailMessage)}) + "\\n");
          process.stdout.write(JSON.stringify({ type: "DONE", status: "succeeded", records_emitted: 0,
            coverage: { version: 1, collection_scope: "unscoped", streams: [{ stream: "messages", scoped: true,
              stores: [{ store: "messages", status: "collected" }] }] } }) + "\\n");
        `,
      });
      await assert.rejects(
        runCollectorConnector({
          baseUrl: harness.url,
          connector: {
            args: [fixture],
            artifactDigest: `sha256:${"b".repeat(64)}`,
            command: "node",
            connector_id: `fixture-concrete-${effectType.toLowerCase()}`,
            manifestFingerprint: "a".repeat(64),
            ...RUN_COVERAGE_DECLARATION,
            runCoverageVersion: 1,
            runtime_requirements: { bindings: {} },
            streams: ["messages"],
          },
          deviceId: "device-1",
          deviceToken: "device-token",
          executionRoot: TEST_EXECUTION_ROOT,
          queuePath: await tempQueuePath(),
          sourceInstanceId: `src-concrete-${effectType.toLowerCase()}`,
        }),
        new RegExp(`unsupported ${effectType}`)
      );
      assert.equal(harness.terminalCommits.length, 0);
    } finally {
      await harness.close();
    }
  });
}

for (const debtOutcome of ["gapped", "unaccounted"] as const) {
  test(`runCollectorConnector fails closed for STREAM_EVIDENCE ${debtOutcome} counts`, async () => {
    const harness = await startCollectorHarness({ priorState: {} });
    try {
      const markerPath = join(await createTempDir("pdpp-stream-evidence-blocked-"), "spawned");
      const fixture = await writeFixtureConnector({
        script: `
          const fs = await import("node:fs/promises");
          await fs.writeFile(${JSON.stringify(markerPath)}, "spawned");
          await new Promise((resolve) => {
            let input = "";
            process.stdin.on("data", (chunk) => { input += chunk; if (input.includes("\\n")) resolve(); });
          });
          process.stdout.write(JSON.stringify({ type: "STREAM_EVIDENCE", stream: "messages", considered: 1,
            outcomes: { emitted: 0, unchanged: 0, gapped: ${debtOutcome === "gapped" ? 1 : 0},
              unaccounted: ${debtOutcome === "unaccounted" ? 1 : 0} }, reference_only: true }) + "\\n");
          process.stdout.write(JSON.stringify({ type: "DONE", status: "succeeded", records_emitted: 0,
            coverage: { version: 1, collection_scope: "unscoped", streams: [{ stream: "messages", scoped: true,
              stores: [{ store: "messages", status: "collected" }] }] } }) + "\\n");
        `,
      });
      await assert.rejects(
        runCollectorConnector({
          baseUrl: harness.url,
          connector: {
            args: [fixture],
            command: "node",
            connector_id: `fixture-stream-evidence-${debtOutcome}`,
            protocol_capabilities: ["STREAM_EVIDENCE"],
            runtime_requirements: { bindings: {} },
            streams: ["messages"],
          },
          deviceId: "device-1",
          deviceToken: "device-token",
          executionRoot: TEST_EXECUTION_ROOT,
          queuePath: await tempQueuePath(),
          sourceInstanceId: `src-stream-evidence-${debtOutcome}`,
        }),
        (error: unknown) => {
          assert.ok(error instanceof RuntimeCapabilityMismatchError);
          assert.deepEqual((error as RuntimeCapabilityMismatchError).missing, ["STREAM_EVIDENCE"]);
          return true;
        }
      );
      await assert.rejects(() => readFile(markerPath), /ENOENT/);
      assert.equal(harness.terminalCommits.length, 0);
    } finally {
      await harness.close();
    }
  });
}

test("runCollectorConnector refuses a collected assertion with mismatched emitted count", async () => {
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const fixture = await writeFixtureConnector({
      script: `
      process.stdout.write(JSON.stringify({ type: "RECORD", stream: "messages", key: "m1",
        data: { id: "m1" }, emitted_at: new Date().toISOString() }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "DONE", status: "succeeded", records_emitted: 2,
        coverage: { version: 1, collection_scope: "unscoped", streams: [{ stream: "messages", scoped: true,
          stores: [{ store: "messages", status: "collected" }] }] } }) + "\\n");
    `,
    });
    await assert.rejects(
      runCollectorConnector({
        baseUrl: harness.url,
        connector: {
          args: [fixture],
          artifactDigest: `sha256:${"b".repeat(64)}`,
          command: "node",
          connector_id: "fixture-count-mismatch",
          manifestFingerprint: "a".repeat(64),
          ...RUN_COVERAGE_DECLARATION,
          runCoverageVersion: 1,
          runtime_requirements: { bindings: {} },
          streams: ["messages"],
        },
        deviceId: "device-1",
        deviceToken: "device-token",
        executionRoot: TEST_EXECUTION_ROOT,
        queuePath: await tempQueuePath(),
        sourceInstanceId: "src-count-mismatch",
      }),
      /contradicted emitted record count/
    );
    assert.equal(harness.terminalCommits.length, 0);
  } finally {
    await harness.close();
  }
});

test("runCollectorConnector.onMessage observes every protocol message in emission order without altering the result", async () => {
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const fixture = await writeFixtureConnector({
      script: `
        await new Promise((r) => { let b = ""; process.stdin.on("data", (c) => { b += c; if (b.includes("\\n")) r(); }); });
        process.stdout.write(JSON.stringify({ type: "RECORD", stream: "messages", key: "m-1", data: { id: "m-1" }, emitted_at: new Date().toISOString() }) + "\\n");
        process.stdout.write(JSON.stringify({ type: "RECORD", stream: "messages", key: "m-2", data: { id: "m-2" }, emitted_at: new Date().toISOString() }) + "\\n");
        process.stdout.write(JSON.stringify({ type: "STATE", stream: "messages", cursor: { fetched_at: new Date().toISOString() } }) + "\\n");
        process.stdout.write(JSON.stringify({ type: "DONE", status: "succeeded", records_emitted: 2 }) + "\\n");
      `,
    });

    const observed: string[] = [];
    const result = await runCollectorConnector({
      baseUrl: harness.url,
      connector: {
        args: [fixture],
        command: "node",
        connector_id: "fixture-onmessage",
        protocol_capabilities: [],
        runtime_requirements: { bindings: {} },
        streams: ["messages"],
      },
      deviceId: "device-1",
      deviceToken: "device-token",
      executionRoot: TEST_EXECUTION_ROOT,
      onMessage: (message) => observed.push(message.type),
      queuePath: await tempQueuePath(),
      sourceInstanceId: "src-onmessage",
    });

    assert.deepEqual(observed, ["RECORD", "RECORD", "STATE", "DONE"]);
    assert.equal(result.done?.status, "succeeded");
    assert.equal(result.recordsQueued, 2);
  } finally {
    await harness.close();
  }
});

test("runCollectorConnector.onMessage errors are swallowed and never break the run", async () => {
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const fixture = await writeFixtureConnector({
      script: `
        await new Promise((r) => { let b = ""; process.stdin.on("data", (c) => { b += c; if (b.includes("\\n")) r(); }); });
        process.stdout.write(JSON.stringify({ type: "RECORD", stream: "messages", key: "m-1", data: { id: "m-1" }, emitted_at: new Date().toISOString() }) + "\\n");
        process.stdout.write(JSON.stringify({ type: "DONE", status: "succeeded", records_emitted: 1 }) + "\\n");
      `,
    });

    const result = await runCollectorConnector({
      baseUrl: harness.url,
      connector: {
        args: [fixture],
        command: "node",
        connector_id: "fixture-onmessage-throws",
        protocol_capabilities: [],
        runtime_requirements: { bindings: {} },
        streams: ["messages"],
      },
      deviceId: "device-1",
      deviceToken: "device-token",
      executionRoot: TEST_EXECUTION_ROOT,
      onMessage: () => {
        throw new Error("reporter bug");
      },
      queuePath: await tempQueuePath(),
      sourceInstanceId: "src-onmessage-throws",
    });

    assert.equal(result.done?.status, "succeeded");
    assert.equal(result.recordsQueued, 1);
  } finally {
    await harness.close();
  }
});

test("runCollectorConnector rejects failed terminal DONE, preserves records, and leaves a durable recovery gap", async () => {
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const queuePath = await tempQueuePath();
    const fixture = await writeFixtureConnector({
      script: `
        await new Promise((r) => { let b = ""; process.stdin.on("data", (c) => { b += c; if (b.includes("\\n")) r(); }); });
        process.stdout.write(JSON.stringify({ type: "RECORD", stream: "messages", key: "m-1", data: { id: "m-1" }, emitted_at: new Date().toISOString() }) + "\\n");
        process.stdout.write(JSON.stringify({ type: "STATE", stream: "messages", cursor: { fetched_at: new Date().toISOString() } }) + "\\n");
        process.stdout.write(JSON.stringify({ type: "DONE", status: "failed", records_emitted: 1 }) + "\\n");
      `,
    });
    await assert.rejects(
      () =>
        runCollectorConnector({
          baseUrl: harness.url,
          connector: {
            args: [fixture],
            command: "node",
            connector_id: "fixture-failed-done",
            protocol_capabilities: [],
            runtime_requirements: { bindings: {} },
            streams: ["messages"],
          },
          deviceId: "device-1",
          deviceToken: "device-token",
          executionRoot: TEST_EXECUTION_ROOT,
          queuePath,
          sourceInstanceId: "src-failed-done",
        }),
      /terminal DONE reported failed/
    );
    assert.equal(
      harness.stateOps.filter((op) => op.method === "PUT").length,
      0,
      "failed DONE must not checkpoint STATE"
    );
    const outbox = new LocalDeviceOutbox({ path: queuePath });
    try {
      const items = outbox.list({ sourceInstanceId: "src-failed-done" });
      assert.equal(items.filter((item) => item.kind === "record_batch").length, 1);
      assert.equal(items.filter((item) => item.kind === "checkpoint" || item.kind === "terminal_run_commit").length, 0);
      assert.equal(items.filter((item) => item.kind === "gap").length, 1);
    } finally {
      outbox.close();
    }
  } finally {
    await harness.close();
  }
});

test("runCollectorConnector rejects a zero-exit child without DONE and never checkpoints its partial STATE", async () => {
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const queuePath = await tempQueuePath();
    const fixture = await writeFixtureConnector({
      script: `
        let buf = "";
        await new Promise((r) => process.stdin.on("data", (c) => { buf += c; if (buf.includes("\\n")) r(); }));
        process.stdout.write(JSON.stringify({ type: "RECORD", stream: "messages", key: "m-1", data: { id: "m-1" }, emitted_at: new Date().toISOString() }) + "\\n");
        process.stdout.write(JSON.stringify({ type: "STATE", stream: "messages", cursor: "unsafe-without-done" }) + "\\n");
      `,
    });
    await assert.rejects(
      () =>
        runCollectorConnector({
          baseUrl: harness.url,
          connector: {
            args: [fixture],
            command: "node",
            connector_id: "fixture-missing-done",
            protocol_capabilities: [],
            runtime_requirements: { bindings: {} },
            streams: ["messages"],
          },
          deviceId: "device-1",
          deviceToken: "device-token",
          executionRoot: TEST_EXECUTION_ROOT,
          queuePath,
          sourceInstanceId: "src-missing-done",
        }),
      /exited without terminal DONE/
    );
    assert.equal(harness.stateOps.filter((operation) => operation.method === "PUT").length, 0);
    const outbox = new LocalDeviceOutbox({ path: queuePath });
    try {
      assert.equal(
        outbox
          .list({ sourceInstanceId: "src-missing-done" })
          .filter((item) => item.kind === "checkpoint" || item.kind === "terminal_run_commit").length,
        0
      );
      assert.equal(
        outbox.list({ sourceInstanceId: "src-missing-done" }).filter((item) => item.kind === "gap").length,
        1
      );
    } finally {
      outbox.close();
    }
  } finally {
    await harness.close();
  }
});

test("checkpoint PUT failure keeps the committed-run cursor durable and a later clean runner recovers it", async () => {
  const queuePath = await tempQueuePath();
  const fixture = await writeFixtureConnector({
    script: `
      let buf = "";
      await new Promise((r) => process.stdin.on("data", (c) => { buf += c; if (buf.includes("\\n")) r(); }));
      process.stdout.write(JSON.stringify({ type: "STATE", stream: "messages", cursor: "cursor-after-put-failure" }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "DONE", status: "succeeded", records_emitted: 0 }) + "\\n");
    `,
  });
  const failedHarness = await startCollectorHarness({
    priorState: {},
    stateWriteStatus: 503,
  });
  try {
    const failed = await runCollectorConnector({
      baseUrl: failedHarness.url,
      connector: {
        args: [fixture],
        command: "node",
        connector_id: "fixture-checkpoint-put-failure",
        protocol_capabilities: [],
        runtime_requirements: { bindings: {} },
        streams: ["messages"],
      },
      deviceId: "device-1",
      deviceToken: "device-token",
      executionRoot: TEST_EXECUTION_ROOT,
      outboxPolicy: { retryBackoffMs: 0 },
      queuePath,
      sourceInstanceId: "src-checkpoint-put-failure",
    });
    assert.equal(failed.statePutFailed, true);
    assert.equal(failed.flushedState, null);
    assert.equal(failedHarness.terminalCommits.length, 0, "the state write failed, so no terminal record committed");
  } finally {
    await failedHarness.close();
  }

  const recoveredHarness = await startCollectorHarness({ priorState: {} });
  try {
    const recovered = await runCollectorConnector({
      baseUrl: recoveredHarness.url,
      connector: {
        args: [fixture],
        command: "node",
        connector_id: "fixture-checkpoint-put-failure",
        protocol_capabilities: [],
        runtime_requirements: { bindings: {} },
        streams: ["messages"],
      },
      deviceId: "device-1",
      deviceToken: "device-token",
      executionRoot: TEST_EXECUTION_ROOT,
      outboxPolicy: { retryBackoffMs: 0 },
      queuePath,
      sourceInstanceId: "src-checkpoint-put-failure",
    });
    assert.equal(recovered.statePutFailed, false);
    const commits = recoveredHarness.terminalCommits as unknown as TerminalRunCommitRequest[];
    assert.ok(commits.length >= 1, "the later runner must commit the durable predecessor checkpoint");
    assert.deepEqual(commits[0]?.state_delta, { messages: "cursor-after-put-failure" });
  } finally {
    await recoveredHarness.close();
  }
});

const ONE_RECORD_CONNECTOR_SCRIPT = `
  await new Promise((r) => {
    let buf = "";
    process.stdin.on("data", (c) => { buf += c; if (buf.includes("\\n")) r(); });
  });
  process.stdout.write(JSON.stringify({
    type: "RECORD", stream: "messages", key: "m-1",
    data: { id: "m-1" }, emitted_at: new Date().toISOString(),
  }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "DONE", status: "succeeded", records_emitted: 1 }) + "\\n");
`;

test("runCollectorConnector auto-prunes over-retention succeeded rows after a clean drain and reports the count", async () => {
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const queuePath = await tempQueuePath();
    const fixture = await writeFixtureConnector({
      script: ONE_RECORD_CONNECTOR_SCRIPT,
    });
    const baseConfig = {
      // Keep only the two most-recent succeeded rows: one pass's batch and its
      // terminal run record. The bound is count-only — no age floor — so the
      // second pass's freshly-acknowledged rows make pass 1's rows eligible the
      // instant they fall outside the recent set. (v1 needed a
      // `keepWithinDays: 0` age trick here; the corrected count-only bound does
      // not.)
      autoPrune: { keepRecentCount: 2 },
      baseUrl: harness.url,
      connector: {
        args: [fixture],
        command: "node",
        connector_id: "fixture-auto-prune",
        protocol_capabilities: [],
        runtime_requirements: { bindings: {} },
        streams: ["messages"],
      },
      deviceId: "device-1",
      deviceToken: "device-token",
      executionRoot: TEST_EXECUTION_ROOT,
      queuePath,
      sourceInstanceId: "src-auto-prune",
    } as const;

    const pass1 = await runCollectorConnector(baseConfig);
    assert.equal(pass1.done?.status, "succeeded");
    assert.equal(pass1.prunedSent.enabled, true);
    // Pass 1 left one acknowledged batch and its terminal run record, inside keepRecentCount.
    assert.equal(pass1.prunedSent.pruned, 0);
    // The returned summary reflects the post-prune state.
    assert.equal(pass1.outboxSummary.succeeded, 2);

    const pass2 = await runCollectorConnector(baseConfig);
    assert.equal(pass2.done?.status, "succeeded");
    assert.equal(pass2.prunedSent.enabled, true);
    // Pass 2 acknowledges a second batch and record; keepRecentCount=2 keeps them
    // and prunes pass 1's rows — regardless of how recently pass 1 was acknowledged.
    assert.equal(pass2.prunedSent.pruned, 2);
    // The returned summary is post-prune: two rows retained, not four.
    assert.equal(pass2.outboxSummary.succeeded, 2);

    // The final heartbeat the server received must also carry the post-prune
    // succeeded count, not the stale pre-prune tail.
    const lastHeartbeat = harness.heartbeats.at(-1);
    assert.equal((lastHeartbeat?.outbox as { succeeded?: number } | undefined)?.succeeded, 2);

    const outbox = new LocalDeviceOutbox({ path: queuePath });
    try {
      assert.equal(
        outbox.summary({ sourceInstanceId: "src-auto-prune" }).succeeded,
        2,
        "exactly the most-recent pass's succeeded rows are retained"
      );
    } finally {
      outbox.close();
    }
  } finally {
    await harness.close();
  }
});

test("runCollectorConnector reports the build-derived agent version on every heartbeat", async () => {
  // Stale-build drift was invisible because the collector reported an empty
  // `agent_version`. Every heartbeat must now carry the build-derived version so
  // the reference can persist it to `device_exporters.agent_version` and surface
  // which build a host is running. In an unbuilt test run this is `…+source`.
  const harness = await startCollectorHarness({});
  try {
    const queuePath = await tempQueuePath();
    const fixture = await writeFixtureConnector({
      script: ONE_RECORD_CONNECTOR_SCRIPT,
    });
    const result = await runCollectorConnector({
      baseUrl: harness.url,
      connector: {
        args: [fixture],
        command: "node",
        connector_id: "fixture-agent-version",
        protocol_capabilities: [],
        runtime_requirements: { bindings: {} },
        streams: ["messages"],
      },
      deviceId: "device-1",
      deviceToken: "device-token",
      executionRoot: TEST_EXECUTION_ROOT,
      queuePath,
      sourceInstanceId: "src-agent-version",
    });
    assert.equal(result.done?.status, "succeeded");

    const expected = buildAgentVersion();
    assert.match(expected, /^[^+]+\+source$/, "an unbuilt test run reports the source sentinel");
    assert.ok(harness.heartbeats.length >= 2, "expected at least the starting and final heartbeats");
    for (const heartbeat of harness.heartbeats) {
      assert.equal(
        heartbeat.agent_version,
        expected,
        `every heartbeat must carry the build-derived agent version; saw ${String(heartbeat.agent_version)}`
      );
    }
    // Redaction: the reported version carries no path, home dir, or token.
    const starting = harness.heartbeats.find((h) => h.status === "starting");
    const startingVersion = String(starting?.agent_version ?? "");
    assert.ok(!startingVersion.includes("/"), "agent version must not carry a path separator");
    assert.ok(!startingVersion.includes(process.env.HOME ?? " never"), "must not carry a home path");
  } finally {
    await harness.close();
  }
});

test("runCollectorConnector leaves succeeded rows intact when auto-prune is disabled", async () => {
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const queuePath = await tempQueuePath();
    const fixture = await writeFixtureConnector({
      script: ONE_RECORD_CONNECTOR_SCRIPT,
    });
    const baseConfig = {
      // Disabled despite an aggressive count bound that would otherwise prune.
      autoPrune: { enabled: false, keepRecentCount: 0 },
      baseUrl: harness.url,
      connector: {
        args: [fixture],
        command: "node",
        connector_id: "fixture-prune-disabled",
        protocol_capabilities: [],
        runtime_requirements: { bindings: {} },
        streams: ["messages"],
      },
      deviceId: "device-1",
      deviceToken: "device-token",
      executionRoot: TEST_EXECUTION_ROOT,
      queuePath,
      sourceInstanceId: "src-prune-disabled",
    } as const;

    const pass1 = await runCollectorConnector(baseConfig);
    const pass2 = await runCollectorConnector(baseConfig);
    assert.equal(pass1.prunedSent.enabled, false);
    assert.equal(pass2.prunedSent.enabled, false);
    assert.equal(pass2.prunedSent.pruned, 0);

    const outbox = new LocalDeviceOutbox({ path: queuePath });
    try {
      assert.equal(
        outbox.summary({ sourceInstanceId: "src-prune-disabled" }).succeeded,
        4,
        "both passes' acknowledged batches and terminal records are retained when prune is disabled"
      );
    } finally {
      outbox.close();
    }
  } finally {
    await harness.close();
  }
});

test("runCollectorConnector under the default policy retains a clean run's acknowledged rows", async () => {
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const queuePath = await tempQueuePath();
    const fixture = await writeFixtureConnector({
      script: ONE_RECORD_CONNECTOR_SCRIPT,
    });
    // No autoPrune override → default policy (keep the most-recent 10,000).
    // A single clean run's acknowledged batch and terminal record are well inside the cap.
    const result = await runCollectorConnector({
      baseUrl: harness.url,
      connector: {
        args: [fixture],
        command: "node",
        connector_id: "fixture-default-prune",
        protocol_capabilities: [],
        runtime_requirements: { bindings: {} },
        streams: ["messages"],
      },
      deviceId: "device-1",
      deviceToken: "device-token",
      executionRoot: TEST_EXECUTION_ROOT,
      queuePath,
      sourceInstanceId: "src-default-prune",
    });
    assert.equal(result.prunedSent.enabled, true);
    assert.equal(result.prunedSent.pruned, 0, "a clean run within bounds prunes nothing");

    const outbox = new LocalDeviceOutbox({ path: queuePath });
    try {
      assert.equal(outbox.summary({ sourceInstanceId: "src-default-prune" }).succeeded, 2);
    } finally {
      outbox.close();
    }
  } finally {
    await harness.close();
  }
});

test("runCollectorConnector keeps coverage-status record data opaque", async () => {
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const fixture = await writeFixtureConnector({
      script: `
        await new Promise((r) => {
          let buf = "";
          process.stdin.on("data", (c) => { buf += c; if (buf.includes("\\n")) r(); });
        });
        process.stdout.write(JSON.stringify({
          type: "RECORD", stream: "coverage_diagnostics", key: "mystery:weird",
          data: { id: "mystery:weird", store: "mystery", stream: null, status: "weird-new-status" },
          emitted_at: new Date().toISOString(),
        }) + "\\n");
        process.stdout.write(JSON.stringify({ type: "DONE", status: "succeeded", records_emitted: 1 }) + "\\n");
      `,
    });

    const result = await runCollectorConnector({
      baseUrl: harness.url,
      connector: {
        args: [fixture],
        command: "node",
        connector_id: "fixture-unaccounted",
        protocol_capabilities: [],
        runtime_requirements: { bindings: {} },
        streams: ["coverage_diagnostics"],
      },
      deviceId: "device-1",
      deviceToken: "device-token",
      executionRoot: TEST_EXECUTION_ROOT,
      queuePath: await tempQueuePath(),
      sourceInstanceId: "src-unaccounted",
    });

    // Record contents do not define a runtime coverage verdict.
    assert.equal(result.done?.status, "succeeded");
    assert.equal(result.recordsQueued, 1);
    assert.equal("completeness" in result, false);
  } finally {
    await harness.close();
  }
});

test("runCollectorConnector refuses a connector requiring a binding the collector lacks", async () => {
  // Negative: capability gating must fire before any HTTP heartbeat is
  // attempted. We pass a junk baseUrl/queue path; the gate must short
  // circuit before either is touched.
  const queuePath = await tempQueuePath();
  await assert.rejects(
    () =>
      runCollectorConnector({
        baseUrl: "http://127.0.0.1:1",
        connector: {
          args: ["does-not-matter.ts"],
          command: "tsx",
          connector_id: "fictional-quantum-runtime",
          protocol_capabilities: [],
          runtime_requirements: {
            // `quantum` is not in the RuntimeBindingName set, but
            // assertPlacementOrThrow uses Object.entries on declared
            // bindings — so the check works for any string. Use a
            // declared name that is plausibly missing on every default
            // runtime profile.
            bindings: {
              local_device: { required: true },
              // @ts-expect-error — testing a binding the type system does not know
              quantum: { required: true },
            },
          },
          streams: ["events"],
        },
        deviceId: "device-1",
        deviceToken: "token-1",
        executionRoot: TEST_EXECUTION_ROOT,
        queuePath,
        sourceInstanceId: "src-1",
      }),
    (err: unknown) => {
      assert.ok(err instanceof RuntimeCapabilityMismatchError);
      if (err instanceof RuntimeCapabilityMismatchError) {
        assert.equal(err.connectorId, "fictional-quantum-runtime");
        assert.equal(err.runtime, "collector");
        // The unknown binding is what's missing on the default collector
        // profile; verify it appears in the diagnostic.
        assert.ok(err.missing.includes("quantum" as never));
      }
      return true;
    }
  );
});

test("runCollectorConnector refuses a connector that omits protocol_capabilities before any heartbeat or spawn", async () => {
  // Negative: a connector input missing `protocol_capabilities` (required
  // by `ConnectorPlacementInput`) must be refused before ANY heartbeat is
  // sent and before the child process is spawned — silently treating the
  // omission as "requires nothing" is exactly the under-gating bug this
  // repair closes. There is no legacy escape hatch anymore: TypeScript
  // requires this field for well-typed callers, so this fixture casts past
  // the type checker to prove the runtime guard still fires for a
  // malformed value a plain-JS caller could produce. The fixture would
  // create a marker file if it were ever spawned; its absence after the
  // throw proves the child never started.
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const markerDir = await createTempDir("pdpp-undeclared-capabilities-");
    const markerPath = join(markerDir, "spawned.marker");
    const fixture = await writeFixtureConnector({
      script: `
        const fs = await import("node:fs/promises");
        await fs.writeFile(${JSON.stringify(markerPath)}, "spawned");
        process.stdout.write(JSON.stringify({ type: "DONE", status: "succeeded", records_emitted: 0 }) + "\\n");
      `,
    });
    const queuePath = await tempQueuePath();

    await assert.rejects(
      () =>
        runCollectorConnector({
          baseUrl: harness.url,
          // `protocol_capabilities` is intentionally omitted — there is no
          // legacy escape hatch. Cast past the type checker: this is
          // deliberately testing the runtime guard against a malformed
          // value, not a well-typed caller.
          connector: {
            args: [fixture],
            command: process.execPath,
            connector_id: "fixture-undeclared-capabilities",
            runtime_requirements: { bindings: {} },
            streams: ["messages"],
          } as unknown as CollectorConnectorSpec,
          deviceId: "device-1",
          deviceToken: "device-token",
          executionRoot: TEST_EXECUTION_ROOT,
          queuePath,
          sourceInstanceId: "src-1",
        }),
      (err: unknown) => {
        assert.ok(err instanceof RuntimeCapabilityUndeclaredError);
        if (err instanceof RuntimeCapabilityUndeclaredError) {
          assert.equal(err.code, RUNTIME_CAPABILITY_UNDECLARED_CODE);
          assert.equal(err.connectorId, "fixture-undeclared-capabilities");
          assert.equal(err.runtime, "collector");
        }
        return true;
      }
    );

    assert.equal(harness.heartbeats.length, 0, "the pre-spawn gate must fire before any heartbeat is sent");
    await assert.rejects(() => readFile(markerPath), "the connector child process must never be spawned");
  } finally {
    await harness.close();
  }
});

test("runCollectorConnector fails closed when a connector emits STREAM_EVIDENCE without declaring the capability", async () => {
  // Wire-level fail-closed: `handleMessage` previously had no branch for
  // `"STREAM_EVIDENCE"` at all, so it fell through every `if` and was
  // silently accepted regardless of whether the connector declared the
  // capability. A connector declaring `protocol_capabilities: []` (i.e. NOT
  // declaring STREAM_EVIDENCE) whose child process emits a STREAM_EVIDENCE
  // message must cause the run to reject, not silently succeed.
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const fixture = await writeFixtureConnector({
      script: `
        await new Promise((r) => { let b = ""; process.stdin.on("data", (c) => { b += c; if (b.includes("\\n")) r(); }); });
        process.stdout.write(JSON.stringify({ type: "STREAM_EVIDENCE", stream: "messages", considered: 1, outcomes: { emitted: 1, unchanged: 0, gapped: 0, unaccounted: 0 }, reference_only: true }) + "\\n");
        process.stdout.write(JSON.stringify({ type: "DONE", status: "succeeded", records_emitted: 0 }) + "\\n");
      `,
    });
    const queuePath = await tempQueuePath();

    await assert.rejects(
      () =>
        runCollectorConnector({
          baseUrl: harness.url,
          connector: {
            args: [fixture],
            command: "node",
            connector_id: "fixture-undeclared-stream-evidence",
            protocol_capabilities: [],
            runtime_requirements: { bindings: {} },
            streams: ["messages"],
          },
          deviceId: "device-1",
          deviceToken: "device-token",
          executionRoot: TEST_EXECUTION_ROOT,
          queuePath,
          sourceInstanceId: "src-undeclared-stream-evidence",
        }),
      /emitted STREAM_EVIDENCE without declaring the STREAM_EVIDENCE protocol capability/
    );
  } finally {
    await harness.close();
  }
});

test("runCollectorConnector rejects an undeclared BLOB before accepting its RECORD", async () => {
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const fixture = await writeFixtureConnector({
      script: `
        await new Promise((r) => { let b = ""; process.stdin.on("data", (c) => { b += c; if (b.includes("\\n")) r(); }); });
        process.stdout.write(JSON.stringify({ type: "BLOB", stream: "messages", key: ["account", "m1"], file: "blob.json", mime_type: "application/json", size_bytes: 2, sha256: "a".repeat(64) }) + "\\n");
        process.stdout.write(JSON.stringify({ type: "RECORD", stream: "messages", key: ["account", "m1"], data: { id: "m1" }, emitted_at: new Date().toISOString() }) + "\\n");
        process.stdout.write(JSON.stringify({ type: "DONE", status: "succeeded", records_emitted: 1 }) + "\\n");
      `,
    });
    const queuePath = await tempQueuePath();
    await assert.rejects(
      () =>
        runCollectorConnector({
          baseUrl: harness.url,
          connector: {
            args: [fixture],
            command: "node",
            connector_id: "fixture-undeclared-blob",
            protocol_capabilities: [],
            runtime_requirements: { bindings: {} },
            streams: ["messages"],
          },
          deviceId: "device-1",
          deviceToken: "device-token",
          executionRoot: TEST_EXECUTION_ROOT,
          queuePath,
          sourceInstanceId: "src-undeclared-blob",
        }),
      /emitted BLOB without declaring the BLOB protocol capability/
    );
  } finally {
    await harness.close();
  }
});

test("runCollectorConnector rejects a declared BLOB before spawning because this runtime has no blob transport", async () => {
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const markerDir = await createTempDir("pdpp-withdrawn-blob-");
    const markerPath = join(markerDir, "spawned.marker");
    const fixture = await writeFixtureConnector({
      script: `await (await import("node:fs/promises")).writeFile(${JSON.stringify(markerPath)}, "spawned");`,
    });
    const queuePath = await tempQueuePath();
    await assert.rejects(
      () =>
        runCollectorConnector({
          baseUrl: harness.url,
          connector: {
            args: [fixture],
            command: "node",
            connector_id: "fixture-declared-blob",
            protocol_capabilities: ["BLOB"],
            runtime_requirements: { bindings: {} },
            streams: ["messages"],
          },
          deviceId: "device-1",
          deviceToken: "device-token",
          executionRoot: TEST_EXECUTION_ROOT,
          queuePath,
          sourceInstanceId: "src-declared-blob",
        }),
      (error: unknown) => {
        assert.ok(error instanceof RuntimeCapabilityMismatchError);
        if (error instanceof RuntimeCapabilityMismatchError) {
          assert.deepEqual(error.missing, ["BLOB"]);
        }
        return true;
      }
    );
    assert.equal(harness.heartbeats.length, 0);
    await assert.rejects(() => readFile(markerPath));
  } finally {
    await harness.close();
  }
});

test("runCollectorConnector rejects a connector declaring STREAM_EVIDENCE at placement: the collector runtime does not advertise it", async () => {
  // The protocol package still parses this message, but the current device
  // runtime deliberately withdraws the capability until durable terminal
  // propagation exists. The pre-spawn rejection must happen before a
  // heartbeat or child process, so this test cannot imply current support.
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const markerDir = await createTempDir("pdpp-withdrawn-stream-evidence-");
    const markerPath = join(markerDir, "spawned.marker");
    const fixture = await writeFixtureConnector({
      script: `
        const fs = await import("node:fs/promises");
        await fs.writeFile(${JSON.stringify(markerPath)}, "spawned");
      `,
    });

    const queuePath = await tempQueuePath();

    await assert.rejects(
      () =>
        runCollectorConnector({
          baseUrl: harness.url,
          connector: {
            args: [fixture],
            command: "node",
            connector_id: "fixture-declared-stream-evidence",
            protocol_capabilities: ["STREAM_EVIDENCE"],
            runtime_requirements: { bindings: {} },
            streams: ["messages"],
          },
          deviceId: "device-1",
          deviceToken: "device-token",
          executionRoot: TEST_EXECUTION_ROOT,
          queuePath,
          sourceInstanceId: "src-declared-stream-evidence",
        }),
      (error: unknown) => {
        assert.ok(error instanceof RuntimeCapabilityMismatchError);
        if (error instanceof RuntimeCapabilityMismatchError) {
          assert.equal(error.runtime, "collector");
          assert.deepEqual(error.missing, ["STREAM_EVIDENCE"]);
        }
        return true;
      }
    );
    assert.equal(harness.heartbeats.length, 0, "withdrawn capability must reject before any heartbeat");
    await assert.rejects(() => readFile(markerPath), "withdrawn capability must prevent child spawn");
  } finally {
    await harness.close();
  }
});

test("buildCollectorStartMessage produces no owner-token surface", () => {
  const message = buildCollectorStartMessage(["events"]);
  assert.equal(message.type, "START");
  assert.equal("owner_token" in message, false);
  assert.equal("authorization" in message, false);
});

test("runCollectorConnector spawns connectors from the configured executionRoot with workspace tools on PATH", async () => {
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const packageRoot = join(import.meta.dirname, "..");
    const packageBin = join(packageRoot, "node_modules", ".bin");
    const repoBin = join(packageRoot, "..", "..", "node_modules", ".bin");
    const queuePath = await tempQueuePath();
    const fixture = await writeFixtureConnector({
      script: `
        let buf = "";
        await new Promise((r) => process.stdin.on("data", (c) => {
          buf += c;
          if (buf.includes("\\n")) r();
        }));
        process.stdout.write(JSON.stringify({
          type: "RECORD",
          stream: "messages",
          key: "spawn-context",
          data: { cwd: process.cwd(), path: process.env.PATH ?? "" },
          emitted_at: new Date().toISOString(),
        }) + "\\n");
        process.stdout.write(JSON.stringify({
          type: "DONE",
          status: "succeeded",
          records_emitted: 1,
        }) + "\\n");
      `,
    });

    await runCollectorConnector({
      baseUrl: harness.url,
      connector: {
        args: [fixture],
        command: process.execPath,
        connector_id: "fixture-spawn-context",
        env: { PATH: "operator-bin" },
        protocol_capabilities: [],
        runtime_requirements: { bindings: {} },
        streams: ["messages"],
      },
      deviceId: "device-1",
      deviceToken: "device-token",
      executionRoot: packageRoot,
      queuePath,
      sourceInstanceId: "src-1",
    });

    const data = harness.ingestedBatches[0]?.records?.[0]?.data;
    assert.equal(data?.cwd, packageRoot);
    const pathParts = String(data?.path).split(delimiter);
    assert.equal(pathParts[0], packageBin);
    assert.equal(pathParts[1], repoBin);
    assert.ok(pathParts.includes("operator-bin"));
  } finally {
    await harness.close();
  }
});

test("runCollectorConnector rejects promptly when the connector command is missing", async () => {
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const queuePath = await tempQueuePath();
    await assert.rejects(
      () =>
        runCollectorConnector({
          baseUrl: harness.url,
          connector: {
            args: ["connectors/fixture/index.ts"],
            command: "__pdpp_missing_connector_command__",
            connector_id: "fixture-missing-command",
            env: { PATH: "operator-bin" },
            protocol_capabilities: [],
            runtime_requirements: { bindings: {} },
            streams: ["messages"],
          },
          deviceId: "device-1",
          deviceToken: "device-token",
          executionRoot: TEST_EXECUTION_ROOT,
          queuePath,
          sourceInstanceId: "src-1",
        }),
      /fixture-missing-command connector failed to start or stream output:.*ENOENT/
    );
  } finally {
    await harness.close();
  }
});

const tempDirs = new Set<string>();

afterTest(async () => {
  await Promise.all([...tempDirs].map((dir) => rm(dir, { force: true, recursive: true })));
});

async function createTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.add(dir);
  return dir;
}

async function tempQueuePath(): Promise<string> {
  return join(await createTempDir("pdpp-collector-runner-"), "queue.json");
}

/** A record batch exactly as a collector that spelled the connector with underscores queued it. */
function seedQueuedRecordBatch(input: {
  connectorId: string;
  queuePath: string;
  sourceInstanceId: string;
  suffix: string;
}): string {
  const batchId = `${input.sourceInstanceId}:${input.suffix}-batch`;
  const records = transformRecordsToCollectorEnvelopes({
    batchId,
    batchSeq: 2,
    connectorId: input.connectorId,
    deviceId: "device-1",
    messages: [
      {
        data: { id: `${input.suffix}:m-1` },
        emitted_at: "2026-05-19T12:00:00.000Z",
        key: `${input.suffix}:m-1`,
        stream: "messages",
        type: "RECORD",
      },
    ],
    sourceInstanceId: input.sourceInstanceId,
  });
  const id = buildLocalDeviceOutboxId({
    kind: "record_batch",
    parts: [batchId],
    sourceInstanceId: input.sourceInstanceId,
  });
  const outbox = new LocalDeviceOutbox({ path: input.queuePath });
  try {
    outbox.enqueue({
      id,
      kind: "record_batch",
      payload: {
        batchId,
        batchSeq: 2,
        connectorId: input.connectorId,
        deviceId: "device-1",
        records,
        sourceInstanceId: input.sourceInstanceId,
      },
      sourceInstanceId: input.sourceInstanceId,
    });
  } finally {
    outbox.close();
  }
  return id;
}

function seedDeadLetteredRecordBatch(input: {
  connectorId: string;
  deviceId?: string;
  error: string;
  queuePath: string;
  sourceInstanceId: string;
}): string {
  const batchId = `${input.sourceInstanceId}:seeded-batch`;
  const records = transformRecordsToCollectorEnvelopes({
    batchId,
    batchSeq: 1,
    connectorId: input.connectorId,
    deviceId: input.deviceId ?? "device-1",
    messages: [
      {
        data: { id: `${input.sourceInstanceId}:m-1` },
        emitted_at: "2026-05-19T12:00:00.000Z",
        key: `${input.sourceInstanceId}:m-1`,
        stream: "messages",
        type: "RECORD",
      },
    ],
    sourceInstanceId: input.sourceInstanceId,
  });
  const rowId = buildLocalDeviceOutboxId({
    kind: "record_batch",
    parts: [batchId],
    sourceInstanceId: input.sourceInstanceId,
  });
  const outbox = new LocalDeviceOutbox({ path: input.queuePath });
  try {
    outbox.enqueue({
      id: rowId,
      kind: "record_batch",
      payload: {
        batchId,
        batchSeq: 1,
        connectorId: input.connectorId,
        deviceId: input.deviceId ?? "device-1",
        records,
        sourceInstanceId: input.sourceInstanceId,
      },
      sourceInstanceId: input.sourceInstanceId,
    });
    const [claim] = outbox.claimReady({
      holder: "seed",
      leaseMs: 60_000,
      sourceInstanceId: input.sourceInstanceId,
    });
    assert.ok(claim, "seeded batch must be claimable");
    outbox.deadLetter({
      error: input.error,
      holder: "seed",
      id: claim.id,
      leaseEpoch: claim.lease_epoch,
    });
  } finally {
    outbox.close();
  }
  return rowId;
}

test("runCollectorConnector replays prior STATE into the connector's START.state and flushes emitted STATE after records drain", async () => {
  const harness = await startCollectorHarness({
    priorState: { messages: { cursor: "m-prior" } },
  });
  try {
    const queuePath = await tempQueuePath();
    const fixture = await writeFixtureConnector({
      // The connector should see prior state via STATE_IN_PRIOR env, echo
      // one record, advance the cursor, and exit.
      script: `
        const line = await new Promise((r) => {
          let buf = "";
          process.stdin.on("data", (c) => {
            buf += c;
            if (buf.includes("\\n")) r(buf.split("\\n")[0]);
          });
        });
        const start = JSON.parse(line);
        process.stdout.write(JSON.stringify({
          type: "RECORD",
          stream: "messages",
          key: "m-1",
          data: { id: "m-1", prior_cursor: start.state?.messages?.cursor ?? null },
          emitted_at: new Date().toISOString(),
        }) + "\\n");
        process.stdout.write(JSON.stringify({
          type: "STATE",
          stream: "messages",
          cursor: "m-next",
        }) + "\\n");
        process.stdout.write(JSON.stringify({
          type: "DONE",
          status: "succeeded",
          records_emitted: 1,
        }) + "\\n");
      `,
    });
    const result = await runCollectorConnector({
      baseUrl: harness.url,
      connector: {
        args: [fixture],
        command: "node",
        connector_id: "fixture-replay",
        protocol_capabilities: [],
        runtime_requirements: { bindings: {} },
        streams: ["messages"],
      },
      deviceId: "device-1",
      deviceToken: "device-token",
      executionRoot: TEST_EXECUTION_ROOT,
      queuePath,
      sourceInstanceId: "src-1",
    });

    // priorState is whatever the server returns under `state` — the test
    // server stored it as { messages: { cursor: "m-prior" } } so that the
    // connector's `START.state.messages.cursor` round-trips with a nested
    // cursor field. The STATE the fixture emits, however, is a flat string
    // ("m-next") because the STATE message's `cursor` field IS the value
    // for that stream (see EmittedMessage). The runner projects per stream:
    // `state[stream] = msg.cursor`.
    assert.deepEqual(result.priorState, { messages: { cursor: "m-prior" } });
    assert.deepEqual(result.flushedState, { messages: "m-next" });
    assert.equal(result.statePutFailed, false);
    assert.equal(result.recordsQueued, 1);
    assert.equal(result.sentBatches, 1);

    // Connector saw the replayed cursor.
    const [ingest] = harness.ingestedBatches;
    assert.equal(ingest?.records?.[0]?.data?.prior_cursor, "m-prior");

    // State was read before ingest and committed after, inside the run's terminal record.
    const { stateOps } = harness;
    assert.equal(stateOps[0]?.method, "GET");
    assert.deepEqual(
      stateOps.filter((op) => op.method === "PUT"),
      [],
      "no separate checkpoint PUT"
    );
    const [commit] = harness.terminalCommits as unknown as TerminalRunCommitRequest[];
    assert.deepEqual(commit?.state_delta, { messages: "m-next" });
  } finally {
    await harness.close();
  }
});

test("runCollectorConnector skips state PUT when the queue still has retrying items, preserving prior state", async () => {
  const harness = await startCollectorHarness({
    ingestFailureMode: "always-503",
    priorState: {},
  });
  try {
    const queuePath = await tempQueuePath();
    const fixture = await writeFixtureConnector({
      script: `
        let buf = "";
        await new Promise((r) => process.stdin.on("data", (c) => {
          buf += c;
          if (buf.includes("\\n")) r();
        }));
        process.stdout.write(JSON.stringify({
          type: "RECORD",
          stream: "messages",
          key: "m-1",
          data: { id: "m-1" },
          emitted_at: new Date().toISOString(),
        }) + "\\n");
        process.stdout.write(JSON.stringify({
          type: "STATE",
          stream: "messages",
          cursor: "m-next",
        }) + "\\n");
        process.stdout.write(JSON.stringify({
          type: "DONE",
          status: "succeeded",
          records_emitted: 1,
        }) + "\\n");
      `,
    });

    const result = await runCollectorConnector({
      baseUrl: harness.url,
      connector: {
        args: [fixture],
        command: "node",
        connector_id: "fixture-retrying",
        protocol_capabilities: [],
        runtime_requirements: { bindings: {} },
        streams: ["messages"],
      },
      deviceId: "device-1",
      deviceToken: "device-token",
      executionRoot: TEST_EXECUTION_ROOT,
      outboxPolicy: {
        maxDrainDurationMs: 2000,
        retryBackoffMs: 100,
      },
      queuePath,
      sourceInstanceId: "src-1",
    });

    // Ingest never succeeded → state must NOT have been advanced.
    assert.equal(result.flushedState, null);
    assert.equal(result.statePutFailed, false);
    const putOps = harness.stateOps.filter((op) => op.method === "PUT");
    assert.equal(putOps.length, 0);
  } finally {
    await harness.close();
  }
});

test("runCollectorConnector does not checkpoint when record work dead-letters", async () => {
  // Uses a non-transient 400 (not 503) so the row genuinely exhausts
  // maxAttempts and dead-letters — a 503/device_ingest_retryable no longer
  // dead-letters purely on attempt-count exhaustion (local-ingest-backpressure-0810).
  const harness = await startCollectorHarness({
    ingestFailureMode: "always-400",
    priorState: {},
  });
  try {
    const queuePath = await tempQueuePath();
    const fixture = await writeFixtureConnector({
      script: `
        let buf = "";
        await new Promise((r) => process.stdin.on("data", (c) => {
          buf += c;
          if (buf.includes("\\n")) r();
        }));
        process.stdout.write(JSON.stringify({
          type: "RECORD",
          stream: "messages",
          key: "m-dead",
          data: { id: "m-dead" },
          emitted_at: new Date().toISOString(),
        }) + "\\n");
        process.stdout.write(JSON.stringify({
          type: "STATE",
          stream: "messages",
          cursor: "m-dead-cursor",
        }) + "\\n");
        process.stdout.write(JSON.stringify({
          type: "DONE",
          status: "succeeded",
          records_emitted: 1,
        }) + "\\n");
      `,
    });

    const result = await runCollectorConnector({
      baseUrl: harness.url,
      connector: {
        args: [fixture],
        command: "node",
        connector_id: "fixture-dead-letter-no-checkpoint",
        protocol_capabilities: [],
        runtime_requirements: { bindings: {} },
        streams: ["messages"],
      },
      deviceId: "device-1",
      deviceToken: "device-token",
      executionRoot: TEST_EXECUTION_ROOT,
      outboxPolicy: { maxAttempts: 1 },
      queuePath,
      sourceInstanceId: "src-1",
    });

    assert.equal(result.flushedState, null);
    assert.equal(result.outboxSummary.deadLetter, 1);
    assert.equal(harness.stateOps.filter((op) => op.method === "PUT").length, 0);
    assert.equal(harness.terminalCommits.length, 0);
    const blockedHeartbeat = harness.heartbeats.at(-1);
    assert.equal(blockedHeartbeat?.status, "blocked");
    const lastError = heartbeatLastError(blockedHeartbeat?.last_error);
    assert.equal(lastError?.kind, "dead_letter_backlog");
    assert.ok((lastError?.top_dead_letter_classes?.length ?? 0) >= 1, "expected at least one error class");
    assert.equal(lastError?.top_dead_letter_classes?.[0]?.count, 1);
  } finally {
    await harness.close();
  }
});

test("runCollectorConnector drops out-of-scope STATE messages with a warning and does not persist them", async () => {
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const queuePath = await tempQueuePath();
    const fixture = await writeFixtureConnector({
      script: `
        let buf = "";
        await new Promise((r) => process.stdin.on("data", (c) => {
          buf += c;
          if (buf.includes("\\n")) r();
        }));
        process.stdout.write(JSON.stringify({
          type: "STATE",
          stream: "messages",
          cursor: "m-1",
        }) + "\\n");
        process.stdout.write(JSON.stringify({
          type: "STATE",
          stream: "not_in_scope",
          cursor: "rogue",
        }) + "\\n");
        process.stdout.write(JSON.stringify({
          type: "DONE",
          status: "succeeded",
          records_emitted: 0,
        }) + "\\n");
      `,
    });

    const result = await runCollectorConnector({
      baseUrl: harness.url,
      connector: {
        args: [fixture],
        command: "node",
        connector_id: "fixture-scope",
        protocol_capabilities: [],
        runtime_requirements: { bindings: {} },
        streams: ["messages"],
      },
      deviceId: "device-1",
      deviceToken: "device-token",
      executionRoot: TEST_EXECUTION_ROOT,
      queuePath,
      sourceInstanceId: "src-1",
    });

    assert.deepEqual(result.flushedState, { messages: "m-1" });
    const commits = harness.terminalCommits as unknown as TerminalRunCommitRequest[];
    assert.equal(commits.length, 1);
    // The persisted state must not include the rogue stream.
    assert.deepEqual(commits[0]?.state_delta, { messages: "m-1" });
  } finally {
    await harness.close();
  }
});

test("two-pass replay regression: a second runCollectorConnector call receives the cursor persisted by the first pass", async () => {
  // Models the Gmail-style "resume after restart" invariant without
  // requiring live IMAP creds: pass 1 emits a cursor; pass 2 should
  // see that cursor as priorState. The runner is the only state
  // authority — the fixture child just echoes whatever cursor it sees
  // in START.state.attachments and bumps it on the way out.
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const queuePath = await tempQueuePath();
    const fixture = await writeFixtureConnector({
      script: `
        let buf = "";
        await new Promise((r) => process.stdin.on("data", (c) => {
          buf += c;
          if (buf.includes("\\n")) r();
        }));
        const start = JSON.parse(buf.split("\\n")[0]);
        const priorCursor = start.state?.attachments ?? "uid:0";
        const nextCursor = "uid:" + (parseInt(priorCursor.split(":")[1], 10) + 1);
        process.stdout.write(JSON.stringify({
          type: "RECORD",
          stream: "attachments",
          key: nextCursor,
          data: { id: nextCursor, observed_prior: priorCursor },
          emitted_at: new Date().toISOString(),
        }) + "\\n");
        process.stdout.write(JSON.stringify({
          type: "STATE",
          stream: "attachments",
          cursor: nextCursor,
        }) + "\\n");
        process.stdout.write(JSON.stringify({
          type: "DONE",
          status: "succeeded",
          records_emitted: 1,
        }) + "\\n");
      `,
    });

    const baseConfig = {
      baseUrl: harness.url,
      connector: {
        args: [fixture],
        command: "node",
        connector_id: "gmail-fixture-resume",
        protocol_capabilities: [],
        runtime_requirements: { bindings: {} },
        streams: ["attachments"],
      } as const,
      deviceId: "device-1",
      deviceToken: "device-token",
      executionRoot: TEST_EXECUTION_ROOT,
      queuePath,
      sourceInstanceId: "src-1",
    };

    const pass1 = await runCollectorConnector(baseConfig);
    assert.deepEqual(pass1.priorState, {});
    assert.deepEqual(pass1.flushedState, { attachments: "uid:1" });
    assert.equal(pass1 && harness.ingestedBatches[0]?.records?.[0]?.data?.observed_prior, "uid:0");

    const pass2 = await runCollectorConnector(baseConfig);
    // Pass 2 must see the cursor persisted by pass 1 — proving the runner
    // is replaying state across invocations rather than starting fresh.
    assert.deepEqual(pass2.priorState, { attachments: "uid:1" });
    assert.deepEqual(pass2.flushedState, { attachments: "uid:2" });
    assert.equal(harness.ingestedBatches[1]?.records?.[0]?.data?.observed_prior, "uid:1");
  } finally {
    await harness.close();
  }
});

test("Gmail attachment backfill cursor replays from durable STATE after restart", async () => {
  // Models the historical Gmail attachment backfill cursor specifically:
  // the connector stores attachments.all_mail.backfilled_through_uid after
  // a bounded UID window drains. On restart, the next START.state must carry
  // that nested cursor so Gmail resumes at the next window instead of
  // rescanning from zero or skipping unpersisted UIDs.
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const queuePath = await tempQueuePath();
    const fixture = await writeFixtureConnector({
      script: `
        let buf = "";
        await new Promise((r) => process.stdin.on("data", (c) => {
          buf += c;
          if (buf.includes("\\n")) r();
        }));
        const start = JSON.parse(buf.split("\\n")[0]);
        const prior = start.state?.attachments?.all_mail?.backfilled_through_uid ?? 0;
        const next = prior + 50;
        process.stdout.write(JSON.stringify({
          type: "RECORD",
          stream: "attachments",
          key: "uid-window-" + next,
          data: { id: "uid-window-" + next, observed_prior_uid: prior },
          emitted_at: new Date().toISOString(),
        }) + "\\n");
        process.stdout.write(JSON.stringify({
          type: "STATE",
          stream: "attachments",
          cursor: {
            all_mail: {
              uidvalidity: 123,
              backfilled_through_uid: next,
              completed_at: null,
            },
          },
        }) + "\\n");
        process.stdout.write(JSON.stringify({
          type: "DONE",
          status: "succeeded",
          records_emitted: 1,
        }) + "\\n");
      `,
    });

    const baseConfig = {
      baseUrl: harness.url,
      connector: {
        args: [fixture],
        command: "node",
        connector_id: "gmail-fixture-attachment-backfill",
        protocol_capabilities: [],
        runtime_requirements: { bindings: {} },
        streams: ["attachments"],
      } as const,
      deviceId: "device-1",
      deviceToken: "device-token",
      executionRoot: TEST_EXECUTION_ROOT,
      queuePath,
      sourceInstanceId: "src-1",
    };

    const pass1 = await runCollectorConnector(baseConfig);
    assert.deepEqual(pass1.priorState, {});
    assert.deepEqual(pass1.flushedState, {
      attachments: {
        all_mail: {
          backfilled_through_uid: 50,
          completed_at: null,
          uidvalidity: 123,
        },
      },
    });
    assert.equal(harness.ingestedBatches[0]?.records?.[0]?.data?.observed_prior_uid, 0);

    const pass2 = await runCollectorConnector(baseConfig);
    assert.deepEqual(pass2.priorState, {
      attachments: {
        all_mail: {
          backfilled_through_uid: 50,
          completed_at: null,
          uidvalidity: 123,
        },
      },
    });
    assert.deepEqual(pass2.flushedState, {
      attachments: {
        all_mail: {
          backfilled_through_uid: 100,
          completed_at: null,
          uidvalidity: 123,
        },
      },
    });
    assert.equal(harness.ingestedBatches[1]?.records?.[0]?.data?.observed_prior_uid, 50);
  } finally {
    await harness.close();
  }
});

test("runCollectorConnector delivers a backlog queued under the underscore connector spelling once the server only accepts the manifest key", async () => {
  const harness = await startCollectorHarness({ priorState: {}, requiredConnectorId: "claude-code" });
  try {
    const queuePath = await tempQueuePath();
    // A collector from before the rename queued these. One is still waiting;
    // one was dead-lettered by a server that had already stopped accepting the
    // underscore spelling, and is then requeued the way `recover --apply` does.
    seedQueuedRecordBatch({ connectorId: "claude_code", queuePath, sourceInstanceId: "src-1", suffix: "pending" });
    const deadLetterId = seedDeadLetteredRecordBatch({
      connectorId: "claude_code",
      error: "local device request failed: 400 invalid_request connector_id does not match source_instance_id",
      queuePath,
      sourceInstanceId: "src-1",
    });
    const requeueOutbox = new LocalDeviceOutbox({ path: queuePath });
    try {
      assert.equal(requeueOutbox.requeueDeadLetters({ sourceInstanceId: "src-1" }).requeued, 1);
    } finally {
      requeueOutbox.close();
    }

    const fixture = await writeFixtureConnector({
      script: `
        let buf = "";
        await new Promise((r) => process.stdin.on("data", (c) => {
          buf += c;
          if (buf.includes("\\n")) r();
        }));
        process.stdout.write(JSON.stringify({ type: "DONE", status: "succeeded", records_emitted: 0 }) + "\\n");
      `,
    });

    const result = await runCollectorConnector({
      baseUrl: harness.url,
      connector: {
        args: [fixture],
        command: "node",
        connector_id: "claude-code",
        protocol_capabilities: [],
        runtime_requirements: { bindings: {} },
        streams: ["messages"],
      },
      deviceId: "device-1",
      deviceToken: "device-token",
      executionRoot: TEST_EXECUTION_ROOT,
      queuePath,
      sourceInstanceId: "src-1",
    });

    assert.equal(harness.ingestedBatches.length, 2, "both queued batches reached the server");
    assert.deepEqual(
      harness.ingestedBatches.map((batch) => batch.connector_id),
      ["claude-code", "claude-code"]
    );
    assert.equal(result.outboxSummary.ready, 0);
    assert.equal(result.outboxSummary.deadLetter, 0);
    const outbox = new LocalDeviceOutbox({ path: queuePath });
    try {
      assert.equal(outbox.get(deadLetterId)?.status, "succeeded");
    } finally {
      outbox.close();
    }
  } finally {
    await harness.close();
  }
});

test("runCollectorConnector drains durable checkpoint work before reading prior state", async () => {
  const harness = await startCollectorHarness({
    priorState: { messages: { cursor: "m-prior" } },
  });
  try {
    const queuePath = await tempQueuePath();
    const outbox = new LocalDeviceOutbox({ path: queuePath });
    try {
      outbox.enqueue({
        id: buildLocalDeviceOutboxId({
          kind: "checkpoint",
          parts: ["fixture-checkpoint-before-state", { messages: { cursor: "m-checkpoint" } }],
          sourceInstanceId: "src-1",
        }),
        kind: "checkpoint",
        payload: {
          connectorId: "fixture-checkpoint-before-state",
          sourceInstanceId: "src-1",
          state: { messages: { cursor: "m-checkpoint" } },
        },
        sourceInstanceId: "src-1",
      });
    } finally {
      outbox.close();
    }

    const fixture = await writeFixtureConnector({
      script: `
        let buf = "";
        await new Promise((r) => process.stdin.on("data", (c) => {
          buf += c;
          if (buf.includes("\\n")) r();
        }));
        const start = JSON.parse(buf.split("\\n")[0]);
        process.stdout.write(JSON.stringify({
          type: "RECORD",
          stream: "messages",
          key: "m-after-checkpoint",
          data: { prior_cursor: start.state?.messages?.cursor ?? null },
          emitted_at: new Date().toISOString(),
        }) + "\\n");
        process.stdout.write(JSON.stringify({
          type: "DONE",
          status: "succeeded",
          records_emitted: 1,
        }) + "\\n");
      `,
    });

    const result = await runCollectorConnector({
      baseUrl: harness.url,
      connector: {
        args: [fixture],
        command: "node",
        connector_id: "fixture-checkpoint-before-state",
        protocol_capabilities: [],
        runtime_requirements: { bindings: {} },
        streams: ["messages"],
      },
      deviceId: "device-1",
      deviceToken: "device-token",
      executionRoot: TEST_EXECUTION_ROOT,
      queuePath,
      sourceInstanceId: "src-1",
    });

    assert.equal(result.sentBatches, 1);
    assert.equal(result.outboxSummary.ready, 0);
    assert.equal(result.outboxSummary.leased, 0);
    assert.equal(harness.stateOps[0]?.method, "PUT");
    assert.equal(harness.stateOps[1]?.method, "GET");
    assert.equal(harness.ingestedBatches[0]?.records?.[0]?.data?.prior_cursor, "m-checkpoint");
  } finally {
    await harness.close();
  }
});

test("runCollectorConnector: restored server cursor is not advanced by an older pending checkpoint", async (t) => {
  const harness = await startCollectorHarness({ priorState: { messages: { cursor: "cursor-S" } } });
  try {
    const queuePath = await tempQueuePath();
    const outbox = new LocalDeviceOutbox({ path: queuePath });
    try {
      const lostRecords = transformRecordsToCollectorEnvelopes({
        batchId: "accepted-before-restore",
        batchSeq: 1,
        connectorId: "fixture-restore-gap",
        deviceId: "device-1",
        messages: [
          {
            data: { id: "record-after-S" },
            emitted_at: "2026-10-15T12:00:00.000Z",
            key: "record-after-S",
            stream: "messages",
            type: "RECORD",
          },
        ],
        sourceInstanceId: "src-1",
      });
      const acceptedBatchId = buildLocalDeviceOutboxId({
        kind: "record_batch",
        parts: ["accepted-before-restore"],
        sourceInstanceId: "src-1",
      });
      outbox.enqueue({
        id: acceptedBatchId,
        kind: "record_batch",
        payload: {
          batchId: "accepted-before-restore",
          batchSeq: 1,
          connectorId: "fixture-restore-gap",
          deviceId: "device-1",
          records: lostRecords,
          sourceInstanceId: "src-1",
        },
        sourceInstanceId: "src-1",
      });
      const [acceptedLease] = outbox.claimReady({ holder: "pre-restore", leaseMs: 10_000, sourceInstanceId: "src-1" });
      assert.ok(acceptedLease);
      outbox.acknowledge({
        holder: "pre-restore",
        id: acceptedLease.id,
        leaseEpoch: acceptedLease.lease_epoch,
      });
      outbox.enqueue({
        id: buildLocalDeviceOutboxId({
          kind: "checkpoint",
          parts: ["fixture-restore-gap", { messages: { cursor: "cursor-T" } }],
          sourceInstanceId: "src-1",
        }),
        kind: "checkpoint",
        payload: {
          connectorId: "fixture-restore-gap",
          sourceInstanceId: "src-1",
          state: { messages: { cursor: "cursor-T" } },
        },
        sourceInstanceId: "src-1",
      });
    } finally {
      outbox.close();
    }

    const fixture = await writeFixtureConnector({
      script: `
          let buf = "";
          await new Promise((r) => process.stdin.on("data", (c) => {
            buf += c;
            if (buf.includes("\\n")) r();
          }));
          const start = JSON.parse(buf.split("\\n")[0]);
          let records = 0;
          if (start.state?.messages?.cursor === "cursor-S") {
            process.stdout.write(JSON.stringify({
              type: "RECORD", stream: "messages", key: "record-after-S",
              data: { id: "record-after-S" }, emitted_at: "2026-10-15T12:00:00.000Z",
            }) + "\\n");
            records = 1;
          }
          process.stdout.write(JSON.stringify({ type: "DONE", status: "succeeded", records_emitted: records }) + "\\n");
        `,
    });

    const result = await runCollectorConnector({
      baseUrl: harness.url,
      connector: {
        args: [fixture],
        command: "node",
        connector_id: "fixture-restore-gap",
        protocol_capabilities: [],
        runtime_requirements: { bindings: {} },
        streams: ["messages"],
      },
      deviceId: "device-1",
      deviceToken: "device-token",
      executionRoot: TEST_EXECUTION_ROOT,
      queuePath,
      sourceInstanceId: "src-1",
    });

    assert.equal(result.done?.status, "succeeded");
    await t.test(
      "pending checkpoint must preserve recovery from S",
      {
        todo: "known gap: after restoring server DB to S, a pending local checkpoint advances the cursor to T before GET and skips records lost by restore",
      },
      () =>
        assert.deepEqual(
          {
            cursorUsedForRecovery: (result.priorState?.messages as { cursor?: string } | undefined)?.cursor,
            recoveredRecordIds: harness.ingestedBatches.flatMap((batch) =>
              (batch.records ?? []).flatMap((record) => (typeof record.data?.id === "string" ? [record.data.id] : []))
            ),
          },
          { cursorUsedForRecovery: "cursor-S", recoveredRecordIds: ["record-after-S"] }
        )
    );
  } finally {
    await harness.close();
  }
});

test("runCollectorConnector validates the reference route before draining or leasing pending outbox work", async () => {
  const harness = await startCollectorHarness({
    heartbeatStatus: 502,
    priorState: {},
  });
  try {
    const queuePath = await tempQueuePath();
    seedBacklogRecordBatch({
      connectorId: "fixture-route-preflight",
      queuePath,
    });

    const fixture = await writeFixtureConnector({
      script: `
        process.stderr.write("fixture must not spawn when reference route fails\\n");
        process.exit(13);
      `,
    });

    await assert.rejects(
      () =>
        runCollectorConnector({
          baseUrl: harness.url,
          connector: {
            args: [fixture],
            command: "node",
            connector_id: "fixture-route-preflight",
            protocol_capabilities: [],
            runtime_requirements: { bindings: {} },
            streams: ["messages"],
          },
          deviceId: "device-1",
          deviceToken: "device-token",
          executionRoot: TEST_EXECUTION_ROOT,
          queuePath,
          sourceInstanceId: "src-1",
        }),
      (error: unknown) => {
        assert.ok(error instanceof LocalDeviceHttpError);
        if (error instanceof LocalDeviceHttpError) {
          assert.equal(error.status, 502);
        }
        return true;
      }
    );

    assert.equal(harness.ingestedBatches.length, 0, "preflight failure must not drain pending batches");
    assert.equal(harness.stateOps.length, 0, "preflight failure must not read or write source state");
    const outbox = new LocalDeviceOutbox({ path: queuePath });
    try {
      const summary = outbox.summary({ sourceInstanceId: "src-1" });
      assert.equal(summary.leased, 0, "pending work must not be leased");
      assert.equal(summary.retrying, 0, "pending work must not be marked retryable");
      assert.equal(summary.deadLetter, 0, "pending work must not be dead-lettered");
      // The failed run adds one open failure gap. The seeded batch itself must stay ready.
      assert.deepEqual(
        outbox.listByKind({ kind: "record_batch", sourceInstanceId: "src-1" }).map((item) => item.status),
        ["ready"],
        "pending work must remain ready"
      );
      assert.deepEqual(
        outbox.listByKind({ kind: "gap", sourceInstanceId: "src-1" }).map((item) => item.status),
        ["ready"],
        "the failed run leaves one open failure gap"
      );
    } finally {
      outbox.close();
    }
  } finally {
    await harness.close();
  }
});

test("runCollectorConnector skips source scan when pre-existing durable work cannot drain", async () => {
  const harness = await startCollectorHarness({
    ingestFailureMode: "always-503",
    priorState: {},
  });
  try {
    const queuePath = await tempQueuePath();
    seedBacklogRecordBatch({ connectorId: "fixture-backlog-skip", queuePath });

    const fixture = await writeFixtureConnector({
      script: `
        process.stderr.write("fixture should not spawn while backlog is pending\\n");
        process.exit(13);
      `,
    });

    const result = await runCollectorConnector({
      baseUrl: harness.url,
      connector: {
        args: [fixture],
        command: "node",
        connector_id: "fixture-backlog-skip",
        protocol_capabilities: [],
        runtime_requirements: { bindings: {} },
        streams: ["messages"],
      },
      deviceId: "device-1",
      deviceToken: "device-token",
      executionRoot: TEST_EXECUTION_ROOT,
      outboxPolicy: { maxDrainDurationMs: 100, retryBackoffMs: 60_000 },
      queuePath,
      sourceInstanceId: "src-1",
    });

    assert.equal(result.skippedScanForBacklog, true);
    assert.equal(result.recordsQueued, 0);
    assert.equal(result.sentBatches, 0);
    assert.equal(result.outboxSummary.ready, 1);
    assert.equal(result.outboxSummary.retrying, 1);
    assert.equal(harness.stateOps.length, 0);
    assert.equal(harness.heartbeats.at(-1)?.status, "retrying");
    assert.equal(harness.heartbeats.at(-1)?.records_pending, 1);
    assert.equal((harness.heartbeats.at(-1)?.outbox as { retrying?: number } | undefined)?.retrying, 1);
  } finally {
    await harness.close();
  }
});

test("runCollectorConnector fails backlog-skip pass when terminal heartbeat is rejected", async () => {
  const harness = await startCollectorHarness({
    heartbeatStatuses: [200, 503],
    ingestFailureMode: "always-503",
    priorState: {},
  });
  try {
    const queuePath = await tempQueuePath();
    seedBacklogRecordBatch({
      connectorId: "fixture-backlog-heartbeat-fail",
      queuePath,
    });

    const fixture = await writeFixtureConnector({
      script: `
        process.stderr.write("fixture should not spawn while backlog is pending\\n");
        process.exit(13);
      `,
    });

    await assert.rejects(
      () =>
        runCollectorConnector({
          baseUrl: harness.url,
          connector: {
            args: [fixture],
            command: "node",
            connector_id: "fixture-backlog-heartbeat-fail",
            protocol_capabilities: [],
            runtime_requirements: { bindings: {} },
            streams: ["messages"],
          },
          deviceId: "device-1",
          deviceToken: "device-token",
          executionRoot: TEST_EXECUTION_ROOT,
          outboxPolicy: { maxDrainDurationMs: 100, retryBackoffMs: 60_000 },
          queuePath,
          sourceInstanceId: "src-1",
        }),
      /local device request failed: 503/
    );
    // The refused pass leaves its open failure gap, so the corrective heartbeat reports blocked, and the
    // gap counts beside the pending batch in records_pending.
    assert.equal(harness.heartbeats.at(-1)?.status, "blocked");
    assert.equal(harness.heartbeats.at(-1)?.records_pending, 2);
  } finally {
    await harness.close();
  }
});

function seedBacklogRecordBatch(input: { connectorId: string; queuePath: string; sourceInstanceId?: string }): void {
  const sourceInstanceId = input.sourceInstanceId ?? "src-1";
  const outbox = new LocalDeviceOutbox({ path: input.queuePath });
  try {
    const records = transformRecordsToCollectorEnvelopes({
      batchId: "existing-batch",
      batchSeq: 1,
      connectorId: input.connectorId,
      deviceId: "device-1",
      messages: [
        {
          data: { id: "m-existing" },
          emitted_at: "2026-05-19T12:00:00.000Z",
          key: "m-existing",
          stream: "messages",
          type: "RECORD",
        },
      ],
      sourceInstanceId,
    });
    outbox.enqueue({
      id: buildLocalDeviceOutboxId({
        kind: "record_batch",
        parts: ["existing-batch"],
        sourceInstanceId,
      }),
      kind: "record_batch",
      payload: {
        batchId: "existing-batch",
        batchSeq: 1,
        connectorId: input.connectorId,
        deviceId: "device-1",
        records,
        sourceInstanceId,
      },
      sourceInstanceId,
    });
  } finally {
    outbox.close();
  }
}

test("a backlog-open second pass re-enqueues nothing: the durable rows are byte-identical before and after", async () => {
  // Target: a scheduled run must not rescan/re-enqueue the same tranche while
  // local backlog is open. The sharpest proof is row identity — the prior
  // pass's durable rows (id, body_hash, insert_order) must be unchanged after
  // a second pass whose connector child, if it ran, would emit new records.
  const harness = await startCollectorHarness({
    ingestFailureMode: "always-503",
    priorState: {},
  });
  try {
    const queuePath = await tempQueuePath();
    const sourceInstanceId = "src-no-reenqueue";

    // Pass 1: ingest fails, so the child's records stay durably queued.
    const pass1Fixture = await writeFixtureConnector({
      script: `
        let buf = "";
        await new Promise((r) => process.stdin.on("data", (c) => { buf += c; if (buf.includes("\\n")) r(); }));
        process.stdout.write(JSON.stringify({ type: "RECORD", stream: "messages", key: "m-1", data: { id: "m-1" }, emitted_at: "2026-05-19T12:00:00.000Z" }) + "\\n");
        process.stdout.write(JSON.stringify({ type: "STATE", stream: "messages", cursor: "m-1" }) + "\\n");
        process.stdout.write(JSON.stringify({ type: "DONE", status: "succeeded", records_emitted: 1 }) + "\\n");
      `,
    });
    const pass1 = await runCollectorConnector({
      baseUrl: harness.url,
      batchSize: 1,
      connector: {
        args: [pass1Fixture],
        command: "node",
        connector_id: "fixture-no-reenqueue",
        protocol_capabilities: [],
        runtime_requirements: { bindings: {} },
        streams: ["messages"],
      },
      deviceId: "device-1",
      deviceToken: "device-token",
      executionRoot: TEST_EXECUTION_ROOT,
      // maxDrainDurationMs is set well below retryBackoffMs so the drain's
      // auto-wait loop (which sleeps in real wall-clock time for a
      // backoff-delayed retry) exits on its duration budget instead of
      // actually sleeping ~60s. The backlog stays open either way — only
      // the loop's real sleep is what's being avoided here.
      outboxPolicy: { maxDrainDurationMs: 20, retryBackoffMs: 60_000 },
      queuePath,
      sourceInstanceId,
    });
    assert.equal(pass1.recordsQueued, 1, "pass 1 must durably queue the record");

    // Snapshot the durable rows after pass 1.
    const snapshot = () => {
      const outbox = new LocalDeviceOutbox({ path: queuePath });
      try {
        return outbox.list({ sourceInstanceId }).map((row) => ({
          body_hash: row.body_hash,
          id: row.id,
          insert_order: row.insert_order,
          kind: row.kind,
        }));
      } finally {
        outbox.close();
      }
    };
    const before = snapshot();
    assert.ok(before.length >= 1, "expected at least the pass-1 record batch row");

    // Pass 2: ingest still fails (backlog stays open). This fixture would
    // emit a DISTINCT record if it ever spawned, so any re-scan would change
    // the row set. The backlog guard must skip the spawn entirely.
    const pass2Fixture = await writeFixtureConnector({
      script: `
        process.stderr.write("fixture must not spawn while backlog is open\\n");
        process.stdout.write(JSON.stringify({ type: "RECORD", stream: "messages", key: "m-2", data: { id: "m-2" }, emitted_at: "2026-05-19T12:05:00.000Z" }) + "\\n");
        process.exit(0);
      `,
    });
    const pass2 = await runCollectorConnector({
      baseUrl: harness.url,
      batchSize: 1,
      connector: {
        args: [pass2Fixture],
        command: "node",
        connector_id: "fixture-no-reenqueue",
        protocol_capabilities: [],
        runtime_requirements: { bindings: {} },
        streams: ["messages"],
      },
      deviceId: "device-1",
      deviceToken: "device-token",
      executionRoot: TEST_EXECUTION_ROOT,
      // Same rationale as pass 1: keep the drain's auto-wait loop from
      // sleeping in real wall-clock time for the still-open backoff.
      outboxPolicy: { maxDrainDurationMs: 20, retryBackoffMs: 60_000 },
      queuePath,
      sourceInstanceId,
    });

    assert.equal(pass2.skippedScanForBacklog, true, "pass 2 must skip scanning while backlog is open");
    assert.equal(pass2.recordsQueued, 0, "pass 2 must not enqueue any new records");
    const after = snapshot();
    assert.deepEqual(after, before, "the durable rows must be byte-identical: no re-enqueue of the same tranche");
  } finally {
    await harness.close();
  }
});

test("runCollectorConnector surfaces state-read failure as a blocked heartbeat and refuses to spawn the connector", async () => {
  const harness = await startCollectorHarness({
    priorState: null,
    stateReadStatus: 503,
  });
  try {
    const queuePath = await tempQueuePath();
    const fixture = await writeFixtureConnector({
      script: `
        // This connector would fail loudly if spawned. The runner must not
        // reach this code path because the state read failed first.
        process.stderr.write("FIXTURE SHOULD NOT RUN\\n");
        process.exit(11);
      `,
    });

    await assert.rejects(
      () =>
        runCollectorConnector({
          baseUrl: harness.url,
          connector: {
            args: [fixture],
            command: "node",
            connector_id: "fixture-state-read-fail",
            protocol_capabilities: [],
            runtime_requirements: { bindings: {} },
            streams: ["messages"],
          },
          deviceId: "device-1",
          deviceToken: "device-token",
          executionRoot: TEST_EXECUTION_ROOT,
          queuePath,
          sourceInstanceId: "src-1",
        }),
      (err: unknown) => {
        assert.ok(
          err instanceof CollectorStateReadError,
          `expected CollectorStateReadError, got ${(err as Error)?.constructor?.name}`
        );
        return true;
      }
    );

    const blockedHeartbeats = harness.heartbeats.filter((h) => h.status === "blocked");
    assert.ok(
      blockedHeartbeats.length >= 1,
      `expected at least one blocked heartbeat, saw ${harness.heartbeats.map((h) => h.status).join(",")}`
    );
    // The blocked-on-state-read heartbeat discriminates the stall shape so the
    // dashboard distinguishes a state-read block (re-run to clear) from a
    // dead-letter backlog — without leaking the raw state-read error text.
    const stateBlocked = heartbeatLastError(blockedHeartbeats.at(-1)?.last_error);
    assert.equal(stateBlocked?.kind, "state_read_failed");
    assert.equal(
      harness.heartbeats.at(-1)?.status,
      "blocked",
      "a definitive state-read block must be the final heartbeat"
    );
  } finally {
    await harness.close();
  }
});

test("runCollectorConnector accepts exactly one terminal DONE and checkpoints nothing after it", async () => {
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const fixture = await writeFixtureConnector({
      script: `
        let buf = "";
        await new Promise((resolve) => process.stdin.on("data", (chunk) => {
          buf += chunk;
          if (buf.includes("\\n")) resolve();
        }));
        process.stdout.write(JSON.stringify({ type: "DONE", status: "succeeded", records_emitted: 0 }) + "\\n");
        process.stdout.write(JSON.stringify({ type: "STATE", stream: "messages", cursor: "must-not-checkpoint" }) + "\\n");
      `,
    });
    const queuePath = await tempQueuePath();
    await assert.rejects(
      () =>
        runCollectorConnector({
          baseUrl: harness.url,
          connector: {
            args: [fixture],
            command: "node",
            connector_id: "fixture-after-done",
            protocol_capabilities: [],
            runtime_requirements: { bindings: {} },
            streams: ["messages"],
          },
          deviceId: "device-1",
          deviceToken: "device-token",
          executionRoot: TEST_EXECUTION_ROOT,
          queuePath,
          sourceInstanceId: "src-after-done",
        }),
      /emitted STATE after terminal DONE/
    );
    assert.equal(harness.stateOps.filter((operation) => operation.method === "PUT").length, 0);
  } finally {
    await harness.close();
  }
});

interface CollectorHarnessOptions {
  /** When set, the heartbeat endpoint returns this status instead of 200. */
  heartbeatStatus?: number;
  /** Per-heartbeat status overrides. Entries are consumed in request order. */
  heartbeatStatuses?: number[];
  ingestFailureMode?: "always-400" | "always-503" | "rejected-receipt";
  priorState?: Record<string, unknown> | null;
  /**
   * Make the ingest route enforce what the reference server enforces once
   * connector ids are manifest keys: a batch naming any other spelling of the
   * connector is rejected with 400, and `body_hash` must equal the hash of the
   * collector envelopes rebuilt from the request's own connector id
   * (`canonicalCollectorEnvelopeHash` in `ref-device-exporters.ts`).
   */
  requiredConnectorId?: string;
  /** When set, the GET state endpoint returns this status instead of 200. */
  stateReadStatus?: number;
  /** When set, a checkpoint STATE PUT returns this status without persisting. */
  stateWriteStatus?: number;
}

function heartbeatLastError(input: unknown): {
  kind?: string;
  top_dead_letter_classes?: { count: number; error_class: string }[];
} | null {
  if (!isPlainObject(input)) {
    return null;
  }
  const parsed: {
    kind?: string;
    top_dead_letter_classes?: { count: number; error_class: string }[];
  } = {};
  if (typeof input.kind === "string") {
    parsed.kind = input.kind;
  }
  const topClasses = input.top_dead_letter_classes;
  if (Array.isArray(topClasses)) {
    parsed.top_dead_letter_classes = topClasses.flatMap(asDeadLetterClass);
  }
  return parsed;
}

function asDeadLetterClass(input: unknown): { count: number; error_class: string }[] {
  if (!isPlainObject(input) || typeof input.count !== "number" || typeof input.error_class !== "string") {
    return [];
  }
  return [{ count: input.count, error_class: input.error_class }];
}

function isPlainObject(input: unknown): input is Record<string, unknown> {
  return typeof input === "object" && input !== null && !Array.isArray(input);
}

interface CollectorHarness {
  close: () => Promise<void>;
  gapAcks: Record<string, unknown>[];
  gapRecoveries: Record<string, unknown>[];
  heartbeats: Array<{ status: string; [k: string]: unknown }>;
  ingestedBatches: Array<{
    records?: Array<{ data?: Record<string, unknown> }>;
    [k: string]: unknown;
  }>;
  stateOps: Array<{ body: unknown; method: string }>;
  terminalCommits: Record<string, unknown>[];
  url: string;
}

async function startCollectorHarness(options: CollectorHarnessOptions): Promise<CollectorHarness> {
  const stateOps: CollectorHarness["stateOps"] = [];
  const heartbeats: CollectorHarness["heartbeats"] = [];
  const ingestedBatches: CollectorHarness["ingestedBatches"] = [];
  const terminalCommits: CollectorHarness["terminalCommits"] = [];
  const gapAcks: CollectorHarness["gapAcks"] = [];
  const gapRecoveries: CollectorHarness["gapRecoveries"] = [];
  let persistedState: Record<string, unknown> = options.priorState ? { ...options.priorState } : {};
  let heartbeatIndex = 0;

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = req.url ?? "";
    const method = req.method ?? "";
    const body = await readBody(req);
    const parsed = body ? safeJsonParse(body) : null;

    if (url.endsWith("/state") && (method === "GET" || method === "PUT")) {
      stateOps.push({ body: parsed, method });
      if (method === "GET") {
        if (options.stateReadStatus && options.stateReadStatus >= 400) {
          res.writeHead(options.stateReadStatus, {
            "content-type": "application/json",
          });
          res.end(JSON.stringify({ error: { code: "synthetic" } }));
          return;
        }
        sendJson(res, 200, {
          connector_instance_id: "cin_fake",
          device_id: "device-1",
          object: "device_source_instance_state",
          source_instance_id: "src-1",
          state: persistedState,
          updated_at: null,
        });
        return;
      }
      // PUT
      if (options.stateWriteStatus && options.stateWriteStatus >= 400) {
        res.writeHead(options.stateWriteStatus, {
          "content-type": "application/json",
        });
        res.end(JSON.stringify({ error: { code: "synthetic_state_write_failure" } }));
        return;
      }
      if (parsed && typeof parsed === "object" && "state" in parsed) {
        const next = (parsed as { state: Record<string, unknown> }).state;
        persistedState = { ...persistedState, ...next };
      }
      sendJson(res, 200, {
        connector_instance_id: "cin_fake",
        device_id: "device-1",
        object: "device_source_instance_state",
        source_instance_id: "src-1",
        state: persistedState,
        updated_at: new Date().toISOString(),
      });
      return;
    }
    if (url.includes("/heartbeat")) {
      heartbeats.push(parsed as { status: string });
      const heartbeatStatus = options.heartbeatStatuses?.[heartbeatIndex] ?? options.heartbeatStatus;
      heartbeatIndex += 1;
      if (heartbeatStatus && heartbeatStatus >= 400) {
        res.writeHead(heartbeatStatus, {
          "content-type": "application/json",
        });
        res.end(JSON.stringify({ error: { code: "synthetic_heartbeat_failure" } }));
        return;
      }
      sendJson(res, 200, {
        object: "device_exporter_heartbeat",
        status: "accepted",
      });
      return;
    }
    if (url.includes("/terminal-run-commits")) {
      const commit = (parsed && typeof parsed === "object" ? parsed : {}) as Record<string, unknown>;
      const request = commit as unknown as TerminalRunCommitRequest;
      const stateDelta = isPlainObject(request.state_delta) ? request.state_delta : {};
      // A terminal run commit writes its state delta in the same transaction,
      // as the reference server does, so a failing state write fails it.
      if (Object.keys(stateDelta).length > 0 && options.stateWriteStatus && options.stateWriteStatus >= 400) {
        res.writeHead(options.stateWriteStatus, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "synthetic_state_write_failure" } }));
        return;
      }
      terminalCommits.push(commit);
      persistedState = { ...persistedState, ...stateDelta };
      sendJson(res, 200, {
        commit_id: request.commit_id,
        envelope_hash: hashCanonicalJson(canonicalTerminalRunCommitEnvelope(request)),
        object: "device_terminal_run_commit",
        run_id: request.run_id,
        terminal_event_id: `evt-${terminalCommits.length}`,
      });
      return;
    }
    if (url.includes("/local-collector-gaps/recovered")) {
      const recovery = (parsed && typeof parsed === "object" ? parsed : {}) as Record<string, unknown>;
      gapRecoveries.push(recovery);
      const reason = typeof recovery.reason === "string" ? recovery.reason : "policy_budget";
      const stream = typeof recovery.stream === "string" ? recovery.stream : null;
      sendJson(res, 200, {
        attempt_count: 0,
        connector_id: recovery.connector_id ?? "unknown",
        connector_instance_id: "cin_fake",
        device_id: "device-1",
        first_seen_at: null,
        first_seen_run_id: null,
        gap_id: "gap_fake",
        last_run_id: recovery.recovered_run_id ?? null,
        object: "device_local_collector_gap",
        reason,
        retryable: false,
        source_instance_id: recovery.source_instance_id ?? "src-1",
        status: "recovered",
        stream: stream ? `local-collector/${reason}/${stream}` : `local-collector/${reason}`,
        updated_at: new Date().toISOString(),
      });
      return;
    }
    if (url.includes("/local-collector-gaps")) {
      const ack = (parsed && typeof parsed === "object" ? parsed : {}) as Record<string, unknown>;
      gapAcks.push(ack);
      const reason = typeof ack.reason === "string" ? ack.reason : "policy_budget";
      const stream = typeof ack.stream === "string" ? ack.stream : null;
      sendJson(res, 201, {
        attempt_count: 0,
        connector_id: ack.connector_id ?? "unknown",
        connector_instance_id: "cin_fake",
        device_id: "device-1",
        first_seen_at: ack.first_seen_at ?? null,
        first_seen_run_id: ack.first_seen_run_id ?? null,
        gap_id: "gap_fake",
        last_run_id: ack.last_run_id ?? null,
        object: "device_local_collector_gap",
        reason,
        retryable: ack.retryable ?? true,
        source_instance_id: ack.source_instance_id ?? "src-1",
        status: "pending",
        stream: stream ? `local-collector/${reason}/${stream}` : `local-collector/${reason}`,
        updated_at: new Date().toISOString(),
      });
      return;
    }
    if (url.includes("/ingest-batches")) {
      if (options.ingestFailureMode === "always-503") {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "synthetic_unavailable" } }));
        return;
      }
      if (options.ingestFailureMode === "always-400") {
        // A non-retryable, non-transient 400 — does NOT match
        // TRANSIENT_LOCAL_DEVICE_DEAD_LETTER_CLASS_RE (unlike 408/429/5xx),
        // so it still exhausts maxAttempts and dead-letters. Used by tests
        // that specifically exercise dead-letter behavior; a 503 no longer
        // dead-letters purely on attempt-count exhaustion (see
        // local-ingest-backpressure-0810).
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "synthetic_bad_request" } }));
        return;
      }
      if (options.requiredConnectorId) {
        const rejection = rejectIngestLikeServer(parsed, options.requiredConnectorId);
        if (rejection) {
          sendJson(res, 400, { error: { code: rejection } });
          return;
        }
      }
      if (options.ingestFailureMode === "rejected-receipt") {
        sendJson(res, 200, {
          accepted_record_count: 0,
          object: "device_ingest_batch_result",
          rejected_record_count: (parsed as { records?: unknown[] }).records?.length ?? 0,
          status: "accepted",
        });
        return;
      }
      ingestedBatches.push(parsed as { records?: Array<{ data?: Record<string, unknown> }> });
      sendJson(res, 201, {
        accepted_record_count: (parsed as { records?: unknown[] }).records?.length ?? 0,
        object: "device_ingest_batch_result",
        rejected_record_count: 0,
        status: "accepted",
      });
      return;
    }
    sendJson(res, 404, { error: { code: "not_found", path: url } });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address !== "object") {
    throw new Error("collector harness failed to start");
  }
  return {
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    gapAcks,
    gapRecoveries,
    heartbeats,
    ingestedBatches,
    stateOps,
    terminalCommits,
    url: `http://127.0.0.1:${address.port}`,
  };
}

/** The two device-ingest checks that a connector-id spelling change can trip. */
function rejectIngestLikeServer(body: unknown, requiredConnectorId: string): string | null {
  if (!isPlainObject(body) || body.connector_id !== requiredConnectorId) {
    return "invalid_request";
  }
  const records = Array.isArray(body.records) ? (body.records as Record<string, unknown>[]) : [];
  const envelopes = records.map((record) => {
    const envelopeBody = {
      connector_id: body.connector_id,
      data: record.data,
      emitted_at: record.emitted_at,
      record_key: String(record.record_key),
      stream: record.stream,
    };
    return {
      batch_id: body.batch_id,
      batch_seq: body.batch_seq,
      body_hash: hashCanonicalJson(envelopeBody),
      device_id: body.device_id,
      source_instance_id: body.source_instance_id,
      ...envelopeBody,
    };
  });
  return body.body_hash === hashCanonicalJson(envelopes) ? null : "device_batch_hash_mismatch";
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

test("runCollectorConnector bounds child stderr buffering so verbose connectors cannot pin memory", async () => {
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const queuePath = await tempQueuePath();
    // Emit ~2 MiB of stderr — well past COLLECTOR_STDERR_MAX_BYTES — then
    // exit non-zero so the runner surfaces the bounded tail.
    const fixture = await writeFixtureConnector({
      script: `
        let buf = "";
        await new Promise((r) => process.stdin.on("data", (c) => {
          buf += c;
          if (buf.includes("\\n")) r();
        }));
        const chunk = "x".repeat(64 * 1024);
        for (let i = 0; i < 32; i++) {
          process.stderr.write(chunk);
        }
        // Flush before exit so the marker is observable even when
        // stderr is a pipe that defers writes.
        await new Promise((r) => process.stderr.write("\\nFINAL_ERROR_MARKER\\n", () => r(undefined)));
        process.exit(7);
      `,
    });

    await assert.rejects(
      () =>
        runCollectorConnector({
          baseUrl: harness.url,
          connector: {
            args: [fixture],
            command: "node",
            connector_id: "fixture-noisy-stderr",
            protocol_capabilities: [],
            runtime_requirements: { bindings: {} },
            streams: ["messages"],
          },
          deviceId: "device-1",
          deviceToken: "device-token",
          executionRoot: TEST_EXECUTION_ROOT,
          queuePath,
          sourceInstanceId: "src-1",
        }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        const message = err instanceof Error ? err.message : String(err);
        // Tail of stderr (the final error marker) MUST survive truncation.
        assert.ok(/FINAL_ERROR_MARKER/.test(message), `missing final marker: ${message}`);
        // The runner must report truncation so operators can tell that
        // earlier stderr was dropped.
        assert.ok(/truncated \d+ stderr bytes/.test(message), `missing truncation note: ${message}`);
        // The retained slice plus the truncation note must stay near
        // the configured cap — never near the 2 MiB the child emitted.
        assert.ok(
          message.length < COLLECTOR_STDERR_MAX_BYTES + 1024,
          `bounded stderr leaked: ${message.length} bytes (cap ${COLLECTOR_STDERR_MAX_BYTES})`
        );
        return true;
      }
    );
  } finally {
    await harness.close();
  }
});

test("runCollectorConnector honors AbortSignal at the pre-spawn gate", async () => {
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const queuePath = await tempQueuePath();
    const controller = new AbortController();
    controller.abort(new Error("operator cancelled run"));

    await assert.rejects(
      () =>
        runCollectorConnector({
          abortSignal: controller.signal,
          baseUrl: harness.url,
          connector: {
            args: ["unused.ts"],
            command: "node",
            connector_id: "fixture-aborted",
            protocol_capabilities: [],
            runtime_requirements: { bindings: {} },
            streams: ["messages"],
          },
          deviceId: "device-1",
          deviceToken: "device-token",
          executionRoot: TEST_EXECUTION_ROOT,
          queuePath,
          sourceInstanceId: "src-1",
        }),
      /operator cancelled run/
    );
    // No spawn happened, so no ingest occurred either.
    assert.equal(harness.ingestedBatches.length, 0);
  } finally {
    await harness.close();
  }
});

/**
 * A refusal before any work is still an attempt for its lane. Each one must
 * leave the lane's connector_child_failure barrier open, or an earlier covered
 * receipt would keep standing for the lane.
 */
function assertPreflightRefusalOpensBarrier(queuePath: string, runId: string) {
  const gaps = readGapRows(queuePath);
  assert.deepEqual(
    gaps.map((item) => item.status),
    ["ready"],
    "the refused attempt leaves one open failure gap"
  );
  assert.deepEqual(
    gaps.map((item) => (item.payload as Record<string, unknown>).reason),
    ["connector_child_failure"]
  );
  assert.deepEqual(
    gaps.map((item) => (item.payload as Record<string, unknown>).firstSeenRunId),
    [runId]
  );
}

test("a run aborted before start leaves a failure gap for its lane", async () => {
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const queuePath = await tempQueuePath();
    const controller = new AbortController();
    controller.abort(new Error("operator cancelled run"));

    await assert.rejects(
      () =>
        runCollectorConnector({
          abortSignal: controller.signal,
          baseUrl: harness.url,
          connector: {
            args: ["unused.ts"],
            command: "node",
            connector_id: "fixture-aborted-barrier",
            protocol_capabilities: [],
            runtime_requirements: { bindings: {} },
            streams: ["messages"],
          },
          deviceId: "device-1",
          deviceToken: "device-token",
          executionRoot: TEST_EXECUTION_ROOT,
          queuePath,
          runId: "run-aborted-before-start",
          sourceInstanceId: "src-1",
        }),
      /operator cancelled run/
    );
    assertPreflightRefusalOpensBarrier(queuePath, "run-aborted-before-start");
  } finally {
    await harness.close();
  }
});

test("a run with invalid provenance leaves a failure gap for its lane", async () => {
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const queuePath = await tempQueuePath();

    await assert.rejects(
      () =>
        runCollectorConnector({
          baseUrl: harness.url,
          connector: {
            args: ["unused.ts"],
            command: "node",
            connector_id: "fixture-provenance-barrier",
            ...RUN_COVERAGE_DECLARATION,
            runCoverageVersion: 1,
            runtime_requirements: { bindings: {} },
            streams: ["messages"],
          },
          deviceId: "device-1",
          deviceToken: "device-token",
          executionRoot: TEST_EXECUTION_ROOT,
          queuePath,
          runId: "run-invalid-provenance",
          sourceInstanceId: "src-1",
        }),
      /optional store evidence requires a bound manifest fingerprint and artifact digest/
    );
    assertPreflightRefusalOpensBarrier(queuePath, "run-invalid-provenance");
  } finally {
    await harness.close();
  }
});

test("a run refused at placement leaves a failure gap for its lane", async () => {
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const queuePath = await tempQueuePath();

    await assert.rejects(
      () =>
        runCollectorConnector({
          baseUrl: harness.url,
          connector: {
            args: ["unused.ts"],
            command: "node",
            connector_id: "fixture-placement-barrier",
            protocol_capabilities: ["STREAM_EVIDENCE"],
            runtime_requirements: { bindings: {} },
            streams: ["messages"],
          },
          deviceId: "device-1",
          deviceToken: "device-token",
          executionRoot: TEST_EXECUTION_ROOT,
          queuePath,
          runId: "run-placement-refused",
          sourceInstanceId: "src-1",
        }),
      RuntimeCapabilityMismatchError
    );
    assertPreflightRefusalOpensBarrier(queuePath, "run-placement-refused");
  } finally {
    await harness.close();
  }
});

test("recoverAndSummarizeOutbox recovers expired leases and returns a fast summary", async () => {
  let now = new Date("2026-05-19T12:00:00.000Z");
  const dir = await createTempDir("pdpp-recover-summary-");
  const outbox = new LocalDeviceOutbox({
    clock: () => now,
    path: join(dir, "outbox.sqlite"),
  });
  try {
    outbox.enqueue({
      id: "src-1:record_batch:1",
      kind: "record_batch",
      payload: { x: 1 },
      sourceInstanceId: "src-1",
    });
    outbox.enqueue({
      id: "src-1:record_batch:2",
      kind: "record_batch",
      payload: { x: 2 },
      sourceInstanceId: "src-1",
    });
    // Lease both briefly so they expire when the clock advances.
    outbox.claimReady({
      holder: "worker-old",
      leaseMs: 1000,
      limit: 2,
      sourceInstanceId: "src-1",
    });
    now = new Date("2026-05-19T12:00:05.000Z");

    const { recovered, summary } = recoverAndSummarizeOutbox(outbox, {
      sourceInstanceId: "src-1",
    });
    assert.equal(recovered, 2);
    assert.equal(summary.ready, 2);
    assert.equal(summary.leased, 0);
    assert.equal(summary.staleLeases, 0);
  } finally {
    outbox.close();
  }
});

test("runCollectorConnector streams RECORDs into bounded durable batches without retaining the whole child output", async () => {
  // Emit 250 records with a streaming batchSize of 50. The runner must
  // produce 5 durable record_batch rows AND prove the in-memory buffer
  // never held more than `batchSize` records at once.
  const recordCount = 250;
  const batchSize = 50;
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const queuePath = await tempQueuePath();
    const fixture = await writeFixtureConnector({
      script: `
        let buf = "";
        await new Promise((r) => process.stdin.on("data", (c) => {
          buf += c;
          if (buf.includes("\\n")) r();
        }));
        for (let i = 0; i < ${recordCount}; i++) {
          process.stdout.write(JSON.stringify({
            type: "RECORD",
            stream: "messages",
            key: "m-" + i,
            data: { id: "m-" + i },
            emitted_at: new Date().toISOString(),
          }) + "\\n");
        }
        process.stdout.write(JSON.stringify({
          type: "STATE",
          stream: "messages",
          cursor: "m-final",
        }) + "\\n");
        process.stdout.write(JSON.stringify({
          type: "DONE",
          status: "succeeded",
          records_emitted: ${recordCount},
        }) + "\\n");
      `,
    });

    const result = await runCollectorConnector({
      baseUrl: harness.url,
      batchSize,
      connector: {
        args: [fixture],
        command: "node",
        connector_id: "fixture-streaming-bounded",
        protocol_capabilities: [],
        runtime_requirements: { bindings: {} },
        streams: ["messages"],
      },
      deviceId: "device-1",
      deviceToken: "device-token",
      executionRoot: TEST_EXECUTION_ROOT,
      queuePath,
      sourceInstanceId: "src-1",
    });

    assert.equal(result.recordsQueued, recordCount);
    assert.equal(result.enqueuedBatches, recordCount / batchSize);
    // The streaming buffer must never have held more than one batch's
    // worth of records at any moment — that is the memory bound.
    assert.ok(
      result.streamingBufferHighWaterMark <= batchSize,
      `streaming buffer leaked: high-water ${result.streamingBufferHighWaterMark} > batchSize ${batchSize}`
    );
    assert.equal(result.sentBatches, recordCount / batchSize);
    // Server received every record split into individual ingest calls.
    const totalIngested = harness.ingestedBatches.reduce((sum, batch) => sum + (batch.records?.length ?? 0), 0);
    assert.equal(totalIngested, recordCount);
    assert.deepEqual(result.flushedState, { messages: "m-final" });
  } finally {
    await harness.close();
  }
});

test("runCollectorConnector caps one first-backfill scan without losing queued work", async () => {
  // The first-backfill safety valve is intentionally a runner-level backstop:
  // once the child has filled the configured per-run batch budget, already
  // emitted records stay durable, a retryable policy gap is reported, and
  // checkpoint state is withheld so the source can be retried safely.
  const recordCount = 10;
  const batchSize = 2;
  const maxEnqueuedBatchesPerRun = 2;
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const queuePath = await tempQueuePath();
    const fixture = await writeFixtureConnector({
      script: `
        let buf = "";
        await new Promise((r) => process.stdin.on("data", (c) => {
          buf += c;
          if (buf.includes("\\n")) r();
        }));
        for (let i = 0; i < ${recordCount}; i++) {
          process.stdout.write(JSON.stringify({
            type: "RECORD",
            stream: "messages",
            key: "m-" + i,
            data: { id: "m-" + i },
            emitted_at: new Date().toISOString(),
          }) + "\\n");
        }
        process.stdout.write(JSON.stringify({
          type: "STATE",
          stream: "messages",
          cursor: "must-not-commit",
        }) + "\\n");
        process.stdout.write(JSON.stringify({
          type: "DONE",
          status: "succeeded",
          records_emitted: ${recordCount},
        }) + "\\n");
      `,
    });

    const result = await runCollectorConnector({
      baseUrl: harness.url,
      batchSize,
      connector: {
        args: [fixture],
        command: "node",
        connector_id: "fixture-first-backfill-budget",
        protocol_capabilities: [],
        runtime_requirements: { bindings: {} },
        streams: ["messages"],
      },
      deviceId: "device-1",
      deviceToken: "device-token",
      executionRoot: TEST_EXECUTION_ROOT,
      outboxPolicy: { maxEnqueuedBatchesPerRun },
      queuePath,
      runId: "run-first-backfill-budget",
      sourceInstanceId: "src-first-backfill-budget",
    });

    assert.equal(result.scanBudgetExceeded, true);
    assert.equal(result.done, null);
    assert.equal(result.enqueuedBatches, maxEnqueuedBatchesPerRun);
    assert.equal(result.recordsQueued, batchSize * maxEnqueuedBatchesPerRun);
    assert.equal(result.flushedState, null);
    assert.equal(harness.heartbeats.at(-1)?.status, "retrying");

    const totalIngested = harness.ingestedBatches.reduce((sum, batch) => sum + (batch.records?.length ?? 0), 0);
    assert.equal(totalIngested, batchSize * maxEnqueuedBatchesPerRun);
    assert.equal(harness.gapAcks.filter((ack) => ack.reason === "policy_budget").length, 1);

    const verify = new LocalDeviceOutbox({ path: queuePath });
    try {
      const gaps = verify.list({ sourceInstanceId: "src-first-backfill-budget" }).filter((item) => item.kind === "gap");
      assert.equal(gaps.length, 1);
      assert.equal(gaps[0]?.status, "succeeded");
      assert.equal((gaps[0]?.payload as { reason?: unknown } | undefined)?.reason, "policy_budget");
      assert.match(
        String((gaps[0]?.payload as { details?: unknown } | undefined)?.details ?? ""),
        /^enqueued 2 batches >= /
      );
    } finally {
      verify.close();
    }

    const skippedRetry = await runCollectorConnector({
      baseUrl: harness.url,
      batchSize,
      connector: {
        args: [fixture],
        command: "node",
        connector_id: "fixture-first-backfill-budget",
        protocol_capabilities: [],
        runtime_requirements: { bindings: {} },
        streams: ["messages"],
      },
      deviceId: "device-1",
      deviceToken: "device-token",
      executionRoot: TEST_EXECUTION_ROOT,
      outboxPolicy: { maxEnqueuedBatchesPerRun },
      queuePath,
      runId: "run-first-backfill-budget-same-policy",
      sourceInstanceId: "src-first-backfill-budget",
    });
    assert.equal(skippedRetry.skippedScanForBacklog, true, "same-policy scan-budget retries must not replay work");
    assert.equal(skippedRetry.enqueuedBatches, 0);
    assert.equal(harness.ingestedBatches.length, maxEnqueuedBatchesPerRun);

    const largerBudgetRetry = await runCollectorConnector({
      baseUrl: harness.url,
      batchSize,
      connector: {
        args: [fixture],
        command: "node",
        connector_id: "fixture-first-backfill-budget",
        protocol_capabilities: [],
        runtime_requirements: { bindings: {} },
        streams: ["messages"],
      },
      deviceId: "device-1",
      deviceToken: "device-token",
      executionRoot: TEST_EXECUTION_ROOT,
      outboxPolicy: { maxEnqueuedBatchesPerRun: 16 },
      queuePath,
      runId: "run-first-backfill-budget-larger-policy",
      sourceInstanceId: "src-first-backfill-budget",
    });
    assert.equal(largerBudgetRetry.skippedScanForBacklog, false);
    assert.equal(largerBudgetRetry.scanBudgetExceeded, false);
    assert.deepEqual(largerBudgetRetry.flushedState, {
      messages: "must-not-commit",
    });
  } finally {
    await harness.close();
  }
});

/**
 * A connector that walks `files` files of two records each and emits a cursor
 * (the index of the last finished file) after every file. It starts after the
 * cursor in START.state, as a connector that resumes from its checkpoint does.
 */
async function writeFileWalkingConnector(files: number): Promise<string> {
  return await writeFixtureConnector({
    script: `
      let buf = "";
      await new Promise((r) => process.stdin.on("data", (c) => {
        buf += c;
        if (buf.includes("\\n")) r();
      }));
      const start = JSON.parse(buf.split("\\n")[0]);
      const after = start.state && typeof start.state.messages === "number" ? start.state.messages : -1;
      let emitted = 0;
      for (let file = after + 1; file < ${files}; file++) {
        for (let i = 0; i < 2; i++) {
          emitted += 1;
          process.stdout.write(JSON.stringify({
            type: "RECORD",
            stream: "messages",
            key: "f" + file + "-" + i,
            data: { file, i },
            emitted_at: "2026-01-01T00:00:00.000Z",
          }) + "\\n");
        }
        process.stdout.write(JSON.stringify({ type: "STATE", stream: "messages", cursor: file }) + "\\n");
        if (file === 0) {
          // A second stream that finishes in the first file and never emits STATE again.
          process.stdout.write(JSON.stringify({ type: "STATE", stream: "sessions", cursor: "sessions-done" }) + "\\n");
        }
      }
      process.stdout.write(JSON.stringify({ type: "DONE", status: "succeeded", records_emitted: emitted }) + "\\n");
    `,
  });
}

function fileWalkRun(input: {
  args?: string[];
  typedCoverage?: boolean;
  /** A digest string in the spec, as any caller can supply. */
  artifactDigest?: string;
  baseUrl: string;
  /** Batches one sync may queue before it stops. */
  budget?: number;
  /** The connector spec's own environment (`connector.env`). */
  env?: Record<string, string>;
  executionRoot?: string;
  fixture: string;
  queuePath: string;
  resources?: Record<string, string[]>;
  runId: string;
  /** Environment names the verified profile declares as inputs. */
  resumeInputEnvNames?: string[];
  /** The collection scope the run declares. */
  scope?: { source_roots: string[] };
  streamsToBackfill?: string[];
  /** A digest the test attests for the fixture, as the release resolver does after verifying it. */
  verifiedDigest?: string;
}) {
  return runCollectorConnector({
    baseUrl: input.baseUrl,
    batchSize: 2,
    connector: {
      args: input.args ?? [input.fixture],
      ...(input.artifactDigest ? { artifactDigest: input.artifactDigest } : {}),
      ...(input.verifiedDigest
        ? {
            verifiedRelease: attestVerifiedRelease({
              command: "node",
              digest: input.verifiedDigest,
              entrypoint: input.fixture,
            }),
          }
        : {}),
      command: "node",
      ...(input.env ? { env: input.env } : {}),
      ...(input.resources ? { resources: input.resources } : {}),
      ...(input.scope ? { scope: input.scope } : {}),
      ...(input.resumeInputEnvNames ? { resumeInputEnvNames: input.resumeInputEnvNames } : {}),
      ...(input.streamsToBackfill ? { streamsToBackfill: input.streamsToBackfill } : {}),
      ...(input.typedCoverage
        ? {
            ...RUN_COVERAGE_DECLARATION,
            artifactDigest: WALK_DIGEST,
            coverageStoreStreams: ["messages", "sessions"],
            manifestFingerprint: "a".repeat(64),
            runCoverageVersion: 1,
          }
        : {}),
      connector_id: "fixture-file-walk",
      protocol_capabilities: input.typedCoverage ? ["RUN_COVERAGE_V1"] : [],
      runtime_requirements: { bindings: {} },
      streams: ["messages", "sessions"],
    },
    deviceId: "device-1",
    deviceToken: "device-token",
    executionRoot: input.executionRoot ?? TEST_EXECUTION_ROOT,
    outboxPolicy: { maxEnqueuedBatchesPerRun: input.budget ?? 2, retryBackoffMs: 0 },
    queuePath: input.queuePath,
    runId: input.runId,
    sourceInstanceId: "src-file-walk",
  });
}

function ingestedKeys(harness: CollectorHarness): string[] {
  return harness.ingestedBatches.flatMap((batch) =>
    (batch.records ?? []).map((record) => `f${record.data?.file}-${record.data?.i}`)
  );
}

const WALK_DIGEST = `sha256:${"a".repeat(64)}`;

test("a scan larger than the per-run budget resumes from its last cursor and publishes only when it finishes", async () => {
  // Five files, two records each, a budget of two batches (one file per batch):
  // three syncs. The cursors a stopped sync saw stay private to the collector;
  // the server sees state and a terminal record only from the sync that finishes.
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const queuePath = await tempQueuePath();
    const fixture = await writeFileWalkingConnector(5);

    const first = await fileWalkRun({
      baseUrl: harness.url,
      fixture,
      queuePath,
      runId: "walk-1",
      verifiedDigest: WALK_DIGEST,
    });
    assert.equal(first.scanBudgetExceeded, true);
    assert.equal(first.flushedState, null);
    assert.deepEqual(ingestedKeys(harness), ["f0-0", "f0-1", "f1-0", "f1-1"]);

    const second = await fileWalkRun({
      baseUrl: harness.url,
      fixture,
      queuePath,
      runId: "walk-2",
      verifiedDigest: WALK_DIGEST,
    });
    assert.equal(second.skippedScanForBacklog, false, "the stopped scan is resumed, not skipped");
    assert.equal(second.scanBudgetExceeded, true);
    assert.equal(second.flushedState, null);
    assert.equal(harness.terminalCommits.length, 0, "a half-finished scan publishes no terminal record");
    assert.equal(
      harness.stateOps.filter((op) => op.method === "PUT").length,
      0,
      "a half-finished scan publishes no state"
    );

    const third = await fileWalkRun({
      baseUrl: harness.url,
      fixture,
      queuePath,
      runId: "walk-3",
      verifiedDigest: WALK_DIGEST,
    });
    assert.equal(third.scanBudgetExceeded, false);
    assert.equal(third.done?.status, "succeeded");
    // The last sync published the cursors of the earlier ones with its own: the
    // second stream finished in the first sync and emitted nothing since.
    assert.deepEqual(third.flushedState, { messages: 4, sessions: "sessions-done" });
    assert.equal(harness.terminalCommits.length, 1);

    // Every record reached the server once: none lost, none sent again.
    assert.deepEqual(
      ingestedKeys(harness),
      Array.from({ length: 5 }, (_, file) => [`f${file}-0`, `f${file}-1`]).flat()
    );

    // The finished scan cleared its saved position: the next sync starts from the
    // published cursor, not from a stale private one.
    const fourth = await fileWalkRun({
      baseUrl: harness.url,
      fixture,
      queuePath,
      runId: "walk-4",
      verifiedDigest: WALK_DIGEST,
    });
    assert.equal(fourth.recordsQueued, 0);
    assert.equal(fourth.done?.status, "succeeded");
  } finally {
    await harness.close();
  }
});

// A connector run with NODE_OPTIONS=--import <mutable file> executes that file
// before the verified entry file, in the same process, so the verified release
// would be resumed under code nobody verified. The environment a verified run
// starts with has no variable that makes the interpreter load other code.
const CODE_LOADING_ENV = {
  DYLD_INSERT_LIBRARIES: "/tmp/inject.dylib",
  LD_PRELOAD: "/tmp/inject.so",
  NODE_FUTURE_FLAG: "x",
  NODE_OPTIONS: "--max-old-space-size=256",
  NODE_PATH: "/tmp/mutable-modules",
  OPENSSL_CONF: "/tmp/openssl.cnf",
} as const;

async function writeEnvReportingConnector(): Promise<string> {
  return await writeFixtureConnector({
    script: `
      await new Promise((r) => process.stdin.once("data", r));
      const names = ${JSON.stringify(Object.keys(CODE_LOADING_ENV))};
      const seen = Object.fromEntries(names.map((name) => [name, process.env[name] ?? null]));
      process.stdout.write(JSON.stringify({
        type: "RECORD", stream: "messages", key: "env", data: { seen },
        emitted_at: "2026-01-01T00:00:00.000Z",
      }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "DONE", status: "succeeded", records_emitted: 1 }) + "\\n");
    `,
  });
}

async function seenEnv(input: { env?: Record<string, string>; parent: boolean; verified: boolean }) {
  const harness = await startCollectorHarness({ priorState: {} });
  const saved = { ...process.env };
  try {
    if (input.parent) {
      Object.assign(process.env, CODE_LOADING_ENV);
    }
    const fixture = await writeEnvReportingConnector();
    await fileWalkRun({
      baseUrl: harness.url,
      ...(input.env ? { env: input.env } : {}),
      fixture,
      queuePath: await tempQueuePath(),
      runId: "env-1",
      ...(input.verified ? { verifiedDigest: WALK_DIGEST } : {}),
    });
    const [record] = harness.ingestedBatches.flatMap((batch) => batch.records ?? []);
    assert.ok(record, "the connector's record reached the server");
    return (record.data as { seen: Record<string, string | null> }).seen;
  } finally {
    for (const name of Object.keys(CODE_LOADING_ENV)) {
      if (saved[name] === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = saved[name];
      }
    }
    await harness.close();
  }
}

const NO_CODE_LOADING_ENV = Object.fromEntries(Object.keys(CODE_LOADING_ENV).map((name) => [name, null]));

test("a verified run does not inherit the variables that load other code from the collector's environment", async () => {
  assert.deepEqual(await seenEnv({ parent: true, verified: true }), NO_CODE_LOADING_ENV);
});

test("a verified run does not take those variables from the connector spec's environment either", async () => {
  assert.deepEqual(await seenEnv({ env: { ...CODE_LOADING_ENV }, parent: false, verified: true }), NO_CODE_LOADING_ENV);
});

test("a run that is not a verified release keeps its environment as it was", async () => {
  assert.deepEqual(await seenEnv({ parent: true, verified: false }), CODE_LOADING_ENV);
});

interface LocalCollectorBin {
  parseArgs: (argv: string[]) => unknown;
  prepareConnectorSpec: (
    options: unknown,
    install: (options: { installRoot: string; pin: unknown }) => Promise<{ directory: string; entrypoint: string }>
  ) => Promise<CollectorConnectorSpec>;
}

interface CollectionProfilesModule {
  installedCollectionProfile: (installRoot: string, pin: unknown) => { directory: string; entrypoint: string };
}

// The whole chain a production run takes: the release resolver prepares the
// spec for a bundled connector (verifying and attesting the release), and the
// runner resumes a stopped scan under it across syncs. The stand-in for the
// installer writes the fixture at the entry path the resolver computed.
test("a bundled connector prepared by the release resolver resumes a stopped scan across syncs", async () => {
  const root = await createTempDir("pdpp-profile-root-");
  const previousRoot = process.env.PDPP_COLLECTION_PROFILE_ROOT;
  process.env.PDPP_COLLECTION_PROFILE_ROOT = root;
  // The local collector's sources are loaded by variable path: this package's
  // type-check does not include that package's installer typings.
  const binPath = "../../local-collector/bin/pdpp-local-collector.ts";
  const profilesPath = "../../local-collector/src/managed/collection-profiles.ts";
  let bin: LocalCollectorBin;
  let profiles: CollectionProfilesModule;
  try {
    bin = (await import(binPath)) as LocalCollectorBin;
    profiles = (await import(profilesPath)) as CollectionProfilesModule;
  } finally {
    if (previousRoot === undefined) {
      delete process.env.PDPP_COLLECTION_PROFILE_ROOT;
    } else {
      process.env.PDPP_COLLECTION_PROFILE_ROOT = previousRoot;
    }
  }
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const walker = await readFile(await writeFileWalkingConnector(5), "utf8");
    const prepare = () =>
      bin.prepareConnectorSpec(
        bin.parseArgs([
          "run",
          "--base-url",
          harness.url,
          "--device-id",
          "device-1",
          "--device-token",
          "device-token",
          "--connection-id",
          "connection-1",
          "--connector",
          "codex",
        ]),
        async (options) => {
          const release = profiles.installedCollectionProfile(options.installRoot, options.pin);
          await mkdir(join(release.directory, "dist"), { recursive: true });
          await mkdir(join(release.directory, "profile"), { recursive: true });
          await writeFile(release.entrypoint, walker);
          await writeFile(
            join(release.directory, "profile", "collection-profile.json"),
            JSON.stringify({ protocol_capabilities: [], streams: [] })
          );
          return release;
        }
      );
    const queuePath = await tempQueuePath();
    const run = async (runId: string) => {
      const spec = await prepare();
      assert.ok(spec.verifiedRelease, "the resolver attested the bundled launch");
      return await runCollectorConnector({
        baseUrl: harness.url,
        batchSize: 2,
        connector: { ...spec, streams: ["messages", "sessions"] },
        deviceId: "device-1",
        deviceToken: "device-token",
        executionRoot: TEST_EXECUTION_ROOT,
        outboxPolicy: { maxEnqueuedBatchesPerRun: 2, retryBackoffMs: 0 },
        queuePath,
        runId,
        sourceInstanceId: "src-bundled",
      });
    };

    const first = await run("bundled-1");
    assert.equal(first.scanBudgetExceeded, true);
    const second = await run("bundled-2");
    assert.equal(second.skippedScanForBacklog, false);
    const third = await run("bundled-3");
    assert.equal(third.done?.status, "succeeded");
    assert.deepEqual(
      ingestedKeys(harness),
      Array.from({ length: 5 }, (_, file) => [`f${file}-0`, `f${file}-1`]).flat(),
      "every record reached the server once: the later syncs carried on instead of starting over"
    );
  } finally {
    await harness.close();
  }
});

// A launch that is not the verified one never resumes, and its open budget gap
// keeps it from rescanning from the start.
test("a launch that is not the verified one is not resumed, restarts once, and is then not rescanned", async () => {
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const queuePath = await tempQueuePath();
    const fixture = await writeFileWalkingConnector(5);

    await fileWalkRun({ baseUrl: harness.url, fixture, queuePath, runId: "walk-a", verifiedDigest: WALK_DIGEST });
    assert.deepEqual(ingestedKeys(harness), ["f0-0", "f0-1", "f1-0", "f1-1"]);

    const other = await fileWalkRun({
      args: [fixture, "--updated"],
      baseUrl: harness.url,
      fixture,
      queuePath,
      runId: "walk-b",
      verifiedDigest: WALK_DIGEST,
    });
    assert.equal(other.skippedScanForBacklog, false, "another launch is one explicit restart");
    assert.equal(other.scanBudgetExceeded, true);
    assert.deepEqual(
      ingestedKeys(harness),
      ["f0-0", "f0-1", "f1-0", "f1-1", "f0-0", "f0-1", "f1-0", "f1-1"],
      "it starts from the published state, not from the saved position"
    );
    const again = await fileWalkRun({
      args: [fixture, "--updated"],
      baseUrl: harness.url,
      fixture,
      queuePath,
      runId: "walk-c",
      verifiedDigest: WALK_DIGEST,
    });
    assert.equal(again.skippedScanForBacklog, true, "its own stop has no position, so it is not scanned again");
    assert.equal(ingestedKeys(harness).length, 8, "nothing more is queued");
  } finally {
    await harness.close();
  }
});

// A saved position is the scan's cursors for the data the same code read under
// one set of inputs. An input that changes which data it reads (its environment,
// the resources of a scoped run, the streams it backfills, where it runs) makes
// the cursors mean something else, so the scan starts over under the new inputs.
type WalkInputs = Partial<Parameters<typeof fileWalkRun>[0]>;
const CHANGED_INPUTS: ReadonlyArray<readonly [string, WalkInputs, WalkInputs]> = [
  ["its environment", { env: { ACCOUNT: "a" } }, { env: { ACCOUNT: "b" } }],
  ["the names in its environment", { env: { ACCOUNT_A: "x" } }, { env: { ACCOUNT_B: "x" } }],
  ["its resources", { resources: { messages: ["root-a"] } }, { resources: { messages: ["root-b"] } }],
  ["the streams it backfills", { streamsToBackfill: ["messages"] }, { streamsToBackfill: ["sessions"] }],
  ["its execution root", {}, { executionRoot: join(TEST_EXECUTION_ROOT, "..") }],
];

for (const [label, before, after] of CHANGED_INPUTS) {
  test(`a saved scan position is dropped when ${label} changed`, async () => {
    const harness = await startCollectorHarness({ priorState: {} });
    try {
      const queuePath = await tempQueuePath();
      const fixture = await writeFileWalkingConnector(5);
      const run = (runId: string, inputs: WalkInputs) =>
        fileWalkRun({ baseUrl: harness.url, fixture, queuePath, runId, verifiedDigest: WALK_DIGEST, ...inputs });

      await run("inputs-a", before);
      assert.deepEqual(ingestedKeys(harness), ["f0-0", "f0-1", "f1-0", "f1-1"]);
      const second = await run("inputs-b", after);
      assert.equal(second.skippedScanForBacklog, false, "the changed run is not blocked by the earlier stop");
      assert.deepEqual(
        ingestedKeys(harness).slice(4),
        ["f0-0", "f0-1", "f1-0", "f1-1"],
        "it starts over rather than from the cursor saved under other inputs"
      );
    } finally {
      await harness.close();
    }
  });
}

test("a saved scan position is kept when the inputs are the same, however the environment is ordered", async () => {
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const queuePath = await tempQueuePath();
    const fixture = await writeFileWalkingConnector(5);
    const run = (runId: string, env: Record<string, string>) =>
      fileWalkRun({ baseUrl: harness.url, env, fixture, queuePath, runId, verifiedDigest: WALK_DIGEST });
    await run("same-a", { ACCOUNT: "a", REGION: "eu" });
    await run("same-b", { ACCOUNT: "a", REGION: "eu" });
    assert.deepEqual(ingestedKeys(harness), ["f0-0", "f0-1", "f1-0", "f1-1", "f2-0", "f2-1", "f3-0", "f3-1"]);
  } finally {
    await harness.close();
  }
});

// A scan that cannot carry on from a saved position would start over, queue the
// same first batches and stop at the same place, for ever. The open budget gap
// keeps the next sync from scanning until the limit is raised.
test("a local script that is not a verified release is not rescanned from the start while its budget gap is open", async () => {
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const queuePath = await tempQueuePath();
    const fixture = await writeFileWalkingConnector(5);

    const first = await fileWalkRun({ baseUrl: harness.url, fixture, queuePath, runId: "walk-a" });
    assert.equal(first.scanBudgetExceeded, true);
    const second = await fileWalkRun({ baseUrl: harness.url, fixture, queuePath, runId: "walk-b" });
    assert.equal(second.skippedScanForBacklog, true, "the unverified scan is not started again");
    assert.deepEqual(ingestedKeys(harness), ["f0-0", "f0-1", "f1-0", "f1-1"], "no batch is queued twice");

    const gaps = new LocalDeviceOutbox({ path: queuePath }).listByKind({
      kind: "gap",
      sourceInstanceId: "src-file-walk",
    });
    assert.ok(
      gaps.some((gap) => JSON.stringify(gap.payload).includes("not a verified release")),
      "the budget gap says why the scan cannot carry on"
    );

    // Raising the limit lets the scan run, and it finishes.
    const raised = await fileWalkRun({ baseUrl: harness.url, budget: 20, fixture, queuePath, runId: "walk-c" });
    assert.equal(raised.skippedScanForBacklog, false);
    assert.equal(raised.done?.status, "succeeded");
  } finally {
    await harness.close();
  }
});

test("a local script with a supplied digest string is not rescanned from the start while its budget gap is open", async () => {
  // Any caller can put a digest in the spec. Only a release the resolver verified
  // names immutable code, so a digest string alone is not permission to resume.
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const queuePath = await tempQueuePath();
    const fixture = await writeFileWalkingConnector(5);
    const run = (runId: string) =>
      fileWalkRun({ artifactDigest: WALK_DIGEST, baseUrl: harness.url, fixture, queuePath, runId });

    await run("walk-a");
    const second = await run("walk-b");
    assert.equal(second.skippedScanForBacklog, true);
    assert.deepEqual(
      ingestedKeys(harness),
      ["f0-0", "f0-1", "f1-0", "f1-1"],
      "a digest nobody verified does not resume"
    );
  } finally {
    await harness.close();
  }
});

// A verified release resumes only from a position it saved. One that stopped
// before its connector emitted any STATE has none, so a second scan would start
// from the published state and stop at the same place: the gap blocks it.
test("a verified release that stopped with no saved position is not rescanned from the start", async () => {
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const queuePath = await tempQueuePath();
    const fixture = await writeFixtureConnector({
      script: `
        await new Promise((r) => process.stdin.once("data", r));
        for (let i = 0; i < 12; i++) {
          process.stdout.write(JSON.stringify({
            type: "RECORD", stream: "messages", key: "f" + i + "-0", data: { file: i, i: 0 },
            emitted_at: "2026-01-01T00:00:00.000Z",
          }) + "\\n");
        }
        process.stdout.write(JSON.stringify({ type: "DONE", status: "succeeded", records_emitted: 12 }) + "\\n");
      `,
    });
    const run = (runId: string) =>
      fileWalkRun({ baseUrl: harness.url, fixture, queuePath, runId, verifiedDigest: WALK_DIGEST });

    const first = await run("nostate-a");
    assert.equal(first.scanBudgetExceeded, true);
    assert.deepEqual(
      new LocalDeviceOutbox({ path: queuePath }).readScanProgress({
        scope: collectorScopeFingerprint(null),
        sourceInstanceId: "src-file-walk",
      })?.cursors,
      {},
      "the stop is recorded, with no position to resume from"
    );
    const queued = ingestedKeys(harness).length;
    const second = await run("nostate-b");
    assert.equal(second.skippedScanForBacklog, true, "nothing to resume from, so the scan is not started again");
    assert.equal(ingestedKeys(harness).length, queued, "no batch is queued twice");
  } finally {
    await harness.close();
  }
});

test("a changed basis with no STATE restarts once, then does not repeat the same prefix", async () => {
  // Basis A saved a position. The run now has basis B (another environment), stops before
  // any STATE, and writes its own row. The two syncs after it are blocked, not repeated.
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const queuePath = await tempQueuePath();
    const walking = await writeFileWalkingConnector(5);
    await fileWalkRun({
      baseUrl: harness.url,
      env: { WALK_ACCOUNT: "a" },
      fixture: walking,
      queuePath,
      runId: "ab-a",
      verifiedDigest: WALK_DIGEST,
    });
    const silent = await writeFixtureConnector({
      script: `
        await new Promise((r) => process.stdin.once("data", r));
        for (let i = 0; i < 12; i++) {
          process.stdout.write(JSON.stringify({
            type: "RECORD", stream: "messages", key: "f" + i + "-0", data: { file: i, i: 0 },
            emitted_at: "2026-01-01T00:00:00.000Z",
          }) + "\\n");
        }
        process.stdout.write(JSON.stringify({ type: "DONE", status: "succeeded", records_emitted: 12 }) + "\\n");
      `,
    });
    const runB = (runId: string) =>
      fileWalkRun({
        baseUrl: harness.url,
        env: { WALK_ACCOUNT: "b" },
        fixture: silent,
        queuePath,
        runId,
        verifiedDigest: WALK_DIGEST,
      });
    const restart = await runB("ab-b");
    assert.equal(restart.skippedScanForBacklog, false, "the changed basis gets one explicit restart");
    assert.equal(restart.scanBudgetExceeded, true);
    const queued = ingestedKeys(harness).length;
    assert.equal((await runB("ab-c")).skippedScanForBacklog, true, "the first retry does not scan again");
    assert.equal((await runB("ab-d")).skippedScanForBacklog, true, "the second retry does not scan again");
    assert.equal(ingestedKeys(harness).length, queued, "no later sync queues the prefix again");
  } finally {
    await harness.close();
  }
});

/** Run syncs one after another until one finishes its scan, at most six. */
async function untilFinished(
  sync: (attempt: number) => Promise<{ done: { status?: string } | null }>,
  attempt = 0
): Promise<boolean> {
  if (attempt >= 6) {
    return false;
  }
  return (await sync(attempt)).done?.status === "succeeded" || (await untilFinished(sync, attempt + 1));
}

test("two scopes of one source do not clear or block each other", async () => {
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const queuePath = await tempQueuePath();
    const fixture = await writeFileWalkingConnector(5);
    const broad = (runId: string) =>
      fileWalkRun({ baseUrl: harness.url, fixture, queuePath, runId, verifiedDigest: WALK_DIGEST });
    const narrow = (runId: string) =>
      fileWalkRun({
        baseUrl: harness.url,
        fixture,
        queuePath,
        runId,
        scope: { source_roots: ["/narrow"] },
        verifiedDigest: WALK_DIGEST,
      });
    const progress = (scope: ReturnType<typeof collectorScopeFingerprint>) =>
      new LocalDeviceOutbox({ path: queuePath }).readScanProgress({ scope, sourceInstanceId: "src-file-walk" });
    const broadScope = collectorScopeFingerprint(null);
    const narrowScope = collectorScopeFingerprint({ source_roots: ["/narrow"] });

    const b1 = await broad("alt-b1");
    assert.equal(b1.scanBudgetExceeded, true);
    const saved = progress(broadScope);
    assert.ok(saved && Object.keys(saved.cursors).length > 0, "the broad scan saved a position");
    const n1 = await narrow("alt-n1");
    assert.equal(n1.skippedScanForBacklog, false, "a narrow scan is not blocked by the broad scan's stop");
    assert.deepEqual(progress(broadScope), saved, "the narrow scan leaves the broad row alone");
    assert.ok(progress(narrowScope), "the narrow scan wrote its own row");
    // The narrow scan finishes on its own. It recovers its own budget gap and leaves the broad one.
    assert.equal(await untilFinished((i) => narrow(`alt-n-${i}`)), true, "the narrow scan finishes");
    const gapBoundaries = () =>
      new LocalDeviceOutbox({ path: queuePath })
        .listByKind({ kind: "gap", sourceInstanceId: "src-file-walk" })
        .map((item) => (item.payload as { streamBoundary?: string }).streamBoundary);
    assert.ok(
      gapBoundaries().includes(scanScopeBoundary(broadScope)),
      "the broad scope's gap stays after the narrow scan"
    );
    assert.ok(!gapBoundaries().includes(scanScopeBoundary(narrowScope)), "the narrow scope's own gap is recovered");
    assert.deepEqual(progress(broadScope), saved, "the narrow scan's finish leaves the broad row alone");
    // The broad scan carries on from its own position until it finishes.
    const b2 = await broad("alt-b2");
    assert.equal(b2.skippedScanForBacklog, false);
    assert.equal(await untilFinished((i) => broad(`alt-b-${i}`)), true, "the broad scan carries on and finishes");
    assert.equal(progress(broadScope), null, "the finished broad scan cleared its own row");
  } finally {
    await harness.close();
  }
});

test("a typed narrow success leaves the broader budget gap open", async () => {
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const queuePath = await tempQueuePath();
    const broad = await writeFileWalkingConnector(5);
    await fileWalkRun({
      baseUrl: harness.url,
      fixture: broad,
      queuePath,
      runId: "typed-broad",
      verifiedDigest: WALK_DIGEST,
    });
    const narrow = await writeFixtureConnector({
      script: `
      let buf = "";
      await new Promise((r) => process.stdin.on("data", (c) => { buf += c; if (buf.includes("\\n")) r(); }));
      const start = JSON.parse(buf.split("\\n")[0]);
      process.stdout.write(JSON.stringify({ type: "DONE", status: "succeeded", records_emitted: 0,
        coverage: { version: 1, collection_scope: start.collection_scope, streams: [
          { stream: "messages", scoped: true, stores: [{ store: "messages", status: "collected" }] },
          { stream: "sessions", scoped: true, stores: [{ store: "sessions", status: "collected" }] }
        ] } }) + "\\n");
    `,
    });
    const result = await fileWalkRun({
      baseUrl: harness.url,
      fixture: narrow,
      queuePath,
      runId: "typed-narrow",
      scope: { source_roots: ["/narrow"] },
      typedCoverage: true,
    });
    assert.equal(result.done?.status, "succeeded");
    assert.ok(
      harness.terminalCommits.some(
        (commit) => Array.isArray(commit.terminal_facts) && commit.terminal_facts.length > 0
      ),
      "typed coverage committed"
    );
    const gaps = new LocalDeviceOutbox({ path: queuePath }).listByKind({
      kind: "gap",
      sourceInstanceId: "src-file-walk",
    });
    assert.ok(
      gaps.some(
        (gap) =>
          (gap.payload as { streamBoundary?: string }).streamBoundary ===
          scanScopeBoundary(collectorScopeFingerprint(null))
      )
    );
  } finally {
    await harness.close();
  }
});

for (const mode of ["zero", "cycle"] as const) {
  test(`persisted ${mode} cursor cannot repeat a tried position`, async () => {
    const harness = await startCollectorHarness({ priorState: {} });
    try {
      const queuePath = await tempQueuePath();
      const fixture = await writeFixtureConnector({
        script: `
        let buf = "";
        await new Promise((r) => process.stdin.on("data", (c) => { buf += c; if (buf.includes("\\n")) r(); }));
        const start = JSON.parse(buf.split("\\n")[0]);
        const cursor = ${mode === "zero" ? 'JSON.parse("-0")' : '(start.state?.messages === "A" ? "B" : "A")'};
        for (let i = 0; i < 12; i++) {
          process.stdout.write(JSON.stringify({ type: "RECORD", stream: "messages", key: "f" + i,
            data: { file: i, i: 0 }, emitted_at: "2026-01-01T00:00:00.000Z" }) + "\\n");
          if (i === 1) process.stdout.write('{"type":"STATE","stream":"messages","cursor":' + (${mode === "zero" ? '"-0"' : "JSON.stringify(cursor)"}) + '}\\n');
        }
        process.stdout.write(JSON.stringify({ type: "DONE", status: "succeeded", records_emitted: 12 }) + "\\n");
      `,
      });
      const run = (runId: string) =>
        fileWalkRun({ baseUrl: harness.url, fixture, queuePath, runId, verifiedDigest: WALK_DIGEST });
      await run(`${mode}-1`);
      await run(`${mode}-2`);
      if (mode === "cycle") {
        await run(`${mode}-3`);
      }
      const row = new LocalDeviceOutbox({ path: queuePath }).readScanProgress({
        scope: collectorScopeFingerprint(null),
        sourceInstanceId: "src-file-walk",
      });
      assert.deepEqual(row?.cursors, {});
      assert.equal((await run(`${mode}-blocked`)).skippedScanForBacklog, true);
    } finally {
      await harness.close();
    }
  });
}

test("a repeated cursor blocks the next scan", async () => {
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const queuePath = await tempQueuePath();
    const fixture = await writeFixtureConnector({
      script: `
      await new Promise((r) => process.stdin.once("data", r));
      for (let i = 0; i < 12; i++) {
        process.stdout.write(JSON.stringify({ type: "RECORD", stream: "messages", key: "f" + i,
          data: { file: i, i: 0 }, emitted_at: "2026-01-01T00:00:00.000Z" }) + "\\n");
        if (i === 1) process.stdout.write(JSON.stringify({ type: "STATE", stream: "messages", cursor: { nested: [1, 2] } }) + "\\n");
      }
      process.stdout.write(JSON.stringify({ type: "DONE", status: "succeeded", records_emitted: 12 }) + "\\n");
    `,
    });
    const run = (runId: string) =>
      fileWalkRun({ baseUrl: harness.url, fixture, queuePath, runId, verifiedDigest: WALK_DIGEST });
    assert.equal((await run("repeat-a")).scanBudgetExceeded, true);
    assert.equal((await run("repeat-b")).scanBudgetExceeded, true);
    const row = new LocalDeviceOutbox({ path: queuePath }).readScanProgress({
      scope: collectorScopeFingerprint(null),
      sourceInstanceId: "src-file-walk",
    });
    assert.deepEqual(row?.cursors, {});
    assert.equal((await run("repeat-c")).skippedScanForBacklog, true);
  } finally {
    await harness.close();
  }
});

// The basis hashes the environment the child receives, restricted to the names the spec sets, the
// verified profile declares, and the OS location set. A change to a declared name in the collector's
// own environment restarts the scan; a change to a name nothing declares does not (the documented limit).
for (const [label, name, declared, restarts] of [
  ["a name the profile declares", "WALK_PROFILE_ROOT", true, true],
  ["an OS location", "XDG_DATA_HOME", false, true],
  ["a name no profile declares", "WALK_UNDECLARED", false, false],
] as const) {
  test(`a change to ${label} in the collector's environment ${restarts ? "restarts" : "does not restart"} a stopped scan`, async () => {
    const harness = await startCollectorHarness({ priorState: {} });
    const previous = process.env[name];
    try {
      const queuePath = await tempQueuePath();
      const fixture = await writeFileWalkingConnector(5);
      const run = (runId: string) =>
        fileWalkRun({
          baseUrl: harness.url,
          fixture,
          queuePath,
          resumeInputEnvNames: declared ? [name] : [],
          runId,
          verifiedDigest: WALK_DIGEST,
        });
      process.env[name] = "one";
      await run("pe-a");
      process.env[name] = "two";
      const before = ingestedKeys(harness).length;
      await run("pe-b");
      const keys = ingestedKeys(harness).slice(before);
      assert.deepEqual(
        keys,
        restarts ? ["f0-0", "f0-1", "f1-0", "f1-1"] : ["f2-0", "f2-1", "f3-0", "f3-1"],
        restarts ? "the scan starts over" : "the scan resumes"
      );
    } finally {
      if (previous === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = previous;
      }
      await harness.close();
    }
  });
}

test("a saved scan position is reused only under the digest it was saved under", async () => {
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const queuePath = await tempQueuePath();
    const fixture = await writeFileWalkingConnector(5);

    await fileWalkRun({ baseUrl: harness.url, fixture, queuePath, runId: "d-a", verifiedDigest: WALK_DIGEST });
    await fileWalkRun({ baseUrl: harness.url, fixture, queuePath, runId: "d-b", verifiedDigest: WALK_DIGEST });
    assert.deepEqual(ingestedKeys(harness).slice(4), ["f2-0", "f2-1", "f3-0", "f3-1"], "the same digest resumes");

    const before = ingestedKeys(harness).length;
    await fileWalkRun({
      baseUrl: harness.url,
      fixture,
      queuePath,
      runId: "d-c",
      verifiedDigest: `sha256:${"b".repeat(64)}`,
    });
    assert.deepEqual(
      ingestedKeys(harness).slice(before),
      ["f0-0", "f0-1", "f1-0", "f1-1"],
      "another release starts the scan over"
    );
  } finally {
    await harness.close();
  }
});

test("a finished scan whose checkpoint could not be published leaves no position for the next sync", async () => {
  // The state write fails, as it does when the process dies between a finished
  // scan and its published checkpoint. The server state is then unchanged, so a
  // position left behind would still match it and a later sync would resume from
  // the tail of a scan that already finished.
  const harness = await startCollectorHarness({ priorState: {}, stateWriteStatus: 500 });
  try {
    const queuePath = await tempQueuePath();
    const fixture = await writeFileWalkingConnector(5);
    const run = (runId: string) =>
      fileWalkRun({ baseUrl: harness.url, fixture, queuePath, runId, verifiedDigest: WALK_DIGEST });
    const savedPositions = () => {
      const db = new DatabaseSync(queuePath);
      try {
        return Number((db.prepare("SELECT COUNT(*) AS n FROM local_device_scan_progress").get() as { n: number }).n);
      } finally {
        db.close();
      }
    };

    await run("walk-1");
    await run("walk-2");
    assert.equal(savedPositions(), 1, "a stopped scan saves its position");
    const third = await run("walk-3");
    assert.equal(third.done?.status, "succeeded", "the scan finished");
    assert.equal(third.flushedState, null, "its checkpoint was not published");
    assert.equal(savedPositions(), 0, "the finished scan's position is gone although its checkpoint is not published");
  } finally {
    await harness.close();
  }
});

test("runCollectorConnector defers checkpoint until every streamed record batch is acknowledged", async () => {
  // Emit 60 records (3 batches of 20) and STATE. Ingest fails for every
  // batch this pass, so even though some batches stream successfully to
  // the outbox before the child exits, the checkpoint must NOT advance.
  const harness = await startCollectorHarness({
    ingestFailureMode: "always-503",
    priorState: {},
  });
  try {
    const queuePath = await tempQueuePath();
    const fixture = await writeFixtureConnector({
      script: `
        let buf = "";
        await new Promise((r) => process.stdin.on("data", (c) => {
          buf += c;
          if (buf.includes("\\n")) r();
        }));
        for (let i = 0; i < 60; i++) {
          process.stdout.write(JSON.stringify({
            type: "RECORD",
            stream: "messages",
            key: "m-" + i,
            data: { id: "m-" + i },
            emitted_at: new Date().toISOString(),
          }) + "\\n");
        }
        process.stdout.write(JSON.stringify({
          type: "STATE",
          stream: "messages",
          cursor: "m-60",
        }) + "\\n");
        process.stdout.write(JSON.stringify({
          type: "DONE",
          status: "succeeded",
          records_emitted: 60,
        }) + "\\n");
      `,
    });

    const result = await runCollectorConnector({
      baseUrl: harness.url,
      batchSize: 20,
      connector: {
        args: [fixture],
        command: "node",
        connector_id: "fixture-streaming-defer-checkpoint",
        protocol_capabilities: [],
        runtime_requirements: { bindings: {} },
        streams: ["messages"],
      },
      deviceId: "device-1",
      deviceToken: "device-token",
      executionRoot: TEST_EXECUTION_ROOT,
      outboxPolicy: { maxDrainDurationMs: 100, retryBackoffMs: 60_000 },
      queuePath,
      sourceInstanceId: "src-1",
    });

    assert.equal(result.enqueuedBatches, 3);
    assert.equal(result.sentBatches, 0);
    assert.equal(result.flushedState, null);
    assert.equal(result.statePutFailed, false);
    // Three durable record_batch rows plus one deferred terminal run record
    // (carrying the checkpoint) must remain in the outbox. With the backoff
    // override, only the record rows are in the retrying subset.
    assert.equal(result.outboxSummary.ready, 4);
    assert.equal(result.outboxSummary.retrying, 3);
    assert.equal(result.outboxSummary.deadLetter, 0);
    const verify = new LocalDeviceOutbox({ path: queuePath });
    try {
      const checkpointRows = verify
        .list({ sourceInstanceId: "src-1" })
        .filter((item) => item.kind === "terminal_run_commit");
      assert.equal(checkpointRows.length, 1, "completed scan checkpoint must be durable even while records retry");
      assert.equal(checkpointRows[0]?.status, "ready");
    } finally {
      verify.close();
    }
    // Server saw no checkpoint — the durable checkpoint must not be sent
    // before the record batches it summarizes are acknowledged.
    assert.equal(harness.stateOps.filter((op) => op.method === "PUT").length, 0);
    assert.equal(harness.terminalCommits.length, 0);
  } finally {
    await harness.close();
  }
});

test("drainCollectorOutbox blocks checkpoint behind retry-delayed predecessors by insert order", async () => {
  const fixedClock = () => new Date("2026-05-20T12:00:00.000Z");
  const outbox = new LocalDeviceOutbox({
    clock: fixedClock,
    path: await tempQueuePath(),
  });
  try {
    const record = outbox.enqueue({
      id: "zzzz-record-predecessor",
      kind: "record_batch",
      payload: {
        batchId: "batch-1",
        batchSeq: 1,
        connectorId: "fixture-checkpoint-order",
        deviceId: "device-1",
        records: [],
        sourceInstanceId: "src-order",
      },
      sourceInstanceId: "src-order",
    });
    const [claim] = outbox.claimReady({
      holder: "seed",
      leaseMs: 60_000,
      sourceInstanceId: "src-order",
    });
    assert.equal(claim?.id, record.id);
    outbox.failRetryable({
      error: "temporary ingest failure",
      holder: "seed",
      id: record.id,
      leaseEpoch: claim.lease_epoch,
      retryBackoffMs: 60_000,
    });

    const checkpoint = outbox.enqueue({
      id: "aaaa-checkpoint-successor",
      kind: "checkpoint",
      payload: {
        connectorId: "fixture-checkpoint-order",
        sourceInstanceId: "src-order",
        state: { messages: "m-final" },
      },
      sourceInstanceId: "src-order",
    });
    assert.equal(record.created_at, checkpoint.created_at, "test must cover same-timestamp ordering");
    assert.ok(record.id > checkpoint.id, "test must cover the lexicographic ordering hazard");
    assert.ok(record.insert_order < checkpoint.insert_order, "outbox insert order must reflect semantic order");

    const putCalls: unknown[] = [];
    const client: Pick<LocalDeviceClient, "ackLocalCollectorGap" | "ingestBatch" | "putSourceInstanceState"> = {
      ackLocalCollectorGap() {
        return Promise.reject(new Error("must not ack gaps"));
      },
      ingestBatch() {
        return Promise.reject(new Error("retry-delayed predecessor must not be ready"));
      },
      putSourceInstanceState(request) {
        putCalls.push(request);
        return Promise.resolve({
          connector_instance_id: "cin-order",
          device_id: "device-1",
          object: "device_source_instance_state",
          source_instance_id: request.sourceInstanceId,
          state: request.state,
          updated_at: "2026-05-20T12:00:00.000Z",
        });
      },
    };

    const result = await drainCollectorOutbox({
      client,
      connectorId: "fixture-checkpoint-order",
      holderId: "drain",
      outbox,
      policy: {
        drainBatchSize: 1,
        leaseMs: 60_000,
        maxAttempts: 3,
        maxDrainDurationMs: 60_000,
        maxDrainIterations: 4,
        maxEnqueuedBatchesPerRun: 10_000,
        maxQueueDepth: 10_000,
        maxRetryAfterMs: 60_000,
        retryBackoffMs: 1,
      },
      sourceInstanceId: "src-order",
    });

    assert.equal(result.sent, 0);
    assert.equal(putCalls.length, 0, "checkpoint must not advance before retry-delayed predecessor succeeds");
    assert.equal(outbox.get(checkpoint.id)?.status, "ready");
  } finally {
    outbox.close();
  }
});

test("runCollectorConnector persists complete-scan checkpoint across undrained backlog before next scan", async () => {
  let ingestShouldFail = true;
  const harness = await startTogglableHarness({
    ingestHandler: () => (ingestShouldFail ? "fail" : "ok"),
    priorState: { messages: "m-old" },
  });
  try {
    const queuePath = await tempQueuePath();
    const pass1Fixture = await writeFixtureConnector({
      script: `
        let buf = "";
        await new Promise((r) => process.stdin.on("data", (c) => {
          buf += c;
          if (buf.includes("\\n")) r();
        }));
        for (let i = 0; i < 30; i++) {
          process.stdout.write(JSON.stringify({
            type: "RECORD",
            stream: "messages",
            key: "m-" + i,
            data: { id: "m-" + i, pass: 1 },
            emitted_at: new Date().toISOString(),
          }) + "\\n");
        }
        process.stdout.write(JSON.stringify({
          type: "STATE",
          stream: "messages",
          cursor: "m-30",
        }) + "\\n");
        process.stdout.write(JSON.stringify({
          type: "DONE",
          status: "succeeded",
          records_emitted: 30,
        }) + "\\n");
      `,
    });
    const baseConfig = {
      baseUrl: harness.url,
      batchSize: 10,
      connector: {
        args: [pass1Fixture],
        command: "node",
        connector_id: "fixture-durable-checkpoint-backlog",
        protocol_capabilities: [],
        runtime_requirements: { bindings: {} },
        streams: ["messages"],
      },
      deviceId: "device-1",
      deviceToken: "device-token",
      executionRoot: TEST_EXECUTION_ROOT,
      queuePath,
      sourceInstanceId: "src-1",
    } as const;

    const pass1 = await runCollectorConnector({
      ...baseConfig,
      // Leave the failed record batches durable and immediately ready for
      // pass 2; the next scan should prove checkpoint replay, not timer jitter.
      outboxPolicy: { maxDrainIterations: 1, retryBackoffMs: 0 },
    });
    assert.equal(pass1.scanBudgetExceeded, false);
    assert.equal(pass1.enqueuedBatches, 3);
    assert.equal(pass1.flushedState, null);
    assert.equal(harness.stateOps.filter((op) => op.method === "PUT").length, 0);
    assert.equal(harness.terminalCommits.length, 0);

    const afterPass1 = new LocalDeviceOutbox({ path: queuePath });
    try {
      const items = afterPass1.list({ sourceInstanceId: "src-1" });
      assert.equal(items.filter((item) => item.kind === "record_batch").length, 3);
      const checkpoints = items.filter((item) => item.kind === "terminal_run_commit");
      assert.equal(checkpoints.length, 1);
      assert.equal(checkpoints[0]?.status, "ready");
      assert.deepEqual((checkpoints[0]?.payload as { state_delta?: unknown } | undefined)?.state_delta, {
        messages: "m-30",
      });
    } finally {
      afterPass1.close();
    }

    ingestShouldFail = false;
    const eventsBeforePass2 = harness.events.length;
    const pass2Fixture = await writeFixtureConnector({
      script: `
        let buf = "";
        await new Promise((r) => process.stdin.on("data", (c) => {
          buf += c;
          if (buf.includes("\\n")) r();
        }));
        const start = JSON.parse(buf.split("\\n")[0]);
        process.stdout.write(JSON.stringify({
          type: "RECORD",
          stream: "messages",
          key: "pass-2-observed-prior",
          data: { observed_prior: start.state?.messages ?? null },
          emitted_at: new Date().toISOString(),
        }) + "\\n");
        process.stdout.write(JSON.stringify({
          type: "DONE",
          status: "succeeded",
          records_emitted: 1,
        }) + "\\n");
      `,
    });

    const pass2 = await runCollectorConnector({
      ...baseConfig,
      connector: { ...baseConfig.connector, args: [pass2Fixture] },
      outboxPolicy: { retryBackoffMs: 0 },
    });

    assert.deepEqual(pass2.priorState, { messages: "m-30" });
    assert.equal(harness.ingestedBatches.at(-1)?.records?.[0]?.data?.observed_prior, "m-30");
    const pass2Events = harness.events.slice(eventsBeforePass2).map((event) => event.label);
    const pass2DataEvents = pass2Events.filter((event) => event !== "heartbeat");
    assert.deepEqual(
      pass2DataEvents.slice(0, 5),
      ["ingest:ok", "ingest:ok", "ingest:ok", "terminal:commit", "state:GET"],
      `expected pass 2 to drain records, then checkpoint, then read state; saw ${pass2Events.join(",")}`
    );
  } finally {
    await harness.close();
  }
});

test("runCollectorConnector leaves streamed batches durable when the child fails mid-stream and does not advance the checkpoint", async () => {
  // Emit two full batches' worth of records, then exit non-zero before
  // emitting STATE or DONE. The runner must throw, but the already-
  // streamed batches must remain in the outbox as retryable work, and
  // no checkpoint may have been enqueued.
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const queuePath = await tempQueuePath();
    const fixture = await writeFixtureConnector({
      script: `
        let buf = "";
        await new Promise((r) => process.stdin.on("data", (c) => {
          buf += c;
          if (buf.includes("\\n")) r();
        }));
        for (let i = 0; i < 40; i++) {
          process.stdout.write(JSON.stringify({
            type: "RECORD",
            stream: "messages",
            key: "m-" + i,
            data: { id: "m-" + i },
            emitted_at: new Date().toISOString(),
          }) + "\\n");
        }
        // Flush stdout so the runner observes the batches before we exit.
        await new Promise((r) => process.stdout.write("", () => r(undefined)));
        process.stderr.write("synthetic mid-stream failure\\n");
        process.exit(9);
      `,
    });

    await assert.rejects(
      () =>
        runCollectorConnector({
          baseUrl: harness.url,
          batchSize: 20,
          connector: {
            args: [fixture],
            command: "node",
            connector_id: "fixture-streaming-mid-failure",
            protocol_capabilities: [],
            runtime_requirements: { bindings: {} },
            streams: ["messages"],
          },
          deviceId: "device-1",
          deviceToken: "device-token",
          executionRoot: TEST_EXECUTION_ROOT,
          outboxPolicy: { retryBackoffMs: 60_000 },
          queuePath,
          sourceInstanceId: "src-1",
        }),
      /fixture-streaming-mid-failure connector exited 9/
    );

    // Reopen the outbox after the runner closed it — the two streamed
    // batches must still be there, available for the next runner pass.
    const outbox = new LocalDeviceOutbox({ path: queuePath });
    try {
      const items = outbox.list({ sourceInstanceId: "src-1" });
      // No checkpoint row was enqueued because STATE never reached the runner.
      assert.equal(
        items.filter((item) => item.kind === "checkpoint" || item.kind === "terminal_run_commit").length,
        0,
        "checkpoint must not be enqueued when child fails mid-stream"
      );
      assert.equal(items.filter((item) => item.kind === "record_batch").length, 2);
      // A gap row is durably persisted alongside the streamed batches so
      // partial coverage stays first-class. Both record_batch rows and the
      // gap row are pending — the next runner pass sees them all.
      assert.equal(items.filter((item) => item.kind === "gap").length, 1);
      const summary = outbox.summary({ sourceInstanceId: "src-1" });
      assert.equal(summary.ready, 3, `expected 2 record batches + 1 gap row, got ${JSON.stringify(summary)}`);
    } finally {
      outbox.close();
    }
    assert.equal(harness.stateOps.filter((op) => op.method === "PUT").length, 0);
    assert.equal(harness.terminalCommits.length, 0);
  } finally {
    await harness.close();
  }
});

test("runCollectorConnector corrects the heartbeat off 'starting' to an outbox-derived status when the child fails mid-stream", async () => {
  // Regression for the codex collector stuck at "starting": the run emits a
  // "starting" heartbeat before streaming, then the child fails mid-stream and
  // the run throws BEFORE the final heartbeat. Without a corrective heartbeat
  // the last persisted status stays "starting" forever even though the
  // collector keeps delivering across runs. The runner must instead leave a
  // status derived from the durable outbox: here two streamed batches are left
  // pending (undrained), so the honest terminal status is "retrying", never
  // "starting".
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const queuePath = await tempQueuePath();
    const fixture = await writeFixtureConnector({
      script: `
        let buf = "";
        await new Promise((r) => process.stdin.on("data", (c) => {
          buf += c;
          if (buf.includes("\\n")) r();
        }));
        for (let i = 0; i < 40; i++) {
          process.stdout.write(JSON.stringify({
            type: "RECORD",
            stream: "messages",
            key: "m-" + i,
            data: { id: "m-" + i },
            emitted_at: new Date().toISOString(),
          }) + "\\n");
        }
        await new Promise((r) => process.stdout.write("", () => r(undefined)));
        process.stderr.write("synthetic mid-stream failure\\n");
        process.exit(9);
      `,
    });

    await assert.rejects(
      () =>
        runCollectorConnector({
          baseUrl: harness.url,
          batchSize: 20,
          connector: {
            args: [fixture],
            command: "node",
            connector_id: "fixture-mid-stream-heartbeat",
            protocol_capabilities: [],
            runtime_requirements: { bindings: {} },
            streams: ["messages"],
          },
          deviceId: "device-1",
          deviceToken: "device-token",
          executionRoot: TEST_EXECUTION_ROOT,
          outboxPolicy: { retryBackoffMs: 60_000 },
          queuePath,
          sourceInstanceId: "src-1",
        }),
      /fixture-mid-stream-heartbeat connector exited 9/
    );

    const startingCount = harness.heartbeats.filter((h) => h.status === "starting").length;
    assert.ok(startingCount >= 1, "the run must still emit the initial 'starting' heartbeat");
    const last = harness.heartbeats.at(-1);
    assert.equal(
      last?.status,
      "blocked",
      `a delivered failure gap must stay blocking until committed coverage STATE recovery; saw ${harness.heartbeats
        .map((h) => h.status)
        .join(",")}`
    );
    // Two streamed record batches plus the durable connector_child_failure gap
    // row the runner persists for partial coverage all remain pending.
    assert.equal(
      last?.records_pending,
      3,
      "two streamed batches and one gap row remain pending after the mid-stream failure"
    );
  } finally {
    await harness.close();
  }
});

test("runCollectorConnector leaves a failure gap when prior backlog drains but the child fails before streaming", async () => {
  // Faithful reproduction of the live codex collector: an earlier pass left
  // record batches in the durable outbox, this pass's pre-scan drain delivers
  // them successfully (the source is healthily delivering), and then the child
  // fails before emitting any record of its own. The prior backlog may drain,
  // but this failed scan must create a durable gap: a quiet old outbox cannot
  // recover an incomplete new inventory.
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const queuePath = await tempQueuePath();
    const seedOutbox = new LocalDeviceOutbox({ path: queuePath });
    try {
      const records = transformRecordsToCollectorEnvelopes({
        batchId: "prior-backlog-1",
        batchSeq: 1,
        connectorId: "codex",
        deviceId: "device-1",
        messages: [
          {
            data: { id: "prior-1" },
            emitted_at: "2026-06-01T00:00:00.000Z",
            key: "prior-1",
            stream: "sessions",
            type: "RECORD",
          },
        ],
        sourceInstanceId: "src-1",
      });
      seedOutbox.enqueue({
        id: buildLocalDeviceOutboxId({
          kind: "record_batch",
          parts: ["prior-backlog-1"],
          sourceInstanceId: "src-1",
        }),
        kind: "record_batch",
        payload: {
          batchId: "prior-backlog-1",
          batchSeq: 1,
          connectorId: "codex",
          deviceId: "device-1",
          records,
          sourceInstanceId: "src-1",
        },
        sourceInstanceId: "src-1",
      });
    } finally {
      seedOutbox.close();
    }

    // Child fails immediately after START without emitting any record, so the
    // backlog the pre-scan drain cleared is the only outbox state.
    const fixture = await writeFixtureConnector({
      script: `
        let buf = "";
        await new Promise((r) => process.stdin.on("data", (c) => {
          buf += c;
          if (buf.includes("\\n")) r();
        }));
        process.stderr.write("synthetic startup failure after backlog drain\\n");
        process.exit(7);
      `,
    });

    await assert.rejects(
      () =>
        runCollectorConnector({
          baseUrl: harness.url,
          connector: {
            args: [fixture],
            command: "node",
            connector_id: "codex",
            protocol_capabilities: [],
            runtime_requirements: { bindings: {} },
            streams: ["sessions"],
          },
          deviceId: "device-1",
          deviceToken: "device-token",
          executionRoot: TEST_EXECUTION_ROOT,
          queuePath,
          sourceInstanceId: "src-1",
        }),
      /codex connector exited 7/
    );

    // The seeded backlog was delivered by the pre-scan drain.
    assert.equal(harness.ingestedBatches.length, 1, "pre-scan drain must deliver the prior backlog");
    const last = harness.heartbeats.at(-1);
    assert.equal(
      last?.status,
      "blocked",
      `a failed scan must stay blocked until committed coverage STATE recovery; saw ${harness.heartbeats
        .map((h) => h.status)
        .join(",")}`
    );
    assert.equal(last?.records_pending, 1, "the failed scan's recovery gap remains pending after the pre-scan drain");
  } finally {
    await harness.close();
  }
});

/** Durable gap rows for one source instance, read back from the outbox file. */
function readGapRows(queuePath: string, sourceInstanceId = "src-1") {
  const outbox = new LocalDeviceOutbox({ path: queuePath });
  try {
    return outbox.listByKind({ kind: "gap", sourceInstanceId });
  } finally {
    outbox.close();
  }
}

/** One pass of source `src-1`. The fixture is spawned only if the pass reaches its scan. */
function failureGapPassConfig(input: {
  baseUrl: string;
  connectorId: string;
  fixture: string;
  negotiateCoverage?: boolean;
  queuePath: string;
  runId: string;
}) {
  return {
    baseUrl: input.baseUrl,
    connector: {
      args: [input.fixture],
      command: "node",
      connector_id: input.connectorId,
      ...(input.negotiateCoverage
        ? {
            artifactDigest: `sha256:${"b".repeat(64)}`,
            manifestFingerprint: "a".repeat(64),
            ...RUN_COVERAGE_DECLARATION,
            coverageStoreStreams: ["sessions", "coverage_diagnostics"],
            runCoverageVersion: 1 as const,
          }
        : { protocol_capabilities: [] }),
      runtime_requirements: { bindings: {} },
      streams: ["sessions", "coverage_diagnostics"],
    },
    deviceId: "device-1",
    deviceToken: "device-token",
    executionRoot: TEST_EXECUTION_ROOT,
    queuePath: input.queuePath,
    runId: input.runId,
    sourceInstanceId: "src-1",
  };
}

// Reads START, then exits without a record or DONE: the child fails mid-scan.
const CHILD_FAILS_MID_SCAN_SCRIPT = `
        let buf = "";
        await new Promise((r) => process.stdin.on("data", (c) => {
          buf += c;
          if (buf.includes("\\n")) r();
        }));
        process.exit(7);
      `;

// A complete successful pass. It commits its coverage checkpoint, which is what recovers a failure gap.
const COMPLETE_PASS_SCRIPT = `
        let buf = "";
        await new Promise((r) => process.stdin.on("data", (c) => {
          buf += c;
          if (buf.includes("\\n")) r();
        }));
        process.stdout.write(JSON.stringify({
          type: "STATE",
          stream: "coverage_diagnostics",
          cursor: { fetched_at: new Date().toISOString() },
        }) + "\\n");
        process.stdout.write(JSON.stringify({
          type: "DONE",
          status: "succeeded",
          records_emitted: 0,
        }) + "\\n");
      `;

test("runCollectorConnector leaves an open failure gap when the state read fails before the scan, and a complete pass recovers it", async () => {
  // The state read is refused before the child spawns, so this pass fails before
  // its scan starts. The device verdict counts only open outbox rows, so the
  // failed pass must leave one, and the next complete pass must clear it.
  const queuePath = await tempQueuePath();
  const neverSpawned = await writeFixtureConnector({ script: "process.exit(99);" });
  const failing = await startCollectorHarness({ priorState: {}, stateReadStatus: 500 });
  try {
    await assert.rejects(
      () =>
        runCollectorConnector(
          failureGapPassConfig({
            baseUrl: failing.url,
            connectorId: "fixture-state-read-gap",
            fixture: neverSpawned,
            queuePath,
            runId: "run-state-read-failed",
          })
        ),
      /failed to read prior state/
    );
  } finally {
    await failing.close();
  }
  const open = readGapRows(queuePath);
  assert.deepEqual(
    open.map((item) => item.status),
    ["ready"],
    "the failed pass leaves one open failure gap"
  );
  assert.deepEqual(
    open.map((item) => (item.payload as Record<string, unknown>).reason),
    ["connector_child_failure"]
  );

  const complete = await startCollectorHarness({ priorState: {} });
  try {
    const completeFixture = await writeFixtureConnector({ script: COMPLETE_PASS_SCRIPT });
    const result = await runCollectorConnector(
      failureGapPassConfig({
        baseUrl: complete.url,
        connectorId: "fixture-state-read-gap",
        fixture: completeFixture,
        negotiateCoverage: true,
        queuePath,
        runId: "run-complete",
      })
    );
    assert.equal(result.done?.status, "succeeded");
    assert.equal(complete.gapAcks.length, 1, "the pre-scan drain delivers the open gap");
    assert.equal(complete.gapRecoveries.length, 1, "the complete pass recovers the gap");
    assert.equal(complete.gapRecoveries[0]?.reason, "connector_child_failure");
  } finally {
    await complete.close();
  }
  assert.deepEqual(readGapRows(queuePath), [], "recovery removes the gap row");
});

test("runCollectorConnector leaves an open failure gap when the second starting heartbeat fails before the scan", async () => {
  // The first heartbeat and the state read succeed, so the pass has drained but
  // has not spawned the child when the second starting heartbeat is refused. The
  // corrective heartbeat must not report the lane healthy while the gap is open.
  const queuePath = await tempQueuePath();
  const neverSpawned = await writeFixtureConnector({ script: "process.exit(99);" });
  const harness = await startCollectorHarness({ heartbeatStatuses: [200, 500], priorState: {} });
  try {
    await assert.rejects(() =>
      runCollectorConnector(
        failureGapPassConfig({
          baseUrl: harness.url,
          connectorId: "fixture-second-heartbeat-gap",
          fixture: neverSpawned,
          queuePath,
          runId: "run-second-heartbeat-failed",
        })
      )
    );
  } finally {
    await harness.close();
  }
  assert.deepEqual(
    readGapRows(queuePath).map((item) => item.status),
    ["ready"]
  );
  assert.equal(
    harness.heartbeats.at(-1)?.status,
    "blocked",
    `the corrective heartbeat must be blocked; saw ${harness.heartbeats.map((h) => h.status).join(",")}`
  );
});

test("runCollectorConnector leaves an open failure gap when the first heartbeat is refused", async () => {
  // Nothing has been read or delivered yet. The gap is durable local evidence, so
  // the failed pass records it even though no corrective heartbeat follows the
  // refused one.
  const queuePath = await tempQueuePath();
  const neverSpawned = await writeFixtureConnector({ script: "process.exit(99);" });
  const harness = await startCollectorHarness({ heartbeatStatuses: [500], priorState: {} });
  try {
    await assert.rejects(() =>
      runCollectorConnector(
        failureGapPassConfig({
          baseUrl: harness.url,
          connectorId: "fixture-first-heartbeat-gap",
          fixture: neverSpawned,
          queuePath,
          runId: "run-first-heartbeat-failed",
        })
      )
    );
  } finally {
    await harness.close();
  }
  assert.equal(harness.heartbeats.length, 1, "no corrective heartbeat follows a refused first heartbeat");
  assert.deepEqual(
    readGapRows(queuePath).map((item) => item.status),
    ["ready"]
  );
});

test("runCollectorConnector reopens a delivered failure gap when the state read fails after the pre-scan drain, and a complete pass recovers it", async () => {
  // Pass 1's child fails mid-scan and leaves an undelivered failure gap. Pass 2's
  // pre-scan drain delivers that gap, so the server admits it and the local row
  // is delivered. Pass 2 then fails at the state read. The failure is still open
  // for the lane, so the delivered row must become open again. Otherwise the
  // device reads the lane covered while the server still holds the gap open.
  const queuePath = await tempQueuePath();
  const childFails = await writeFixtureConnector({ script: CHILD_FAILS_MID_SCAN_SCRIPT });
  const first = await startCollectorHarness({ priorState: {} });
  try {
    await assert.rejects(
      () =>
        runCollectorConnector(
          failureGapPassConfig({
            baseUrl: first.url,
            connectorId: "fixture-reopen-gap",
            fixture: childFails,
            queuePath,
            runId: "run-child-failed",
          })
        ),
      /connector exited 7/
    );
  } finally {
    await first.close();
  }
  assert.deepEqual(
    readGapRows(queuePath).map((item) => item.status),
    ["ready"]
  );

  const neverSpawned = await writeFixtureConnector({ script: "process.exit(99);" });
  const second = await startCollectorHarness({ priorState: {}, stateReadStatus: 500 });
  try {
    await assert.rejects(
      () =>
        runCollectorConnector(
          failureGapPassConfig({
            baseUrl: second.url,
            connectorId: "fixture-reopen-gap",
            fixture: neverSpawned,
            queuePath,
            runId: "run-state-read-failed",
          })
        ),
      /failed to read prior state/
    );
    assert.equal(second.gapAcks.length, 1, "the pre-scan drain delivered the earlier gap");
  } finally {
    await second.close();
  }
  assert.deepEqual(
    readGapRows(queuePath).map((item) => item.status),
    ["ready"],
    "the delivered gap is open again"
  );

  const complete = await startCollectorHarness({ priorState: {} });
  try {
    const completeFixture = await writeFixtureConnector({ script: COMPLETE_PASS_SCRIPT });
    const result = await runCollectorConnector(
      failureGapPassConfig({
        baseUrl: complete.url,
        connectorId: "fixture-reopen-gap",
        fixture: completeFixture,
        negotiateCoverage: true,
        queuePath,
        runId: "run-complete-after-reopen",
      })
    );
    assert.equal(result.done?.status, "succeeded");
    assert.equal(complete.gapRecoveries.length, 1, "the complete pass recovers the reopened gap");
  } finally {
    await complete.close();
  }
  assert.deepEqual(readGapRows(queuePath), [], "recovery removes the gap row");
});

test("runCollectorConnector reopens a delivered failure gap when the second starting heartbeat fails after the pre-scan drain", async () => {
  // Same history as the state-read case above, but pass 2 fails at its second
  // starting heartbeat, after its pre-scan drain delivered the earlier gap.
  const queuePath = await tempQueuePath();
  const childFails = await writeFixtureConnector({ script: CHILD_FAILS_MID_SCAN_SCRIPT });
  const first = await startCollectorHarness({ priorState: {} });
  try {
    await assert.rejects(
      () =>
        runCollectorConnector(
          failureGapPassConfig({
            baseUrl: first.url,
            connectorId: "fixture-reopen-heartbeat-gap",
            fixture: childFails,
            queuePath,
            runId: "run-child-failed",
          })
        ),
      /connector exited 7/
    );
  } finally {
    await first.close();
  }

  const neverSpawned = await writeFixtureConnector({ script: "process.exit(99);" });
  const second = await startCollectorHarness({ heartbeatStatuses: [200, 500], priorState: {} });
  try {
    await assert.rejects(() =>
      runCollectorConnector(
        failureGapPassConfig({
          baseUrl: second.url,
          connectorId: "fixture-reopen-heartbeat-gap",
          fixture: neverSpawned,
          queuePath,
          runId: "run-second-heartbeat-failed",
        })
      )
    );
    assert.equal(second.gapAcks.length, 1, "the pre-scan drain delivered the earlier gap");
  } finally {
    await second.close();
  }
  assert.deepEqual(
    readGapRows(queuePath).map((item) => item.status),
    ["ready"],
    "the delivered gap is open again"
  );
  assert.equal(second.heartbeats.at(-1)?.status, "blocked");
});

test("runCollectorConnector reopens a delivered failure gap when the child fails again mid-scan", async () => {
  // Pass 2's pre-scan drain delivers pass 1's gap, and then its child fails mid-scan
  // again. The second failure is the same lane failing, so it must reopen the gap.
  const queuePath = await tempQueuePath();
  const childFails = await writeFixtureConnector({ script: CHILD_FAILS_MID_SCAN_SCRIPT });
  const first = await startCollectorHarness({ priorState: {} });
  try {
    await assert.rejects(
      () =>
        runCollectorConnector(
          failureGapPassConfig({
            baseUrl: first.url,
            connectorId: "fixture-reopen-scan-gap",
            fixture: childFails,
            queuePath,
            runId: "run-child-failed-once",
          })
        ),
      /connector exited 7/
    );
  } finally {
    await first.close();
  }

  const second = await startCollectorHarness({ priorState: {} });
  try {
    await assert.rejects(
      () =>
        runCollectorConnector(
          failureGapPassConfig({
            baseUrl: second.url,
            connectorId: "fixture-reopen-scan-gap",
            fixture: childFails,
            queuePath,
            runId: "run-child-failed-twice",
          })
        ),
      /connector exited 7/
    );
    assert.equal(second.gapAcks.length, 1, "the pre-scan drain delivered the earlier gap");
  } finally {
    await second.close();
  }
  assert.deepEqual(
    readGapRows(queuePath).map((item) => item.status),
    ["ready"],
    "the second failure reopens the delivered gap"
  );
});

test("runCollectorConnector flushes a partial trailing batch when the child fails mid-stream and still does not advance the checkpoint", async () => {
  // Emit one full batch plus a partial trailing batch (less than batchSize),
  // then exit non-zero before emitting STATE or DONE. The runner must throw,
  // but BOTH the full batch and the partial batch must be durably enqueued
  // so the next pass can drain them. No checkpoint may be enqueued.
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const queuePath = await tempQueuePath();
    const fixture = await writeFixtureConnector({
      script: `
        let buf = "";
        await new Promise((r) => process.stdin.on("data", (c) => {
          buf += c;
          if (buf.includes("\\n")) r();
        }));
        // 20 = one full batch (batchSize), then 7 more = a valid partial batch.
        for (let i = 0; i < 27; i++) {
          process.stdout.write(JSON.stringify({
            type: "RECORD",
            stream: "messages",
            key: "m-" + i,
            data: { id: "m-" + i },
            emitted_at: new Date().toISOString(),
          }) + "\\n");
        }
        await new Promise((r) => process.stdout.write("", () => r(undefined)));
        process.stderr.write("synthetic mid-stream failure with partial trailing batch\\n");
        process.exit(9);
      `,
    });

    await assert.rejects(
      () =>
        runCollectorConnector({
          baseUrl: harness.url,
          batchSize: 20,
          connector: {
            args: [fixture],
            command: "node",
            connector_id: "fixture-streaming-partial-batch-failure",
            protocol_capabilities: [],
            runtime_requirements: { bindings: {} },
            streams: ["messages"],
          },
          deviceId: "device-1",
          deviceToken: "device-token",
          executionRoot: TEST_EXECUTION_ROOT,
          outboxPolicy: { retryBackoffMs: 60_000 },
          queuePath,
          sourceInstanceId: "src-1",
        }),
      /fixture-streaming-partial-batch-failure connector exited 9/
    );

    const outbox = new LocalDeviceOutbox({ path: queuePath });
    try {
      const items = outbox.list({ sourceInstanceId: "src-1" });
      const recordBatches = items.filter((item) => item.kind === "record_batch");
      // Both the full (20) and partial (7) batches must be durable.
      assert.equal(
        recordBatches.length,
        2,
        `expected full + partial record batches durable, got ${recordBatches.length}`
      );
      const totalRecords = recordBatches.reduce((sum, item) => {
        const payload = item.payload as { records: unknown[] };
        return sum + payload.records.length;
      }, 0);
      assert.equal(totalRecords, 27, `expected all 27 parsed records durable, got ${totalRecords}`);
      // No checkpoint row was enqueued because STATE never reached the runner.
      assert.equal(
        items.filter((item) => item.kind === "checkpoint" || item.kind === "terminal_run_commit").length,
        0,
        "checkpoint must not be enqueued when child fails mid-stream"
      );
    } finally {
      outbox.close();
    }
    assert.equal(harness.stateOps.filter((op) => op.method === "PUT").length, 0);
    assert.equal(harness.terminalCommits.length, 0);
  } finally {
    await harness.close();
  }
});

test("runCollectorConnector recovers a stale-leased record batch and drains it without enqueuing a duplicate checkpoint", async () => {
  // Simulates crash-after-upload-before-local-ack: a prior runner instance
  // claimed a record batch, the lease expired before the row was
  // acknowledged. The next runner invocation must recover the expired
  // lease, drain the batch through ingest, and only then proceed. A
  // checkpoint must NOT be advanced on top of the recovered batch
  // because the prior STATE never reached this runner.
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const queuePath = await tempQueuePath();
    const records = transformRecordsToCollectorEnvelopes({
      batchId: "stale-batch",
      batchSeq: 1,
      connectorId: "fixture-stale-lease-recovery",
      deviceId: "device-1",
      messages: [
        {
          data: { id: "m-stale" },
          emitted_at: "2026-05-19T12:00:00.000Z",
          key: "m-stale",
          stream: "messages",
          type: "RECORD",
        },
      ],
      sourceInstanceId: "src-1",
    });
    const staleBatchId = buildLocalDeviceOutboxId({
      kind: "record_batch",
      parts: ["stale-batch"],
      sourceInstanceId: "src-1",
    });
    // Seed the outbox using a frozen clock so we can lease the row at
    // T+0 with a one-second lease, then leave it leased at T+10s — the
    // runner's outbox (real clock, far in the future) will treat the
    // lease as expired and recover it before doing anything else.
    let setupClock = new Date("2026-05-19T12:00:00.000Z");
    const setupOutbox = new LocalDeviceOutbox({
      clock: () => setupClock,
      path: queuePath,
    });
    try {
      setupOutbox.enqueue({
        id: staleBatchId,
        kind: "record_batch",
        payload: {
          batchId: "stale-batch",
          batchSeq: 1,
          connectorId: "fixture-stale-lease-recovery",
          deviceId: "device-1",
          records,
          sourceInstanceId: "src-1",
        },
        sourceInstanceId: "src-1",
      });
      const [claim] = setupOutbox.claimReady({
        holder: "prior-runner",
        leaseMs: 1000,
        sourceInstanceId: "src-1",
      });
      assert.ok(claim, "prior runner must have claimed the seeded batch");
      setupClock = new Date("2026-05-19T12:00:10.000Z");
    } finally {
      setupOutbox.close();
    }

    // The new runner spawns a connector that emits zero records and no
    // STATE — exiting cleanly. The expectation is that the recovered
    // stale batch drains via ingest, and no checkpoint row is enqueued
    // (the recovered batch's STATE never reached this runner).
    const fixture = await writeFixtureConnector({
      script: `
        let buf = "";
        await new Promise((r) => process.stdin.on("data", (c) => {
          buf += c;
          if (buf.includes("\\n")) r();
        }));
        process.stdout.write(JSON.stringify({
          type: "DONE",
          status: "succeeded",
          records_emitted: 0,
        }) + "\\n");
      `,
    });

    const result = await runCollectorConnector({
      baseUrl: harness.url,
      connector: {
        args: [fixture],
        command: "node",
        connector_id: "fixture-stale-lease-recovery",
        protocol_capabilities: [],
        runtime_requirements: { bindings: {} },
        streams: ["messages"],
      },
      deviceId: "device-1",
      deviceToken: "device-token",
      executionRoot: TEST_EXECUTION_ROOT,
      queuePath,
      sourceInstanceId: "src-1",
    });

    assert.equal(result.recoveredLeases, 1, "the expired prior lease must be recovered");
    assert.equal(result.sentBatches, 1, "the recovered batch must drain through ingest");
    assert.equal(result.outboxSummary.ready, 0);
    assert.equal(result.outboxSummary.leased, 0);
    assert.equal(result.outboxSummary.deadLetter, 0);
    assert.equal(harness.ingestedBatches.length, 1);
    assert.equal(harness.ingestedBatches[0]?.records?.[0]?.data?.id, "m-stale");
    // No checkpoint may have been advanced on top of the recovered batch,
    // because the STATE that produced it never reached this runner.
    assert.equal(
      harness.stateOps.filter((op) => op.method === "PUT").length,
      0,
      "stale-recovered records must not push a checkpoint PUT this pass"
    );
    // Reopen the outbox to confirm the recovered row is succeeded and
    // no checkpoint row was enqueued at any point.
    const after = new LocalDeviceOutbox({ path: queuePath });
    try {
      const items = after.list({ sourceInstanceId: "src-1" });
      const recovered = items.find((item) => item.id === staleBatchId);
      assert.equal(recovered?.status, "succeeded", "the recovered batch must be marked succeeded");
      assert.equal(items.filter((item) => item.kind === "checkpoint").length, 0);
      // The pass still commits its own terminal run record, with no state on top of the recovered batch.
      const terminalRecords = items.filter((item) => item.kind === "terminal_run_commit");
      assert.equal(terminalRecords.length, 1);
      assert.deepEqual((terminalRecords[0]?.payload as { state_delta?: unknown } | undefined)?.state_delta, {});
    } finally {
      after.close();
    }
  } finally {
    await harness.close();
  }
});

test("runCollectorConnector auto-recovers transient local-device dead letters before scanning", async () => {
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const queuePath = await tempQueuePath();
    const seededId = seedDeadLetteredRecordBatch({
      connectorId: "fixture-transient-dead-letter",
      error: "local device request failed: 502",
      queuePath,
      sourceInstanceId: "src-transient-dead-letter",
    });
    const fixture = await writeFixtureConnector({
      script: `
        let buf = "";
        await new Promise((r) => process.stdin.on("data", (c) => {
          buf += c;
          if (buf.includes("\\n")) r();
        }));
        process.stdout.write(JSON.stringify({
          type: "DONE",
          status: "succeeded",
          records_emitted: 0,
        }) + "\\n");
      `,
    });

    const result = await runCollectorConnector({
      baseUrl: harness.url,
      connector: {
        args: [fixture],
        command: "node",
        connector_id: "fixture-transient-dead-letter",
        protocol_capabilities: [],
        runtime_requirements: { bindings: {} },
        streams: ["messages"],
      },
      deviceId: "device-1",
      deviceToken: "device-token",
      executionRoot: TEST_EXECUTION_ROOT,
      queuePath,
      sourceInstanceId: "src-transient-dead-letter",
    });

    assert.equal(result.autoRecoveredTransientDeadLetters, 1);
    assert.equal(result.sentBatches, 1, "the auto-recovered batch must drain through ingest");
    assert.equal(result.skippedScanForBacklog, false, "transient recovery should unblock a normal scan");
    assert.equal(result.done?.status, "succeeded");
    assert.equal(result.outboxSummary.deadLetter, 0);
    assert.equal(harness.ingestedBatches.length, 1);
    const after = new LocalDeviceOutbox({ path: queuePath });
    try {
      assert.equal(after.get(seededId)?.status, "succeeded");
    } finally {
      after.close();
    }
  } finally {
    await harness.close();
  }
});

test("runCollectorConnector preserves terminal local-device dead letters", async () => {
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const queuePath = await tempQueuePath();
    const seededId = seedDeadLetteredRecordBatch({
      connectorId: "fixture-terminal-dead-letter",
      error: "local device request failed: 400 invalid_request",
      queuePath,
      sourceInstanceId: "src-terminal-dead-letter",
    });
    const fixture = await writeFixtureConnector({
      script: `
        throw new Error("terminal dead-letter test connector should not spawn");
      `,
    });

    const result = await runCollectorConnector({
      baseUrl: harness.url,
      connector: {
        args: [fixture],
        command: "node",
        connector_id: "fixture-terminal-dead-letter",
        protocol_capabilities: [],
        runtime_requirements: { bindings: {} },
        streams: ["messages"],
      },
      deviceId: "device-1",
      deviceToken: "device-token",
      executionRoot: TEST_EXECUTION_ROOT,
      queuePath,
      sourceInstanceId: "src-terminal-dead-letter",
    });

    assert.equal(result.autoRecoveredTransientDeadLetters, 0);
    assert.equal(result.skippedScanForBacklog, true);
    assert.equal(result.done, null);
    assert.equal(result.sentBatches, 0);
    assert.equal(result.outboxSummary.deadLetter, 1);
    const after = new LocalDeviceOutbox({ path: queuePath });
    try {
      const terminal = after.get(seededId);
      assert.equal(terminal?.status, "dead_letter");
      assert.equal(terminal?.last_error, "local device request failed: 400 invalid_request");
    } finally {
      after.close();
    }
  } finally {
    await harness.close();
  }
});

test("runCollectorConnector drains a prior pass's enqueued backlog before scanning again", async () => {
  // Models crash-after-enqueue-before-upload-acknowledgement across two
  // runner invocations using one harness whose ingest can be toggled.
  // Pass 1: ingest always fails. Records stream into the outbox and
  // remain retryable. Pass 2: ingest succeeds. The runner must drain
  // the prior pass's backlog (the pre-scan drain) and only then spawn a
  // connector child; the child here emits zero new records, so the
  // server-side ingest count equals the pass-1 backlog size.
  let ingestShouldFail = true;
  let ingestSucceededCount = 0;
  const harness = await startTogglableHarness({
    ingestHandler: () => (ingestShouldFail ? "fail" : "ok"),
    onIngestSucceeded: () => {
      ingestSucceededCount += 1;
    },
    priorState: {},
  });
  try {
    const queuePath = await tempQueuePath();
    const pass1Fixture = await writeFixtureConnector({
      script: `
        let buf = "";
        await new Promise((r) => process.stdin.on("data", (c) => {
          buf += c;
          if (buf.includes("\\n")) r();
        }));
        for (let i = 0; i < 30; i++) {
          process.stdout.write(JSON.stringify({
            type: "RECORD",
            stream: "messages",
            key: "m-" + i,
            data: { id: "m-" + i, pass: 1 },
            emitted_at: new Date().toISOString(),
          }) + "\\n");
        }
        process.stdout.write(JSON.stringify({
          type: "STATE",
          stream: "messages",
          cursor: "m-30",
        }) + "\\n");
        process.stdout.write(JSON.stringify({
          type: "DONE",
          status: "succeeded",
          records_emitted: 30,
        }) + "\\n");
      `,
    });

    const baseConfig = {
      baseUrl: harness.url,
      batchSize: 10,
      connector: {
        args: [pass1Fixture],
        command: "node",
        connector_id: "fixture-2pass-enqueue-before-ack",
        protocol_capabilities: [],
        runtime_requirements: { bindings: {} },
        streams: ["messages"],
      },
      deviceId: "device-1",
      deviceToken: "device-token",
      executionRoot: TEST_EXECUTION_ROOT,
      queuePath,
      sourceInstanceId: "src-1",
    } as const;

    const pass1 = await runCollectorConnector({
      ...baseConfig,
      // Stop after one drain iteration so pass 1 leaves failed-but-ready
      // durable work for pass 2 without relying on timer precision.
      outboxPolicy: { maxDrainIterations: 1, retryBackoffMs: 0 },
    });
    assert.equal(pass1.enqueuedBatches, 3, "pass 1 must enqueue three durable batches");
    assert.equal(pass1.sentBatches, 0, "pass 1 must not acknowledge any batch (ingest fails)");
    assert.equal(pass1.flushedState, null, "checkpoint must not advance while record work pending");
    assert.equal(ingestSucceededCount, 0);

    ingestShouldFail = false;
    const eventsBeforePass2 = harness.events.length;
    const pass2Started = harness.ingestedBatches.length;

    // The pass-2 child emits zero records — so any ingest call during
    // pass 2 must come from the pre-scan drain of pass-1 backlog.
    const pass2Fixture = await writeFixtureConnector({
      script: `
        let buf = "";
        await new Promise((r) => process.stdin.on("data", (c) => {
          buf += c;
          if (buf.includes("\\n")) r();
        }));
        process.stdout.write(JSON.stringify({
          type: "DONE",
          status: "succeeded",
          records_emitted: 0,
        }) + "\\n");
      `,
    });

    const pass2 = await runCollectorConnector({
      ...baseConfig,
      connector: { ...baseConfig.connector, args: [pass2Fixture] },
      outboxPolicy: { retryBackoffMs: 0 },
    });

    assert.equal(pass2.recordsQueued, 0, "pass 2 child must not produce new records");
    assert.equal(pass2.sentBatches, 3, "pass 2 must drain the three pass-1 backlog batches");
    assert.equal(pass2.outboxSummary.ready, 0);
    assert.equal(pass2.outboxSummary.leased, 0);
    assert.equal(pass2.outboxSummary.deadLetter, 0);
    assert.equal(
      harness.ingestedBatches.length - pass2Started,
      3,
      "pass 2 server must observe exactly the pass-1 backlog batches"
    );
    // Critical ordering: the pre-scan drain must call ingest before the
    // runner reads prior state for the new spawn. Equivalent: the first
    // state GET of pass 2 must come after the backlog ingest calls.
    const pass2Events = harness.events.slice(eventsBeforePass2).map((event) => event.label);
    const pass2DataEvents = pass2Events.filter((event) => event !== "heartbeat");
    assert.deepEqual(
      pass2DataEvents.slice(0, 5),
      ["ingest:ok", "ingest:ok", "ingest:ok", "terminal:commit", "state:GET"],
      `expected pass 2 to drain backlog and checkpoint before state read; saw ${pass2Events.join(",")}`
    );
    assert.deepEqual(pass2.priorState, { messages: "m-30" });
    // Pass-2 child emitted no STATE of its own, so its own terminal record
    // carries an empty state delta after the pre-scan checkpoint is flushed.
    assert.deepEqual(pass2.flushedState, {});
    assert.deepEqual(
      (harness.terminalCommits.at(-1) as unknown as TerminalRunCommitRequest | undefined)?.state_delta,
      {}
    );
  } finally {
    await harness.close();
  }
});

test("runCollectorConnector skips spawn and reports blocked when queue depth crosses the configured ceiling", async () => {
  // Seeds the outbox with N+1 retryable batches that will not drain
  // (ingest fails) and runs with maxQueueDepth: N. The runner must
  // skip spawning a new child and emit an honest `blocked` heartbeat
  // rather than continuing to grow the backlog.
  const harness = await startCollectorHarness({
    ingestFailureMode: "always-503",
    priorState: {},
  });
  try {
    const queuePath = await tempQueuePath();
    const maxQueueDepth = 3;
    const seedCount = maxQueueDepth + 1;
    const seedOutbox = new LocalDeviceOutbox({ path: queuePath });
    try {
      for (let i = 0; i < seedCount; i += 1) {
        const records = transformRecordsToCollectorEnvelopes({
          batchId: `seed-batch-${i}`,
          batchSeq: i + 1,
          connectorId: "fixture-queue-depth-blocked",
          deviceId: "device-1",
          messages: [
            {
              data: { id: `seed-${i}` },
              emitted_at: "2026-05-19T12:00:00.000Z",
              key: `seed-${i}`,
              stream: "messages",
              type: "RECORD",
            },
          ],
          sourceInstanceId: "src-1",
        });
        seedOutbox.enqueue({
          id: buildLocalDeviceOutboxId({
            kind: "record_batch",
            parts: [`seed-batch-${i}`],
            sourceInstanceId: "src-1",
          }),
          kind: "record_batch",
          payload: {
            batchId: `seed-batch-${i}`,
            batchSeq: i + 1,
            connectorId: "fixture-queue-depth-blocked",
            deviceId: "device-1",
            records,
            sourceInstanceId: "src-1",
          },
          sourceInstanceId: "src-1",
        });
      }
    } finally {
      seedOutbox.close();
    }

    const fixture = await writeFixtureConnector({
      script: `
        process.stderr.write("fixture must not spawn while queue depth is over the ceiling\\n");
        process.exit(17);
      `,
    });

    const result = await runCollectorConnector({
      baseUrl: harness.url,
      connector: {
        args: [fixture],
        command: "node",
        connector_id: "fixture-queue-depth-blocked",
        protocol_capabilities: [],
        runtime_requirements: { bindings: {} },
        streams: ["messages"],
      },
      deviceId: "device-1",
      deviceToken: "device-token",
      executionRoot: TEST_EXECUTION_ROOT,
      // Long retry backoff so the seeded batches stay retrying rather
      // than collapsing to ready during a possible second drain pass.
      outboxPolicy: {
        maxDrainDurationMs: 100,
        maxQueueDepth,
        retryBackoffMs: 60_000,
      },
      queuePath,
      sourceInstanceId: "src-1",
    });

    assert.equal(result.skippedScanForBacklog, true);
    // seedCount record_batch rows plus the policy_budget gap row the
    // runner enqueued to make the depth-blocked deferment first-class.
    assert.equal(result.outboxSummary.total, seedCount + 1);
    assert.ok(
      result.outboxSummary.ready + result.outboxSummary.leased >= maxQueueDepth,
      "queue depth must remain over the configured ceiling"
    );
    // Heartbeat must be honest about the depth-blocked posture.
    assert.equal(harness.heartbeats.at(-1)?.status, "blocked");
    assert.equal(harness.heartbeats.at(-1)?.records_pending, seedCount + 1);
    // No new state ops happened because the runner skipped the spawn.
    assert.equal(harness.stateOps.length, 0);
  } finally {
    await harness.close();
  }
});

test("drainCollectorOutbox stops between iterations when the duration budget is exceeded", async () => {
  // Seed the outbox with several retryable batches and a slow client.
  // With a tight maxDrainDurationMs the drain must stop cleanly
  // between iterations and surface the remaining work in the next
  // runner invocation.
  const queuePath = await tempQueuePath();
  const outbox = new LocalDeviceOutbox({ path: queuePath });
  try {
    for (let i = 0; i < 5; i += 1) {
      const records = transformRecordsToCollectorEnvelopes({
        batchId: `slow-batch-${i}`,
        batchSeq: i + 1,
        connectorId: "fixture-drain-duration",
        deviceId: "device-1",
        messages: [
          {
            data: { id: `slow-${i}` },
            emitted_at: "2026-05-19T12:00:00.000Z",
            key: `slow-${i}`,
            stream: "messages",
            type: "RECORD",
          },
        ],
        sourceInstanceId: "src-1",
      });
      outbox.enqueue({
        id: buildLocalDeviceOutboxId({
          kind: "record_batch",
          parts: [`slow-batch-${i}`],
          sourceInstanceId: "src-1",
        }),
        kind: "record_batch",
        payload: {
          batchId: `slow-batch-${i}`,
          batchSeq: i + 1,
          connectorId: "fixture-drain-duration",
          deviceId: "device-1",
          records,
          sourceInstanceId: "src-1",
        },
        sourceInstanceId: "src-1",
      });
    }

    const slowClient: Pick<LocalDeviceClient, "ackLocalCollectorGap" | "ingestBatch" | "putSourceInstanceState"> = {
      ackLocalCollectorGap() {
        return Promise.reject(new Error("duration drain test must not ack gaps"));
      },
      async ingestBatch(request) {
        await new Promise((resolve) => setTimeout(resolve, 40));
        return {
          accepted_record_count: request.records.length,
          object: "device_ingest_batch_result" as const,
          rejected_record_count: 0,
          status: "accepted" as const,
        };
      },
      putSourceInstanceState() {
        return Promise.reject(new Error("duration drain test must not send checkpoints"));
      },
    };

    const result = await drainCollectorOutbox({
      client: slowClient,
      connectorId: "fixture-drain-duration",
      holderId: "holder-duration",
      outbox,
      policy: {
        drainBatchSize: 1,
        leaseMs: 60_000,
        maxAttempts: 5,
        maxDrainDurationMs: 25,
        maxDrainIterations: 256,
        maxEnqueuedBatchesPerRun: 2048,
        maxQueueDepth: 10_000,
        maxRetryAfterMs: 60_000,
        retryBackoffMs: 30_000,
      },
      sourceInstanceId: "src-1",
    });

    assert.equal(result.durationBudgetExceeded, true, "drain must mark the duration budget as exceeded");
    assert.ok(result.sent < 5, `drain must stop before sending all 5 batches; sent ${result.sent}`);
    const remaining = outbox.summary({ sourceInstanceId: "src-1" });
    assert.ok(remaining.ready + remaining.leased > 0, "remaining work must surface for the next pass");
    assert.equal(remaining.deadLetter, 0);
  } finally {
    outbox.close();
  }
});

test("drainCollectorOutbox does not crash when batch-claimed work expires before processing", async () => {
  let now = new Date("2026-05-19T12:00:00.000Z");
  const queuePath = await tempQueuePath();
  const outbox = new LocalDeviceOutbox({ clock: () => now, path: queuePath });
  try {
    for (let i = 0; i < 3; i += 1) {
      const records = transformRecordsToCollectorEnvelopes({
        batchId: `lease-batch-${i}`,
        batchSeq: i + 1,
        connectorId: "fixture-lease",
        deviceId: "device-1",
        messages: [
          {
            data: { id: `lease-${i}` },
            emitted_at: "2026-05-19T12:00:00.000Z",
            key: `lease-${i}`,
            stream: "messages",
            type: "RECORD",
          },
        ],
        sourceInstanceId: "src-1",
      });
      outbox.enqueue({
        id: buildLocalDeviceOutboxId({
          kind: "record_batch",
          parts: [`lease-batch-${i}`],
          sourceInstanceId: "src-1",
        }),
        kind: "record_batch",
        payload: {
          batchId: `lease-batch-${i}`,
          batchSeq: i + 1,
          connectorId: "fixture-lease",
          deviceId: "device-1",
          records,
          sourceInstanceId: "src-1",
        },
        sourceInstanceId: "src-1",
      });
    }

    const slowClient: Pick<LocalDeviceClient, "ackLocalCollectorGap" | "ingestBatch" | "putSourceInstanceState"> = {
      ackLocalCollectorGap() {
        return Promise.reject(new Error("lease test must not ack gaps"));
      },
      ingestBatch(request) {
        now = new Date(now.getTime() + 40);
        return Promise.resolve({
          accepted_record_count: request.records.length,
          object: "device_ingest_batch_result" as const,
          rejected_record_count: 0,
          status: "accepted" as const,
        });
      },
      putSourceInstanceState() {
        return Promise.reject(new Error("lease test must not send checkpoints"));
      },
    };

    const result = await drainCollectorOutbox({
      client: slowClient,
      connectorId: "fixture-lease",
      holderId: "holder-lease",
      outbox,
      policy: {
        drainBatchSize: 3,
        leaseMs: 50,
        maxAttempts: 5,
        maxDrainDurationMs: 60_000,
        maxDrainIterations: 4,
        maxEnqueuedBatchesPerRun: 2048,
        maxQueueDepth: 10_000,
        maxRetryAfterMs: 60_000,
        retryBackoffMs: 30_000,
      },
      sourceInstanceId: "src-1",
    });

    assert.equal(result.sent, 2);
    assert.equal(result.failed, 1);
    assert.equal(result.deadLettered, 0);
    assert.equal(outbox.summary({ sourceInstanceId: "src-1" }).staleLeases, 1);
  } finally {
    outbox.close();
  }
});

async function startTogglableHarness(options: {
  ingestHandler: () => "fail" | "ok";
  onIngestSucceeded?: () => void;
  priorState?: Record<string, unknown> | null;
}): Promise<CollectorHarness & { events: Array<{ label: string }> }> {
  const events: Array<{ label: string }> = [];
  const stateOps: CollectorHarness["stateOps"] = [];
  const heartbeats: CollectorHarness["heartbeats"] = [];
  const ingestedBatches: CollectorHarness["ingestedBatches"] = [];
  const terminalCommits: CollectorHarness["terminalCommits"] = [];
  const gapAcks: CollectorHarness["gapAcks"] = [];
  const gapRecoveries: CollectorHarness["gapRecoveries"] = [];
  let persistedState: Record<string, unknown> = options.priorState ? { ...options.priorState } : {};

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = req.url ?? "";
    const method = req.method ?? "";
    const body = await readBody(req);
    const parsed = body ? safeJsonParse(body) : null;

    if (url.endsWith("/state") && (method === "GET" || method === "PUT")) {
      events.push({ label: `state:${method}` });
      stateOps.push({ body: parsed, method });
      if (method === "GET") {
        sendJson(res, 200, {
          connector_instance_id: "cin_fake",
          device_id: "device-1",
          object: "device_source_instance_state",
          source_instance_id: "src-1",
          state: persistedState,
          updated_at: null,
        });
        return;
      }
      if (parsed && typeof parsed === "object" && "state" in parsed) {
        const next = (parsed as { state: Record<string, unknown> }).state;
        persistedState = { ...persistedState, ...next };
      }
      sendJson(res, 200, {
        connector_instance_id: "cin_fake",
        device_id: "device-1",
        object: "device_source_instance_state",
        source_instance_id: "src-1",
        state: persistedState,
        updated_at: new Date().toISOString(),
      });
      return;
    }
    if (url.includes("/heartbeat")) {
      events.push({ label: "heartbeat" });
      heartbeats.push(parsed as { status: string });
      sendJson(res, 200, {
        object: "device_exporter_heartbeat",
        status: "accepted",
      });
      return;
    }
    if (url.includes("/terminal-run-commits")) {
      events.push({ label: "terminal:commit" });
      const commit = (parsed && typeof parsed === "object" ? parsed : {}) as Record<string, unknown>;
      terminalCommits.push(commit);
      const request = commit as unknown as TerminalRunCommitRequest;
      // The commit writes its state delta, as the reference server does.
      persistedState = { ...persistedState, ...(isPlainObject(request.state_delta) ? request.state_delta : {}) };
      sendJson(res, 200, {
        commit_id: request.commit_id,
        envelope_hash: hashCanonicalJson(canonicalTerminalRunCommitEnvelope(request)),
        object: "device_terminal_run_commit",
        run_id: request.run_id,
        terminal_event_id: `evt-${terminalCommits.length}`,
      });
      return;
    }
    if (url.includes("/local-collector-gaps/recovered")) {
      const recovery = (parsed && typeof parsed === "object" ? parsed : {}) as Record<string, unknown>;
      events.push({ label: "gap-recovered" });
      gapRecoveries.push(recovery);
      const reason = typeof recovery.reason === "string" ? recovery.reason : "policy_budget";
      sendJson(res, 200, {
        attempt_count: 0,
        connector_id: recovery.connector_id ?? "unknown",
        connector_instance_id: "cin_fake",
        device_id: "device-1",
        first_seen_at: null,
        first_seen_run_id: null,
        gap_id: "gap_fake",
        last_run_id: recovery.recovered_run_id ?? null,
        object: "device_local_collector_gap",
        reason,
        retryable: false,
        source_instance_id: recovery.source_instance_id ?? "src-1",
        status: "recovered",
        stream: `local-collector/${reason}`,
        updated_at: new Date().toISOString(),
      });
      return;
    }
    if (url.includes("/local-collector-gaps")) {
      const ack = (parsed && typeof parsed === "object" ? parsed : {}) as Record<string, unknown>;
      events.push({ label: "gap-ack" });
      gapAcks.push(ack);
      const reason = typeof ack.reason === "string" ? ack.reason : "policy_budget";
      sendJson(res, 201, {
        attempt_count: 0,
        connector_id: ack.connector_id ?? "unknown",
        connector_instance_id: "cin_fake",
        device_id: "device-1",
        first_seen_at: ack.first_seen_at ?? null,
        first_seen_run_id: ack.first_seen_run_id ?? null,
        gap_id: "gap_fake",
        last_run_id: ack.last_run_id ?? null,
        object: "device_local_collector_gap",
        reason,
        retryable: ack.retryable ?? true,
        source_instance_id: ack.source_instance_id ?? "src-1",
        status: "pending",
        stream: `local-collector/${reason}`,
        updated_at: new Date().toISOString(),
      });
      return;
    }
    if (url.includes("/ingest-batches")) {
      const ingestResult = options.ingestHandler();
      events.push({ label: `ingest:${ingestResult}` });
      if (ingestResult === "fail") {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "synthetic_unavailable" } }));
        return;
      }
      ingestedBatches.push(parsed as { records?: Array<{ data?: Record<string, unknown> }> });
      options.onIngestSucceeded?.();
      sendJson(res, 201, {
        accepted_record_count: (parsed as { records?: unknown[] }).records?.length ?? 0,
        object: "device_ingest_batch_result",
        rejected_record_count: 0,
        status: "accepted",
      });
      return;
    }
    sendJson(res, 404, { error: { code: "not_found", path: url } });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address !== "object") {
    throw new Error("collector togglable harness failed to start");
  }
  return {
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    events,
    gapAcks,
    gapRecoveries,
    heartbeats,
    ingestedBatches,
    stateOps,
    terminalCommits,
    url: `http://127.0.0.1:${address.port}`,
  };
}

async function writeFixtureConnector(input: { script: string }): Promise<string> {
  const dir = await createTempDir("pdpp-fixture-connector-");
  const path = join(dir, "fixture.mjs");
  await writeFile(
    path,
    `(async () => {\n${input.script}\n})().catch((err) => { process.stderr.write(String(err)); process.exit(1); });\n`
  );
  return path;
}

test("runCollectorConnector enqueues a policy-budget gap row when queue depth blocks the scan", async () => {
  // Seed the outbox above the configured ceiling so the runner takes the
  // queue-depth skip-scan branch. The runner must persist a durable
  // gap row describing the deferred scan, in addition to skipping the
  // connector spawn. The gap row must remain retryable across drain
  // attempts (destination route not implemented yet) so partial
  // progress stays honest and targetable.
  const harness = await startCollectorHarness({
    ingestFailureMode: "always-503",
    priorState: {},
  });
  try {
    const queuePath = await tempQueuePath();
    const maxQueueDepth = 2;
    const seedCount = maxQueueDepth + 1;
    const seedOutbox = new LocalDeviceOutbox({ path: queuePath });
    try {
      for (let i = 0; i < seedCount; i += 1) {
        const records = transformRecordsToCollectorEnvelopes({
          batchId: `seed-batch-${i}`,
          batchSeq: i + 1,
          connectorId: "fixture-gap-policy-budget",
          deviceId: "device-1",
          messages: [
            {
              data: { id: `seed-${i}` },
              emitted_at: "2026-05-19T12:00:00.000Z",
              key: `seed-${i}`,
              stream: "messages",
              type: "RECORD",
            },
          ],
          sourceInstanceId: "src-gap-policy",
        });
        seedOutbox.enqueue({
          id: buildLocalDeviceOutboxId({
            kind: "record_batch",
            parts: [`seed-batch-${i}`],
            sourceInstanceId: "src-gap-policy",
          }),
          kind: "record_batch",
          payload: {
            batchId: `seed-batch-${i}`,
            batchSeq: i + 1,
            connectorId: "fixture-gap-policy-budget",
            deviceId: "device-1",
            records,
            sourceInstanceId: "src-gap-policy",
          },
          sourceInstanceId: "src-gap-policy",
        });
      }
    } finally {
      seedOutbox.close();
    }

    const fixture = await writeFixtureConnector({
      script: `
        process.stderr.write("fixture must not spawn while queue depth blocks the scan\\n");
        process.exit(19);
      `,
    });

    const result = await runCollectorConnector({
      baseUrl: harness.url,
      connector: {
        args: [fixture],
        command: "node",
        connector_id: "fixture-gap-policy-budget",
        protocol_capabilities: [],
        runtime_requirements: { bindings: {} },
        streams: ["messages"],
      },
      deviceId: "device-1",
      deviceToken: "device-token",
      executionRoot: TEST_EXECUTION_ROOT,
      outboxPolicy: {
        maxDrainDurationMs: 100,
        maxQueueDepth,
        retryBackoffMs: 60_000,
      },
      queuePath,
      runId: "run-policy-1",
      sourceInstanceId: "src-gap-policy",
    });

    assert.equal(result.skippedScanForBacklog, true);

    // Inspect durable state directly: the gap row must be visible and
    // carry the expected reason/retryability/first-seen metadata.
    const verify = new LocalDeviceOutbox({ path: queuePath });
    try {
      const items = verify.list({ sourceInstanceId: "src-gap-policy" });
      const gaps = items.filter((i) => i.kind === "gap");
      assert.equal(gaps.length, 1, `expected exactly one gap row, got ${gaps.length}`);
      const [firstGap] = gaps;
      assert.ok(firstGap, "expected gap row");
      const payload = firstGap.payload as Record<string, unknown>;
      assert.equal(payload.reason, "policy_budget");
      assert.equal(payload.retryable, true);
      assert.equal(payload.connectorId, "fixture-gap-policy-budget");
      assert.equal(payload.sourceInstanceId, "src-gap-policy");
      assert.equal(payload.firstSeenRunId, "run-policy-1");
      assert.ok(typeof payload.firstSeenAt === "string");
      assert.ok(typeof payload.nextAttemptBackoffMs === "number");
      // The gap row must surface in pending work for honest reporting.
      assert.ok(result.outboxSummary.ready >= 1);
    } finally {
      verify.close();
    }

    // A second invocation with the same conditions must NOT add a new
    // gap row — the deterministic id makes re-observation idempotent.
    const repeat = await runCollectorConnector({
      baseUrl: harness.url,
      connector: {
        args: [fixture],
        command: "node",
        connector_id: "fixture-gap-policy-budget",
        protocol_capabilities: [],
        runtime_requirements: { bindings: {} },
        streams: ["messages"],
      },
      deviceId: "device-1",
      deviceToken: "device-token",
      executionRoot: TEST_EXECUTION_ROOT,
      outboxPolicy: {
        maxDrainDurationMs: 100,
        maxQueueDepth,
        retryBackoffMs: 60_000,
      },
      queuePath,
      runId: "run-policy-2",
      sourceInstanceId: "src-gap-policy",
    });
    assert.equal(repeat.skippedScanForBacklog, true);
    const verify2 = new LocalDeviceOutbox({ path: queuePath });
    try {
      const gaps = verify2.list({ sourceInstanceId: "src-gap-policy" }).filter((i) => i.kind === "gap");
      assert.equal(gaps.length, 1, "re-observation must be idempotent");
      // The gap row must have been acked by the device-exporter gap
      // route — otherwise the runner self-blocks on the gap row forever.
      assert.equal(gaps[0]?.status, "succeeded", "gap row must drain to the server");
    } finally {
      verify2.close();
    }
    // The drain must have hit the server's gap acknowledgement route.
    const policyAcks = harness.gapAcks.filter((ack) => ack.reason === "policy_budget");
    assert.ok(policyAcks.length >= 1, "expected at least one gap ack call");
    assert.equal(policyAcks[0]?.connector_id, "fixture-gap-policy-budget");
    assert.equal(policyAcks[0]?.source_instance_id, "src-gap-policy");
  } finally {
    await harness.close();
  }
});

test("runCollectorConnector records a connector_child_failure gap when the child exits non-zero after partial flush", async () => {
  // Emit a couple of records, then exit with a non-zero status. The
  // runner must flush the partial batch AND persist a durable gap row
  // describing the partial-coverage child failure. State must remain
  // un-checkpointed because there is unacknowledged record + gap work.
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const queuePath = await tempQueuePath();
    const fixture = await writeFixtureConnector({
      script: `
        let buf = "";
        await new Promise((r) => process.stdin.on("data", (c) => {
          buf += c;
          if (buf.includes("\\n")) r();
        }));
        for (let i = 0; i < 2; i++) {
          process.stdout.write(JSON.stringify({
            type: "RECORD",
            stream: "messages",
            key: "partial-" + i,
            data: { id: "partial-" + i },
            emitted_at: new Date().toISOString(),
          }) + "\\n");
        }
        process.stdout.write(JSON.stringify({
          type: "STATE",
          stream: "messages",
          cursor: "partial-cursor",
        }) + "\\n");
        process.stderr.write("synthetic child crash token=super-secret-value otp=123456 opaque=abcdefghijklmnopqrstuvwxyz123456\\n");
        process.exit(31);
      `,
    });

    await assert.rejects(
      () =>
        runCollectorConnector({
          baseUrl: harness.url,
          batchSize: 1, // force the partial batch to flush before exit
          connector: {
            args: [fixture],
            command: "node",
            connector_id: "fixture-gap-child-failure",
            protocol_capabilities: [],
            runtime_requirements: { bindings: {} },
            streams: ["messages"],
          },
          deviceId: "device-1",
          deviceToken: "device-token",
          executionRoot: TEST_EXECUTION_ROOT,
          queuePath,
          runId: "run-child-fail-1",
          sourceInstanceId: "src-child-fail",
        }),
      (error: unknown) => {
        assert.match(error instanceof Error ? error.message : String(error), /connector exited 31/);
        assert.equal(JSON.stringify(error).includes("super-secret-value"), false);
        assert.equal(JSON.stringify(error).includes("123456"), false);
        assert.equal(JSON.stringify(error).includes("abcdefghijklmnopqrstuvwxyz123456"), false);
        return true;
      }
    );

    const verify = new LocalDeviceOutbox({ path: queuePath });
    try {
      const items = verify.list({ sourceInstanceId: "src-child-fail" });
      const gaps = items.filter((i) => i.kind === "gap");
      const batches = items.filter((i) => i.kind === "record_batch");
      assert.ok(batches.length >= 1, "partial record batches must reach the outbox");
      assert.equal(gaps.length, 1, `expected exactly one gap row, got ${gaps.length}`);
      const [firstGap] = gaps;
      assert.ok(firstGap, "expected gap row");
      const payload = firstGap.payload as Record<string, unknown>;
      assert.equal(payload.reason, "connector_child_failure");
      assert.equal(payload.retryable, true);
      assert.equal(payload.firstSeenRunId, "run-child-fail-1");
      assert.equal(JSON.stringify(payload).includes("super-secret-value"), false);
      assert.equal(JSON.stringify(payload).includes("123456"), false);
      assert.equal(JSON.stringify(payload).includes("abcdefghijklmnopqrstuvwxyz123456"), false);
      assert.match(String(payload.details), /\[REDACTED]/);

      // Checkpoint must NOT have been committed past the unacknowledged
      // records + gap row.
      const putOps = harness.stateOps.filter((op) => op.method === "PUT");
      assert.equal(putOps.length, 0);
    } finally {
      verify.close();
    }
  } finally {
    await harness.close();
  }
});

test("runCollectorConnector surfaces the connector's own terminal DONE error message into the durable connector_child_failure gap, sanitized", async () => {
  // A connector that detects its own precondition failure (e.g. a missing
  // source directory) reports it via a terminal DONE{status:"failed",
  // error:{message}} on stdout, then exits non-zero — it never writes to
  // stderr. Before this fix, throwIfConnectorExitedUncleanly ran BEFORE the
  // terminalDone check and only ever looked at stderr, so this diagnosis was
  // silently discarded and replaced with a useless "unknown error" — both in
  // the thrown exception AND in the durable connector_child_failure gap row
  // an operator would otherwise inspect after the fact. Asserting only the
  // thrown exception is not sufficient proof: the gap row is written by a
  // separate call (recordConnectorChildFailureGap) that could regress
  // independently of the thrown message. This test drives the queue itself.
  //
  // The DONE message also carries a secret-shaped token
  // ("token=super-secret-marker-value") to prove the connector's own
  // message is sanitized the same way the pre-existing stderr path already
  // is (sanitizeCollectorGapDetails) before it reaches durable storage —
  // this is real connector-authored diagnostic text, not payload/record
  // content, but it must still never carry raw secret-shaped substrings
  // into the queue.
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const queuePath = await tempQueuePath();
    const fixture = await writeFixtureConnector({
      script: `
        let buf = "";
        await new Promise((r) => process.stdin.on("data", (c) => {
          buf += c;
          if (buf.includes("\\n")) r();
        }));
        process.stdout.write(JSON.stringify({
          type: "DONE",
          status: "failed",
          records_emitted: 0,
          error: { message: "requested source path(s) are missing or unreadable: CODEX_RULES_DIR=/nonexistent token=super-secret-marker-value", retryable: false },
        }) + "\\n");
        process.exit(1);
      `,
    });

    await assert.rejects(
      () =>
        runCollectorConnector({
          baseUrl: harness.url,
          batchSize: 1,
          connector: {
            args: [fixture],
            command: "node",
            connector_id: "fixture-done-error-message",
            protocol_capabilities: [],
            runtime_requirements: { bindings: {} },
            streams: ["messages"],
          },
          deviceId: "device-1",
          deviceToken: "device-token",
          executionRoot: TEST_EXECUTION_ROOT,
          queuePath,
          runId: "run-done-error-1",
          sourceInstanceId: "src-done-error",
        }),
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        assert.match(message, /requested source path\(s\) are missing or unreadable/);
        assert.match(message, /CODEX_RULES_DIR=/);
        assert.doesNotMatch(message, /unknown error/);
        assert.equal(message.includes("super-secret-marker-value"), false);
        return true;
      }
    );

    // The durable gap metadata is the actual operator-facing evidence — the
    // thrown exception alone is not proof the connector's diagnosis reached
    // storage. Inspect the queued connector_child_failure gap row directly.
    const verify = new LocalDeviceOutbox({ path: queuePath });
    try {
      const items = verify.list({ sourceInstanceId: "src-done-error" });
      const gaps = items.filter((i) => i.kind === "gap");
      assert.equal(gaps.length, 1, `expected exactly one gap row, got ${gaps.length}`);
      const [firstGap] = gaps;
      assert.ok(firstGap, "expected gap row");
      const payload = firstGap.payload as Record<string, unknown>;
      assert.equal(payload.reason, "connector_child_failure");
      assert.equal(payload.retryable, true);
      assert.equal(payload.firstSeenRunId, "run-done-error-1");
      const details = String(payload.details ?? "");
      // The connector's own structured diagnosis reached the durable gap —
      // not a generic "unknown error" / empty-stderr placeholder.
      assert.match(details, /requested source path\(s\) are missing or unreadable/);
      assert.match(details, /CODEX_RULES_DIR=/);
      assert.doesNotMatch(details, /unknown error/);
      // Sanitized exactly like the pre-existing stderr-derived path: the
      // secret-shaped marker is redacted, never stored raw.
      assert.equal(details.includes("super-secret-marker-value"), false);
      assert.match(details, /\[REDACTED]/);
    } finally {
      verify.close();
    }
  } finally {
    await harness.close();
  }
});

test("drainCollectorOutbox delivers gap rows via ackLocalCollectorGap and acknowledges them", async () => {
  // The drain must deliver gap rows to the device-exporter
  // acknowledgement route, then mark the local row succeeded so the
  // outbox does not self-block the runner from making future progress.
  const outbox = new LocalDeviceOutbox({ path: await tempQueuePath() });
  try {
    outbox.enqueue({
      id: "src-drain-gap:policy",
      kind: "gap",
      payload: {
        connectorId: "fixture-drain",
        firstSeenAt: "2026-05-19T12:00:00.000Z",
        firstSeenRunId: "run-1",
        nextAttemptBackoffMs: 60_000,
        reason: "policy_budget",
        retryable: true,
        sourceInstanceId: "src-drain-gap",
      },
      sourceInstanceId: "src-drain-gap",
    });

    const ackCalls: unknown[] = [];
    const client: Pick<LocalDeviceClient, "ackLocalCollectorGap" | "ingestBatch" | "putSourceInstanceState"> = {
      ackLocalCollectorGap(request) {
        ackCalls.push(request);
        return Promise.resolve({
          attempt_count: 0,
          connector_id: request.connector_id,
          connector_instance_id: "cin_fake",
          device_id: "dev_fake",
          first_seen_at: request.first_seen_at,
          first_seen_run_id: request.first_seen_run_id ?? null,
          gap_id: "gap_fake",
          last_run_id: request.last_run_id ?? null,
          object: "device_local_collector_gap",
          reason: request.reason,
          retryable: request.retryable,
          source_instance_id: request.source_instance_id,
          status: "pending",
          stream: `local-collector/${request.reason}`,
          updated_at: "2026-05-19T12:00:00.000Z",
        });
      },
      ingestBatch() {
        return Promise.reject(new Error("gap drain test must not ingest"));
      },
      putSourceInstanceState() {
        return Promise.reject(new Error("gap drain test must not write state"));
      },
    };

    const result = await drainCollectorOutbox({
      client,
      connectorId: "fixture-drain",
      holderId: "holder-1",
      outbox,
      policy: {
        drainBatchSize: 1,
        leaseMs: 60_000,
        maxAttempts: 3,
        maxDrainDurationMs: 60_000,
        maxDrainIterations: 16,
        maxEnqueuedBatchesPerRun: 2048,
        maxQueueDepth: 10_000,
        maxRetryAfterMs: 60_000,
        retryBackoffMs: 1,
      },
      sourceInstanceId: "src-drain-gap",
    });

    assert.equal(result.sent, 1);
    assert.equal(result.sentByKind.gap, 1);
    assert.equal(ackCalls.length, 1);
    const item = outbox.get("src-drain-gap:policy");
    assert.equal(item?.status, "succeeded");
    const summary = outbox.summary({ sourceInstanceId: "src-drain-gap" });
    assert.equal(summary.ready, 0);
    assert.equal(summary.leased, 0);
    assert.equal(summary.deadLetter, 0);
    assert.equal(summary.succeeded, 1);
  } finally {
    outbox.close();
  }
});

test("drainCollectorOutbox dead-letters a malformed gap row instead of poisoning the drain", async () => {
  // A gap row whose payload is missing required fields must dead-letter
  // before any HTTP call so the outbox cannot loop on a permanently
  //-broken row.
  const outbox = new LocalDeviceOutbox({ path: await tempQueuePath() });
  try {
    outbox.enqueue({
      id: "src-bad-gap:broken",
      kind: "gap",
      // Missing required fields (firstSeenAt, nextAttemptBackoffMs, retryable).
      payload: {
        connectorId: "fixture-bad",
        reason: "policy_budget",
        sourceInstanceId: "src-bad-gap",
      } as unknown,
      sourceInstanceId: "src-bad-gap",
    });

    const client: Pick<LocalDeviceClient, "ackLocalCollectorGap" | "ingestBatch" | "putSourceInstanceState"> = {
      ackLocalCollectorGap() {
        return Promise.reject(new Error("malformed gap must dead-letter before ack"));
      },
      ingestBatch() {
        return Promise.reject(new Error("must not ingest"));
      },
      putSourceInstanceState() {
        return Promise.reject(new Error("must not write state"));
      },
    };

    const result = await drainCollectorOutbox({
      client,
      connectorId: "fixture-bad",
      holderId: "holder-bad",
      outbox,
      policy: {
        drainBatchSize: 1,
        leaseMs: 60_000,
        maxAttempts: 3,
        maxDrainDurationMs: 60_000,
        maxDrainIterations: 4,
        maxEnqueuedBatchesPerRun: 2048,
        maxQueueDepth: 10_000,
        maxRetryAfterMs: 60_000,
        retryBackoffMs: 1,
      },
      sourceInstanceId: "src-bad-gap",
    });

    assert.equal(result.sent, 0);
    assert.equal(result.deadLettered, 1);
    const item = outbox.get("src-bad-gap:broken");
    assert.equal(item?.status, "dead_letter");
  } finally {
    outbox.close();
  }
});

test("drainCollectorOutbox sanitizes secrets out of the persisted last_error on dead-letter", async () => {
  // `last_error` is a durable, operator-readable field. Even though the
  // network client (LocalDeviceHttpError) already exposes only a sanitized
  // envelope detail, failOutboxItem is the generic persistence boundary for
  // *every* error type, so it must guarantee no bearer token, cookie, OTP,
  // long opaque credential, or unbounded body is ever stored.
  const outbox = new LocalDeviceOutbox({ path: await tempQueuePath() });
  try {
    const records = transformRecordsToCollectorEnvelopes({
      batchId: "leak-batch",
      batchSeq: 1,
      connectorId: "fixture-leak",
      deviceId: "device-1",
      messages: [
        {
          data: {
            id: "m-1",
            note: "ssn 123-45-6789 should never reach last_error",
          },
          emitted_at: "2026-05-19T12:00:00.000Z",
          key: "m-1",
          stream: "messages",
          type: "RECORD",
        },
      ],
      sourceInstanceId: "src-leak",
    });
    outbox.enqueue({
      id: "src-leak:record_batch:1",
      kind: "record_batch",
      payload: {
        batchId: "leak-batch",
        batchSeq: 1,
        connectorId: "fixture-leak",
        deviceId: "device-1",
        records,
        sourceInstanceId: "src-leak",
      },
      sourceInstanceId: "src-leak",
    });

    const bearer = "abcdefghijklmnopqrstuvwxyz0123456789";
    const cookie = "session=ZZZZZZZZZZZZZZZZZZZZZZZZZZ";
    const client: Pick<LocalDeviceClient, "ackLocalCollectorGap" | "ingestBatch" | "putSourceInstanceState"> = {
      ackLocalCollectorGap() {
        return Promise.reject(new Error("must not ack"));
      },
      ingestBatch() {
        // An error message that carries secrets and a long body. A naive
        // persistence path would write all of this into last_error verbatim.
        return Promise.reject(
          new Error(
            `ingest failed 401 authorization: Bearer ${bearer} cookie: ${cookie} otp 482913 body=${"x".repeat(500)}`
          )
        );
      },
      putSourceInstanceState() {
        return Promise.reject(new Error("must not write state"));
      },
    };

    const result = await drainCollectorOutbox({
      client,
      connectorId: "fixture-leak",
      holderId: "holder-leak",
      outbox,
      policy: {
        drainBatchSize: 1,
        leaseMs: 60_000,
        maxAttempts: 1,
        maxDrainDurationMs: 60_000,
        maxDrainIterations: 2,
        maxEnqueuedBatchesPerRun: 2048,
        maxQueueDepth: 10_000,
        maxRetryAfterMs: 60_000,
        retryBackoffMs: 1,
      },
      sourceInstanceId: "src-leak",
    });

    assert.equal(result.sent, 0);
    assert.equal(result.deadLettered, 1);
    const item = outbox.get("src-leak:record_batch:1");
    assert.equal(item?.status, "dead_letter");
    const lastError = item?.last_error ?? "";
    // The status/code-shaped prefix survives so the row is still diagnosable.
    assert.ok(lastError.includes("ingest failed 401"), `expected diagnosable prefix, got: ${lastError}`);
    // No raw secrets, opaque credentials, OTP, or record bodies survive.
    assert.ok(!lastError.includes(bearer), "bearer token leaked into last_error");
    assert.ok(!lastError.includes("session=ZZZZ"), "cookie value leaked into last_error");
    assert.ok(!lastError.includes("482913"), "OTP leaked into last_error");
    assert.ok(!lastError.includes("123-45-6789"), "record data leaked into last_error");
    assert.ok(!lastError.includes("xxxxxxxxxx"), "unbounded body leaked into last_error");
    assert.ok(lastError.includes("[REDACTED]"), `expected redaction markers, got: ${lastError}`);
    // Bounded length (sanitizer caps at 300 chars).
    assert.ok(lastError.length <= 300, `last_error exceeded bound: ${lastError.length}`);
  } finally {
    outbox.close();
  }
});

test("runCollectorConnector does not let a dead-lettered gap row permanently skip scans", async () => {
  // A failed diagnostic gap acknowledgement must keep checkpoints from
  // advancing, but it should not forever prevent the collector from
  // re-observing the source and making useful, idempotent progress.
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const queuePath = await tempQueuePath();
    const seedOutbox = new LocalDeviceOutbox({ path: queuePath });
    try {
      seedOutbox.enqueue({
        id: "src-dead-gap:policy",
        kind: "gap",
        payload: {
          connectorId: "fixture-dead-gap",
          firstSeenAt: "2026-05-19T12:00:00.000Z",
          firstSeenRunId: "run-dead-gap-1",
          nextAttemptBackoffMs: 60_000,
          reason: "policy_budget",
          retryable: true,
          sourceInstanceId: "src-dead-gap",
        },
        sourceInstanceId: "src-dead-gap",
      });
      const [claim] = seedOutbox.claimReady({
        holder: "seed",
        leaseMs: 60_000,
        sourceInstanceId: "src-dead-gap",
      });
      assert.ok(claim);
      seedOutbox.deadLetter({
        error: "synthetic gap ack failure",
        holder: "seed",
        id: claim.id,
        leaseEpoch: claim.lease_epoch,
      });
    } finally {
      seedOutbox.close();
    }

    const fixture = await writeFixtureConnector({
      script: `
        let buf = "";
        await new Promise((r) => process.stdin.on("data", (c) => {
          buf += c;
          if (buf.includes("\\n")) r();
        }));
        process.stdout.write(JSON.stringify({
          type: "STATE",
          stream: "messages",
          cursor: "cursor-after-dead-gap",
        }) + "\\n");
        process.stdout.write(JSON.stringify({
          type: "DONE",
          status: "succeeded",
          records_emitted: 0,
        }) + "\\n");
      `,
    });

    const result = await runCollectorConnector({
      baseUrl: harness.url,
      connector: {
        args: [fixture],
        command: "node",
        connector_id: "fixture-dead-gap",
        protocol_capabilities: [],
        runtime_requirements: { bindings: {} },
        streams: ["messages"],
      },
      deviceId: "device-1",
      deviceToken: "device-token",
      executionRoot: TEST_EXECUTION_ROOT,
      queuePath,
      runId: "run-dead-gap-2",
      sourceInstanceId: "src-dead-gap",
    });

    assert.equal(result.skippedScanForBacklog, false);
    assert.equal(result.done?.status, "succeeded");
    assert.equal(result.outboxSummary.deadLetter, 1);
    assert.equal(result.flushedState, null, "checkpoint must not advance past an unacknowledged gap");
    const putOps = harness.stateOps.filter((op) => op.method === "PUT");
    assert.equal(putOps.length, 0);
  } finally {
    await harness.close();
  }
});

test("runCollectorConnector recovers acknowledged local gaps only after a successful coverage STATE commit", async () => {
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const queuePath = await tempQueuePath();
    const seedOutbox = new LocalDeviceOutbox({ path: queuePath });
    try {
      seedOutbox.enqueue({
        id: "src-recovered-gap:policy",
        kind: "gap",
        payload: {
          connectorId: "fixture-recovered-gap",
          firstSeenAt: "2026-05-19T12:00:00.000Z",
          firstSeenRunId: "run-recovered-gap-1",
          nextAttemptBackoffMs: 60_000,
          reason: "policy_budget",
          retryable: true,
          sourceInstanceId: "src-recovered-gap",
        },
        sourceInstanceId: "src-recovered-gap",
      });
      const [claim] = seedOutbox.claimReady({
        holder: "seed",
        leaseMs: 60_000,
        sourceInstanceId: "src-recovered-gap",
      });
      assert.ok(claim);
      seedOutbox.acknowledge({
        holder: "seed",
        id: claim.id,
        leaseEpoch: claim.lease_epoch,
      });
    } finally {
      seedOutbox.close();
    }

    const fixture = await writeFixtureConnector({
      script: `
        let buf = "";
        await new Promise((r) => process.stdin.on("data", (c) => {
          buf += c;
          if (buf.includes("\\n")) r();
        }));
        process.stdout.write(JSON.stringify({
          type: "STATE",
          stream: "messages",
          cursor: "cursor-after-recovery",
        }) + "\\n");
        process.stdout.write(JSON.stringify({
          type: "DONE",
          status: "succeeded",
          records_emitted: 0,
        }) + "\\n");
      `,
    });

    const result = await runCollectorConnector({
      baseUrl: harness.url,
      connector: {
        args: [fixture],
        artifactDigest: `sha256:${"b".repeat(64)}`,
        command: "node",
        connector_id: "fixture-recovered-gap",
        manifestFingerprint: "a".repeat(64),
        ...RUN_COVERAGE_DECLARATION,
        runCoverageVersion: 1,
        runtime_requirements: { bindings: {} },
        streams: ["messages"],
      },
      deviceId: "device-1",
      deviceToken: "device-token",
      executionRoot: TEST_EXECUTION_ROOT,
      queuePath,
      runId: "run-recovered-gap-2",
      sourceInstanceId: "src-recovered-gap",
    });

    assert.equal(result.skippedScanForBacklog, false);
    assert.equal(result.flushedState?.messages, "cursor-after-recovery");
    assert.equal(harness.gapRecoveries.length, 1);
    assert.equal(harness.gapRecoveries[0]?.reason, "policy_budget");
    assert.equal(harness.gapRecoveries[0]?.recovered_run_id, "run-recovered-gap-2");
    const verify = new LocalDeviceOutbox({ path: queuePath });
    try {
      const gaps = verify.list({ sourceInstanceId: "src-recovered-gap" }).filter((item) => item.kind === "gap");
      assert.equal(
        gaps.length,
        0,
        "recovered local gap rows should be pruned so future re-observation can report a fresh gap"
      );
    } finally {
      verify.close();
    }
  } finally {
    await harness.close();
  }
});

function createTestClient(): Pick<
  LocalDeviceClient,
  "ingestBatch" | "putSourceInstanceState" | "ackLocalCollectorGap"
> {
  return {
    ackLocalCollectorGap: async (request: AckLocalCollectorGapRequest): Promise<AckLocalCollectorGapResponse> => ({
      attempt_count: 1,
      connector_id: request.connector_id,
      connector_instance_id: "test-instance",
      device_id: "test-device",
      first_seen_at: request.first_seen_at,
      first_seen_run_id: request.first_seen_run_id ?? null,
      gap_id: "test-gap",
      last_run_id: request.last_run_id ?? null,
      object: "device_local_collector_gap" as const,
      reason: request.reason,
      retryable: request.retryable,
      source_instance_id: request.source_instance_id,
      status: "acknowledged",
      stream: request.stream ?? "unknown",
      updated_at: new Date().toISOString(),
    }),
    ingestBatch: async (request: IngestBatchRequest) => ({
      accepted_record_count: request.records.length,
      object: "device_ingest_batch_result" as const,
      rejected_record_count: 0,
      status: "accepted" as const,
    }),
    putSourceInstanceState: async (request: PutSourceInstanceStateRequest): Promise<SourceInstanceStateResponse> => ({
      connector_instance_id: "test-instance",
      device_id: "test-device",
      object: "device_source_instance_state" as const,
      source_instance_id: request.sourceInstanceId,
      state: request.state,
      updated_at: new Date().toISOString(),
    }),
  };
}

test("drainCollectorOutbox auto-waits for backoff-delayed items and retries within budget", async () => {
  const queuePath = await tempQueuePath();
  const outbox = new LocalDeviceOutbox({ path: queuePath });
  let sendAttempts = 0;
  const client = createTestClient();
  const originalIngest = client.ingestBatch;
  client.ingestBatch = (request: IngestBatchRequest) => {
    sendAttempts += 1;
    if (sendAttempts === 1) {
      return Promise.reject(new LocalDeviceHttpError(500, ""));
    }
    return originalIngest(request);
  };

  const srcId = "test-src-autowait";
  const records = transformRecordsToCollectorEnvelopes({
    batchId: "batch-autowait",
    batchSeq: 1,
    connectorId: "test_connector",
    deviceId: "test-device",
    messages: [
      {
        data: { id: "m-1" },
        emitted_at: "2026-08-09T12:00:00.000Z",
        key: "m-1",
        stream: "messages",
        type: "RECORD",
      },
    ],
    sourceInstanceId: srcId,
  });
  outbox.enqueue({
    id: buildLocalDeviceOutboxId({
      kind: "record_batch",
      parts: ["batch-autowait"],
      sourceInstanceId: srcId,
    }),
    kind: "record_batch" as const,
    payload: {
      batchId: "batch-autowait",
      batchSeq: 1,
      connectorId: "test_connector",
      deviceId: "test-device",
      records,
      sourceInstanceId: srcId,
    },
    sourceInstanceId: srcId,
  });

  const holderId = "test-holder";
  const startMs = Date.now();
  const result = await drainCollectorOutbox({
    client,
    connectorId: "test_connector",
    holderId,
    outbox,
    policy: {
      drainBatchSize: 4,
      leaseMs: 60_000,
      maxAttempts: 3,
      maxDrainDurationMs: 15_000,
      maxDrainIterations: 100,
      maxEnqueuedBatchesPerRun: 10_000,
      maxQueueDepth: 10_000,
      maxRetryAfterMs: 60_000,
      retryBackoffMs: 1500,
    },
    sourceInstanceId: srcId,
  });
  const elapsedMs = Date.now() - startMs;

  assert.equal(result.sent, 1, "should send once (after retry)");
  assert.equal(result.failed, 1, "first attempt should fail");
  assert.ok(elapsedMs >= 1500, `elapsed ${elapsedMs}ms should be >= 1500ms (backoff time)`);
  assert.ok(elapsedMs < 4000, `elapsed ${elapsedMs}ms should be < 4000ms (no excessive waiting)`);
  assert.equal(sendAttempts, 2, "should attempt send twice (fail + retry)");

  const summary = outbox.summary({ sourceInstanceId: srcId });
  assert.equal(summary.succeeded, 1, "item should be succeeded after retry");
  assert.equal(summary.ready, 0, "no items should remain ready");

  outbox.close();
});

test("drainCollectorOutbox reclaims a row whose deadline falls between the claim read and the retry-time read instead of exiting with due work", async () => {
  // Deterministic oracle for the drain-exit boundary race. The drain's
  // empty-claim path reads the clock twice: `claimReadyOutboxItems` first
  // (via `peekReady`, inclusive `next_attempt_at <= now`), then
  // `nextRetryTime` (strict `next_attempt_at > now`). A row whose
  // `next_attempt_at` lands in the gap between those two reads is not yet
  // due for the first and no longer "in the future" for the second, so an
  // unfixed drain returns with a due row still ready. The scripted clock
  // is frozen during setup, then advances exactly 1ms per read once
  // armed; the row is due exactly 2ms after arming, so read #1 (peek)
  // sees t+1 < t+2 and read #2 (nextRetryTime) sees exactly t+2, which
  // the strict filter excludes. Every clock value is scripted — no
  // sleeps, no retries, no reliance on scheduler timing.
  const baseMs = new Date("2026-08-11T12:00:00.000Z").getTime();
  let armed = false;
  let scriptedMs = baseMs;
  const clock = () => {
    if (armed) {
      scriptedMs += 1;
    }
    return new Date(scriptedMs);
  };
  const outbox = new LocalDeviceOutbox({ clock, path: await tempQueuePath() });
  try {
    let sendAttempts = 0;
    const client = createTestClient();
    const originalIngest = client.ingestBatch;
    client.ingestBatch = (request: IngestBatchRequest) => {
      sendAttempts += 1;
      return originalIngest(request);
    };
    const srcId = "test-src-boundary-race";
    const records = transformRecordsToCollectorEnvelopes({
      batchId: "batch-boundary",
      batchSeq: 1,
      connectorId: "test_connector",
      deviceId: "test-device",
      messages: [
        {
          data: { id: "m-1" },
          emitted_at: "2026-08-11T12:00:00.000Z",
          key: "m-1",
          stream: "messages",
          type: "RECORD",
        },
      ],
      sourceInstanceId: srcId,
    });
    outbox.enqueue({
      id: buildLocalDeviceOutboxId({
        kind: "record_batch",
        parts: ["batch-boundary"],
        sourceInstanceId: srcId,
      }),
      kind: "record_batch" as const,
      nextAttemptAt: new Date(baseMs + 2),
      payload: {
        batchId: "batch-boundary",
        batchSeq: 1,
        connectorId: "test_connector",
        deviceId: "test-device",
        records,
        sourceInstanceId: srcId,
      },
      sourceInstanceId: srcId,
    });
    armed = true;
    const result = await drainCollectorOutbox({
      client,
      connectorId: "test_connector",
      holderId: "test-holder",
      outbox,
      policy: {
        drainBatchSize: 1,
        leaseMs: 60_000,
        maxAttempts: 3,
        maxDrainDurationMs: 60_000,
        maxDrainIterations: 20,
        maxEnqueuedBatchesPerRun: 10_000,
        maxQueueDepth: 10_000,
        maxRetryAfterMs: 60_000,
        retryBackoffMs: 2,
      },
      sourceInstanceId: srcId,
    });

    assert.equal(result.sent, 1, "the due row must be sent, not abandoned at the read boundary");
    assert.equal(result.failed, 0, "no send fails in this scenario");
    assert.equal(result.deadLettered, 0, "nothing dead-letters in this scenario");
    assert.equal(result.durationBudgetExceeded, false, "exit must be work-complete, not budget-driven");
    assert.equal(sendAttempts, 1, "exactly one send serves the row");
    const summary = outbox.summary({ sourceInstanceId: srcId });
    assert.equal(summary.ready, 0, "no due row may remain ready after the drain returns");
    assert.equal(summary.succeeded, 1, "the row must be acknowledged");
  } finally {
    outbox.close();
  }
});

test("drainCollectorOutbox retries a transient 503 whose backoff deadline lands exactly between the claim read and the retry-time read", async () => {
  // Production shape of the same boundary race: attempt #1 fails with a
  // transient 503, `failRetryable` anchors `next_attempt_at` to its own
  // clock read plus the 2ms linear backoff, and the very next drain pass
  // performs the claim read (1ms later — still early) followed by the
  // `nextRetryTime` read (2ms later — exactly at the deadline, excluded
  // by the strict filter). An unfixed drain returns `{sent: 0, failed: 1}`
  // with the retryable row abandoned while due; the fix must instead
  // re-check with a fresh read, reclaim, and complete the retry. Transient
  // classification, attempt accounting, and backoff scheduling all run for
  // real — only the clock is scripted.
  const baseMs = new Date("2026-08-11T12:00:00.000Z").getTime();
  let armed = false;
  let scriptedMs = baseMs;
  const clock = () => {
    if (armed) {
      scriptedMs += 1;
    }
    return new Date(scriptedMs);
  };
  const outbox = new LocalDeviceOutbox({ clock, path: await tempQueuePath() });
  try {
    let sendAttempts = 0;
    const client = createTestClient();
    const originalIngest = client.ingestBatch;
    client.ingestBatch = (request: IngestBatchRequest) => {
      sendAttempts += 1;
      if (sendAttempts === 1) {
        return Promise.reject(new LocalDeviceHttpError(503, '{"error":{"code":"device_ingest_retryable"}}'));
      }
      return originalIngest(request);
    };
    const srcId = "test-src-boundary-retry";
    const records = transformRecordsToCollectorEnvelopes({
      batchId: "batch-boundary-retry",
      batchSeq: 1,
      connectorId: "test_connector",
      deviceId: "test-device",
      messages: [
        {
          data: { id: "m-1" },
          emitted_at: "2026-08-11T12:00:00.000Z",
          key: "m-1",
          stream: "messages",
          type: "RECORD",
        },
      ],
      sourceInstanceId: srcId,
    });
    outbox.enqueue({
      id: buildLocalDeviceOutboxId({
        kind: "record_batch",
        parts: ["batch-boundary-retry"],
        sourceInstanceId: srcId,
      }),
      kind: "record_batch" as const,
      payload: {
        batchId: "batch-boundary-retry",
        batchSeq: 1,
        connectorId: "test_connector",
        deviceId: "test-device",
        records,
        sourceInstanceId: srcId,
      },
      sourceInstanceId: srcId,
    });
    armed = true;
    const result = await drainCollectorOutbox({
      client,
      connectorId: "test_connector",
      holderId: "test-holder",
      outbox,
      policy: {
        drainBatchSize: 1,
        leaseMs: 60_000,
        maxAttempts: 3,
        maxDrainDurationMs: 60_000,
        maxDrainIterations: 20,
        maxEnqueuedBatchesPerRun: 10_000,
        maxQueueDepth: 10_000,
        maxRetryAfterMs: 60_000,
        retryBackoffMs: 2,
      },
      sourceInstanceId: srcId,
    });

    assert.equal(result.sent, 1, "the retry must complete instead of being abandoned at the read boundary");
    assert.equal(result.failed, 1, "the transient first attempt still counts as one failure");
    assert.equal(result.deadLettered, 0, "a transient failure under maxAttempts must not dead-letter");
    assert.equal(result.durationBudgetExceeded, false, "exit must be work-complete, not budget-driven");
    assert.equal(sendAttempts, 2, "exactly two sends: the transient failure and the successful retry");
    const summary = outbox.summary({ sourceInstanceId: srcId });
    assert.equal(summary.ready, 0, "no due row may remain ready after the drain returns");
    assert.equal(summary.succeeded, 1, "the row must be acknowledged after the retry");
  } finally {
    outbox.close();
  }
});

test("drainCollectorOutbox keeps a record_batch durably retryable under sustained device_ingest_retryable 503s at the production maxAttempts default, instead of dead-lettering on attempt-count exhaustion", async () => {
  // Reproduces the exact incident shape (local-ingest-backpressure-0810
  // audit): a bounded local collector hits the server's admission gate
  // (connector_instance_write_coordinator) under concurrent hosted-connector
  // load and gets repeated `503 device_ingest_retryable` with `Retry-After: 1`
  // — an explicit, authoritative "retry me" signal, not an unclassified
  // failure. Before the fix, `failOutboxItem` counted every failed attempt
  // identically regardless of error class, so 5 (production
  // DEFAULT_COLLECTOR_OUTBOX_POLICY.maxAttempts) consecutive 503s
  // dead-lettered the row even though the server never stopped saying
  // "retry". The fix: an explicit-transient error (matching
  // TRANSIENT_LOCAL_DEVICE_DEAD_LETTER_CLASS_RE, the same class
  // requeueTransientLocalDeviceDeadLetters already treats as self-healing)
  // must not consume the attempt-count budget that drives dead-letter.
  const queuePath = await tempQueuePath();
  const outbox = new LocalDeviceOutbox({ path: queuePath });
  try {
    let sendAttempts = 0;
    const client = createTestClient();
    // Mirrors ref-device-exporters.ts's device_ingest_retryable envelope
    // exactly, including a genuine Retry-After header (kept tiny so the
    // test runs fast without touching maxAttempts/retryBackoffMs — the
    // policy under test is the real, unmodified production default).
    client.ingestBatch = () => {
      sendAttempts += 1;
      return Promise.reject(
        new LocalDeviceHttpError(
          503,
          '{"error":{"code":"device_ingest_retryable","message":"Device ingest is temporarily unavailable; retry the same batch"}}',
          10
        )
      );
    };

    const srcId = "test-src-sustained-503";
    const records = transformRecordsToCollectorEnvelopes({
      batchId: "batch-sustained-503",
      batchSeq: 1,
      connectorId: "test_connector",
      deviceId: "test-device",
      messages: [
        {
          data: { id: "m-1" },
          emitted_at: "2026-08-10T12:00:00.000Z",
          key: "m-1",
          stream: "messages",
          type: "RECORD",
        },
      ],
      sourceInstanceId: srcId,
    });
    const itemId = buildLocalDeviceOutboxId({
      kind: "record_batch",
      parts: ["batch-sustained-503"],
      sourceInstanceId: srcId,
    });
    outbox.enqueue({
      id: itemId,
      kind: "record_batch" as const,
      payload: {
        batchId: "batch-sustained-503",
        batchSeq: 1,
        connectorId: "test_connector",
        deviceId: "test-device",
        records,
        sourceInstanceId: srcId,
      },
      sourceInstanceId: srcId,
    });

    // Real production default: maxAttempts: 5 (unmodified). Only
    // maxDrainIterations is widened (so ONE drain call can drive well past
    // 5 attempts) and retryBackoffMs is negligible so the test doesn't wait
    // through the real production backoff schedule on the transient path —
    // the fix makes that irrelevant anyway, since an explicit-transient
    // failure now backs off by the server's own (tiny, real) Retry-After
    // instead of policy.retryBackoffMs.
    const policy = {
      ...DEFAULT_COLLECTOR_OUTBOX_POLICY,
      maxDrainIterations: 20,
      retryBackoffMs: 1,
    };
    const result = await drainCollectorOutbox({
      client,
      connectorId: "test_connector",
      holderId: "test-holder",
      outbox,
      policy,
      sourceInstanceId: srcId,
    });

    assert.ok(sendAttempts >= 6, `expected more attempts than maxAttempts (5), got ${sendAttempts}`);
    assert.equal(result.sent, 0);
    assert.equal(
      result.deadLettered,
      0,
      "an explicit device_ingest_retryable signal must never dead-letter on attempt-count alone"
    );

    const item = outbox.get(itemId);
    assert.equal(item?.status, "ready", "row stays durably pending/backed-off, not owner-action dead-letter");
    assert.ok(
      (item?.attempt_count ?? 0) > policy.maxAttempts,
      "attempt_count legitimately exceeds maxAttempts for this class"
    );

    const summary = outbox.summary({ sourceInstanceId: srcId });
    assert.equal(summary.deadLetter, 0);
    assert.ok(summary.retrying > 0 || summary.ready > 0, "work remains durably retryable, not lost");
  } finally {
    outbox.close();
  }
});

test("drainCollectorOutbox honors a server Retry-After for an explicit-transient failure instead of the linear backoff schedule", async () => {
  // Counterweight to the sustained-503 test above: proves the fix reads the
  // server's actual Retry-After value (bounded by maxRetryAfterMs) rather
  // than ignoring it, and that the honored wait is the structural
  // LocalDeviceHttpError#retryAfterMs field, not a re-parse of the message.
  const queuePath = await tempQueuePath();
  const outbox = new LocalDeviceOutbox({ path: queuePath });
  try {
    let sendAttempts = 0;
    const client = createTestClient();
    const originalIngest = client.ingestBatch;
    client.ingestBatch = (request: IngestBatchRequest) => {
      sendAttempts += 1;
      if (sendAttempts === 1) {
        return Promise.reject(new LocalDeviceHttpError(503, '{"error":{"code":"device_ingest_retryable"}}', 300));
      }
      return originalIngest(request);
    };

    const srcId = "test-src-retry-after-honored";
    const records = transformRecordsToCollectorEnvelopes({
      batchId: "batch-retry-after",
      batchSeq: 1,
      connectorId: "test_connector",
      deviceId: "test-device",
      messages: [
        {
          data: { id: "m-1" },
          emitted_at: "2026-08-10T12:00:00.000Z",
          key: "m-1",
          stream: "messages",
          type: "RECORD",
        },
      ],
      sourceInstanceId: srcId,
    });
    outbox.enqueue({
      id: buildLocalDeviceOutboxId({
        kind: "record_batch",
        parts: ["batch-retry-after"],
        sourceInstanceId: srcId,
      }),
      kind: "record_batch" as const,
      payload: {
        batchId: "batch-retry-after",
        batchSeq: 1,
        connectorId: "test_connector",
        deviceId: "test-device",
        records,
        sourceInstanceId: srcId,
      },
      sourceInstanceId: srcId,
    });

    const startMs = Date.now();
    const result = await drainCollectorOutbox({
      client,
      connectorId: "test_connector",
      holderId: "test-holder",
      outbox,
      policy: {
        drainBatchSize: 4,
        leaseMs: 60_000,
        maxAttempts: 5,
        // Generous relative to the 300ms Retry-After: under concurrent test
        // load elapsed wall-clock can drift well past the server's honored
        // wait without indicating a defect; the budget only needs to be
        // comfortably below the 20s linear-backoff schedule to prove that
        // schedule was NOT used.
        maxDrainDurationMs: 60_000,
        maxDrainIterations: 100,
        maxEnqueuedBatchesPerRun: 10_000,
        maxQueueDepth: 10_000,
        maxRetryAfterMs: 60_000,
        // Deliberately much larger than the server's Retry-After so a pass
        // here proves the server value (300ms) was honored instead of the
        // linear schedule (which would wait >= 20_000ms on attempt 1).
        retryBackoffMs: 20_000,
      },
      sourceInstanceId: srcId,
    });
    const elapsedMs = Date.now() - startMs;

    assert.equal(result.sent, 1, "should send once (after honoring Retry-After)");
    assert.ok(elapsedMs >= 300, `elapsed ${elapsedMs}ms should be >= the server's Retry-After (300ms)`);
    assert.ok(elapsedMs < 20_000, `elapsed ${elapsedMs}ms should not wait the linear-backoff schedule (20s+)`);
  } finally {
    outbox.close();
  }
});

test("drainCollectorOutbox dead-letters on attempt-count exhaustion even when a NON-transient error's message is crafted to match the legacy prose regex exactly", async () => {
  // Mutation/counterweight test for classifyLocalDeviceFailure: a plain
  // Error (not LocalDeviceHttpError, not LocalDeviceRequestTimeoutError, no
  // structured `.cause.code`) whose message is deliberately crafted to
  // START WITH the exact anchored prefix
  // TRANSIENT_LOCAL_DEVICE_DEAD_LETTER_CLASS_RE matches ("fetch failed") —
  // proving this is a business-logic error impersonating the transient
  // prose shape, not an actual network fault — must still dead-letter on
  // attempt-count exhaustion. If classification still ran the legacy regex
  // against a live error's message, this row would incorrectly retry
  // forever instead of dead-lettering. Confirmed pre-existing regex WOULD
  // have misclassified this exact message as transient (verified against
  // the prior prose-matching implementation before this test was hardened).
  const outbox = new LocalDeviceOutbox({ path: await tempQueuePath() });
  try {
    const client = createTestClient();
    client.ingestBatch = () =>
      Promise.reject(
        new Error("fetch failed: destination rejected the batch as permanently malformed (not a network fault)")
      );

    const srcId = "test-src-misleading-prose";
    const records = transformRecordsToCollectorEnvelopes({
      batchId: "batch-misleading-prose",
      batchSeq: 1,
      connectorId: "test_connector",
      deviceId: "test-device",
      messages: [
        {
          data: { id: "m-1" },
          emitted_at: "2026-08-10T12:00:00.000Z",
          key: "m-1",
          stream: "messages",
          type: "RECORD",
        },
      ],
      sourceInstanceId: srcId,
    });
    const itemId = buildLocalDeviceOutboxId({
      kind: "record_batch",
      parts: ["batch-misleading-prose"],
      sourceInstanceId: srcId,
    });
    outbox.enqueue({
      id: itemId,
      kind: "record_batch" as const,
      payload: {
        batchId: "batch-misleading-prose",
        batchSeq: 1,
        connectorId: "test_connector",
        deviceId: "test-device",
        records,
        sourceInstanceId: srcId,
      },
      sourceInstanceId: srcId,
    });

    const result = await drainCollectorOutbox({
      client,
      connectorId: "test_connector",
      holderId: "test-holder",
      outbox,
      policy: {
        drainBatchSize: 1,
        leaseMs: 60_000,
        maxAttempts: 2,
        maxDrainDurationMs: 60_000,
        maxDrainIterations: 8,
        maxEnqueuedBatchesPerRun: 10_000,
        maxQueueDepth: 10_000,
        maxRetryAfterMs: 60_000,
        retryBackoffMs: 1,
      },
      sourceInstanceId: srcId,
    });

    assert.equal(result.deadLettered, 1, "a non-structured error must still dead-letter on attempt-count exhaustion");
    const item = outbox.get(itemId);
    assert.equal(item?.status, "dead_letter", "misleading message prose must not keep the row alive forever");
  } finally {
    outbox.close();
  }
});

test("drainCollectorOutbox classifies LocalDeviceHttpError as transient by structured status alone, independent of code/message content", async () => {
  // Mutation/counterweight test, inverse of the one above: a LocalDeviceHttpError
  // with status 503 but a completely unrelated code/message (no "503",
  // "device_ingest_retryable", or any legacy-regex substring anywhere in
  // the envelope) must still classify as explicit-transient. Guards against
  // a regression where classifyLocalDeviceFailure is narrowed to check
  // `error.code === "device_ingest_retryable"` (or similar code/message
  // matching) instead of the TYPED `.status` field — status 5xx/408/429 is
  // the authoritative signal per HTTP semantics, regardless of which PDPP
  // error code the server's envelope happens to carry.
  const outbox = new LocalDeviceOutbox({ path: await tempQueuePath() });
  try {
    let sendAttempts = 0;
    const client = createTestClient();
    client.ingestBatch = () => {
      sendAttempts += 1;
      // The envelope code/message deliberately shares NO substring with the
      // legacy regex ("408", "429", "5xx", "timed out", "fetch failed",
      // "ECONN", "ETIMEDOUT", "EAI_AGAIN", "ENOTFOUND") — only `.status`
      // carries the transient signal.
      return Promise.reject(new LocalDeviceHttpError(503, '{"error":{"code":"upstream_hiccup"}}'));
    };

    const srcId = "test-src-structured-status-only";
    const records = transformRecordsToCollectorEnvelopes({
      batchId: "batch-structured-status-only",
      batchSeq: 1,
      connectorId: "test_connector",
      deviceId: "test-device",
      messages: [
        {
          data: { id: "m-1" },
          emitted_at: "2026-08-10T12:00:00.000Z",
          key: "m-1",
          stream: "messages",
          type: "RECORD",
        },
      ],
      sourceInstanceId: srcId,
    });
    const itemId = buildLocalDeviceOutboxId({
      kind: "record_batch",
      parts: ["batch-structured-status-only"],
      sourceInstanceId: srcId,
    });
    outbox.enqueue({
      id: itemId,
      kind: "record_batch" as const,
      payload: {
        batchId: "batch-structured-status-only",
        batchSeq: 1,
        connectorId: "test_connector",
        deviceId: "test-device",
        records,
        sourceInstanceId: srcId,
      },
      sourceInstanceId: srcId,
    });

    const policy = {
      ...DEFAULT_COLLECTOR_OUTBOX_POLICY,
      maxDrainIterations: 20,
      retryBackoffMs: 1,
    };
    const result = await drainCollectorOutbox({
      client,
      connectorId: "test_connector",
      holderId: "test-holder",
      outbox,
      policy,
      sourceInstanceId: srcId,
    });

    assert.ok(
      sendAttempts > policy.maxAttempts,
      `expected attempts beyond maxAttempts (${policy.maxAttempts}), got ${sendAttempts}`
    );
    assert.equal(
      result.deadLettered,
      0,
      "a 503 status must classify transient by status alone, independent of code/message text"
    );
    const item = outbox.get(itemId);
    assert.equal(item?.status, "ready");
  } finally {
    outbox.close();
  }
});

test("drainCollectorOutbox classifies a network-transport fault as transient via structured .cause.code, and an unrecognized cause code as terminal", async () => {
  // Covers the third branch of classifyLocalDeviceFailure: a raw fetch
  // TypeError ("fetch failed", contentless) with the real fault nested on
  // `.cause` (the shape Node's fetch actually produces — see
  // describeThrownTransportError in http-retry.ts for the same pattern).
  // A recognized transport code (ECONNRESET) must classify transient; an
  // unrecognized one must NOT — proving the fix does not broaden to "any
  // error with a .cause is retried forever" (explicit non-broadening
  // requirement).
  const outbox = new LocalDeviceOutbox({ path: await tempQueuePath() });
  try {
    let sendAttempts = 0;
    const client = createTestClient();
    client.ingestBatch = () => {
      sendAttempts += 1;
      const transportFault = new Error("read ECONNRESET") as Error & {
        code: string;
      };
      transportFault.code = "ECONNRESET";
      const fetchFailed = new Error("fetch failed", { cause: transportFault });
      return Promise.reject(fetchFailed);
    };

    const srcId = "test-src-network-cause-code";
    const records = transformRecordsToCollectorEnvelopes({
      batchId: "batch-network-cause-code",
      batchSeq: 1,
      connectorId: "test_connector",
      deviceId: "test-device",
      messages: [
        {
          data: { id: "m-1" },
          emitted_at: "2026-08-10T12:00:00.000Z",
          key: "m-1",
          stream: "messages",
          type: "RECORD",
        },
      ],
      sourceInstanceId: srcId,
    });
    const itemId = buildLocalDeviceOutboxId({
      kind: "record_batch",
      parts: ["batch-network-cause-code"],
      sourceInstanceId: srcId,
    });
    outbox.enqueue({
      id: itemId,
      kind: "record_batch" as const,
      payload: {
        batchId: "batch-network-cause-code",
        batchSeq: 1,
        connectorId: "test_connector",
        deviceId: "test-device",
        records,
        sourceInstanceId: srcId,
      },
      sourceInstanceId: srcId,
    });

    const policy = {
      ...DEFAULT_COLLECTOR_OUTBOX_POLICY,
      maxDrainIterations: 20,
      retryBackoffMs: 1,
    };
    const result = await drainCollectorOutbox({
      client,
      connectorId: "test_connector",
      holderId: "test-holder",
      outbox,
      policy,
      sourceInstanceId: srcId,
    });

    assert.ok(sendAttempts > policy.maxAttempts, `expected attempts beyond maxAttempts, got ${sendAttempts}`);
    assert.equal(result.deadLettered, 0, "ECONNRESET on .cause.code must classify transient structurally");
    assert.equal(outbox.get(itemId)?.status, "ready");
  } finally {
    outbox.close();
  }
});

test("drainCollectorOutbox dead-letters a network error whose .cause has no recognized transport code, rather than retrying forever", async () => {
  // Explicit non-broadening guard: an error with SOME .cause but an
  // unrecognized/absent code must NOT be swept into infinite retries just
  // because it superficially resembles a transport failure.
  const outbox = new LocalDeviceOutbox({ path: await tempQueuePath() });
  try {
    const client = createTestClient();
    client.ingestBatch = () => {
      const unknownFault = new Error("something odd happened") as Error & {
        code: string;
      };
      unknownFault.code = "EWEIRD_UNRECOGNIZED_CODE";
      return Promise.reject(new Error("fetch failed", { cause: unknownFault }));
    };

    const srcId = "test-src-unrecognized-cause-code";
    const records = transformRecordsToCollectorEnvelopes({
      batchId: "batch-unrecognized-cause-code",
      batchSeq: 1,
      connectorId: "test_connector",
      deviceId: "test-device",
      messages: [
        {
          data: { id: "m-1" },
          emitted_at: "2026-08-10T12:00:00.000Z",
          key: "m-1",
          stream: "messages",
          type: "RECORD",
        },
      ],
      sourceInstanceId: srcId,
    });
    const itemId = buildLocalDeviceOutboxId({
      kind: "record_batch",
      parts: ["batch-unrecognized-cause-code"],
      sourceInstanceId: srcId,
    });
    outbox.enqueue({
      id: itemId,
      kind: "record_batch" as const,
      payload: {
        batchId: "batch-unrecognized-cause-code",
        batchSeq: 1,
        connectorId: "test_connector",
        deviceId: "test-device",
        records,
        sourceInstanceId: srcId,
      },
      sourceInstanceId: srcId,
    });

    const result = await drainCollectorOutbox({
      client,
      connectorId: "test_connector",
      holderId: "test-holder",
      outbox,
      policy: {
        drainBatchSize: 1,
        leaseMs: 60_000,
        maxAttempts: 2,
        maxDrainDurationMs: 60_000,
        maxDrainIterations: 8,
        maxEnqueuedBatchesPerRun: 10_000,
        maxQueueDepth: 10_000,
        maxRetryAfterMs: 60_000,
        retryBackoffMs: 1,
      },
      sourceInstanceId: srcId,
    });

    assert.equal(
      result.deadLettered,
      1,
      "an unrecognized cause code must still dead-letter on attempt-count exhaustion"
    );
    assert.equal(outbox.get(itemId)?.status, "dead_letter");
  } finally {
    outbox.close();
  }
});

test("drainCollectorOutbox exits cleanly when abort fires during backoff wait", async () => {
  const queuePath = await tempQueuePath();
  const outbox = new LocalDeviceOutbox({ path: queuePath });
  const client = createTestClient();
  client.ingestBatch = () => Promise.reject(new LocalDeviceHttpError(500, ""));

  const srcId = "test-src-abort";
  outbox.enqueue({
    id: "test:abort-item",
    kind: "record_batch" as const,
    payload: { records: [] },
    sourceInstanceId: srcId,
  });

  const [claimedItem] = outbox.claimReady({
    holder: "test",
    leaseMs: 60_000,
    sourceInstanceId: srcId,
  });
  assert.ok(claimedItem);

  outbox.failRetryable({
    error: "local device request failed: 500",
    holder: "test",
    id: claimedItem.id,
    leaseEpoch: claimedItem.lease_epoch,
    retryBackoffMs: 10_000,
  });

  const controller = new AbortController();
  const holderId = "test-holder";

  const drainPromise = drainCollectorOutbox({
    abortSignal: controller.signal,
    client,
    connectorId: "test_connector",
    holderId,
    outbox,
    policy: {
      drainBatchSize: 4,
      leaseMs: 60_000,
      maxAttempts: 3,
      maxDrainDurationMs: 30_000,
      maxDrainIterations: 100,
      maxEnqueuedBatchesPerRun: 10_000,
      maxQueueDepth: 10_000,
      maxRetryAfterMs: 60_000,
      retryBackoffMs: 30_000,
    },
    sourceInstanceId: srcId,
  });

  setTimeout(() => controller.abort(new Error("user abort")), 100);

  let caughtError: Error | null = null;
  try {
    await drainPromise;
  } catch (error) {
    if (error instanceof Error) {
      caughtError = error;
    }
  }

  assert.ok(caughtError, "drain should throw on abort");
  assert.equal(caughtError?.message, "user abort", "should propagate abort reason");

  const nextRetry = outbox.nextRetryTime({ sourceInstanceId: srcId });
  assert.ok(nextRetry, "backoff item should still exist for next drain");

  outbox.close();
});

test("abort signal listener cleanup (regression: listener must be removed on abort)", async () => {
  const controller = new AbortController();
  let listenerCount = 0;
  let removeCount = 0;

  type AddListenerArgs = Parameters<typeof controller.signal.addEventListener>;
  type RemoveListenerArgs = Parameters<typeof controller.signal.removeEventListener>;

  const originalAddEventListener = controller.signal.addEventListener;
  const originalRemoveEventListener = controller.signal.removeEventListener;

  controller.signal.addEventListener = function (
    type: AddListenerArgs[0],
    listener: AddListenerArgs[1],
    options?: AddListenerArgs[2]
  ) {
    if (type === "abort") {
      listenerCount += 1;
    }
    return originalAddEventListener.call(this, type, listener, options);
  };

  controller.signal.removeEventListener = function (type: RemoveListenerArgs[0], listener: RemoveListenerArgs[1]) {
    if (type === "abort") {
      removeCount += 1;
    }
    return originalRemoveEventListener.call(this, type, listener);
  };

  const queuePath = await tempQueuePath();
  const outbox = new LocalDeviceOutbox({ path: queuePath });
  const client = createTestClient();
  client.ingestBatch = () => Promise.reject(new LocalDeviceHttpError(500, ""));

  const srcId = "test-src-abort-cleanup";
  const records = transformRecordsToCollectorEnvelopes({
    batchId: "batch-abort",
    batchSeq: 1,
    connectorId: "test_connector",
    deviceId: "test-device",
    messages: [
      {
        data: { id: "m-abort" },
        emitted_at: "2026-08-09T12:00:00.000Z",
        key: "m-abort",
        stream: "messages",
        type: "RECORD",
      },
    ],
    sourceInstanceId: srcId,
  });
  outbox.enqueue({
    id: buildLocalDeviceOutboxId({
      kind: "record_batch",
      parts: ["batch-abort"],
      sourceInstanceId: srcId,
    }),
    kind: "record_batch" as const,
    payload: {
      batchId: "batch-abort",
      batchSeq: 1,
      connectorId: "test_connector",
      deviceId: "test-device",
      records,
      sourceInstanceId: srcId,
    },
    sourceInstanceId: srcId,
  });

  const drainPromise = drainCollectorOutbox({
    abortSignal: controller.signal,
    client,
    connectorId: "test_connector",
    holderId: "test-holder",
    outbox,
    policy: {
      drainBatchSize: 4,
      leaseMs: 60_000,
      maxAttempts: 3,
      maxDrainDurationMs: 15_000,
      maxDrainIterations: 100,
      maxEnqueuedBatchesPerRun: 10_000,
      maxQueueDepth: 10_000,
      maxRetryAfterMs: 60_000,
      retryBackoffMs: 5000,
    },
    sourceInstanceId: srcId,
  });

  setTimeout(() => controller.abort(new Error("abort for cleanup test")), 100);

  let caughtError: Error | null = null;
  try {
    await drainPromise;
  } catch (error) {
    if (error instanceof Error) {
      caughtError = error;
    }
  }

  assert.ok(caughtError, "drain should throw on abort");
  assert.equal(listenerCount, 1, "exactly one abort listener should be added");
  assert.equal(removeCount, 1, "exactly one abort listener should be removed (cleanup on abort)");

  outbox.close();
});

test("drainCollectorOutbox exits with budget exceeded when wait exceeds duration limit", async () => {
  const queuePath = await tempQueuePath();
  const outbox = new LocalDeviceOutbox({ path: queuePath });
  const client = createTestClient();
  client.ingestBatch = () => Promise.reject(new LocalDeviceHttpError(500, ""));

  const srcId = "test-src-budget";
  const records = transformRecordsToCollectorEnvelopes({
    batchId: "batch-budget",
    batchSeq: 1,
    connectorId: "test_connector",
    deviceId: "test-device",
    messages: [
      {
        data: { id: "m-budget" },
        emitted_at: "2026-08-09T12:00:00.000Z",
        key: "m-budget",
        stream: "messages",
        type: "RECORD",
      },
    ],
    sourceInstanceId: srcId,
  });
  outbox.enqueue({
    id: buildLocalDeviceOutboxId({
      kind: "record_batch",
      parts: ["batch-budget"],
      sourceInstanceId: srcId,
    }),
    kind: "record_batch" as const,
    payload: {
      batchId: "batch-budget",
      batchSeq: 1,
      connectorId: "test_connector",
      deviceId: "test-device",
      records,
      sourceInstanceId: srcId,
    },
    sourceInstanceId: srcId,
  });

  const holderId = "test-holder";
  const result = await drainCollectorOutbox({
    client,
    connectorId: "test_connector",
    holderId,
    outbox,
    policy: {
      drainBatchSize: 4,
      leaseMs: 60_000,
      maxAttempts: 3,
      maxDrainDurationMs: 1000,
      maxDrainIterations: 100,
      maxEnqueuedBatchesPerRun: 10_000,
      maxQueueDepth: 10_000,
      maxRetryAfterMs: 60_000,
      retryBackoffMs: 5000,
    },
    sourceInstanceId: srcId,
  });

  assert.equal(result.durationBudgetExceeded, true, "should exit with budget exceeded");
  assert.equal(result.sent, 0, "no items should be sent");
  assert.equal(result.failed, 1, "one item should have failed and been re-queued");

  const nextRetry = outbox.nextRetryTime({ sourceInstanceId: srcId });
  assert.ok(nextRetry, "backoff item should still exist for next drain");

  outbox.close();
});

test("nextRetryTime excludes dead_letter rows (terminal, never retry)", async () => {
  const queuePath = await tempQueuePath();
  const outbox = new LocalDeviceOutbox({ path: queuePath });
  const srcId = "test-src-deadletter";

  const item1 = outbox.enqueue({
    id: "test:ready-1",
    kind: "record_batch" as const,
    nextAttemptAt: new Date(Date.now() + 5000),
    payload: { records: [] },
    sourceInstanceId: srcId,
  });

  outbox.enqueue({
    id: "test:dead-1",
    kind: "record_batch" as const,
    payload: { records: [] },
    sourceInstanceId: srcId,
  });

  const [claimedItem] = outbox.claimReady({
    holder: "h1",
    leaseMs: 60_000,
    sourceInstanceId: srcId,
  });
  assert.ok(claimedItem);

  outbox.deadLetter({
    error: "permanently failed",
    holder: "h1",
    id: claimedItem.id,
    leaseEpoch: claimedItem.lease_epoch,
  });

  const nextRetry = outbox.nextRetryTime({ sourceInstanceId: srcId });
  assert.ok(nextRetry, "nextRetryTime should return the ready item's time");
  assert.equal(
    new Date(nextRetry).getTime(),
    new Date(item1.next_attempt_at).getTime(),
    "should match ready item's time, not dead-letter"
  );

  outbox.close();
});

test("nextRetryTime excludes leased rows (belong to active drainers)", async () => {
  const queuePath = await tempQueuePath();
  const outbox = new LocalDeviceOutbox({ path: queuePath });
  const srcId = "test-src-leased";

  const item1 = outbox.enqueue({
    id: "test:ready-2",
    kind: "record_batch" as const,
    nextAttemptAt: new Date(Date.now() + 3000),
    payload: { records: [] },
    sourceInstanceId: srcId,
  });

  outbox.enqueue({
    id: "test:immediate-item",
    kind: "record_batch" as const,
    payload: { records: [] },
    sourceInstanceId: srcId,
  });

  const [claimedImmediate] = outbox.claimReady({
    holder: "h1",
    leaseMs: 60_000,
    sourceInstanceId: srcId,
  });
  assert.ok(claimedImmediate, "should claim the immediately-ready item");

  const nextRetry = outbox.nextRetryTime({ sourceInstanceId: srcId });
  assert.ok(nextRetry, "nextRetryTime should return the future ready item's time");
  assert.equal(
    new Date(nextRetry).getTime(),
    new Date(item1.next_attempt_at).getTime(),
    "should match future ready item's time, not the leased item"
  );

  outbox.close();
});

test("drainCollectorOutbox waits for checkpoint blocked by delayed predecessor", async () => {
  const queuePath = await tempQueuePath();
  const outbox = new LocalDeviceOutbox({ path: queuePath });
  let sendAttempts = 0;
  const client = createTestClient();
  const originalIngest = client.ingestBatch;
  client.ingestBatch = (request: IngestBatchRequest) => {
    sendAttempts += 1;
    if (sendAttempts === 1) {
      return Promise.reject(new LocalDeviceHttpError(500, ""));
    }
    return originalIngest(request);
  };

  const srcId = "test-src-blocked";
  const records = transformRecordsToCollectorEnvelopes({
    batchId: "batch-blocked",
    batchSeq: 1,
    connectorId: "test_connector",
    deviceId: "test-device",
    messages: [
      {
        data: { id: "m-block" },
        emitted_at: "2026-08-09T12:00:00.000Z",
        key: "m-block",
        stream: "messages",
        type: "RECORD",
      },
    ],
    sourceInstanceId: srcId,
  });
  outbox.enqueue({
    id: buildLocalDeviceOutboxId({
      kind: "record_batch",
      parts: ["batch-blocked"],
      sourceInstanceId: srcId,
    }),
    kind: "record_batch" as const,
    payload: {
      batchId: "batch-blocked",
      batchSeq: 1,
      connectorId: "test_connector",
      deviceId: "test-device",
      records,
      sourceInstanceId: srcId,
    },
    sourceInstanceId: srcId,
  });

  outbox.enqueue({
    id: buildLocalDeviceOutboxId({
      kind: "checkpoint",
      parts: ["after-record"],
      sourceInstanceId: srcId,
    }),
    kind: "checkpoint" as const,
    payload: {
      connectorId: "test_connector",
      sourceInstanceId: srcId,
      state: { after: "record" },
    },
    sourceInstanceId: srcId,
  });

  const holderId = "test-holder";
  const startMs = Date.now();
  const result = await drainCollectorOutbox({
    client,
    connectorId: "test_connector",
    holderId,
    outbox,
    policy: {
      drainBatchSize: 4,
      leaseMs: 60_000,
      maxAttempts: 3,
      maxDrainDurationMs: 15_000,
      maxDrainIterations: 100,
      maxEnqueuedBatchesPerRun: 10_000,
      maxQueueDepth: 10_000,
      maxRetryAfterMs: 60_000,
      retryBackoffMs: 1000,
    },
    sourceInstanceId: srcId,
  });
  const elapsedMs = Date.now() - startMs;

  assert.ok(elapsedMs >= 1000, `elapsed ${elapsedMs}ms should be >= 1000ms (waited for predecessor)`);
  assert.equal(result.sent, 2, "should send record + checkpoint");
  assert.equal(result.failed, 1, "one item should have failed initially");
  assert.equal(sendAttempts, 2, "should attempt record send twice (fail + retry)");

  const summary = outbox.summary({ sourceInstanceId: srcId });
  assert.equal(summary.succeeded, 2, "both record and checkpoint should succeed");

  outbox.close();
});

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForFile(path: string, budgetMs: number, deadline = Date.now() + budgetMs): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (Date.now() > deadline) {
      throw new Error(`fixture never wrote ${path}`, { cause: error });
    }
    await delay(25);
    return waitForFile(path, budgetMs, deadline);
  }
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** A connector that ignores SIGTERM and writes its pid once that handler is installed. */
async function writeSigtermIgnoringConnector(afterStart: string): Promise<{ fixture: string; pidFile: string }> {
  const pidFile = join(await mkdtemp(join(tmpdir(), "pdpp-sigterm-")), "pid");
  const fixture = await writeFixtureConnector({
    script: `
      process.on("SIGTERM", () => {});
      // Watchdog: if the runner fails to kill this process, it still ends, so a
      // regression fails the assertions instead of hanging the test run.
      setTimeout(() => process.exit(70), 30_000).unref();
      await new Promise((resolve) => {
        let input = "";
        process.stdin.on("data", (chunk) => { input += chunk; if (input.includes("\\n")) resolve(); });
      });
      (await import("node:fs")).writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
      ${afterStart}
      setInterval(() => {}, 1000);
    `,
  });
  return { fixture, pidFile };
}

test("cancelling a run force-stops a connector that ignores SIGTERM", async () => {
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const { fixture, pidFile } = await writeSigtermIgnoringConnector("");
    const controller = new AbortController();
    const run = runCollectorConnector({
      abortSignal: controller.signal,
      baseUrl: harness.url,
      connector: {
        args: [fixture],
        command: "node",
        connector_id: "fixture-ignores-sigterm",
        protocol_capabilities: [],
        runtime_requirements: { bindings: {} },
        streams: ["messages"],
      },
      deviceId: "device-1",
      deviceToken: "device-token",
      executionRoot: TEST_EXECUTION_ROOT,
      queuePath: await tempQueuePath(),
      sourceInstanceId: "src-ignores-sigterm",
    });
    const settled = run.then(
      () => "resolved",
      (error: unknown) =>
        error instanceof Error && error.name === "AbortError" ? "aborted" : `rejected: ${String(error)}`
    );
    const pid = Number(await waitForFile(pidFile, 10_000));
    controller.abort();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      settled,
      new Promise<string>((resolve) => {
        timer = setTimeout(() => resolve("still running"), 10_000);
      }),
    ]);
    clearTimeout(timer);
    assert.equal(outcome, "aborted", "the run must end as cancelled after the SIGKILL escalation");
    assert.equal(processIsAlive(pid), false);
  } finally {
    await harness.close();
  }
});

test("unreadable connector output stops a connector that ignores SIGTERM", async () => {
  const harness = await startCollectorHarness({ priorState: {} });
  try {
    const { fixture, pidFile } = await writeSigtermIgnoringConnector('process.stdout.write("not a protocol line\\n");');
    const run = runCollectorConnector({
      baseUrl: harness.url,
      connector: {
        args: [fixture],
        command: "node",
        connector_id: "fixture-bad-output-ignores-sigterm",
        protocol_capabilities: [],
        runtime_requirements: { bindings: {} },
        streams: ["messages"],
      },
      deviceId: "device-1",
      deviceToken: "device-token",
      executionRoot: TEST_EXECUTION_ROOT,
      queuePath: await tempQueuePath(),
      sourceInstanceId: "src-bad-output-ignores-sigterm",
    });
    const settled = run.then(
      () => "resolved",
      (error: unknown) =>
        /failed to start or stream output/.test(String(error)) ? "failed" : `rejected: ${String(error)}`
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      settled,
      new Promise<string>((resolve) => {
        timer = setTimeout(() => resolve("still running"), 10_000);
      }),
    ]);
    clearTimeout(timer);
    assert.equal(outcome, "failed", "the run must fail once the SIGKILL escalation has stopped the connector");
    const pid = Number(await waitForFile(pidFile, 10_000));
    assert.equal(processIsAlive(pid), false, "the connector process must not outlive the failed run");
  } finally {
    await harness.close();
  }
});
