// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * How much of a request body the console accepts, for each address.
 *
 * An ordinary body is held in memory while the console handles it, so its limit
 * is small. A large body (record batches, uploads) is passed on as it arrives and
 * never held. Next copies the body of every request that `src/proxy.ts` matches,
 * so the addresses with large bodies must stay outside its matcher.
 */

import type { ClientRequest } from "node:http";
import { HOSTED_INGEST_MAX_REQUEST_BYTES } from "pdpp-reference-implementation/hosted-ingest-limits";
import { manualUploadMaxBytes } from "pdpp-reference-implementation/manual-upload-limits";
import { OWNER_AUTH_COOKIE_NAME } from "pdpp-reference-implementation/owner-session-constants";

export const ORDINARY_BODY_MAX_BYTES = 1024 * 1024;

const UPLOAD_PATH =
  /^\/_ref\/connectors\/[^/]+\/manual-upload-(?:validation-preview|staged-artifact|draft-connection)$/;
const BATCH_PATH = /^\/(?:v1|_ref\/device-exporters)\//;

/** The limit for this request. Record batches get the larger one only with a sign-in or a token. */
export function maxBodyBytes(pathname: string, headers: Headers): number {
  // The server checks the session before it reads an upload.
  if (UPLOAD_PATH.test(pathname)) {
    return manualUploadMaxBytes();
  }
  const identified =
    headers.has("authorization") || Boolean(headers.get("cookie")?.includes(`${OWNER_AUTH_COOKIE_NAME}=`));
  return BATCH_PATH.test(pathname) && identified ? HOSTED_INGEST_MAX_REQUEST_BYTES : ORDINARY_BODY_MAX_BYTES;
}

export function statedBodyBytes(headers: Headers): number | null {
  const stated = headers.get("content-length");
  return stated === null ? null : Number(stated);
}

/** Read on and drop what is left, so the sender can finish and read the answer. */
async function discard(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
  try {
    while (!(await reader.read()).done) {
      // Nothing is kept.
    }
  } catch {
    // The sender went away.
  }
}

/** The body, or null when it is larger than `maxBytes`. Holds at most `maxBytes`. */
export async function readBodyWithin(request: Request, maxBytes: number): Promise<ArrayBuffer | null> {
  if (!request.body) {
    return new ArrayBuffer(0);
  }
  const reader = request.body.getReader();
  if ((statedBodyBytes(request.headers) ?? 0) > maxBytes) {
    void discard(reader);
    return null;
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    size += value.byteLength;
    if (size > maxBytes) {
      void discard(reader);
      return null;
    }
    chunks.push(value);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body.buffer;
}

/** Whether the body fits, without using it up: the handler that follows still gets it. */
export async function bodyFits(request: Request, maxBytes: number): Promise<boolean> {
  const stated = statedBodyBytes(request.headers);
  if (stated !== null) {
    return stated <= maxBytes;
  }
  return !request.body || (await readBodyWithin(request.clone(), maxBytes)) !== null;
}

/**
 * Pass the body on as it arrives, no faster than `upstream` takes it. False when
 * it is larger than `maxBytes`. Once `upstream` has answered, the rest is dropped.
 */
export async function streamBodyWithin(
  request: Request,
  upstream: ClientRequest,
  maxBytes: number
): Promise<boolean> {
  if (!request.body) {
    upstream.end();
    return true;
  }
  const reader = request.body.getReader();
  if ((statedBodyBytes(request.headers) ?? 0) > maxBytes) {
    void discard(reader);
    return false;
  }
  let answered = false;
  let wake = () => {};
  for (const event of ["drain", "response", "close"] as const) {
    upstream.on(event, () => {
      answered ||= event !== "drain";
      wake();
    });
  }
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      upstream.end();
      return true;
    }
    size += value.byteLength;
    if (answered || size > maxBytes) {
      void discard(reader);
      return answered;
    }
    if (!upstream.write(value)) {
      await new Promise<void>((resolve) => {
        wake = resolve;
        if (answered) resolve();
      });
    }
  }
}

export function bodyTooLargeResponse(maxBytes: number): Response {
  return Response.json(
    {
      error: {
        code: "request_too_large",
        message: `This request is larger than ${Math.floor(maxBytes / (1024 * 1024))} MB, the most this address accepts.`,
      },
    },
    { headers: { "cache-control": "no-store" }, status: 413 }
  );
}
