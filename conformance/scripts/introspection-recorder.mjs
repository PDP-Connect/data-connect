// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// A recorder between Data Connect's resource server and its authorization server's introspection
// endpoint, for the conformance run only.
//
// The launcher starts it before the server and points the resource server at it through Data
// Connect's own `rsIntrospectionEndpoint` server option. Each lookup is forwarded unchanged to the
// AS's `/introspect`, and the AS's answer goes back to the RS unchanged, unless the target module has
// asked for one answer change for that bearer (the suite's IntrospectionAnswerChange vocabulary).
// The recorder keeps, for each lookup: its times, method, header names, request media type, a
// SHA-256 of the looked-up token, the AS's status, and the answer it delivered. It keeps no header
// value and no token. A control API on the same loopback port, guarded by a per-run secret, hands
// the record to the target module and takes answer changes.
//
// It imports nothing but Node's standard library, so it runs from any checkout.
//
//   RECORDER_PORT      loopback port to listen on
//   RECORDER_UPSTREAM  the AS introspection URL, e.g. http://127.0.0.1:8001/introspect
//   RECORDER_SECRET    the control secret (x-recorder-secret header)

import { createHash, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";

const port = Number(process.env.RECORDER_PORT);
const upstream = process.env.RECORDER_UPSTREAM ?? "";
const secret = process.env.RECORDER_SECRET ?? "";
if (!(Number.isInteger(port) && port > 0 && upstream.startsWith("http://127.0.0.1:") && secret.length >= 32)) {
  process.stderr.write(
    "introspection-recorder: RECORDER_PORT, RECORDER_UPSTREAM (loopback) and RECORDER_SECRET are required\n"
  );
  process.exit(64);
}

/** Headers the recorder does not pass on: hop-by-hop, or recomputed for the forwarded body. */
const DROPPED = new Set(["host", "connection", "content-length", "transfer-encoding", "keep-alive"]);
/** A companion-profile kind no Core profile defines, as the suite's own stand-in uses. */
const COMPANION_KIND = "https://kinds.conformance.invalid/companion";
/** A field no fixture stream grants. */
const UNGRANTED_FIELD = "pdpp_conformance_ungranted";

/** The changes this recorder can make to Data Connect's answer, and why it refuses the others. */
const UNSUPPORTED = {
  "binding-conflict": "binding",
  "binding-cross-source": "binding",
  "binding-missing": "binding",
  "binding-swap": "binding",
  "binding-unstored": "binding",
  "owner-subject": "owner-subject",
  "source-kind": "grant-version",
  "grant-major": "grant-version",
  "declaration-revision": "grant-version",
};
const SUPPORTED = new Set([
  "inactive",
  "kind-unknown",
  "kind-case",
  "kind-absent",
  "kind-client",
  "grant-absent",
  "stream-dropped",
  "floor-not-array",
  "floor-not-granted",
  "floor-absent",
  "floor-non-string",
  "floor-duplicate",
  "exp-absent",
  "exp-soon",
]);

const calls = [];
/** token SHA-256 -> { change, selector } */
const changes = new Map();

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const object = (value) => (value && typeof value === "object" && !Array.isArray(value) ? value : {});
const rows = (value) => (Array.isArray(value) ? value : []);

function sameSecret(presented) {
  const left = createHash("sha256")
    .update(String(presented ?? ""))
    .digest();
  const right = createHash("sha256").update(secret).digest();
  return timingSafeEqual(left, right);
}

/** The answer with its single authorization detail's streams changed. Data Connect puts streams on the detail itself. */
function withStreams(answer, change) {
  const details = rows(answer.authorization_details);
  if (details.length === 0) {
    return answer;
  }
  const [first, ...rest] = details;
  const detail = object(first);
  return {
    ...answer,
    authorization_details: [{ ...detail, streams: change(rows(detail.streams).map(object)) }, ...rest],
  };
}

const without = (value, member) => Object.fromEntries(Object.entries(value).filter(([key]) => key !== member));

function applyChange(answer, { change, selector }, nowSeconds) {
  switch (change) {
    case "inactive":
      return { active: false };
    case "kind-unknown":
      return { ...answer, pdpp_token_kind: COMPANION_KIND };
    case "kind-case":
      return { ...answer, pdpp_token_kind: "Client" };
    case "kind-client":
      return { ...answer, pdpp_token_kind: "client" };
    case "kind-absent":
      return without(answer, "pdpp_token_kind");
    case "grant-absent":
      return without(answer, "authorization_details");
    case "stream-dropped":
      return withStreams(answer, (streams) => streams.filter(({ name }) => name !== selector));
    case "floor-not-array":
      return withStreams(answer, (streams) => streams.map((entry) => ({ ...entry, required_fields: "id" })));
    case "floor-not-granted":
      return withStreams(answer, (streams) =>
        streams.map((entry) => ({ ...entry, required_fields: [...rows(entry.required_fields), UNGRANTED_FIELD] }))
      );
    case "floor-absent":
      return withStreams(answer, (streams) => streams.map((entry) => without(entry, "required_fields")));
    case "floor-non-string":
    case "floor-duplicate":
      return withStreams(answer, (streams) =>
        streams.map((entry) => {
          if (selector !== undefined && selector !== entry.name) {
            return entry;
          }
          const fields = rows(entry.required_fields);
          return { ...entry, required_fields: [...fields, change === "floor-duplicate" ? (fields[0] ?? "id") : 1] };
        })
      );
    case "exp-absent":
      return without(answer, "exp");
    case "exp-soon":
      return { ...answer, exp: Math.floor(nowSeconds) + 5 };
    default:
      return answer;
  }
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks)));
    request.on("error", reject);
  });
}

