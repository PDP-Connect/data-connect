// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createHmac, randomBytes } from "node:crypto";
import type { LocalDeviceBlobSpool, LocalDeviceBlobSpoolContent } from "./local-device-blob-spool.ts";
import type { LocalDeviceOutbox } from "./local-device-outbox.ts";
import { buildLocalDeviceOutboxId } from "./local-device-outbox.ts";

/**
 * Durable payload of a `blob_upload` outbox row.
 *
 * It names the spooled body by digest rather than carrying it: `payload_json`
 * is TEXT and must stay small enough that the outbox's existing prune,
 * compact, and dead-letter-summary machinery keeps working on a multi-GB
 * capture. The bytes live in the spool; this is the delivery instruction.
 */
export interface BlobUploadPayload {
  connectorId: string;
  connectorInstanceId: string | null;
  /** Optional JSON pointer to the field the blob backs, for server binding. */
  jsonPath?: string;
  mimeType: string;
  recordKey: string;
  /** sha256 of the spooled body, computed during spooling. */
  sha256: string;
  sizeBytes: number;
  sourceInstanceId: string;
  stream: string;
}

export interface CaptureBlobArtifactInput {
  connectorId: string;
  connectorInstanceId?: string | null;
  content: LocalDeviceBlobSpoolContent;
  jsonPath?: string;
  mimeType: string;
  outbox: LocalDeviceOutbox;
  recordKey: string;
  sourceInstanceId: string;
  spool: LocalDeviceBlobSpool;
  stream: string;
}

/**
 * A capture that failed to spool or to queue.
 *
 * It names the connector, the stream, the stage, a stable code, the digest of the body once it is spooled, and an
 * opaque correlation id. It never carries the record key (which can be an email address or a provider id tied to a
 * person), the dependency's error text, or the dependency's error as a cause: those can quote paths, keys and
 * content. The correlation id is a keyed hash of the record coordinates, keyed per process: a repeated failure of one
 * record in a run is recognisable, and the id cannot be turned back into the key by hashing guesses.
 */
export class BlobCaptureError extends Error {
  readonly connectorId: string;
  readonly correlationId: string;
  /** A stable code from the dependency's error (for example `ENOSPC`), or `unknown`. */
  readonly errorCode: string;
  readonly sha256: string | undefined;
  readonly stage: "enqueue" | "spool";
  readonly stream: string;

  constructor(input: {
    connectorId: string;
    correlationId: string;
    errorCode: string;
    sha256?: string;
    stage: "enqueue" | "spool";
    stream: string;
  }) {
    const what = input.stage === "spool" ? "spool the body" : "queue the upload in the outbox";
    const digest = input.sha256 ? `, spooled body sha256 ${input.sha256}` : "";
    super(
      `blob capture failed to ${what} for connector ${input.connectorId}, stream ${input.stream} (code ${input.errorCode}${digest}, correlation ${input.correlationId})`
    );
    this.name = "BlobCaptureError";
    this.connectorId = input.connectorId;
    this.correlationId = input.correlationId;
    this.errorCode = input.errorCode;
    this.sha256 = input.sha256;
    this.stage = input.stage;
    this.stream = input.stream;
  }
}

const CORRELATION_KEY = randomBytes(32);
/**
 * The codes a spool or an outbox failure can carry that this package knows: file system errors, SQLite result codes
 * and this package's own. A code outside the list is reported as `unknown`: a code's shape is not proof of where it
 * came from.
 */
const KNOWN_ERROR_CODES: ReadonlySet<string> = new Set([
  "EACCES",
  "EBUSY",
  "EDQUOT",
  "EEXIST",
  "EIO",
  "EISDIR",
  "EMFILE",
  "ENFILE",
  "ENOENT",
  "ENOSPC",
  "ENOTDIR",
  "EPERM",
  "EROFS",
  "ERR_SQLITE_ERROR",
  "LOCAL_OUTBOX_ID_COLLISION",
  "SQLITE_BUSY",
  "SQLITE_CANTOPEN",
  "SQLITE_CONSTRAINT",
  "SQLITE_CORRUPT",
  "SQLITE_FULL",
  "SQLITE_IOERR",
  "SQLITE_READONLY",
]);

function safeErrorCode(error: unknown): string {
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  return typeof code === "string" && KNOWN_ERROR_CODES.has(code) ? code : "unknown";
}

function correlationIdFor(input: CaptureBlobArtifactInput): string {
  return createHmac("sha256", CORRELATION_KEY)
    .update(JSON.stringify([input.connectorId, input.stream, input.recordKey, input.jsonPath ?? ""]))
    .digest("hex")
    .slice(0, 12);
}

export interface CaptureBlobArtifactResult {
  /** Outbox row id of the queued upload. */
  outboxId: string;
  sha256: string;
  sizeBytes: number;
}

