// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { inspect } from "node:util";
import type { CaptureBlobArtifactInput } from "./local-device-blob-capture.ts";
import { BlobCaptureError, captureBlobArtifact, isBlobUploadPayload } from "./local-device-blob-capture.ts";
import { hashCanonicalJson } from "./local-device-envelope.ts";
import { LocalDeviceOutbox } from "./local-device-outbox.ts";

const body = Buffer.from("synthetic artifact");
const content = [body];
const sha256 = createHash("sha256").update(body).digest("hex");
const sourceInstanceId = "  test-source  ";
const originalPayload = {
  connectorId: "test-connector",
  connectorInstanceId: null,
  jsonPath: "/attachment/~0/~1",
  mimeType: "application/octet-stream",
  recordKey: "test-record",
  sha256,
  sizeBytes: body.byteLength,
  sourceInstanceId,
  stream: "test-stream",
};

type CaptureSpool = CaptureBlobArtifactInput["spool"];

function fixture(outbox: LocalDeviceOutbox): CaptureBlobArtifactInput {
  const spool = {
    put(received) {
      assert.equal(received, content);
      return Promise.resolve({ sha256, sizeBytes: body.byteLength } as Awaited<ReturnType<CaptureSpool["put"]>>);
    },
  } satisfies Pick<CaptureSpool, "put">;
  return { ...originalPayload, content, outbox, spool: spool as unknown as CaptureSpool };
}

test("capture replays exact source bytes as one unchanged durable upload row", async (t) => {
  const outbox = new LocalDeviceOutbox({ path: ":memory:" });
  t.after(() => outbox.close());
  const input = fixture(outbox);

  const first = await captureBlobArtifact(input);
  const original = outbox.list();
  const again = await captureBlobArtifact(input);

  assert.deepEqual(again, first);
  assert.equal(first.sha256, sha256);
  assert.equal(first.sizeBytes, body.byteLength);
  assert.equal(original.length, 1);
  const row = outbox.get(first.outboxId);
  assert.ok(row);
  assert.equal(row.id, first.outboxId);
  assert.equal(row.kind, "blob_upload");
  assert.equal(row.source_instance_id, sourceInstanceId);
  assert.equal(row.status, "ready");
  assert.deepEqual(row.payload, originalPayload);
  assert.equal(row.body_hash, hashCanonicalJson(originalPayload));
  assert.notEqual(row.body_hash, sha256);
  assert.deepEqual(outbox.list(), original);
});

test("same digest with contradictory size or MIME cannot mutate the existing row", async (t) => {
  const outbox = new LocalDeviceOutbox({ path: ":memory:" });
  t.after(() => outbox.close());
  const input = fixture(outbox);
  const first = await captureBlobArtifact(input);
  const original = outbox.list();
  assert.equal(original.length, 1);
  assert.equal(original[0]?.id, first.outboxId);

  const contradictorySpool = {
    put() {
      return Promise.resolve({ sha256, sizeBytes: body.byteLength + 1 } as Awaited<ReturnType<CaptureSpool["put"]>>);
    },
  } satisfies Pick<CaptureSpool, "put">;
  for (const contradictory of [
    { ...input, spool: contradictorySpool as unknown as CaptureSpool },
    { ...input, mimeType: "text/plain" },
  ]) {
    // biome-ignore lint/performance/noAwaitInLoops: each case inspects the shared outbox after its own rejection.
    await assert.rejects(
      captureBlobArtifact(contradictory),
      (error: unknown) =>
        error instanceof BlobCaptureError &&
        error.stage === "enqueue" &&
        error.errorCode === "LOCAL_OUTBOX_ID_COLLISION"
    );
    assert.deepEqual(outbox.list(), original);
  }
});

test("a rejected spool write never queues an upload", async (t) => {
  const outbox = new LocalDeviceOutbox({ path: ":memory:" });
  t.after(() => outbox.close());
  const spool = {
    put() {
      return Promise.reject(new Error("synthetic spool failure"));
    },
  } satisfies Pick<CaptureSpool, "put">;
  await assert.rejects(
    captureBlobArtifact({ ...fixture(outbox), spool: spool as unknown as CaptureSpool }),
    (error: unknown) => error instanceof BlobCaptureError && error.stage === "spool" && error.errorCode === "unknown"
  );
  assert.deepEqual(outbox.list(), []);
});

