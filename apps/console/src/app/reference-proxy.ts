// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { type IncomingMessage, request as httpRequest } from "node:http";
import { Readable } from "node:stream";
import { SERVICE_CHALLENGE_PATH } from "pdpp-reference-implementation/reachability-service-challenge";
import { CLIENT_ADDRESSES_HEADER } from "pdpp-reference-implementation/request-locality";
import { HOST_NOT_ALLOWED, isAllowedConsoleRequestHost } from "../lib/console-host.ts";
import { markIfFromElsewhere } from "../lib/forward-incoming-request.ts";
import {
  answerBeforeBodyEnds,
  answerWithoutBody,
  bodyTooLargeResponse,
  maxBodyBytes,
  ORDINARY_BODY_MAX_BYTES,
  readBodyWithin,
  statedBodyBytes,
  streamBodyWithin,
  uploadTypeIsWrong,
  wrongUploadTypeResponse,
} from "../lib/request-body.ts";
import { preparingRecordsNote, referenceIsStarting } from "./(console)/lib/reference-ready.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type ReferenceTarget = "as" | "rs";

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "expect",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);
const TRAILING_COLON_RE = /:$/;
const STARTUP_RETRY_AFTER_SECONDS = "2";

interface CatchAllRouteContext {
  params: Promise<{
    path?: string[];
  }>;
}

function referenceBaseUrl(target: ReferenceTarget): string {
  const configured = target === "as" ? process.env.PDPP_AS_URL : process.env.PDPP_RS_URL;
  if (configured?.trim()) {
    return configured;
  }
  return target === "as" ? "http://127.0.0.1:7662" : "http://127.0.0.1:7663";
}

function forwardedProto(request: Request, url: URL): string {
  return request.headers.get("x-forwarded-proto") || url.protocol.replace(TRAILING_COLON_RE, "");
}

export function buildProxyHeaders(request: Request, url: URL): Headers {
  const headers = new Headers(request.headers);
  for (const header of HOP_BY_HOP_HEADERS) {
    headers.delete(header);
  }
  headers.delete("host");
  headers.delete("content-length");
  headers.set("x-forwarded-host", request.headers.get("x-forwarded-host") || request.headers.get("host") || url.host);
  headers.set("x-forwarded-proto", forwardedProto(request, url));
  // Next fills this in with the connection's own address when no proxy did.
  const clientAddresses = request.headers.get("x-forwarded-for") || "127.0.0.1";
  headers.set("x-forwarded-for", clientAddresses);
  headers.set(CLIENT_ADDRESSES_HEADER, clientAddresses);
  // X-Forwarded-Host above replaces Host when the client sent one; the mark keeps Host's verdict.
  markIfFromElsewhere(headers, request.headers, request.method);
  return headers;
}

function buildResponseHeaders(headers: Headers, file: boolean): Headers {
  const nextHeaders = new Headers(headers);
  for (const header of HOP_BY_HOP_HEADERS) {
    nextHeaders.delete(header);
  }
  // Undici may transparently decode upstream bodies. Avoid stale length/encoding
  // metadata on proxied responses.
  if (!file || headers.has("content-encoding")) nextHeaders.delete("content-length");
  nextHeaders.delete("content-encoding");
  return nextHeaders;
}

