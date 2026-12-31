// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import { ReadStream } from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { Readable, Writable } from "node:stream";
import { finished } from "node:stream/promises";
import { setTimeout as wait } from "node:timers/promises";

export interface ReferenceBlobRef {
  blob_id: string;
  mime_type: string;
  sha256: string;
  size_bytes: number;
}

export type ReferenceBlobUploadContent =
  | AsyncIterable<Buffer | Uint8Array | string>
  | Iterable<Buffer | Uint8Array | string>;

type UploadSource = ReferenceBlobUploadContent | (() => ReferenceBlobUploadContent);

export type ReferenceBlobUploadFn = (args: {
  connectorId: string;
  connectorInstanceId?: string | null;
  /** The uploader owns the source. Pass () => createReadStream(path) to allow replay after a busy answer. */
  content: UploadSource;
  sizeBytes?: number;
  jsonPath?: string;
  mimeType: string;
  recordKey: string;
  stream: string;
}) => Promise<ReferenceBlobRef>;

/**
 * Sanitized failure classes from the blob-upload boundary. The class carries
 * only the operation family; callers must not retain a status, URL, or body
 * as telemetry.
 */
export type ReferenceBlobUploadFailureKind =
  | "http_4xx"
  | "http_5xx"
  | "integrity_mismatch"
  | "invalid_response"
  | "source_content_failed"
  | "transport";

export class ReferenceBlobUploadFailure extends Error {
  readonly kind: ReferenceBlobUploadFailureKind;

  constructor(kind: ReferenceBlobUploadFailureKind, message: string, cause?: unknown) {
    super(message, { cause });
    this.name = "ReferenceBlobUploadFailure";
    this.kind = kind;
  }
}

interface BlobUploadResponse {
  blob_id: string;
  mime_type: string;
  object: "blob";
  sha256: string;
  size_bytes: number;
}

interface HashingUploadBody {
  body: ReadableStream<Uint8Array>;
  digest: Promise<{ sha256: string; sizeBytes: number }>;
  sourceFailure: () => { failed: boolean; reason: unknown };
  untouched: () => boolean;
  close: () => Promise<void>;
}

interface StreamingRequestInit extends Omit<RequestInit, "body"> {
  body: ReadableStream<Uint8Array>;
  duplex: "half";
}

function isBlobUploadResponse(value: unknown): value is BlobUploadResponse {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    record.object === "blob" &&
    typeof record.blob_id === "string" &&
    typeof record.mime_type === "string" &&
    typeof record.sha256 === "string" &&
    typeof record.size_bytes === "number"
  );
}

function makeBlobUploadUrl(args: {
  connectorId: string;
  connectorInstanceId?: string | null;
  mimeType: string;
  recordKey: string;
  jsonPath?: string;
  rsUrl: string;
  stream: string;
}): URL {
  const url = new URL("/v1/blobs", args.rsUrl);
  url.searchParams.set("connector_id", args.connectorId);
  if (args.connectorInstanceId) {
    url.searchParams.set("connector_instance_id", args.connectorInstanceId);
  }
  url.searchParams.set("stream", args.stream);
  url.searchParams.set("record_key", args.recordKey);
  url.searchParams.set("mime_type", args.mimeType);
  if (args.jsonPath) {
    url.searchParams.set("json_path", args.jsonPath);
  }
  return url;
}

function toUploadChunk(chunk: Buffer | Uint8Array | string): Uint8Array {
  return Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
}

function getUploadIterator(content: ReferenceBlobUploadContent): AsyncIterator<Buffer | Uint8Array | string> {
  if (Symbol.asyncIterator in content) {
    return content[Symbol.asyncIterator]();
  }
  const iterator = content[Symbol.iterator]();
  return {
    next: () => Promise.resolve(iterator.next()),
    return: (value?: unknown) => {
      if (typeof iterator.return === "function") {
        return Promise.resolve(iterator.return(value as never));
      }
      return Promise.resolve({ done: true, value: value as Buffer | Uint8Array | string });
    },
  };
}

