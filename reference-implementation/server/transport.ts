// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Native Fastify transport.
//
// `createApp()` returns a small factory with the API that the PDPP reference
// handlers are written against (`app.get/post/put/delete/head`, `app.use`,
// `app.set`, `listen`). Internally it builds a Fastify instance and wraps
// each handler so Fastify's `(request, reply)` is presented to PDPP as
// `(req, res, next)`. Handlers stay adapter-neutral; the transport is the
// single place that cares about Fastify specifics.
//
// Supported surface (kept tight on purpose; extend with care):
//   req:  get(name), is(type), accepts(types), body, headers, hostname,
//         method, params, path, protocol, query
//   res:  setHeader, header, set, getHeader, status, send, json
//
// Body parsing:
//   - application/json                — Fastify's JSON parser (empty bodies ⇒ {})
//   - application/x-www-form-urlencoded — qs depth 8 unless the route opts into raw UTF-8
//   - application/x-ndjson             — raw string, parsed by the handler
//   - application/vnd.pdpp.manual-upload — raw stream for staged owner imports
//   - other content types              — raw Buffer for binary upload routes
//
// Query parsing:
//   - qs-backed nested parser so `filter[field][gte]=…` decodes into
//     `{ filter: { field: { gte: … } } }`, matching PDPP Core §8.
//     Spec review still pending — see
//     design-notes/express-5-query-parser-open-question-2026-04-22.md.

import { randomUUID } from "node:crypto";
import { STATUS_CODES } from "node:http";
import { createRequire } from "node:module";
import type { Socket } from "node:net";
import { Readable } from "node:stream";
// biome-ignore lint/correctness/noUnresolvedImports: Biome cannot resolve this installed package export; Node and TypeScript resolve it.
import Fastify, { type FastifyBaseLogger, type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
// biome-ignore lint/correctness/noUnresolvedImports: Biome cannot resolve this installed package export; Node and TypeScript resolve it.
import pino from "pino";

// biome-ignore lint/correctness/noUnresolvedImports: Biome cannot resolve this installed package export; Node and TypeScript resolve it.
declare module "fastify" {
  interface FastifyRequest {
    __pdppTraceId?: string;
    accepts?: (types: string | string[]) => string | false;
    get?: (name: string) => string | undefined;
    is?: (types: string | string[]) => string | false;
    path?: string;
  }

  interface FastifyReply {
    locals?: Record<string, unknown>;
  }
}

import { publicManifests, referenceManifests } from "@pdpp/reference-contract";
import { parseManifestJsonText } from "../runtime/binding-declarations.ts";
import {
  applyRequestValidation,
  applyResponseValidation,
  buildResponseContractErrorBody,
  ensureRequestId,
  isRequestValidationEnforced,
  isResponseCanary,
} from "./contract-validation.ts";
import { retainClientFilterEntries } from "./client-request-filters.ts";
import { recordReceivedHead } from "./continuation-budget.ts";
import { LONGEST_STORED_ID, ORDINARY_REQUEST_MAX_BYTES } from "./hosted-ingest-limits.ts";
import { READS_THROUGH_READ_AUTHORITY } from "./read-authority.ts";
import { runAsRequest } from "./person-scope.ts";
import { dropUnreadBody } from "./unread-request-body.ts";

// Header name the reference sets on responses to expose the protocol trace
// ID (handler-set via setReferenceTraceId in server/index.js).
const PDPP_TRACE_ID_HEADER = "PDPP-Reference-Trace-Id";
export const PDPP_MANUAL_UPLOAD_STREAM_CONTENT_TYPE = "application/vnd.pdpp.manual-upload";

// Log field set that every record shares. Path names match the OTel log data
// model where they overlap (`trace_id`, `req_id`) so a later OTLP adapter can
// forward records without renaming.
const REDACT_PATHS = [
  "access_token",
  "refresh_token",
  "device_code",
  "user_code",
  "interaction_response",
  "INTERACTION_RESPONSE",
  "req.headers.authorization",
  "*.access_token",
  "*.refresh_token",
];

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
interface QsParser {
  parse: (value: string, options: { depth: number; arrayLimit: number }) => Record<string, unknown>;
}
interface RouteManifest {
  id: string;
  request?:
    | {
        params?: unknown;
        query?: unknown;
        headers?: unknown;
        body?: { schema?: unknown } | undefined;
      }
    | undefined;
  responses?: Record<string, { schema?: unknown; [field: string]: unknown } | undefined> | undefined;
  summary?: string | undefined;
  tags?: readonly string[] | undefined;
}
type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS";
type Next = (error?: Error) => void;
interface ExpressResponse {
  end: (payload?: unknown) => ExpressResponse;
  getHeader: (name: string) => unknown;
  header: (field: string | Record<string, unknown>, value?: unknown) => ExpressResponse;
  headersSent: boolean;
  hijack: () => ExpressResponse;
  json: (payload: unknown) => ExpressResponse;
  locals: Record<string, unknown>;
  /** The request's own logger, whose lines carry the request's fields. */
  readonly log: FastifyReply["log"];
  readonly raw: FastifyReply["raw"];
  /** The path of the request this answers, with no query string. */
  readonly requestPath: string;
  redirect: (statusOrUrl: number | string, maybeUrl?: string) => ExpressResponse;
  removeHeader: (name: string) => ExpressResponse;
  send: (payload?: unknown) => ExpressResponse;
  sendStatus: (code: number) => ExpressResponse;
  sendNotFound: () => ExpressResponse;
  set: (field: string | Record<string, unknown>, value?: unknown) => ExpressResponse;
  setHeader: (name: string, value: unknown) => ExpressResponse;
  status: (code: number) => ExpressResponse;
  statusCode: number;
  type: (value: string) => ExpressResponse;
}
// Route modules own their narrower request/response views. The transport
// invokes them dynamically after producing the real Fastify/Express shim;
// `never` keeps registration contravariant without weakening those modules'
// declarations to `any`.
type ExpressHandler = (...args: never[]) => unknown;
type RouteOptions = { contract?: string; bodyLimit?: number; rawForm?: true };
type RouteArgument = ExpressHandler | RouteOptions;
interface RegisteredRoute {
  contractOp: string | null;
  method: HttpMethod;
  /** True when the route's middleware chain includes `readAuthorityMiddleware`. */
  readsThroughReadAuthority: boolean;
  url: string;
}
interface RouteMethods {
  delete: (path: string, ...args: RouteArgument[]) => RouteMethods;
  get: (path: string, ...args: RouteArgument[]) => RouteMethods;
  patch: (path: string, ...args: RouteArgument[]) => RouteMethods;
  post: (path: string, ...args: RouteArgument[]) => RouteMethods;
  put: (path: string, ...args: RouteArgument[]) => RouteMethods;
}
interface CreateAppOptions {
  __requestValidationAllowlistForTest?: Iterable<string>;
  __startupProfileNameForTest?: "as" | "rs";
  logger?: FastifyBaseLogger;
  refusalBeforeRoute?: RefusalBeforeRoute;
  withRequestScope?: RequestScope;
}
type RequestScope = (request: FastifyRequest, reply: FastifyReply, run: () => Promise<FastifyReply>) => Promise<FastifyReply>;
type RefusalBeforeRoute = (request: {
  requestId: string;
  requestedVersion: unknown;
  status: number;
  /** Null when the address could not be read. */
  url: string | null;
}) => { body: object; headers: Readonly<Record<string, string>> } | null;

function isRouteOptions(value: unknown): value is RouteOptions {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isQsParser(value: unknown): value is QsParser {
  return value !== null && typeof value === "object" && "parse" in value && typeof value.parse === "function";
}

function loadQsParser(): QsParser {
  const loaded: unknown = localRequire("qs");
  if (isQsParser(loaded)) {
    return loaded;
  }
  throw new Error("qs must expose parse(value, options)");
}

const localRequire = createRequire(import.meta.url);
const qs = loadQsParser();

/** Flat connector filters bypass qs's array and parameter count limits. */
export function parseReferenceQuery(value: string): Record<string, unknown> {
  const pairs = new URLSearchParams(value);
  const connectorIds = pairs.getAll("connector_id");
  // Keep every other pair's original encoding for qs, including malformed escapes.
  const remaining = connectorIds.length
    ? value
        .split("&")
        .filter((pair) => !new URLSearchParams(pair).has("connector_id"))
        .join("&")
    : value;
  const parsed = qs.parse(remaining, { arrayLimit: 64, depth: 8 });
  if (connectorIds.length > 0) {
    // Preserve a malformed mixed flat/bracket scope as invalid input for the
    // operation validator rather than silently choosing either representation.
    if ([...pairs.keys()].some((key) => key.startsWith("connector_id["))) {
      parsed.connector_id = { flat: connectorIds, nested: parsed.connector_id };
    } else {
      parsed.connector_id = connectorIds.length === 1 ? connectorIds[0] : connectorIds;
    }
  }
  return parsed;
}

function canResolvePrettyTransport(): boolean {
  try {
    localRequire.resolve("pino-pretty");
    return true;
  } catch {
    return false;
  }
}

function makeLoggerOptions({
  quiet = false,
  nodeEnv = process.env.NODE_ENV,
  prettyTransportAvailable = canResolvePrettyTransport,
}: {
  quiet?: boolean;
  nodeEnv?: string;
  prettyTransportAvailable?: () => boolean;
} = {}): Parameters<typeof pino>[0] {
  if (quiet) {
    return { level: "silent" };
  }

  const options: Parameters<typeof pino>[0] = {
    level: process.env.LOG_LEVEL ?? "info",
    redact: { censor: "<redacted>", paths: REDACT_PATHS },
    timestamp: pino.stdTimeFunctions.isoTime,
  };
  if (nodeEnv !== "production") {
    let prettyAvailable = false;
    try {
      prettyAvailable = prettyTransportAvailable();
    } catch {
      // An optional development formatter must not prevent server startup.
    }
    if (prettyAvailable) {
      options.transport = {
        options: { colorize: true, translateTime: "SYS:HH:MM:ss.l" },
        target: "pino-pretty",
      };
    }
  }
  return options;
}

/**
 * Loggers whose output goes through a worker thread (the development pretty
 * printer). The thread is only released when its stream ends, so whoever owns
 * such a logger has to end it, or a process that is otherwise finished keeps
 * running.
 */
const LOGGERS_WITH_TRANSPORT_THREAD = new WeakSet<object>();

/**
 * Build the Pino logger this transport hands to Fastify. Callers pass the
 * `quiet` flag from startServer() so test harnesses that want no stdout
 * chatter get `level: 'silent'` regardless of NODE_ENV.
 */
export function buildLogger({
  quiet = false,
  prettyTransportAvailable = canResolvePrettyTransport,
}: {
  quiet?: boolean;
  prettyTransportAvailable?: () => boolean;
} = {}) {
  const options = makeLoggerOptions({ prettyTransportAvailable, quiet });
  // Each line is written at once. Pino's own default keeps lines back and writes them at exit, and that last write never
  // ends when nobody reads the pipe any more (sonic-boom 4.2.1 retries EPIPE forever): a server whose desktop app is
  // gone then never exits.
  const logger = options.transport ? pino(options) : pino(options, pino.destination({ dest: 1, sync: true }));
  if (options.transport !== undefined) {
    LOGGERS_WITH_TRANSPORT_THREAD.add(logger);
  }
  return logger;
}

/** How long closing an app waits for its log thread to finish before the thread is stopped. */
const TRANSPORT_END_TIMEOUT_MS = 5000;
/** How long closing an app then waits for the stop order itself to be confirmed. */
const TRANSPORT_TERMINATE_TIMEOUT_MS = 1000;

type TransportStream = NodeJS.WritableStream & {
  closed?: boolean;
  worker?: { terminate(): unknown };
};

/** True when the worker confirmed it was stopped within `timeoutMs`; a refusal, an error or silence is false. */
function workerStopped(worker: TransportStream["worker"], timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    // The attempt may fail or finish after the wait is over; both outcomes are consumed here.
    Promise.resolve()
      .then(() => worker?.terminate())
      .then(
        () => {
          clearTimeout(timer);
          resolve(worker !== undefined);
        },
        () => {
          clearTimeout(timer);
          resolve(false);
        }
      );
  });
}