function acceptsHtml(request: Request): boolean {
  return request.headers.get("accept")?.toLowerCase().includes("text/html") ?? false;
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

function startupPage(target: ReferenceTarget): Response {
  const service = target === "as" ? "owner sign-in" : "data service";
  const note = preparingRecordsNote();
  const noteHtml = note ? `\n<p>${escapeHtml(note)}</p>` : "";
  const body = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<meta http-equiv="refresh" content="2" />
<title>DataConnect is starting</title>
<style>
:root { color-scheme: light dark; font-family: system-ui, sans-serif; background: Canvas; color: CanvasText; }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 1.5rem; }
main { width: min(32rem, 100%); }
h1 { font-size: 1.5rem; margin: 0 0 .75rem; }
p { line-height: 1.5; color: color-mix(in srgb, CanvasText 72%, Canvas); }
</style>
</head>
<body><main aria-live="polite">
<p>PDPP</p>
<h1>Starting up</h1>
<p>The ${service} is warming up. This page will retry automatically.</p>${noteHtml}
</main></body>
</html>`;
  return new Response(body, {
    headers: {
      "cache-control": "no-store",
      "content-type": "text/html; charset=utf-8",
      "retry-after": STARTUP_RETRY_AFTER_SECONDS,
    },
    status: 503,
  });
}

function unavailableResponse(request: Request, target: ReferenceTarget, error: unknown): Response {
  if (referenceIsStarting()) {
    return acceptsHtml(request)
      ? startupPage(target)
      : Response.json(
          {
            error: {
              code: "reference_starting",
              message: "PDPP is still starting. Retry shortly.",
            },
          },
          {
            headers: { "retry-after": STARTUP_RETRY_AFTER_SECONDS },
            status: 503,
          }
        );
  }
  return Response.json(
    {
      error: {
        code: "reference_unreachable",
        detail: error instanceof Error ? error.message : String(error),
        message: `Cannot reach PDPP ${target.toUpperCase()} service.`,
      },
    },
    { status: 502 }
  );
}

function targetUrl(target: ReferenceTarget, path: readonly string[], requestUrl: URL): URL {
  const base = new URL(referenceBaseUrl(target));
  const encodedPath = path.map((part) => encodeURIComponent(part)).join("/");
  return new URL(`/${encodedPath}${requestUrl.search}`, base);
}

export async function proxyReferenceRequest(
  request: Request,
  target: ReferenceTarget,
  path: readonly string[]
): Promise<Response> {
  const sourceUrl = new URL(request.url);
  const upstreamUrl = targetUrl(target, path, sourceUrl);
  const method = request.method.toUpperCase();
  let body: ArrayBuffer | undefined;
  if (method !== "GET" && method !== "HEAD") {
    if (uploadTypeIsWrong(upstreamUrl.pathname, request.headers)) {
      return answerWithoutBody(request, wrongUploadTypeResponse());
    }
    const maxBytes = maxBodyBytes(upstreamUrl.pathname, request.headers);
    const stated = statedBodyBytes(request.headers) ?? 0;
    const stream = upstreamUrl.pathname === "/v1/blobs" || maxBytes > ORDINARY_BODY_MAX_BYTES;
    if (request.body && stream && stated <= maxBytes) {
      return streamToReference(request, request.body.getReader(), target, upstreamUrl, maxBytes);
    }
    const read = await readBodyWithin(request, maxBytes);
    if (read instanceof Response) {
      return read;
    }
    body = read;
  }

  try {
    const upstream = await fetch(upstreamUrl, {
      body,
      headers: buildProxyHeaders(request, sourceUrl),
      method,
      redirect: "manual",
    });
    return new Response(upstream.body, {
      headers: buildResponseHeaders(upstream.headers, upstreamUrl.pathname.startsWith("/v1/blobs/")),
      status: upstream.status,
      statusText: upstream.statusText,
    });
  } catch (error) {
    return unavailableResponse(request, target, error);
  }
}

function streamedResponse(upstream: IncomingMessage): Response {
  const headers = new Headers();
  for (const [name, values] of Object.entries(upstream.headersDistinct)) {
    if (!HOP_BY_HOP_HEADERS.has(name)) {
      for (const value of values ?? []) {
        headers.append(name, value);
      }
    }
  }
  const status = upstream.statusCode ?? 502;
  const empty = status === 204 || status === 304;
  if (empty) {
    upstream.resume();
  }
  return new Response(empty ? null : (Readable.toWeb(upstream) as ReadableStream<Uint8Array>), { headers, status });
}

// Passes a large body on as it arrives. fetch() is not used here because it ends
// an exchange that has no answer after five minutes, and a large upload takes longer.
function streamToReference(
  request: Request,
  body: ReadableStreamDefaultReader<Uint8Array>,
  target: ReferenceTarget,
  upstreamUrl: URL,
  maxBytes: number
): Promise<Response> {
  const headers = buildProxyHeaders(request, new URL(request.url));
  const stated = statedBodyBytes(request.headers);
  if (stated !== null) {
    headers.set("content-length", String(stated));
  }
  return new Promise((resolve) => {
    const upstream = httpRequest(upstreamUrl, { headers: Object.fromEntries(headers), method: request.method });
    request.signal.addEventListener("abort", () => upstream.destroy());
    let complete = false;
    upstream.on("response", (response) => {
      const answer = streamedResponse(response);
      resolve(complete ? answer : answerBeforeBodyEnds(answer, body));
    });
    // After an answer these change nothing: the promise is settled.
    upstream.on("error", (error) => resolve(unavailableResponse(request, target, error)));
    if (upstreamUrl.pathname === "/v1/blobs") upstream.flushHeaders();
    streamBodyWithin(body, upstream, maxBytes).then(
      (end) => {
        complete = end === "complete";
        if (end === "too_large") {
          resolve(answerBeforeBodyEnds(bodyTooLargeResponse(maxBytes), body));
          upstream.destroy();
        }
      },
      (error) => upstream.destroy(error instanceof Error ? error : new Error(String(error)))
    );
  });
}

const SERVICE_CHALLENGE_MAX_BYTES = 4096;
const SERVICE_CHALLENGE_TIMEOUT_MS = 5000;

// The gozar service challenge answer binds the Host the resource server
// received, and fetch() always replaces Host with the upstream's. This one path
// therefore uses node:http so the public Host reaches the resource server.
export function proxyServiceChallenge(request: Request): Promise<Response> {
  const source = new URL(request.url);
  const upstreamUrl = new URL(`${SERVICE_CHALLENGE_PATH}${source.search}`, referenceBaseUrl("rs"));
  const host = request.headers.get("host") ?? source.host;
  return new Promise((resolve) => {
    const upstream = httpRequest(
      upstreamUrl,
      { headers: { host }, method: "GET", timeout: SERVICE_CHALLENGE_TIMEOUT_MS },
      (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > SERVICE_CHALLENGE_MAX_BYTES) {
            upstream.destroy();
            resolve(unavailableResponse(request, "rs", new Error("service challenge response too large")));
            return;
          }
          chunks.push(chunk);
        });
        response.on("end", () =>
          resolve(
            new Response(Buffer.concat(chunks), {
              headers: { "cache-control": "no-store", "content-type": "application/json" },
              status: response.statusCode ?? 502,
            })
          )
        );
        response.on("error", (error) => resolve(unavailableResponse(request, "rs", error)));
      }
    );
    upstream.on("timeout", () => upstream.destroy(new Error("service challenge timed out")));
    upstream.on("error", (error) => resolve(unavailableResponse(request, "rs", error)));
    upstream.end();
  });
}

export async function proxyReferenceCatchAll(
  request: Request,
  target: ReferenceTarget,
  prefix: readonly string[],
  context: CatchAllRouteContext
): Promise<Response> {
  const { path = [] } = await context.params;
  return proxyReferenceRequest(request, target, [...prefix, ...path]);
}

/** For addresses outside the matcher of `src/proxy.ts`, which checks the Host of every other one. */
export function proxyReferenceCatchAllForAllowedHost(
  request: Request,
  target: ReferenceTarget,
  prefix: readonly string[],
  context: CatchAllRouteContext
): Promise<Response> {
  if (!isAllowedConsoleRequestHost(request.headers.get("host") ?? new URL(request.url).host)) {
    return Promise.resolve(new Response(HOST_NOT_ALLOWED, { status: 403 }));
  }
  return proxyReferenceCatchAll(request, target, prefix, context);
}