test("blob upload guard accepts nullable instance, optional pointer and zero bytes", () => {
  const { jsonPath: _jsonPath, ...withoutPointer } = originalPayload;
  assert.ok(isBlobUploadPayload(withoutPointer));
  assert.ok(isBlobUploadPayload(originalPayload));
  assert.ok(isBlobUploadPayload({ ...originalPayload, connectorInstanceId: "instance-1", jsonPath: "", sizeBytes: 0 }));
});

test("capture rejects a legacy field path before spooling or queue admission", async (t) => {
  const outbox = new LocalDeviceOutbox({ path: ":memory:" });
  t.after(() => outbox.close());
  const input = fixture(outbox);
  const spoolWrites = t.mock.method(input.spool, "put");

  await assert.rejects(captureBlobArtifact({ ...input, jsonPath: "legacy.field" }), /RFC 6901 JSON pointer/u);
  assert.equal(spoolWrites.mock.callCount(), 0);
  assert.deepEqual(outbox.list(), []);
});

test("blob upload guard rejects malformed digest, byte count, instance or pointer", () => {
  for (const invalid of [
    { sha256: sha256.slice(1) },
    { sha256: "g".repeat(64) },
    { sha256: `${sha256.slice(1)}\n` },
    { sizeBytes: -1 },
    { sizeBytes: 1.5 },
    { sizeBytes: Number.POSITIVE_INFINITY },
    { sizeBytes: Number.MAX_SAFE_INTEGER + 1 },
    { connectorInstanceId: undefined },
    { connectorInstanceId: 7 },
    { jsonPath: null },
    { jsonPath: "attachment" },
    { jsonPath: "/invalid/~2" },
  ]) {
    assert.equal(isBlobUploadPayload({ ...originalPayload, ...invalid }), false);
  }
});

const SENTINEL_RECORD_KEY = "SENTINEL-RECORD-5e2b@example.com";
const SENTINEL_DEPENDENCY = "SENTINEL-DEPENDENCY-5e2b";
const SENTINEL_PATH = "/home/SENTINEL-PATH-5e2b/blobs";

/** Everything a log line, a serializer or a debugger could show about an error and its causes. */
function everythingShownAbout(error: unknown): string {
  const parts: string[] = [String(error), inspect(error, { depth: null, showHidden: true })];
  for (let current: unknown = error, depth = 0; current && depth < 10; depth += 1) {
    if (current instanceof Error) {
      parts.push(current.message, current.stack ?? "", JSON.stringify(current, Object.getOwnPropertyNames(current)));
      current = (current as { cause?: unknown }).cause;
    } else {
      parts.push(String(current));
      break;
    }
  }
  return parts.join("\n");
}

function dependencyError(code: unknown): Error {
  return Object.assign(
    new Error(`${SENTINEL_DEPENDENCY}: cannot write ${SENTINEL_PATH}/${SENTINEL_RECORD_KEY}`, {
      cause: new Error(`inner ${SENTINEL_DEPENDENCY} ${SENTINEL_RECORD_KEY}`),
    }),
    { code, path: `${SENTINEL_PATH}/${SENTINEL_RECORD_KEY}` }
  );
}

function assertNoSentinels(error: unknown): void {
  const shown = everythingShownAbout(error);
  for (const sentinel of [SENTINEL_RECORD_KEY, SENTINEL_DEPENDENCY, SENTINEL_PATH, "SENTINEL-"]) {
    assert.ok(!shown.includes(sentinel), `${sentinel} appears in what the error shows`);
  }
}

async function captureFailure(input: CaptureBlobArtifactInput): Promise<BlobCaptureError> {
  let failure: unknown;
  try {
    await captureBlobArtifact(input);
  } catch (error) {
    failure = error;
  }
  assert.ok(failure instanceof BlobCaptureError, "the failure is a BlobCaptureError");
  return failure;
}