function createHashingUploadBody(source: UploadSource, expectedSize: number | undefined, opened: WeakSet<object>): HashingUploadBody {
  const hash = createHash("sha256");
  // A handed-in file can fail to open before Continue. Observe errors from the moment we own it.
  let content = typeof source === "function" ? undefined : source;
  let iterator: ReturnType<typeof getUploadIterator> | undefined;
  let closing: Promise<void> | undefined;
  const observe = (input: ReferenceBlobUploadContent | undefined) =>
    input instanceof Readable ? finished(input, { cleanup: true }).catch(() => undefined) : undefined;
  let closed = observe(content);
  let sizeBytes = 0;
  let settled = false;
  let started = false;
  let reading = false;
  const readNext = async (from: ReturnType<typeof getUploadIterator>) => {
    reading = true;
    try {
      return await from.next();
    } finally {
      reading = false;
    }
  };
  let sourceFailure: unknown;
  let sourceFailed = false;
  let resolveDigest: (value: { sha256: string; sizeBytes: number }) => void = () => undefined;
  let rejectDigest: (reason?: unknown) => void = () => undefined;
  const digest = new Promise<{ sha256: string; sizeBytes: number }>((resolve, reject) => {
    resolveDigest = resolve;
    rejectDigest = reject;
  });
  const settleDigest = (): void => {
    if (settled) {
      return;
    }
    settled = true;
    resolveDigest({ sha256: hash.digest("hex"), sizeBytes });
  };
  const failSourceDigest = (reason: unknown): void => {
    if (settled) {
      return;
    }
    settled = true;
    sourceFailed = true;
    sourceFailure = reason;
    rejectDigest(reason);
  };
  const failTransportDigest = (reason: unknown): void => {
    if (settled) {
      return;
    }
    settled = true;
    rejectDigest(new ReferenceBlobUploadFailure("transport", errorMessage(reason), reason));
  };
  const dispose = async () => {
    // An async iterator's return() alone does not close a ReadStream before the first next().
    if (content instanceof Readable) {
      content.destroy();
      // A file closes by itself. A stream around a generator closes only after the generator's open read.
      if (content instanceof ReadStream || !reading) await closed;
      return;
    }
    try {
      if (content && !iterator) iterator = getUploadIterator(content);
      const ended = iterator?.return?.();
      // A generator answers return() only after its open read. That read may never end, so do not wait for it.
      if (reading) ended?.catch(() => undefined);
      else await ended;
    } catch {
      // Teardown must preserve the original source, transport or HTTP failure.
    }
  };
  const close = (reason: unknown = "Upload ended before the source finished") => {
    failTransportDigest(reason);
    closing ??= dispose();
    return closing;
  };
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      started = true;
      try {
        if (closing) throw new Error("Upload closed");
        if (typeof source === "function" && !content) {
          const next = source();
          // A used stream reads as an empty file. Only a list can be read twice.
          if (!Array.isArray(next)) {
            if (opened.has(next)) throw new Error("The upload source was not opened again");
            opened.add(next);
          }
          content = next;
          closed = observe(content);
        }
        if (!content) throw new Error("No upload source");
        iterator ??= getUploadIterator(content);
        const next = await readNext(iterator);
        if (next.done) {
          if (expectedSize !== undefined && sizeBytes !== expectedSize) throw new Error("File size changed during upload");
          settleDigest();
          controller.close();
          return;
        }
        const chunk = toUploadChunk(next.value);
        hash.update(chunk);
        sizeBytes += chunk.byteLength;
        if (expectedSize !== undefined && sizeBytes > expectedSize) throw new Error("File size changed during upload");
        if (sizeBytes === expectedSize) {
          // A server can answer and close as soon as it sees Content-Length bytes. Check EOF
          // before releasing the last chunk so a fast answer cannot cancel the final read.
          for (;;) {
            const tail = await readNext(iterator);
            if (tail.done) break;
            if (tail.value.length) throw new Error("File size changed during upload");
          }
          settleDigest();
          controller.enqueue(chunk);
          controller.close();
          return;
        }
        controller.enqueue(chunk);
      } catch (err) {
        failSourceDigest(err);
        controller.error(err);
      }
    },
    // A cancelled request never represents a complete upload, even on a matching partial 2xx.
    cancel: close,
  }, { highWaterMark: 0 });
  // The uploader may return on fetch rejection before awaiting this promise.
  // Attach an observer now so a later source-pull rejection is never unhandled.
  digest.catch(() => undefined);
  return {
    body,
    close,
    digest,
    untouched: () => !started && !closing && !body.locked,
    sourceFailure: () => ({ failed: sourceFailed, reason: sourceFailure }),
  };
}