/**
 * End the worker thread behind a logger built by `buildLogger`, and wait until
 * it is gone. A logger without a worker thread (quiet, production, or one the
 * caller supplied) is left alone, as is a logger that was already ended.
 *
 * The wait is bounded twice: a thread that has not finished by `timeoutMs` is
 * stopped, and that stop order gets `terminateTimeoutMs` to be confirmed, so a
 * stuck thread cannot hold up closing the app. Lines still buffered in a
 * thread that did not finish are lost, so one line to `onWarning` (stderr by
 * default) says so, and says when the stop was not confirmed. A line logged
 * after this point is refused by the ended stream with an `error` event, which
 * would be an uncaught exception without a listener; a late log line is not
 * worth crashing for, so the listener drops it.
 */
export async function endLoggerTransport(
  logger: FastifyBaseLogger,
  {
    timeoutMs = TRANSPORT_END_TIMEOUT_MS,
    terminateTimeoutMs = TRANSPORT_TERMINATE_TIMEOUT_MS,
    onWarning = (line: string) => void process.stderr.write(line),
  }: { timeoutMs?: number; terminateTimeoutMs?: number; onWarning?: (line: string) => void } = {}
): Promise<void> {
  if (!LOGGERS_WITH_TRANSPORT_THREAD.delete(logger)) {
    return;
  }
  const stream = (logger as unknown as Record<symbol, unknown>)[pino.symbols.streamSym] as TransportStream | undefined;
  if (stream === undefined || stream.closed === true) {
    return;
  }
  stream.on("error", () => {});
  const timedOut = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(true), timeoutMs);
    stream.once("close", () => {
      clearTimeout(timer);
      resolve(false);
    });
    stream.end();
  });
  if (!timedOut) {
    return;
  }
  const stopped = await workerStopped(stream.worker, terminateTimeoutMs);
  onWarning(
    `The log worker did not finish in ${timeoutMs} ms and was ${stopped ? "stopped" : "not confirmed stopped"}; ` +
      `log lines it had not yet written ${stopped ? "were lost" : "may be lost"}.\n`
  );
}

export const __test = { makeLoggerOptions };

// Index route manifests by operation id so route registration can pick them
// up by name and attach the JSON-Schema directly onto the Fastify route.
const CONTRACT_MANIFESTS = new Map<string, RouteManifest>();
for (const manifest of [...publicManifests, ...referenceManifests]) {
  CONTRACT_MANIFESTS.set(manifest.id, manifest);
}

/**
 * Recursively strip JSON-Schema `$id` keys before compile so common schemas
 * like UriSchema can be referenced by many routes without ajv ambiguous-id
 * collisions. The reference-contract package's own validator does the same.
 */
function stripIds(node: unknown): JsonValue {
  if (node === null || typeof node === "boolean" || typeof node === "number" || typeof node === "string") {
    return node;
  }
  if (Array.isArray(node)) {
    return node.map((item) => stripIds(item));
  }
  if (node && typeof node === "object") {
    const out: { [key: string]: JsonValue } = {};
    for (const [key, value] of Object.entries(node)) {
      if (key === "$id") {
        continue;
      }
      out[key] = stripIds(value);
    }
    return out;
  }
  throw new TypeError("Route schema contains a non-JSON value");
}

