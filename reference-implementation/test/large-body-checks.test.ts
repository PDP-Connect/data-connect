// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The server knows who is asking before it takes a large body, and takes only a
 * small one from anybody else. Every case asks the real server and counts the
 * bytes that it read from the connection.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { request as httpRequest, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { after, before, test } from "node:test";
import { registerConnector } from "../server/auth.ts";
import { COLLECTOR_PROTOCOL_VERSION } from "../server/collector-protocol.ts";
import { OWNER_SESSION_COOKIE_NAME } from "../server/owner-session.ts";
import { createApp } from "../server/transport.ts";
import { DROPPED_BODY_MAX_MS } from "../server/unread-request-body.ts";
import { type PeopleWorld, type Person, startPeopleWorld, uploadManifest } from "./helpers/people/world.ts";

const MB = 1024 * 1024;
const SENT = 40 * MB;
/** The ordinary limit, what the server drops after its answer, and what one read brings along. */
const SMALL_PART = 2.5 * MB;
const CHUNK = Buffer.alloc(64 * 1024, " ");
const UPLOAD_TYPE = "application/vnd.pdpp.manual-upload";
const PROTOCOL = { "x-pdpp-collector-protocol": COLLECTOR_PROTOCOL_VERSION };

let world: PeopleWorld;
let person: Person;
const read = new Map<number, Socket>();

before(async () => {
  world = await startPeopleWorld();
  person = world.people.A;
  for (const server of [world.server.asServer, world.server.rsServer] as unknown as Server[]) {
    server.on("connection", (socket) => read.set(socket.remotePort ?? 0, socket));
  }
});

after(async () => {
  await world.close();
});

interface Route {
  readonly headers?: Record<string, string>;
  readonly method: "POST" | "PUT";
  readonly url: string;
}

function largeRoutes(): Record<string, Route> {
  const { collector } = person;
  const device = `${world.asUrl}/_ref/device-exporters/${encodeURIComponent(collector.deviceId)}`;
  const source = `${device}/source-instances/${encodeURIComponent(collector.sourceInstanceId)}`;
  const upload = `${world.asUrl}/_ref/connectors/${encodeURIComponent(person.upload.connectorId)}/manual-upload-`;
  const file = "?file_name=WhatsApp%20Chat.txt";
  const json = { "content-type": "application/json" };
  return {
    "a collector's batch": { headers: { ...json, ...PROTOCOL }, method: "POST", url: `${device}/ingest-batches` },
    "a collector's state": { headers: { ...json, ...PROTOCOL }, method: "PUT", url: `${source}/state` },
    "a collector's run commit": { headers: { ...json, ...PROTOCOL }, method: "POST", url: `${source}/terminal-run-commits` },
    "a file with a record": {
      headers: { "content-type": "application/octet-stream" },
      method: "POST",
      url: `${world.rsUrl}/v1/blobs?connector_id=${encodeURIComponent(person.connectorId)}`,
    },
    "records of a sync": {
      headers: { "content-type": "application/x-ndjson" },
      method: "POST",
      url: `${world.rsUrl}/v1/ingest/messages?connector_id=${encodeURIComponent(person.connectorId)}`,
    },
    "the state of a sync": { headers: json, method: "PUT", url: `${world.rsUrl}/v1/state/${encodeURIComponent(person.connectorId)}` },
    "an upload to preview": { headers: { "content-type": UPLOAD_TYPE }, method: "POST", url: `${upload}validation-preview${file}` },
    "an upload to import": { headers: { "content-type": UPLOAD_TYPE }, method: "POST", url: `${upload}staged-artifact${file}` },
    "an upload for a new source": { headers: { "content-type": UPLOAD_TYPE }, method: "POST", url: `${upload}draft-connection${file}` },
  };
}

interface Answer {
  readonly body: string;
  /** What the server had read from the connection when the exchange was over. */
  readonly bytesRead: number;
  /** How long the connection stayed open after the answer began. */
  readonly heldMs: number;
  readonly status: number;
}

/** Sends as fast as the server takes it, also after the answer, until the server ends the connection. */
function send(route: Route, headers: Record<string, string>, stated: boolean): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(route.url, {
      agent: false,
      headers: { accept: "application/json", ...route.headers, ...headers, ...(stated ? { "content-length": String(SENT) } : {}) },
      method: route.method,
    });
    let port = 0;
    let answered = false;
    request.on("socket", (socket) => socket.once("connect", () => { port = socket.localPort ?? 0; }));
    request.on("error", (error) => { if (!answered) reject(error); });
    request.on("response", (response) => {
      answered = true;
      const answeredAt = performance.now();
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (text: string) => { body += text; });
      const socket = read.get(port);
      const over = () => {
        request.destroy();
        resolve({ body, bytesRead: socket?.bytesRead ?? Number.POSITIVE_INFINITY, heldMs: performance.now() - answeredAt, status: response.statusCode ?? 0 });
      };
      response.on("end", () => (socket && !socket.destroyed ? socket.once("close", over) : over()));
      response.on("error", reject);
    });
    let left = SENT;
    const push = () => {
      while (!request.destroyed && left > 0) {
        const piece = CHUNK.subarray(0, Math.min(CHUNK.length, left));
        left -= piece.length;
        if (!request.write(piece)) {
          request.once("drain", push);
          return;
        }
      }
      if (left === 0) request.end();
    };
    push();
  });
}