function hasMatchingCause(err: unknown, cause: unknown): boolean {
  if (err === cause) {
    return true;
  }
  return err instanceof Error && err.cause === cause;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function uploadRequestInit(uploadToken: string, upload: HashingUploadBody, sizeBytes?: number): StreamingRequestInit {
  return {
    body: upload.body,
    duplex: "half",
    headers: {
      Authorization: `Bearer ${uploadToken}`,
      ...(sizeBytes === undefined ? {} : { "Content-Length": String(sizeBytes) }),
      // The logical blob MIME type travels separately in `mime_type`. A
      // binary payload labelled text/plain would otherwise pass through the
      // host's text parser and lose byte fidelity before blob hashing.
      "Content-Type": "application/octet-stream",
    },
    method: "POST",
  };
}

function httpFailureKind(status: number): ReferenceBlobUploadFailureKind {
  if (status >= 400 && status < 500) {
    return "http_4xx";
  }
  if (status >= 500 && status < 600) {
    return "http_5xx";
  }
  return "transport";
}

// A slow file can still be arriving when fetch would stop waiting for response headers.
// Use an idle timeout on this request only. The source advances as the socket drains.
function sendFile(url: URL, init: StreamingRequestInit): Promise<Response> {
  return new Promise((resolve, reject) => {
    const request = url.protocol === "https:" ? httpsRequest : httpRequest;
    const outgoing = request(url, {
      headers: { ...Object.fromEntries(new Headers(init.headers)), Expect: "100-continue" },
      method: "POST",
    });
    outgoing.setTimeout(5 * 60_000, () => outgoing.destroy(new Error("Upload stopped making progress")));
    outgoing.once("error", reject);
    outgoing.once("response", (reply) => {
      // A final answer can precede Continue or interrupt a write. Such a socket cannot be reused.
      reply.once("close", () => {
        if (!outgoing.writableFinished) outgoing.destroy();
      });
      const status = reply.statusCode ?? 502;
      const empty = status === 204 || status === 205 || status === 304;
      if (empty) reply.resume();
      const retry = reply.headers["retry-after"];
      const headers = new Headers();
      if (retry) headers.set("Retry-After", retry);
      resolve(new Response(empty ? null : Readable.toWeb(reply) as ReadableStream<Uint8Array>, { status, headers }));
    });
    // Do not advance a one-shot source until the server gives it a place.
    outgoing.once("continue", () => {
      init.body.pipeTo(Writable.toWeb(outgoing)).catch((error: unknown) => {
        outgoing.destroy();
        reject(error);
      });
    });
    outgoing.flushHeaders();
  });
}

async function fetchUploadResponse(args: {
  fetchFn: (url: URL, init: StreamingRequestInit) => Promise<Response>;
  requestInit: StreamingRequestInit;
  upload: HashingUploadBody;
  url: URL;
}): Promise<Response> {
  try {
    return await args.fetchFn(args.url, args.requestInit);
  } catch (err) {
    const sourceFailure = args.upload.sourceFailure();
    if (sourceFailure.failed && hasMatchingCause(err, sourceFailure.reason)) {
      // biome-ignore lint/style/useErrorCause: ReferenceBlobUploadFailure's 3rd constructor arg forwards to super(message, { cause })
      throw new ReferenceBlobUploadFailure(
        "source_content_failed",
        errorMessage(sourceFailure.reason),
        sourceFailure.reason
      );
    }
    // biome-ignore lint/style/useErrorCause: ReferenceBlobUploadFailure's 3rd constructor arg forwards to super(message, { cause })
    throw new ReferenceBlobUploadFailure("transport", errorMessage(err), err);
  }
}

async function validatedBlobUploadResponse(response: Response, upload: HashingUploadBody): Promise<ReferenceBlobRef> {
  const body = (await response.json().catch((): unknown => null)) as unknown;
  if (!response.ok) {
    const message =
      body && typeof body === "object" && !Array.isArray(body)
        ? String((body as Record<string, unknown>).error ?? response.statusText)
        : response.statusText;
    throw new ReferenceBlobUploadFailure(
      httpFailureKind(response.status),
      `blob upload failed (${response.status}): ${message}`
    );
  }
  if (!isBlobUploadResponse(body) || upload.untouched()) {
    throw new ReferenceBlobUploadFailure("invalid_response", "blob upload returned an invalid response");
  }
  let localHash: { sha256: string; sizeBytes: number };
  try {
    localHash = await upload.digest;
  } catch (err) {
    if (err instanceof ReferenceBlobUploadFailure) {
      throw err;
    }
    // biome-ignore lint/style/useErrorCause: ReferenceBlobUploadFailure's 3rd constructor arg forwards to super(message, { cause })
    throw new ReferenceBlobUploadFailure("source_content_failed", errorMessage(err), err);
  }
  if (body.sha256 !== localHash.sha256 || body.size_bytes !== localHash.sizeBytes) {
    throw new ReferenceBlobUploadFailure("integrity_mismatch", "blob upload hash/size mismatch");
  }
  return {
    blob_id: body.blob_id,
    mime_type: body.mime_type,
    sha256: body.sha256,
    size_bytes: body.size_bytes,
  };
}

export function runtimeBlobUploadAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean((env.PDPP_RS_URL || env.RS_URL) && env.PDPP_BLOB_UPLOAD_TOKEN);
}