function send(response, status, body) {
  const text = JSON.stringify(body);
  response.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  response.end(text);
}

async function introspect(request, response) {
  const atMs = Date.now();
  const body = await readBody(request);
  const media = request.headers["content-type"];
  const token = /^application\/x-www-form-urlencoded\b/iu.test(media ?? "")
    ? new URLSearchParams(body.toString("utf8")).get("token")
    : null;
  const tokenSha256 = token ? sha256(token) : null;
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (!DROPPED.has(name) && value !== undefined) {
      headers.set(name, Array.isArray(value) ? value.join(", ") : value);
    }
  }
  const call = {
    seq: calls.length,
    atMs,
    method: request.method ?? "POST",
    headerNames: Object.keys(request.headers).sort(),
    ...(media ? { requestMedia: media } : {}),
    tokenSha256,
  };
  let status = 502;
  let delivered = null;
  let text = "";
  try {
    const answered = await fetch(upstream, { method: call.method, headers, body: body.length > 0 ? body : undefined });
    status = answered.status;
    text = await answered.text();
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    const wanted = tokenSha256 ? changes.get(tokenSha256) : undefined;
    if (wanted && status === 200 && parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      parsed = applyChange(parsed, wanted, atMs / 1000);
      text = JSON.stringify(parsed);
      call.changed = wanted.change;
    }
    delivered = parsed === undefined ? null : parsed;
  } catch (error) {
    text = JSON.stringify({ error: "recorder_upstream_unreachable" });
    call.upstreamError = error instanceof Error ? error.name : "Error";
  }
  call.upstreamStatus = status;
  call.status = status;
  call.answer = delivered;
  call.answerLength = text.length;
  response.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  response.end(text, () => {
    call.receivedAtMs = Date.now();
  });
  calls.push(call);
  // One line per lookup, with no token, header value or answer value.
  const answer = object(delivered);
  process.stdout.write(
    `lookup ${call.seq}: AS ${call.upstreamStatus}${call.upstreamError ? ` (${call.upstreamError})` : ""}, active ${answer.active === true}, kind ${typeof answer.pdpp_token_kind === "string" ? answer.pdpp_token_kind : "(absent)"}${call.changed ? `, changed: ${call.changed}` : ""}${answer.active === false && typeof answer.inactive_reason === "string" ? `, inactive_reason ${answer.inactive_reason}` : ""}\n`
  );
}

async function control(request, response, path) {
  if (!sameSecret(request.headers["x-recorder-secret"])) {
    send(response, 401, { error: "unauthenticated" });
    return;
  }
  if (path === "/control/health") {
    send(response, 200, { ok: true });
    return;
  }
  if (path === "/control/calls" && request.method === "GET") {
    const from = Number(new URL(request.url ?? "/", "http://recorder").searchParams.get("from") ?? 0);
    send(response, 200, { calls: calls.slice(Number.isInteger(from) && from >= 0 ? from : 0) });
    return;
  }
  const input = JSON.parse((await readBody(request)).toString("utf8") || "{}");
  if (path === "/control/answer" && request.method === "POST") {
    if (typeof input.tokenSha256 !== "string" || typeof input.change !== "string") {
      send(response, 400, { error: "tokenSha256 and change are required" });
    } else if (UNSUPPORTED[input.change]) {
      send(response, 422, { error: "unsupported_change", reason: UNSUPPORTED[input.change] });
    } else if (SUPPORTED.has(input.change)) {
      changes.set(input.tokenSha256, {
        change: input.change,
        ...(typeof input.selector === "string" ? { selector: input.selector } : {}),
      });
      send(response, 200, { ok: true });
    } else {
      send(response, 400, { error: "unknown_change" });
    }
    return;
  }
  if (path === "/control/restore" && request.method === "POST") {
    changes.delete(String(input.tokenSha256));
    send(response, 200, { ok: true });
    return;
  }
  send(response, 404, { error: "not_found" });
}

const server = createServer((request, response) => {
  const path = (request.url ?? "/").split("?", 1)[0];
  const handled = path.startsWith("/control/") ? control(request, response, path) : introspect(request, response);
  handled.catch(() => {
    if (!response.headersSent) {
      send(response, 500, { error: "recorder_failed" });
    }
  });
});
server.listen(port, "127.0.0.1", () => {
  process.stdout.write(`introspection-recorder listening on 127.0.0.1:${port}\n`);
});
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