/** All at once: each connection that is refused stays open for a moment. */
async function forEach<A, B>(routes: Record<string, A>, cases: Record<string, B>, check: (name: string, route: A, label: string, each: B) => Promise<void>): Promise<void> {
  await Promise.all(
    Object.entries(routes).flatMap(([name, route]) => Object.entries(cases).map(([label, each]) => check(name, route, label, each)))
  );
}

const STRANGERS: Record<string, Record<string, string>> = {
  "nobody signed in": {},
  "a made-up token": { authorization: "Bearer made-up" },
  "a made-up cookie": { cookie: `${OWNER_SESSION_COOKIE_NAME}=made-up` },
};

for (const stated of [true, false]) {
  const how = stated ? "with a stated size" : "without a stated size";

  test(`a large body from a stranger is refused before it is read, ${how}`, async () => {
    await forEach(largeRoutes(), STRANGERS, async (name, route, who, headers) => {
        const { body, bytesRead, status } = await send(route, headers, stated);
        assert.equal(status, 401, `${name}, ${who}: ${body}`);
        assert.ok(bytesRead < SMALL_PART, `${name}, ${who}: the server read ${bytesRead} bytes`);
    });
  });

  test(`an address that needs no large body refuses one, ${how}`, async () => {
    const form = { "content-type": "application/x-www-form-urlencoded" };
    const json = { "content-type": "application/json" };
    const routes: Record<string, Route> = {
      "a form to sign in": { headers: form, method: "POST", url: `${world.asUrl}/owner/login` },
      "a form for a token": { headers: form, method: "POST", url: `${world.asUrl}/oauth/token` },
      "a token check": { headers: form, method: "POST", url: `${world.asUrl}/introspect` },
      "a connector's description": { headers: json, method: "POST", url: `${world.asUrl}/connectors` },
      "a collector's heartbeat": { headers: { ...json, ...PROTOCOL }, method: "POST", url: `${world.asUrl}/_ref/device-exporters/${encodeURIComponent(person.collector.deviceId)}/heartbeat` },
      "an assistant's request": { headers: json, method: "POST", url: `${world.rsUrl}/mcp` },
      "an unknown address": { headers: json, method: "POST", url: `${world.rsUrl}/v1/no-such-address` },
    };
    await forEach(routes, STRANGERS, async (name, route, who, headers) => {
        const { body, bytesRead, status } = await send(route, headers, stated);
        assert.equal(status, 413, `${name}, ${who}: ${body}`);
        assert.ok(bytesRead < SMALL_PART, `${name}, ${who}: the server read ${bytesRead} bytes`);
    });
  });

  test(`a signed-in upload of another content type is refused before it is read, ${how}`, async () => {
    const uploads = Object.fromEntries(Object.entries(largeRoutes()).filter(([key]) => key.startsWith("an upload")));
    const types = { bytes: "application/octet-stream", form: "application/x-www-form-urlencoded", json: "application/json", none: "", text: "text/plain" };
    await forEach(uploads, types, async (name, route, _type, type) => {
        const { body, bytesRead, status } = await send(
          { ...route, headers: type ? { "content-type": type } : {} },
          { cookie: person.sessionCookie },
          stated
        );
        assert.equal(status, 415, `${name}, ${type || "no type"}: ${body}`);
        assert.equal(JSON.parse(body).error.code, "manual_upload_stream_required");
        assert.ok(bytesRead < SMALL_PART, `${name}, ${type || "no type"}: the server read ${bytesRead} bytes`);
    });
  });
}

async function call(route: Route, headers: Record<string, string>, body: string): Promise<{ body: Record<string, unknown>; status: number }> {
  const response = await fetch(route.url, { body, headers: { accept: "application/json", ...route.headers, ...headers }, method: route.method });
  return { body: (await response.json()) as Record<string, unknown>, status: response.status };
}