export function makeReferenceBlobUploader(args: {
  connectorInstanceId?: string | null;
  fetchFn?: typeof fetch;
  rsUrl: string;
  uploadToken: string;
}): ReferenceBlobUploadFn {
  return async ({ connectorId, connectorInstanceId, content, sizeBytes, jsonPath, mimeType, recordKey, stream }) => {
    const opened = new WeakSet<object>();
    let upload = createHashingUploadBody(content, sizeBytes, opened);
    try {
      const url = makeBlobUploadUrl({
        connectorId,
        connectorInstanceId: connectorInstanceId ?? args.connectorInstanceId ?? null,
        mimeType,
        recordKey,
        rsUrl: args.rsUrl,
        stream,
        ...(jsonPath ? { jsonPath } : {}),
      });
      const replayable = typeof content === "function" || Array.isArray(content);
      for (let attempt = 0; ; attempt += 1) {
        const response = await fetchUploadResponse({
          fetchFn: args.fetchFn ?? sendFile,
          requestInit: uploadRequestInit(args.uploadToken, upload, sizeBytes),
          upload,
          url,
        });
        const retry = response.headers.get("Retry-After");
        if (
          response.status !== 503 || attempt >= 2 || !retry || !/^\d+$/.test(retry) || Number(retry) > 60 ||
          (!replayable && !upload.untouched())
        ) {
          return await validatedBlobUploadResponse(response, upload);
        }
        await response.body?.cancel();
        // Only an untouched one-shot iterator can survive across attempts. Never send its suffix.
        if (replayable) {
          await upload.close();
          upload = createHashingUploadBody(content, sizeBytes, opened);
        }
        await wait(Number(retry) * 1000);
      }
    } finally {
      await upload.close();
    }
  };
}