/**
 * Build the `schema` object Fastify accepts on `fastify.route({schema})` from
 * a contract-package route manifest. Returns `undefined` if the manifest has
 * no schemas worth attaching.
 *
 * We deliberately OMIT the `response` schemas. Fastify otherwise routes
 * responses through `fast-json-stringify`, which strips properties that
 * aren't declared in the schema. The contract package's current response
 * schemas drift from the actual server payload shapes in several places
 * (e.g. `refGetConnector` declares `streams: items string` but the server
 * returns `streams: [{ name, freshness }]`). Attaching those shapes would
 * silently truncate correct runtime responses. Request-side schemas
 * (`params` / `querystring` / `headers` / `body`) stay attached so the
 * contract still lives directly on the Fastify route; the response-schema
 * alignment is tracked as an open design question in
 * `design-notes/reference-contract-response-schema-drift-2026-04-22.md`.
 */
function buildRouteSchema(manifest: RouteManifest): Record<string, JsonValue> | undefined {
  // biome-ignore lint/suspicious/noUnnecessaryConditions: TypeScript boundary permits nullish input; this guard preserves runtime behavior.
  if (!manifest?.request) {
    return;
  }
  const schema: Record<string, JsonValue> = {};
  if (manifest.request?.params) {
    schema.params = stripIds(manifest.request.params);
  }
  if (manifest.request?.query) {
    schema.querystring = stripIds(manifest.request.query);
  }
  if (manifest.request?.headers) {
    schema.headers = stripIds(manifest.request.headers);
  }
  if (manifest.request?.body?.schema) {
    schema.body = stripIds(manifest.request.body.schema);
  }
  if (manifest.summary) {
    schema.summary = manifest.summary;
  }
  if (Array.isArray(manifest.tags) && manifest.tags.length) {
    schema.tags = manifest.tags;
  }
  if (manifest.id) {
    schema.operationId = manifest.id;
  }
  return Object.keys(schema).length ? schema : undefined;
}

function hasBody(raw: FastifyRequest["raw"]): boolean {
  return raw.headers["transfer-encoding"] !== undefined || Number(raw.headers["content-length"] ?? 0) > 0;
}

async function* answerThenDropBody(answer: string | Buffer, request: FastifyRequest, reply: FastifyReply) {
  // Without this, the head of an empty answer would wait for the end.
  reply.raw.flushHeaders();
  if (answer.length > 0) {
    yield answer;
  }
  const rest = request.raw.iterator({ destroyOnReturn: false });
  await dropUnreadBody(async () => {
    const { done, value } = await rest.next();
    return done ? null : (value as Buffer);
  });
}

const UNREADABLE_REQUEST: Readonly<Record<string, { message: string; status: number }>> = {
  ERR_HTTP_REQUEST_TIMEOUT: { message: "Client Timeout", status: 408 },
  HPE_HEADER_OVERFLOW: { message: "Exceeded maximum allowed HTTP header size", status: 431 },
};

/**
 * Answer a request that Node could not read, as Fastify does by default, but in the app's own form when the address is
 * too long: a long record key is the likely cause. There is no request object yet, only the last piece that arrived. It
 * may start in the middle of the address, and then the address is unknown. The version field is read on a best effort:
 * one that had not arrived, or arrived in an earlier piece, counts as absent.
 */