test("a collector sends a batch near the largest size and several megabytes of state", async () => {
  const routes = largeRoutes();
  const { collector } = person;
  const token = { authorization: `Bearer ${collector.deviceToken}` };
  const at = "2026-07-16T12:00:00.000Z";
  const records = Array.from({ length: 8 }, (_unused, index) => ({
    data: { content: `${index}`.padEnd(6 * MB, "word "), id: `large-${index}`, role: "user", session_id: "large", timestamp: at, type: "text" },
    emitted_at: at,
    op: "upsert",
    record_key: `large-${index}`,
    stream: "messages",
  }));
  // The names in each record are in alphabetical order, so this is the canonical form.
  const canonical = JSON.stringify(records);
  const batch = JSON.stringify({
    batch_id: "large-batch",
    batch_seq: 1,
    body_hash: createHash("sha256").update(canonical).digest("hex"),
    connector_id: "codex",
    device_id: collector.deviceId,
    records,
    source_instance_id: collector.sourceInstanceId,
  });
  assert.ok(batch.length > 48 * MB && batch.length < 50 * MB, String(batch.length));
  const sent = await call(routes["a collector's batch"] as Route, token, batch);
  assert.equal(sent.status, 201, JSON.stringify(sent.body));
  assert.equal(sent.body.accepted_record_count, records.length);

  const cursor = "c".repeat(6 * MB);
  const state = JSON.stringify({ state: { messages: { cursor } } });
  const kept = await call(routes["a collector's state"] as Route, token, state);
  assert.equal(kept.status, 200, JSON.stringify(kept.body).slice(0, 300));
  assert.deepEqual((kept.body.state as { messages: unknown }).messages, { cursor });
});

test("a sync saves several megabytes of records and of state", async () => {
  const routes = largeRoutes();
  const token = { authorization: `Bearer ${person.ownerToken}` };
  const at = (route: Route): Route => ({
    ...route,
    url: `${route.url}${route.url.includes("?") ? "&" : "?"}connector_instance_id=${encodeURIComponent(person.connectionId)}`,
  });
  const record = JSON.stringify({ data: { id: "large", subject: "s".repeat(6 * MB) }, emitted_at: "2026-07-16T12:00:00.000Z", key: "large" });
  const ingest = await call(at(routes["records of a sync"] as Route), token, `${record}\n`);
  assert.equal(ingest.status, 200, JSON.stringify(ingest.body).slice(0, 300));
  const state = await call(at(routes["the state of a sync"] as Route), token, JSON.stringify({ state: { messages: { cursor: "c".repeat(6 * MB) } } }));
  assert.equal(state.status, 200, JSON.stringify(state.body).slice(0, 300));
});

test("a signed-in upload over the ordinary limit is taken, and an assistant's request is answered", async () => {
  const upload = await call(
    largeRoutes()["an upload to import"] as Route,
    { cookie: person.sessionCookie },
    "1/1/26, 10:00 - Ada: hello\n".repeat((3 * MB) / 27)
  );
  assert.equal(upload.status, 202, JSON.stringify(upload.body));
  const answer = await fetch(`${world.rsUrl}/mcp`, {
    body: JSON.stringify({ id: 1, jsonrpc: "2.0", method: "tools/list" }),
    headers: { accept: "application/json, text/event-stream", authorization: `Bearer ${person.app.accessToken}`, "content-type": "application/json" },
    method: "POST",
  });
  assert.equal(answer.status, 200, await answer.text());
});

test("a file over the connector's own limit is refused with that reason while it is still being sent", async () => {
  const manifest = structuredClone(uploadManifest()) as ReturnType<typeof uploadManifest> & {
    setup: { manual_or_upload: { validation: { max_file_bytes: number } } };
  };
  manifest.setup.manual_or_upload.validation.max_file_bytes = MB;
  await registerConnector(manifest);
  const upload = largeRoutes()["an upload to import"] as Route;
  for (const stated of [true, false]) {
    const { body, bytesRead, heldMs, status } = await send(upload, { cookie: person.sessionCookie }, stated);
    assert.equal(status, 413, body);
    assert.equal(JSON.parse(body).error.code, "import_file_too_large");
    assert.ok(bytesRead < SMALL_PART + MB, `the server read ${bytesRead} bytes`);
    assert.ok(heldMs > DROPPED_BODY_MAX_MS / 2, `the connection ended ${heldMs} ms after the answer`);
  }
});

test("a route cannot accept a large body without a check of who is asking", () => {
  assert.throws(() => createApp().post("/open", { bodyLimit: 2 * MB }, () => undefined), /must check who is asking/u);
});

test("a refused request goes no further, also when the sender leaves early", async () => {
  const app = createApp();
  const seen = { answers: 0, checks: 0, handled: 0 };
  app.post(
    "/large",
    { bodyLimit: 2 * MB },
    async (_req: unknown, res: { status: (code: number) => { json: (body: unknown) => unknown } }) => {
      seen.checks += 1;
      res.status(401).json({});
    },
    () => { seen.handled += 1; }
  );
  app.fastify.addHook("onSend", async () => { seen.answers += 1; });
  const server = await app.listen(0, "127.0.0.1");
  try {
    const { port } = server.address() as AddressInfo;
    const closed = new Promise((resolve) => server.once("connection", (socket) => socket.once("close", resolve)));
    const request = httpRequest({ agent: false, headers: { "content-length": String(MB), "content-type": UPLOAD_TYPE }, host: "127.0.0.1", method: "POST", path: "/large", port });
    request.on("error", () => undefined);
    request.write(CHUNK);
    await new Promise((resolve) => request.once("response", resolve));
    request.destroy();
    await closed;
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(seen, { answers: 1, checks: 1, handled: 0 });
  } finally {
    await app.fastify.close();
  }
});
