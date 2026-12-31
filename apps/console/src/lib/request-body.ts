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
import {
  blobUploadMaxBytes,
  HOSTED_INGEST_MAX_REQUEST_BYTES,
  ORDINARY_REQUEST_MAX_BYTES,
} from "pdpp-reference-implementation/hosted-ingest-limits";
import { manualUploadMaxBytes } from "pdpp-reference-implementation/manual-upload-limits";
import { OWNER_AUTH_COOKIE_NAME } from "pdpp-reference-implementation/owner-session-constants";
import { dropUnreadBody } from "pdpp-reference-implementation/unread-request-body";

/** The same as on the server behind the console. */
export const ORDINARY_BODY_MAX_BYTES = ORDINARY_REQUEST_MAX_BYTES;

const UPLOAD_CONTENT_TYPE = "application/vnd.pdpp.manual-upload";

const UPLOAD_PATH =
  /^\/_ref\/(?:connectors\/[^/]+\/manual-upload-(?:validation-preview|staged-artifact|draft-connection)|connections\/[^/]+\/file-upload\/[^/]+\/chunk)$/;
const BATCH_PATH = /^\/(?:v1|_ref\/device-exporters)\//;

export function isUploadPath(pathname: string): boolean {
  return UPLOAD_PATH.test(pathname);
}

/** An upload of any other content type is not passed on. The server refuses it too. */
export function uploadTypeIsWrong(pathname: string, headers: Headers): boolean {
  const type = headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  return isUploadPath(pathname) && type !== UPLOAD_CONTENT_TYPE;
}

/**
 * The limit for this request. Record batches get the larger one only with a sign-in
 * or a token. The server checks those before it reads the body.
 */
export function maxBodyBytes(pathname: string, headers: Headers): number {
  // The server checks the session before it reads an upload.
  if (isUploadPath(pathname)) {
    return manualUploadMaxBytes();
  }
  const identified =
    headers.has("authorization") || Boolean(headers.get("cookie")?.includes(`${OWNER_AUTH_COOKIE_NAME}=`));
  if (!identified) return ORDINARY_BODY_MAX_BYTES;
  if (pathname === "/v1/blobs") return blobUploadMaxBytes();
  return BATCH_PATH.test(pathname) ? HOSTED_INGEST_MAX_REQUEST_BYTES : ORDINARY_BODY_MAX_BYTES;
}

export function statedBodyBytes(headers: Headers): number | null {
  const stated = headers.get("content-length");
  return stated === null ? null : Number(stated);
}

type BodyReader = ReadableStreamDefaultReader<Uint8Array>;

/**
 * An answer that comes before the whole body did. The sender gets it, a little of
 * the rest is dropped, and then the connection ends.
 */
export function answerBeforeBodyEnds(answer: Response, rest: BodyReader): Response {
  const headers = new Headers(answer.headers);
  headers.set("connection", "close");
  const body = (answer.body ?? new Blob([]).stream()).pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      flush: () => dropUnreadBody(async () => (await rest.read()).value ?? null),
    })
  );
  return new Response(body, { headers, status: answer.status, statusText: answer.statusText });
}

/** Answers a request without reading its body. */
export function answerWithoutBody(request: Request, answer: Response): Response {
  return request.body ? answerBeforeBodyEnds(answer, request.body.getReader()) : answer;
}

/** The body, or the refusal when it is larger than `maxBytes`. Holds at most `maxBytes`. */
export async function readBodyWithin(request: Request, maxBytes: number): Promise<ArrayBuffer | Response> {
  if ((statedBodyBytes(request.headers) ?? 0) > maxBytes) {
    return answerWithoutBody(request, bodyTooLargeResponse(maxBytes));
  }
  if (!request.body) {
    return new ArrayBuffer(0);
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    size += value.byteLength;
    if (size > maxBytes) {
      return answerBeforeBodyEnds(bodyTooLargeResponse(maxBytes), reader);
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

/** The refusal when the body is too large, else null. The handler that follows still gets the body. */
export async function refuseLargeBody(request: Request, maxBytes: number): Promise<Response | null> {
  const stated = statedBodyBytes(request.headers);
  if (stated !== null) {
    return stated > maxBytes ? answerWithoutBody(request, bodyTooLargeResponse(maxBytes)) : null;
  }
  const read = request.body ? await readBodyWithin(request.clone(), maxBytes) : null;
  return read instanceof Response ? read : null;
}

/**
 * Pass the body on as it arrives, no faster than `upstream` takes it. It stops
 * early when `upstream` has answered, or when the body is larger than `maxBytes`.
 */
export async function streamBodyWithin(
  body: BodyReader,
  upstream: ClientRequest,
  maxBytes: number
): Promise<"answered" | "complete" | "too_large"> {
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
    const { done, value } = await body.read();
    if (done) {
      upstream.end();
      return "complete";
    }
    size += value.byteLength;
    if (answered) {
      return "answered";
    }
    if (size > maxBytes) {
      return "too_large";
    }
    if (!upstream.write(value)) {
      await new Promise<void>((resolve) => {
        wake = resolve;
        if (answered) resolve();
      });
      if (answered) {
        return "answered";
      }
    }
  }
}

export function bodyTooLargeResponse(maxBytes: number): Response {
  return refusal(
    413,
    "request_too_large",
    `This request is larger than ${Math.floor(maxBytes / (1024 * 1024))} MB, the most this address accepts.`
  );
}

export function wrongUploadTypeResponse(): Response {
  return refusal(415, "manual_upload_stream_required", `Use Content-Type: ${UPLOAD_CONTENT_TYPE} for manual uploads.`);
}

function refusal(status: number, code: string, message: string): Response {
  const body = new TextEncoder().encode(JSON.stringify({ error: { code, message } }));
  return new Response(body, {
    headers: {
      "cache-control": "no-store",
      // A stated length lets the sender finish the answer while the connection is still open.
      "content-length": String(body.byteLength),
      "content-type": "application/json",
    },
    status,
  });
}