/**
 * Capture an artifact's complete bytes durably, then queue its upload.
 *
 * This is the one function a connector calls to honour "no silent loss". It
 * returns only after the bytes are BOTH committed to the local spool AND
 * admitted to the durable outbox; until then it throws. A caller may therefore
 * treat a successful return — and only a successful return — as the artifact
 * being durably captured, with delivery now the outbox's responsibility.
 *
 * **Ordering is the whole design.** Spool first, enqueue second:
 *
 *  - Crash between the two leaves an orphan spool body and no queue row. The
 *    bytes are safe but undelivered; the connector re-reads the same source on
 *    its next run, re-spools to the SAME digest (content addressing makes that
 *    a no-op), and enqueues the same deterministic outbox id. Nothing is lost
 *    and nothing is duplicated.
 *  - The reverse order would admit a queue row pointing at bytes that do not
 *    exist, which is exactly the "acknowledged but absent" state the design
 *    forbids.
 *
 * The outbox id is derived from the content digest and the record coordinates,
 * so re-admission after an interrupted run is idempotent: `enqueue` returns
 * the existing row rather than creating a second upload of identical bytes.
 */
export async function captureBlobArtifact(input: CaptureBlobArtifactInput): Promise<CaptureBlobArtifactResult> {
  if (!isOptionalBlobJsonPointer(input.jsonPath)) {
    throw new TypeError("blob_upload jsonPath must be an RFC 6901 JSON pointer");
  }
  // 1. Bytes to durable local disk, hashed on the way in. No network.
  let entry: Awaited<ReturnType<LocalDeviceBlobSpool["put"]>>;
  try {
    entry = await input.spool.put(input.content);
  } catch (error) {
    // biome-ignore lint/style/useErrorCause: the dependency's error can quote record keys, paths and content; it is deliberately not kept.
    throw new BlobCaptureError({
      connectorId: input.connectorId,
      correlationId: correlationIdFor(input),
      errorCode: safeErrorCode(error),
      stage: "spool",
      stream: input.stream,
    });
  }

  const payload: BlobUploadPayload = {
    connectorId: input.connectorId,
    connectorInstanceId: input.connectorInstanceId ?? null,
    mimeType: input.mimeType,
    recordKey: input.recordKey,
    sha256: entry.sha256,
    sizeBytes: entry.sizeBytes,
    sourceInstanceId: input.sourceInstanceId,
    stream: input.stream,
    ...(input.jsonPath ? { jsonPath: input.jsonPath } : {}),
  };

  // 2. Queue admission. Deterministic in the digest + coordinates so a
  //    re-run after an interrupted capture re-admits the same row.
  const outboxId = buildLocalDeviceOutboxId({
    kind: "blob_upload",
    parts: [input.connectorId, input.stream, input.recordKey, input.jsonPath ?? "", entry.sha256],
    sourceInstanceId: input.sourceInstanceId,
  });
  try {
    input.outbox.enqueue({
      id: outboxId,
      kind: "blob_upload",
      payload,
      sourceInstanceId: input.sourceInstanceId,
    });
  } catch (error) {
    // The body is already spooled under its digest; naming it lets an operator find the orphan.
    // biome-ignore lint/style/useErrorCause: the dependency's error can quote record keys, paths and content; it is deliberately not kept.
    throw new BlobCaptureError({
      connectorId: input.connectorId,
      correlationId: correlationIdFor(input),
      errorCode: safeErrorCode(error),
      sha256: entry.sha256,
      stage: "enqueue",
      stream: input.stream,
    });
  }

  return { outboxId, sha256: entry.sha256, sizeBytes: entry.sizeBytes };
}

// RFC 6901 JSON Pointer: empty, or `/`-separated tokens whose `~` is `~0` or `~1`.
const JSON_POINTER_PATTERN = /^(?:\/(?:[^~/]|~[01])*)*$/u;
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/iu;

export function isOptionalBlobJsonPointer(value: unknown): boolean {
  return value === undefined || (typeof value === "string" && JSON_POINTER_PATTERN.test(value));
}

export function isBlobUploadPayload(value: unknown): value is BlobUploadPayload {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const payload = value as Record<string, unknown>;
  return (
    typeof payload.connectorId === "string" &&
    (payload.connectorInstanceId === null || typeof payload.connectorInstanceId === "string") &&
    isOptionalBlobJsonPointer(payload.jsonPath) &&
    typeof payload.mimeType === "string" &&
    typeof payload.recordKey === "string" &&
    typeof payload.sha256 === "string" &&
    SHA256_HEX_PATTERN.test(payload.sha256) &&
    typeof payload.sizeBytes === "number" &&
    Number.isSafeInteger(payload.sizeBytes) &&
    payload.sizeBytes >= 0 &&
    typeof payload.sourceInstanceId === "string" &&
    typeof payload.stream === "string"
  );
}