function answerUnreadableRequest(
  error: Error & { code?: string; rawPacket?: unknown },
  socket: Socket,
  refusalBeforeRoute: RefusalBeforeRoute | undefined
): void {
  if (error.code === "ECONNRESET" || socket.destroyed) {
    return;
  }
  const { message, status } = UNREADABLE_REQUEST[error.code ?? ""] ?? { message: "Client Error", status: 400 };
  const received = status === 431 && Buffer.isBuffer(error.rawPacket) ? error.rawPacket.toString("latin1") : "";
  const refusal = received
    ? refusalBeforeRoute?.({
        requestId: randomUUID(),
        requestedVersion: /\r\npdpp-version:[ \t]*([^\r\n]*)/i.exec(received)?.[1],
        status,
        url: /^[A-Z]+ (\S+)/.exec(received)?.[1] ?? null,
      })
    : null;
  if (socket.writable) {
    const body = JSON.stringify(refusal?.body ?? { error: STATUS_CODES[status], message, statusCode: status });
    const headers = {
      ...refusal?.headers,
      Connection: "close",
      "Content-Length": Buffer.byteLength(body),
      "Content-Type": "application/json",
    };
    const head = Object.entries(headers).map(([name, value]) => `${name}: ${value}\r\n`);
    socket.write(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\n${head.join("")}\r\n${body}`);
  }
  socket.destroy(error);
}

/**
 * Build a fresh Fastify instance wired up the way PDPP wants it.
 *
 * The caller supplies a pre-built Pino logger (see `buildLogger`). We pass it
 * as `loggerInstance` rather than letting Fastify build its own, because the
 * server wants test-time `quiet` to mean truly silent.
 *
 * `disableRequestLogging: true` turns off Fastify's built-in request-start and
 * request-completion log lines. We emit our own completion record in an
 * `onResponse` hook so it can carry PDPP's `trace_id` alongside `req_id`.
 */
function buildFastify({
  loggerInstance,
  refusalBeforeRoute,
}: {
  loggerInstance: FastifyBaseLogger;
  refusalBeforeRoute?: RefusalBeforeRoute | undefined;
}): FastifyInstance {
  /** Answer a request that no route gets: in the app's own form where it has one, else in the framework's. */
  const refuse = (request: FastifyRequest, reply: FastifyReply, status: number, frameworkBody: object) => {
    const refusal = refusalBeforeRoute?.({
      requestId: request.id,
      requestedVersion: request.headers["pdpp-version"],
      status,
      url: request.raw.url ?? "",
    });
    reply.status(status).headers(refusal?.headers ?? {}).send(refusal?.body ?? frameworkBody);
  };
  const fastify = Fastify({
    // A route that needs more states it, and then checks who is asking first (see `buildRouteOptions`).
    bodyLimit: ORDINARY_REQUEST_MAX_BYTES,
    disableRequestLogging: true,
    clientErrorHandler: (error, socket) => answerUnreadableRequest(error, socket, refusalBeforeRoute),
    frameworkErrors: (error, request, reply) => {
      const { code, message, statusCode = 500 } = error;
      refuse(request, reply, statusCode, { code, error: STATUS_CODES[statusCode], message, statusCode });
    },
    // Fastify auto-registers HEAD shadow routes for every GET. PDPP relies
    // on this so HEAD probes return GET-equivalent status codes (RFC 7231
    // §4.3.2) — without it, an unauthenticated `HEAD /v1/streams` returns
    // 404 while `GET /v1/streams` returns 401, which both confuses tooling
    // and leaks "no such resource" semantics for protected URLs. PDPP does
    // not currently register any explicit `app.head()` routes; if a future
    // route needs custom HEAD semantics, disable this shadow (or scope it
    // off the affected path) before registering the explicit handler —
    // Fastify will otherwise reject it as "Method 'HEAD' already declared."
    exposeHeadRoutes: true,
    // Use an inbound Request-Id header if present, otherwise let Fastify
    // generate one. Matches the existing `ensureRequestId()` behavior.
    genReqId: (req) => {
      const header = req.headers?.["request-id"];
      if (typeof header === "string" && header.trim()) {
        return header.trim();
      }
      return randomUUID();
    },
    // Keep-alive can leave pooled client sockets stale after a server restart
    // on the same port (tests exercise this pattern; `closeServer()` +
    // `startServer()` on the same port). We respond with `Connection: close`
    // except while streaming a file. Give a slow reader time to finish
    // consuming the last bytes buffered by its HTTP client.
    keepAliveTimeout: 60_000,
    loggerInstance,
    // Router-level options moved out of the top-level constructor in Fastify 5
    // (the deprecated location warns FSTDEP022 and is removed in Fastify 6).
    routerOptions: {
      ignoreTrailingSlash: false,
      // The default is 100 characters, and a record with a longer key is in every list.
      maxParamLength: LONGEST_STORED_ID,
      // `qs.parse` decodes PDPP's nested bracket shape
      // (filter[field][gte]=..., expand[]=..., expand_limit[rel]=...) per
      // Core §8. Depth bounded to 8 + arrayLimit 64 to close the DoS surface
      // that Express 5's default `simple` parser was tightening.
      querystringParser: (str) => retainClientFilterEntries(parseReferenceQuery(str), str),
    },
  });

  // Close by default. A streamed file below is the one exception.
  fastify.addHook("onRequest", (request, reply, done) => {
    recordReceivedHead(request.raw);
    reply.header("connection", "close");
    // Everything this request runs is marked as request handling (server/person-scope.ts).
    runAsRequest(done);
  });

  // Fastify rejects a route body that exceeds its local bodyLimit before the
  // Express-shaped adapter runs. Keep this mapping narrowly scoped so the
  // reference source-webhook contract still emits the same typed envelope as
  // handler-owned resource_limit errors; other transport errors retain
  // Fastify's default handling.
  fastify.setNotFoundHandler((request, reply) => {
    const message = `Route ${request.method}:${request.raw.url} not found`;
    refuse(request, reply, 404, { error: "Not Found", message, statusCode: 404 });
  });

  fastify.setErrorHandler((error, request, reply) => {
    const { code, statusCode } = error as { readonly code?: unknown; readonly statusCode?: unknown };
    if (request.url.startsWith("/v1/owner/reachability")) {
      reply.status(typeof statusCode === "number" && statusCode >= 400 && statusCode < 500 ? statusCode : 500).send({
        error: { code: "invalid_input", message: "The reachability request could not be read." },
      });
      return;
    }
    if (
      request.url.startsWith("/_ref/source-webhooks/") &&
      (code === "FST_ERR_CTP_BODY_TOO_LARGE" || statusCode === 413)
    ) {
      reply.header("Request-Id", request.id);
      reply.status(413).send({
        error: {
          code: "resource_limit",
          message: "source webhook body exceeds 1 MiB",
          request_id: request.id,
          type: "request_entity_too_large_error",
        },
      });
      return;
    }
    reply.send(error);
  });

  // An answer that comes before the whole body did: the sender gets it before the connection ends.
  fastify.addHook("onSend", (request, reply, payload, done) => {
    const { raw } = request;
    // Closing immediately after writing the last piece can end a paused
    // reader before it consumes its buffered data (including owner export).
    if (request.method === "GET" && request.routeOptions.url === "/v1/blobs/:blob_id" && payload instanceof Readable) {
      reply.removeHeader("connection");
    }
    const answer = payload ?? "";
    if (raw.complete !== false || !hasBody(raw) || !(typeof answer === "string" || Buffer.isBuffer(answer))) {
      done(null, payload);
      return;
    }
    reply.header("content-length", Buffer.byteLength(answer));
    done(null, Readable.from(answerThenDropBody(answer, request, reply), { objectMode: false }));
  });

  // Keep completion fields and correlation at either level. Core §11 leaves
  // operational logs to local policy; fast successful input and polling reads
  // use debug so they do not crowd out errors, slow requests, and run lifecycle.
  // One second is the local slow-request threshold, independent of log rounding.
  // biome-ignore lint/suspicious/useAwait: The async signature is part of this caller-facing contract.
  fastify.addHook("onResponse", async (request, reply) => {
    const traceId = reply.getHeader?.(PDPP_TRACE_ID_HEADER) || request.__pdppTraceId;
    const elapsedTime = reply.elapsedTime ?? 0;
    const route = request.routeOptions.url;
    const isFrequentRequest =
      (request.method === "POST" && route === "/_ref/run-interaction-streams/:token/input") ||
      (request.method === "GET" && (route === "/_ref/runs/:runId" || route === "/_ref/runs/:runId/timeline"));
    const level =
      isFrequentRequest && reply.statusCode >= 200 && reply.statusCode < 400 && elapsedTime < 1000 ? "debug" : "info";
    request.log[level](
      {
        method: request.method,
        req_id: request.id,
        responseTime: Math.round(elapsedTime),
        statusCode: reply.statusCode,
        url: request.url,
        ...(traceId ? { trace_id: traceId } : {}),
      },
      "request completed"
    );
  });

  const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  fastify.addContentTypeParser(
    "application/x-www-form-urlencoded",
    { parseAs: "buffer" },
    (req, body, done) => {
      const bytes = body as Buffer;
      if ((req.routeOptions.config as { pdppRawForm?: boolean } | undefined)?.pdppRawForm === true) {
        try {
          done(null, strictUtf8.decode(bytes));
        } catch {
          // A raw-form route sends its own stable invalid-request response.
          done(null, null);
        }
        return;
      }
      const text = bytes.toString("utf8");
      done(null, retainClientFilterEntries(qs.parse(text, { arrayLimit: 64, depth: 8 }), text));
    }
  );

  fastify.addContentTypeParser("application/x-ndjson", { parseAs: "buffer" }, (_req, body, done) => {
    done(null, body);
  });
  fastify.addContentTypeParser("text/plain", { parseAs: "string" }, (_req, body, done) => {
    done(null, body);
  });

  // Large owner import artifacts must not hit the wildcard buffer parser.
  // Route handlers that opt into this exact content type receive the raw
  // readable stream and are responsible for writing it to bounded storage.
  fastify.addContentTypeParser(PDPP_MANUAL_UPLOAD_STREAM_CONTENT_TYPE, (_req, payload, done) => {
    done(null, payload);
  });

  // Routes without their own stream parser still receive exact bytes.
  // The wildcard parser is a fallback: exact parsers above and JSON below
  // still own their content types.
  fastify.addContentTypeParser("*", { parseAs: "buffer" }, (_req, body, done) => {
    done(null, body);
  });

  // Express tolerates empty request bodies on `Content-Type: application/json`
  // (treats `req.body` as `{}`). Fastify's default JSON parser returns
  // FST_ERR_CTP_EMPTY_JSON_BODY. Replace it with a parser that accepts empty
  // payloads so routes like `POST /grants/:id/revoke` (no body, header still
  // JSON) reach their handlers instead of failing at the transport.
  fastify.removeContentTypeParser("application/json");
  // Routes whose body is a Collection Profile manifest also reject any repeated
  // object key in the raw text, so last-wins cannot change what gets validated.
  const duplicateKeyRejectingRoutes = new Set(["POST /connectors"]);
  fastify.addContentTypeParser("application/json", { parseAs: "string" }, (req, body, done) => {
    if (!body) {
      done(null, {});
      return;
    }
    try {
      const text = typeof body === "string" ? body : body.toString();
      const routeKey = `${req.method} ${req.routeOptions?.url ?? ""}`;
      done(null, duplicateKeyRejectingRoutes.has(routeKey) ? parseManifestJsonText(text) : JSON.parse(text));
    } catch (error: unknown) {
      const err = error instanceof Error ? error : new Error(String(error));
      Object.assign(err, { statusCode: 400 });
      done(err, undefined);
    }
  });

  return fastify;
}

/**
 * Turn a Fastify `(request, reply)` pair into an Express-shaped `(req, res)`
 * pair so existing route handlers keep working unchanged. Returns the shim
 * object. Mutations to `req.query` / `req.body` etc. inside handlers are
 * reflected on the underlying Fastify `request` where it matters.
 */
function expressShim(request: FastifyRequest, reply: FastifyReply): { req: FastifyRequest; res: ExpressResponse } {
  const req = request;

  // Ensure the properties Express handlers rely on are there. Fastify already
  // populates `headers`, `params`, `query`, `body`, `method`, and `url`.
  // `req.path` is just the URL path with any query string stripped.
  if (!Object.hasOwn(req, "path")) {
    Object.defineProperty(req, "path", {
      configurable: true,
      get() {
        const raw = req.raw?.url || req.url || "";
        const q = raw.indexOf("?");
        return q >= 0 ? raw.slice(0, q) : raw;
      },
    });
  }

  // Fastify exposes `request.protocol` and `request.hostname` natively, but
  // only when `trustProxy` is set. We expose simple fallbacks derived from
  // the raw request.
  if (!req.protocol) {
    Object.defineProperty(req, "protocol", {
      configurable: true,
      get() {
        // biome-ignore lint/style/useDestructuring: Explicit property or positional access documents this compatibility boundary.
        const socket = req.raw.socket;
        const encrypted = "encrypted" in socket && socket.encrypted === true;
        return encrypted ? "https" : "http";
      },
    });
  }
  if (!req.hostname) {
    Object.defineProperty(req, "hostname", {
      configurable: true,
      get() {
        const host = req.headers?.host;
        if (!host) {
          return "";
        }
        const colon = host.indexOf(":");
        return colon >= 0 ? host.slice(0, colon) : host;
      },
    });
  }

  // Express's `req.get(headerName)` is case-insensitive.
  if (typeof req.get !== "function") {
    req.get = (name: string): string | undefined => {
      if (!name) {
        return;
      }
      const header = req.headers?.[String(name).toLowerCase()];
      return typeof header === "string" ? header : undefined;
    };
  }

  // Express's `req.is(type)` returns the matched type string or false.
  if (typeof req.is !== "function") {
    req.is = (types: string | string[]) => matchedContentType(req.headers["content-type"], types);
  }

  // Minimal `req.accepts(types)` returning the best match from the Accept
  // header. Handlers in PDPP only care about `req.accepts(['html', 'json'])`.
  if (typeof req.accepts !== "function") {
    req.accepts = (types: string | string[]) => acceptedType(req.headers.accept, types);
  }

  // Express-compatible `res` that proxies onto Fastify's `reply`.
  const res: ExpressResponse = {
    sendNotFound() {
      res.headersSent = true;
      reply.callNotFound();
      return res;
    },
    end(payload?: unknown) {
      res.headersSent = true;
      if (payload === undefined) {
        reply.send();
      } else {
        reply.send(payload);
      }
      return res;
    },
    getHeader(name: string) {
      return reply.getHeader(name);
    },
    // Express exposes `res.header(field, value)` and `res.set(field, value)` as
    // aliases of `setHeader`, with an object form that sets multiple headers in
    // one call. Several PDPP handlers (and the streaming routes' WWW-Authenticate
    // emission for 401s) chain `.status(...).header(...)`, which only works if
    // both methods return `this`. Without these aliases the chain crashes with
    // `res.status(...).header is not a function` and Fastify converts the throw
    // into a 500 — masking the intended 401 envelope.
    header(field: string | Record<string, unknown>, value?: unknown) {
      if (field && typeof field === "object") {
        for (const [k, v] of Object.entries(field)) {
          reply.header(k, v);
        }
      } else {
        reply.header(field, value);
      }
      return res;
    },
    headersSent: false,
    hijack() {
      if (typeof reply.hijack === "function") {
        reply.hijack();
      }
      res.headersSent = true;
      return res;
    },
    json(payload: unknown) {
      res.headersSent = true;
      reply.header("content-type", reply.getHeader?.("content-type") || "application/json; charset=utf-8");
      reply.send(payload);
      return res;
    },
    locals: reply.locals || {},
    log: reply.log,
    requestPath: (request.raw?.url || request.url || "").split("?", 1)[0] ?? "",
    // Streaming/SSE escape hatch: handlers that need to write directly to the
    // raw socket call `res.hijack()` first, then write to `res.raw`. The
    // Fastify reply lifecycle is suspended so the handler is responsible for
    // ending the response itself.
    get raw() {
      return reply.raw;
    },
    redirect(statusOrUrl: number | string, maybeUrl?: string) {
      const statusCode = typeof statusOrUrl === "number" ? statusOrUrl : 302;
      const location = typeof statusOrUrl === "number" ? maybeUrl : statusOrUrl;
      res.headersSent = true;
      reply.code(statusCode);
      reply.header("location", location ?? "");
      reply.send();
      return res;
    },
    removeHeader(name: string) {
      reply.removeHeader(name);
      return res;
    },
    send(payload?: unknown) {
      res.headersSent = true;
      // Express.send() auto-detects content type: strings → text/html,
      // objects → JSON, Buffers → application/octet-stream (keep existing
      // header if set). Fastify's reply.send() already handles Buffer and
      // object serialization; strings go as text.
      if (payload === undefined || payload === null) {
        reply.send();
      } else if (typeof payload === "string") {
        if (!reply.getHeader?.("content-type")) {
          reply.header("content-type", "text/html; charset=utf-8");
        }
        reply.send(payload);
      } else if (Buffer.isBuffer(payload)) {
        if (!reply.getHeader?.("content-type")) {
          reply.header("content-type", "application/octet-stream");
        }
        reply.send(payload);
      } else {
        reply.send(payload);
      }
      return res;
    },
    sendStatus(code: number) {
      res.statusCode = code;
      reply.code(code).send();
      return res;
    },
    set(field: string | Record<string, unknown>, value?: unknown) {
      return res.header(field, value);
    },
    setHeader(name: string, value: unknown) {
      reply.header(name, value);
      return res;
    },
    status(code: number) {
      res.statusCode = code;
      reply.code(code);
      return res;
    },
    statusCode: 200,
    type(value: string) {
      reply.type(value);
      return res;
    },
  };

  return { req, res };
}

// Express's `req.is(type)` returns the matched type string or false.
function matchedContentType(
  contentTypeHeader: string | string[] | undefined,
  types: string | string[]
): string | false {
  const ct = (String(contentTypeHeader || "").split(";")[0] ?? "").trim().toLowerCase();
  if (!ct) {
    return false;
  }
  const candidates = Array.isArray(types) ? types : [types];
  for (const candidate of candidates) {
    if (matchesMediaType(ct, String(candidate).toLowerCase())) {
      return candidate;
    }
  }
  return false;
}

// Minimal `req.accepts(types)` returning the best match from the Accept
// header. Handlers in PDPP only care about `req.accepts(['html', 'json'])`.
function acceptedType(acceptHeader: string | string[] | undefined, types: string | string[]): string | false {
  const accept = String(acceptHeader || "").toLowerCase();
  const candidates = Array.isArray(types) ? types : [types];
  if (!accept || accept === "*/*") {
    return candidates[0] ?? false;
  }
  for (const candidate of candidates) {
    const short = String(candidate).toLowerCase();
    const long = short.includes("/") ? short : `application/${short}`;
    if (accept.includes(short) || accept.includes(long)) {
      return candidate;
    }
  }
  return false;
}

function matchesMediaType(ct: string, pattern: string): boolean {
  if (pattern === "*/*") {
    return true;
  }
  if (pattern.endsWith("/*")) {
    const prefix = pattern.slice(0, -1);
    return ct.startsWith(prefix);
  }
  if (!pattern.includes("/")) {
    // Express accepts shorthand like 'json' → any */json match.
    return ct.endsWith(`/${pattern}`) || ct.includes(`+${pattern}`);
  }
  return ct === pattern;
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return value !== null && typeof value === "object" && "then" in value && typeof value.then === "function";
}

function invokeHandler(handler: ExpressHandler, req: FastifyRequest, res: ExpressResponse, next: Next): unknown {
  return Reflect.apply(handler, undefined, [req, res, next]);
}

/**
 * Fastify converts its URL pattern syntax to its own format. Express uses
 * `/foo/:bar` — Fastify supports the same `:param` syntax natively, so no
 * path transformation is needed.
 */
function normalizePath(path: string): string {
  return path;
}

/**
 * Run an ordered list of Express-style `(req, res, next)` middleware until
 * one calls `next(err)`, one responds, or the chain completes.
 */
function runMiddlewareChain(
  middleware: readonly ExpressHandler[],
  req: FastifyRequest,
  res: ExpressResponse
): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    let i = 0;
    function next(err?: Error) {
      if (err) {
        reject(err);
        return;
      }
      if (res.headersSent) {
        resolve(true);
        return;
      }
      if (i >= middleware.length) {
        resolve(false);
        return;
      }
      // biome-ignore lint/style/noIncrementDecrement: The explicit counter update preserves this loop’s evaluation order.
      const fn = middleware[i++];
      if (!fn) {
        resolve(false);
        return;
      }
      try {
        const result = invokeHandler(fn, req, res, next);
        if (isPromiseLike(result)) {
          result.then(() => {
            if (res.headersSent) {
              resolve(true);
            }
            // Otherwise rely on the explicit next() call.
          }, reject);
        }
      } catch (err2) {
        reject(err2);
      }
    }
    next();
  });
}

/**
 * Wrap a list of Express-style middleware + a final handler into a Fastify
 * route handler.
 */
function wrapHandler(middleware: readonly ExpressHandler[], handler: ExpressHandler) {
  return async function fastifyRouteHandler(request: FastifyRequest, reply: FastifyReply) {
    const { req, res } = expressShim(request, reply);
    if (middleware.length) {
      const responded = await runMiddlewareChain(middleware, req, res);
      if (responded || res.headersSent) {
        return reply;
      }
    }
    // biome-ignore lint/suspicious/noEmptyBlockStatements: The empty handler intentionally absorbs this best-effort cleanup failure.
    const result = invokeHandler(handler, req, res, () => {});
    if (isPromiseLike(result)) {
      await result;
    }
    return reply;
  };
}

/**
 * Variant of `wrapHandler` for routes enrolled in the response-validation
 * canary allowlist. Intercepts the response's JSON-emission methods just
 * before bytes are sent so the payload can be validated against the
 * declared contract WITHOUT serializing through Fastify's response-schema
 * pipeline (which would coerce or strip fields).
 *
 * Behavior:
 *   - Only intercepts `res.json(payload)`. Other emission paths (`send`
 *     with a string/Buffer, redirects, 204, hijacked streams, SSE) pass
 *     through unchanged so non-allowlisted response shapes are not
 *     mutated.
 *   - On validation failure, replaces the outgoing payload with a PDPP
 *     `internal_contract_error` envelope at HTTP 500 and logs the
 *     validator errors under the request id.
 *   - On validation success (or when the manifest has no schema for the
 *     selected status), emits the handler's original payload unchanged.
 */
function wrapHandlerWithResponseCanary(
  middleware: readonly ExpressHandler[],
  handler: ExpressHandler,
  manifest: RouteManifest
) {
  return async function fastifyCanaryRouteHandler(request: FastifyRequest, reply: FastifyReply) {
    const { req, res } = expressShim(request, reply);
    if (middleware.length) {
      const responded = await runMiddlewareChain(middleware, req, res);
      if (responded || res.headersSent) {
        return reply;
      }
    }

    // Patch `res.json` so canary operations validate just before sending.
    // Canary operations are stable JSON metadata/discovery routes whose
    // handlers always go through `res.json(envelope)`. Non-JSON paths
    // (`res.send(string)`, `res.send(Buffer)`, `res.redirect`,
    // `res.sendStatus`, `res.hijack` for streams/SSE) skip this
    // interception entirely.
    const originalJson = res.json.bind(res);
    res.json = (payload: unknown) => {
      const status = res.statusCode || 200;
      const result = applyResponseValidation({
        operationId: manifest.id,
        payload,
        status,
      });
      if (result.ok) {
        return originalJson(payload);
      }
      const requestId = ensureRequestId(res);
      const body = buildResponseContractErrorBody({
        operationId: manifest.id,
        requestId,
      });
      request.log?.error?.(
        {
          operation_id: manifest.id,
          req_id: request.id,
          status,
          validator_errors: result.errors,
        },
        "response payload violated declared route contract"
      );
      res.status(500);
      return originalJson(body);
    };

    // biome-ignore lint/suspicious/noEmptyBlockStatements: The empty handler intentionally absorbs this best-effort cleanup failure.
    const result = invokeHandler(handler, req, res, () => {});
    if (isPromiseLike(result)) {
      await result;
    }
    return reply;
  };
}

/**
 * Split a route's variadic `args` into its handler/middleware functions and
 * the options carried by a leading plain-object entry, e.g.
 *   app.post('/foo', { contract: 'fooOp' }, middleware, handler)
 *
 * The subtle contract lives here: any non-function entry that looks like a
 * plain options object is consumed for its `contract`, `bodyLimit`, and `rawForm` keys and
 * everything else is interpreted as a middleware/handler function. Returns the
 * collected functions plus the sniffed options; the empty-handler check and
 * handler/middleware split stay at the call site.
 */
function parseRouteArgs(args: readonly RouteArgument[]): {
  fns: ExpressHandler[];
  bodyLimit: number | null;
  contractOpId: string | null;
  rawForm: boolean;
} {
  // biome-ignore lint/suspicious/noEvolvingTypes: This runtime-untyped boundary requires staged type narrowing.
  let bodyLimit = null;
  // biome-ignore lint/suspicious/noEvolvingTypes: This runtime-untyped boundary requires staged type narrowing.
  let contractOpId = null;
  let rawForm = false;
  const fns: ExpressHandler[] = [];
  for (const entry of args) {
    if (typeof entry === "function") {
      fns.push(entry);
      continue;
    }
    if (isRouteOptions(entry)) {
      if (entry.rawForm === true) rawForm = true;
      if (typeof entry.contract === "string") {
        contractOpId = entry.contract;
      }
      const requestedBodyLimit = entry.bodyLimit;
      if (typeof requestedBodyLimit === "number" && Number.isInteger(requestedBodyLimit) && requestedBodyLimit > 0) {
        bodyLimit = requestedBodyLimit;
      }
    }
  }
  return { bodyLimit, contractOpId, fns, rawForm };
}

/**
 * Resolve the contract manifest for a route's operation id, failing fast at
 * registration time so drift between server/index.js and
 * `@pdpp/reference-contract` is observable at startup rather than at the first
 * request. Returns `null` when the route declared no operation id and throws
 * on an unknown id.
 */
function resolveManifest(method: HttpMethod, path: string, contractOpId: string | null): RouteManifest | null {
  if (!contractOpId) {
    return null;
  }
  const manifest = CONTRACT_MANIFESTS.get(contractOpId);
  if (!manifest) {
    throw new Error(`Unknown reference-contract operation id for ${method} ${path}: ${contractOpId}`);
  }
  return manifest;
}

function requestValidationManifest(manifest: RouteManifest): {
  id: string;
  responses?: { "400"?: { schema?: { $id?: string } } };
} {
  const schema = manifest.responses?.["400"]?.schema;
  if (schema && typeof schema === "object" && "$id" in schema && typeof schema.$id === "string") {
    return { id: manifest.id, responses: { "400": { schema: { $id: schema.$id } } } };
  }
  return { id: manifest.id };
}

/**
 * Assemble the full ordered middleware chain for a route:
 *   [...globalMiddleware, ...routeMiddleware, transportValidation?]
 *
 * When the route's operation id is on the request-validation allowlist,
 * transport-level validation runs AFTER user-supplied middleware (auth,
 * owner-session, device-credential checks) and BEFORE the route handler. This
 * preserves auth ordering: unauthenticated callers see the auth error envelope
 * rather than a contract-shape error. Routes NOT on the allowlist see no
 * transport-level validation, which preserves the rich handler-owned
 * diagnostics on shape rejection.
 */
function buildRouteMiddleware({
  globalMiddleware,
  middleware,
  manifest,
  enforceRequestValidation,
}: {
  globalMiddleware: readonly ExpressHandler[];
  middleware: readonly ExpressHandler[];
  manifest: RouteManifest | null;
  enforceRequestValidation: (operationId: string) => boolean;
}): ExpressHandler[] {
  if (!(manifest && enforceRequestValidation(manifest.id))) {
    return [...globalMiddleware, ...middleware];
  }
  const manifestRef = manifest;
  const validate = (req: FastifyRequest, res: ExpressResponse, next: Next) => {
    const responded = applyRequestValidation({
      manifest: requestValidationManifest(manifestRef),
      req,
      res,
    });
    if (responded) {
      return;
    }
    next();
  };
  return [...globalMiddleware, ...middleware, validate];
}

/**
 * Build the Fastify route-definition object: the wrapped handler (with the
 * response canary when the manifest opts in), the optional bodyLimit, and the
 * contract-package JSON-Schema attachment.
 *
 * The schema is informative metadata for tests, OpenAPI emission, and
 * introspection; runtime request validation happens (when enabled for this op
 * id) in the middleware chain through `@pdpp/reference-contract`. Fastify's own
 * validator is disabled so it cannot transform or strip payloads. Response
 * schemas are deliberately omitted — see `buildRouteSchema`.
 *
 * A route that accepts more than `ORDINARY_REQUEST_MAX_BYTES` runs its checks
 * before any of the body is read, so only an identified caller can make the
 * server take a large one. The checks run again with the handler: access that
 * ended while the body arrived is then refused as on every other route.
 */
function buildRouteOptions({
  method,
  path,
  handler,
  bodyLimit,
  manifest,
  contractOpId,
  checksBeforeBody,
  combinedMiddleware,
  rawForm,
  withRequestScope,
}: {
  method: HttpMethod;
  path: string;
  handler: ExpressHandler;
  bodyLimit: number | null;
  manifest: RouteManifest | null;
  contractOpId: string | null;
  checksBeforeBody: readonly ExpressHandler[] | null;
  combinedMiddleware: readonly ExpressHandler[];
  rawForm: boolean;
  withRequestScope: RequestScope | undefined;
}): Parameters<FastifyInstance["route"]>[0] {
  const wrappedHandler =
    manifest && isResponseCanary(manifest.id)
      ? wrapHandlerWithResponseCanary(combinedMiddleware, handler, manifest)
      : wrapHandler(combinedMiddleware, handler);

  const routeOptions: Parameters<FastifyInstance["route"]>[0] = {
    handler: withRequestScope
      ? (request, reply) => withRequestScope(request, reply, () => wrappedHandler(request, reply))
      : wrappedHandler,
    method,
    url: normalizePath(path),
  };
  if (bodyLimit) {
    routeOptions.bodyLimit = bodyLimit;
  }
  if (checksBeforeBody) {
    // `done` is not called after a refusal, so the request goes no further.
    routeOptions.onRequest = (request, reply, done) => {
      const { req, res } = expressShim(request, reply);
      runMiddlewareChain(checksBeforeBody, req, res).then((responded) => {
        if (!(responded || res.headersSent)) {
          done();
        }
      }, done);
    };
  }
  if (manifest) {
    const schema = buildRouteSchema(manifest);
    if (schema) {
      routeOptions.schema = schema;
      routeOptions.validatorCompiler = () => () => true;
      routeOptions.config = { pdppContractOp: contractOpId };
    }
  }
  if (rawForm) {
    routeOptions.config = { ...routeOptions.config, pdppRawForm: true };
  }
  return routeOptions;
}

/**
 * Express-shaped `app` object backed by Fastify. Not a drop-in for every
 * Express API — only what PDPP uses. See the header comment for the
 * exact surface.
 *
 * Options:
 *   logger
 *     Pre-built Pino logger; otherwise built from `buildLogger()`.
 *
 *   refusalBeforeRoute
 *     The app's own answer to a request that the HTTP layer refuses before a
 *     route runs (no such route, an unreadable or too long address), or null
 *     to keep the framework's.
 *
 *   __requestValidationAllowlistForTest
 *     Test-only injection. When present (must be a Set or array of
 *     operation ids), this app instance treats those op ids as
 *     request-validation-enforced INSTEAD OF reading the shared
 *     `REQUEST_VALIDATION_ALLOWLIST` from `contract-validation.ts`.
 *     Production callers MUST NOT pass this; the live reference server
 *     constructs createApp() without it, so the shared (currently
 *     empty) allowlist remains the single production source of truth.
 *     The leading double-underscore + `ForTest` suffix is the explicit
 *     opt-in signal so a reviewer can grep for production misuse. See
 *     `reference-implementation/test/route-contract-validation.test.js`
 *     for the only intended caller.
 */
export function createApp({
  logger,
  refusalBeforeRoute,
  withRequestScope,
  __requestValidationAllowlistForTest,
  __startupProfileNameForTest,
}: CreateAppOptions = {}) {
  const loggerInstance = logger ?? buildLogger();
  const fastify = buildFastify({ loggerInstance, refusalBeforeRoute });
  if (logger === undefined) {
    // This app built its own logger, so closing the app releases the logger's
    // worker thread. A caller that passes a logger keeps ownership of it.
    fastify.addHook("onClose", () => endLoggerTransport(loggerInstance));
  }
  const settings = new Map<string, unknown>();
  const globalMiddleware: ExpressHandler[] = [];
  const routeProfile =
    process.env.NODE_TEST_CONTEXT !== undefined &&
    process.env.PDPP_TEST_TIMING === "1" &&
    process.env.PDPP_TEST_STARTUP_PHASES === "1" &&
    __startupProfileNameForTest !== undefined
      ? {
          app: __startupProfileNameForTest,
          createdAt: performance.now(),
          fastifyRouteMs: 0,
          routeCount: 0,
          setupMs: 0,
        }
      : undefined;

  // Resolve the per-app request-validation enforcement predicate. In
  // production this is the module-level set from contract-validation.ts
  // (`isRequestValidationEnforced`). In tests, callers may inject an
  // override that turns enforcement on for a synthetic route bound to a
  // real manifest, so the transport's "request rejected before handler"
  // path is exercised without ever shipping that enforcement live.
  let enforceRequestValidation: (operationId: string) => boolean;
  if (__requestValidationAllowlistForTest) {
    const overrideSet = new Set(__requestValidationAllowlistForTest);
    enforceRequestValidation = (operationId) => overrideSet.has(operationId);
  } else {
    enforceRequestValidation = isRequestValidationEnforced;
  }

  // Track every registered route so tests and introspection tools can query
  // which routes came with a contract-package binding. Fastify's
  // `findRoute()` doesn't expose `config`, so we maintain this list at
  // registration time.
  const registeredRoutes: RegisteredRoute[] = [];

  // ─── method helpers ──────────────────────────────────────────────────────

  function registerRoute(method: HttpMethod, path: string, args: RouteArgument[]): void {
    const setupStartedAt = routeProfile ? performance.now() : 0;
    const { fns, bodyLimit, contractOpId, rawForm } = parseRouteArgs(args);
    if (rawForm && bodyLimit === null) {
      throw new Error(`Raw form route ${method} ${path} must declare a bodyLimit`);
    }
    if (!fns.length) {
      throw new Error(`No handler for ${method} ${path}`);
    }
    const handler = fns.at(-1);
    if (!handler) {
      throw new Error(`No handler for ${method} ${path}`);
    }
    const middleware = fns.slice(0, -1);
    const streamsBlob = contractOpId === "uploadBlob";
    const acceptsLargeBody = streamsBlob || (bodyLimit !== null && bodyLimit > ORDINARY_REQUEST_MAX_BYTES);
    if (acceptsLargeBody && middleware.length === 0) {
      throw new Error(`${method} ${path} accepts a large body, so it must check who is asking`);
    }

    const manifest = resolveManifest(method, path, contractOpId);
    const combinedMiddleware = buildRouteMiddleware({
      enforceRequestValidation,
      globalMiddleware,
      manifest,
      // The file handler repeats its sender check after consuming the stream.
      middleware: streamsBlob ? [] : middleware,
    });
    const routeOptions = buildRouteOptions({
      bodyLimit,
      checksBeforeBody: acceptsLargeBody ? [...globalMiddleware, ...middleware] : null,
      combinedMiddleware,
      contractOpId,
      handler,
      manifest,
      method,
      path,
      rawForm,
      withRequestScope,
    });

    if (routeProfile) routeProfile.setupMs += performance.now() - setupStartedAt;
    const fastifyRouteStartedAt = routeProfile ? performance.now() : 0;
    if (streamsBlob) {
      // Node normally sends 100 immediately. Let the upload route ask for bytes only
      // after admission, so a sender can retry a busy queue with its source untouched.
      fastify.server.on("checkContinue", (request, reply) => {
        if (request.method !== "POST" || request.url?.split("?", 1)[0] !== path) reply.writeContinue();
        fastify.server.emit("request", request, reply);
      });
      // This route accepts any media type as bytes. Leave the other routes' parsers in place.
      fastify.register(async (uploads) => {
        uploads.removeAllContentTypeParsers();
        uploads.addContentTypeParser("*", (request, payload, done) => {
          // No total duration limit, but a stalled sender cannot keep a writer indefinitely.
          request.raw.setTimeout(5 * 60_000, () => request.raw.destroy());
          done(null, payload);
        });
        uploads.route(routeOptions);
      });
    } else {
      fastify.route(routeOptions);
    }
    if (routeProfile) {
      routeProfile.fastifyRouteMs += performance.now() - fastifyRouteStartedAt;
      routeProfile.routeCount += 1;
    }
    registeredRoutes.push({
      contractOp: contractOpId,
      method,
      readsThroughReadAuthority: middleware.some(
        (fn) => (fn as { [READS_THROUGH_READ_AUTHORITY]?: true })[READS_THROUGH_READ_AUTHORITY] === true
      ),
      url: normalizePath(path),
    });
  }

  function get(path: string, ...args: RouteArgument[]) {
    registerRoute("GET", path, args);
    return app;
  }
  function post(path: string, ...args: RouteArgument[]) {
    registerRoute("POST", path, args);
    return app;
  }
  function put(path: string, ...args: RouteArgument[]) {
    registerRoute("PUT", path, args);
    return app;
  }
  function patch(path: string, ...args: RouteArgument[]) {
    registerRoute("PATCH", path, args);
    return app;
  }
  function del(path: string, ...args: RouteArgument[]) {
    registerRoute("DELETE", path, args);
    return app;
  }
  function head(path: string, ...args: RouteArgument[]) {
    registerRoute("HEAD", path, args);
    return app;
  }
  function options(path: string, ...args: RouteArgument[]) {
    registerRoute("OPTIONS", path, args);
    return app;
  }

  // ─── app.use(middleware) ────────────────────────────────────────────────

  function use(fnOrPath: ExpressHandler | string) {
    // Express supports app.use(path, fn) too, but PDPP only uses the bare
    // app.use(fn) form. Throw if that changes so we notice.
    if (typeof fnOrPath === "string") {
      throw new Error("createApp().use(path, fn) is not supported — use route-level middleware");
    }
    if (typeof fnOrPath !== "function") {
      throw new Error("createApp().use expects a function");
    }
    globalMiddleware.push(fnOrPath);
    return app;
  }

  // ─── app.set / app.get (settings) ────────────────────────────────────────

  function set(name: string, value: unknown) {
    settings.set(name, value);
    // `app.set('query parser', ...)` — Fastify's parser is baked into the
    // instance above. We only accept the 'extended' preset to document that
    // the native nested parsing is on; any other value would be silently
    // ignored in Express too, so we accept-and-ignore here.
    return app;
  }

  function getSetting(name: string): unknown {
    return settings.get(name);
  }

  function appGet(path: string, ...args: RouteArgument[]): RouteMethods;
  function appGet(name: string): unknown;
  function appGet(pathOrName: string, ...rest: RouteArgument[]): RouteMethods | unknown {
    if (rest.length === 0 && !pathOrName.startsWith("/")) {
      return getSetting(pathOrName);
    }
    return get(pathOrName, ...rest);
  }

  // ─── listen helper ───────────────────────────────────────────────────────

  async function listen(
    port: number,
    hostOrCb?: string | ((error?: Error) => void),
    maybeCb?: (error?: Error) => void
  ) {
    const host = typeof hostOrCb === "string" ? hostOrCb : "0.0.0.0";
    if (routeProfile) {
      try {
        process.stdout.write(
          `PDPP_TEST_ROUTE_REGISTRATION ${JSON.stringify({
            app: routeProfile.app,
            fastifyRouteMs: Number(routeProfile.fastifyRouteMs.toFixed(3)),
            registrationMs: Number((performance.now() - routeProfile.createdAt).toFixed(3)),
            routeCount: routeProfile.routeCount,
            setupMs: Number(routeProfile.setupMs.toFixed(3)),
          })}\n`
        );
      } catch {
        // Diagnostic output must not change app startup behavior.
      }
    }
    // biome-ignore lint/style/noNestedTernary: The existing expression mirrors the protocol’s compact value selection contract.
    const cb = typeof maybeCb === "function" ? maybeCb : typeof hostOrCb === "function" ? hostOrCb : null;
    await fastify.ready();
    try {
      await fastify.listen({ host, port });
      if (cb) {
        cb();
      }
    } catch (err) {
      const callbackError = err instanceof Error ? err : new Error(String(err));
      if (cb) {
        cb(callbackError);
      } else {
        throw callbackError;
      }
    }
    // Attach the Fastify instance to the raw http.Server so tests that want
    // to introspect routes (e.g. via `fastify.printRoutes()`) can reach it
    // through the returned server object without going through the app
    // closure. Also expose the transport-level route registry so the W6
    // transport-coverage test can assert every contract manifest has its
    // binding declared at registration time.
    Object.assign(fastify.server, {
      __pdppFastify: fastify,
      __pdppRegisteredRoutes: [...registeredRoutes],
    });
    // Return the underlying Node http.Server so tests that call
    // `.closeAllConnections()` / `.close(cb)` keep working.
    return fastify.server;
  }

  const app = {
    delete: del,

    // Escape hatch — tests and runtime adapters may need the raw Fastify
    // instance or its underlying http.Server.
    fastify,
    // Route methods
    get: appGet,

    // Introspection: returns the list of `{method, url, contractOp}`
    // registrations. Used by the W6 transport-coverage test to assert that
    // every @pdpp/reference-contract manifest is attached to a real route.
    getRegisteredRoutes() {
      return [...registeredRoutes];
    },
    head,
    // Dispatch a request through this app's own routes and hooks without a socket.
    inject: ((...args: Parameters<FastifyInstance["inject"]>) => fastify.inject(...args)) as FastifyInstance["inject"],
    listen,
    options,
    patch,
    post,
    put,
    set,
    use,
  };

  return app;
}