test("a spool failure names the connector, stream, stage and a safe code, and nothing from the record or the dependency", async (t) => {
  const outbox = new LocalDeviceOutbox({ path: ":memory:" });
  t.after(() => outbox.close());
  const spool = { put: () => Promise.reject(dependencyError("ENOSPC")) } as unknown as CaptureSpool;

  const failure = await captureFailure({ ...fixture(outbox), recordKey: SENTINEL_RECORD_KEY, spool });

  assert.equal(failure.stage, "spool");
  assert.equal(failure.errorCode, "ENOSPC");
  assert.match(failure.message, /spool/u);
  assert.match(failure.message, /connector test-connector/u);
  assert.match(failure.message, /stream test-stream/u);
  assert.match(failure.message, /ENOSPC/u);
  assert.match(failure.message, /correlation [0-9a-f]{12}\b/u);
  assert.equal(failure.sha256, undefined, "nothing was spooled, so there is no digest");
  assert.equal(failure.cause, undefined, "the dependency's error is not kept");
  assertNoSentinels(failure);
  assert.equal(outbox.list().length, 0);
});

test("an enqueue failure adds the digest of the spooled body and still names nothing from the record or the dependency", async (t) => {
  const outbox = new LocalDeviceOutbox({ path: ":memory:" });
  t.after(() => outbox.close());
  const input = { ...fixture(outbox), recordKey: SENTINEL_RECORD_KEY };
  (outbox as unknown as { enqueue: () => never }).enqueue = () => {
    throw dependencyError("SQLITE_FULL");
  };

  const failure = await captureFailure(input);

  assert.equal(failure.stage, "enqueue");
  assert.equal(failure.errorCode, "SQLITE_FULL");
  assert.equal(failure.sha256, sha256);
  assert.match(failure.message, /outbox/u);
  assert.match(failure.message, /connector test-connector/u);
  assert.match(failure.message, /stream test-stream/u);
  assert.ok(failure.message.includes(sha256), "the digest of the spooled body is named");
  assert.equal(failure.cause, undefined);
  assertNoSentinels(failure);
});

test("a dependency code that is not a plain identifier is reported as unknown", async (t) => {
  const outbox = new LocalDeviceOutbox({ path: ":memory:" });
  t.after(() => outbox.close());
  for (const code of [
    `SENTINEL code with spaces ${SENTINEL_RECORD_KEY}`,
    42,
    undefined,
    "SENTINEL_CODE_X",
    "ENOSPC_BUT_NOT_REALLY",
  ]) {
    const spool = { put: () => Promise.reject(dependencyError(code)) } as unknown as CaptureSpool;
    // biome-ignore lint/performance/noAwaitInLoops: each case inspects its own failure in turn.
    const failure = await captureFailure({ ...fixture(outbox), recordKey: SENTINEL_RECORD_KEY, spool });
    assert.equal(failure.errorCode, "unknown");
    assertNoSentinels(failure);
  }
});

test("the correlation id is the same for one record and not derived from it", async (t) => {
  const outbox = new LocalDeviceOutbox({ path: ":memory:" });
  t.after(() => outbox.close());
  const spool = { put: () => Promise.reject(dependencyError("EIO")) } as unknown as CaptureSpool;
  const first = await captureFailure({ ...fixture(outbox), recordKey: SENTINEL_RECORD_KEY, spool });
  const again = await captureFailure({ ...fixture(outbox), recordKey: SENTINEL_RECORD_KEY, spool });
  const other = await captureFailure({ ...fixture(outbox), recordKey: "another-record", spool });

  assert.equal(again.correlationId, first.correlationId, "a repeated failure of one record is recognisable");
  assert.notEqual(other.correlationId, first.correlationId);
  const unsalted = createHash("sha256").update(SENTINEL_RECORD_KEY).digest("hex");
  assert.ok(!unsalted.startsWith(first.correlationId), "the id is not a plain hash of the record key");
});
