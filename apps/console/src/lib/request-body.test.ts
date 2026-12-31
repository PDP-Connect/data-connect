// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The console takes a small body into memory, passes a large one on, and refuses more than an address accepts. */

import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import test, { mock, type TestContext } from "node:test";
import { NextRequest } from "next/server";
import { DROPPED_BODY_MAX_BYTES, DROPPED_BODY_MAX_MS } from "pdpp-reference-implementation/unread-request-body";
import { POST as postReference } from "../app/%5Fref/[...path]/route.ts";
import { POST as postMcp } from "../app/mcp/route.ts";
import { POST as postOwner } from "../app/owner/[...path]/route.ts";
import { POST as postV1 } from "../app/v1/[...path]/route.ts";
import proxy, { config } from "../proxy.ts";
import { handleConsoleMcp } from "./ask/mcp/console-mcp-handler.ts";
import { maxBodyBytes, ORDINARY_BODY_MAX_BYTES } from "./request-body.ts";

mock.module(new URL("../app/(console)/lib/owner-token.ts", import.meta.url).href, {
  namedExports: { readDashboardOwnerSession: async () => true },
});

const ORIGIN = "http://127.0.0.1:3000";
const OVER = ORDINARY_BODY_MAX_BYTES + 1;
const CHUNK = 64 * 1024;
const UPLOAD = "/_ref/connectors/files/manual-upload-staged-artifact";
const UPLOAD_TYPE = { "content-type": "application/vnd.pdpp.manual-upload" };
const LARGE = 50 * ORDINARY_BODY_MAX_BYTES;

const catchAll = (path: string, prefix: string) => ({
  params: Promise.resolve({ path: path.slice(prefix.length + 2).split("/") }),
});

/** A body that arrives in pieces, and how much of it was taken. */
function pieces(total: number, beforeEach?: (sent: number) => Promise<void> | undefined) {
  const taken = { bytes: 0 };
  const stream = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        await beforeEach?.(taken.bytes);
        const size = Math.min(CHUNK, total - taken.bytes);
        if (size === 0) {
          controller.close();
          return;
        }
        taken.bytes += size;
        controller.enqueue(new Uint8Array(size));
      },
    },
    { highWaterMark: 0 }
  );
  return { stream, taken };
}

function post(path: string, body: ReadableStream<Uint8Array>, headers: Record<string, string> = {}): Request {
  return new Request(`${ORIGIN}${path}`, { body, duplex: "half", headers, method: "POST" } as RequestInit);
}

/** A stand-in for the server behind the console. */
async function reference(t: TestContext, listener: RequestListener): Promise<void> {
  const server = createServer(listener);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const previous = { PDPP_AS_URL: process.env.PDPP_AS_URL, PDPP_RS_URL: process.env.PDPP_RS_URL };
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  Object.assign(process.env, { PDPP_AS_URL: url, PDPP_RS_URL: url });
  t.after(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    server.closeAllConnections();
    server.close();
  });
}

async function received(request: IncomingMessage): Promise<number> {
  let size = 0;
  for await (const chunk of request) size += (chunk as Buffer).length;
  return size;
}

const routes: Record<string, (request: Request) => Response | Promise<Response>> = {
  "/api/chat/mcp": (request) =>
    handleConsoleMcp(request, {
      getOwnerToken: async () => assert.fail("a large request gets no token"),
      hasOwnerSession: async () => true,
      isAllowedHost: () => true,
      rsUrl: ORIGIN,
    }),
  "/api/stream-debug": async (request) => (await import("../app/api/stream-debug/route.ts")).POST(request),
  "/mcp": postMcp,
  "/owner/login": (request) => postOwner(request, catchAll("/owner/login", "owner")),
  "/v1/ingest/notes": (request) => postV1(request, catchAll("/v1/ingest/notes", "v1")),
};

for (const [path, handler] of Object.entries(routes)) {
  test(`${path} refuses a body over the ordinary limit, with a stated size and without one`, async (t) => {
    let asked = 0;
    await reference(t, (_request, response) => {
      asked += 1;
      response.end();
    });
    const sameOrigin = { "content-type": "application/json", host: "127.0.0.1:3000", origin: ORIGIN };
    const stated = await handler(
      post(path, pieces(OVER).stream, { ...sameOrigin, "content-length": String(OVER) })
    );
    assert.equal(stated.status, 413);
    const { stream, taken } = pieces(OVER * 3);
    const unstated = await handler(post(path, stream, sameOrigin));
    assert.ok(taken.bytes < OVER + 4 * CHUNK, `answered after ${taken.bytes} bytes`);
    assert.equal(unstated.status, 413);
    assert.equal(((await unstated.json()) as { error: { code: string } }).error.code, "request_too_large");
    assert.equal(asked, 0, "the server behind the console is not asked");
  });
}

test("addresses the proxy rewrites have the ordinary limit, and a body within it stays usable", async () => {
  for (const path of ["/_ref/runs/run_1/interaction", "/connectors", "/owner/login"]) {
    const over = await proxy(
      new NextRequest(`${ORIGIN}${path}`, { body: "x", headers: { "content-length": String(OVER) }, method: "POST" })
    );
    assert.equal(over.status, 413, path);
    const unstated = await proxy(new NextRequest(post(path, pieces(OVER).stream)));
    assert.equal(unstated.status, 413, path);
    const request = new NextRequest(post(path, pieces(CHUNK).stream));
    assert.notEqual((await proxy(request)).status, 413, path);
    assert.equal((await request.arrayBuffer()).byteLength, CHUNK, path);
  }
});

test("Next keeps no copy of an upload or a record batch", () => {
  const sources = config.matcher.filter((source) => source.startsWith("/_ref/") || source.startsWith("/v1"));
  const [pattern, ...others] = sources;
  assert.ok(pattern);
  assert.deepEqual(others, []);
  const matches = (path: string) => new RegExp(`^${pattern}$`).test(path);
  for (const path of [
    UPLOAD,
    "/_ref/connectors/files/manual-upload-validation-preview",
    "/_ref/connectors/files/manual-upload-draft-connection",
    "/_ref/device-exporters/dev_1/ingest-batches",
  ]) {
    assert.ok(!matches(path), path);
  }
  for (const path of [
    "/_ref/runs/run_1/interaction",
    "/_ref/connectors/files/manual-upload-set",
    `${UPLOAD}/more`,
    "/_ref/connectors/a/b/manual-upload-staged-artifact",
  ]) {
    assert.ok(matches(path), path);
  }
});

test("an upload reaches the server while it is still being sent, whole", async (t) => {
  const total = 40 * CHUNK;
  let first = () => {};
  const started = new Promise<void>((resolve) => {
    first = resolve;
  });
  await reference(t, async (request, response) => {
    request.once("readable", () => first());
    const size = await received(request);
    response.setHeader("set-cookie", ["a=1", "b=2"]);
    response.writeHead(201, { "content-type": "application/json" });
    response.end(JSON.stringify({ size, type: request.headers["content-type"], stated: request.headers["content-length"] }));
  });
  // The second half is held back until the first has arrived behind the console.
  const { stream } = pieces(total, (sent) => (sent === total / 2 ? started : undefined));
  const answer = await postReference(
    post(UPLOAD, stream, { "content-length": String(total), "content-type": "application/vnd.pdpp.manual-upload" }),
    catchAll(UPLOAD, "_ref")
  );
  assert.equal(answer.status, 201);
  assert.deepEqual(answer.headers.getSetCookie(), ["a=1", "b=2"]);
  assert.deepEqual(await answer.json(), {
    size: total,
    stated: String(total),
    type: "application/vnd.pdpp.manual-upload",
  });
});

test("an upload is not taken faster than the server reads it", async (t) => {
  let release = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  await reference(t, async (request, response) => {
    await released;
    response.end(String(await received(request)));
  });
  const total = 512 * CHUNK;
  const { stream, taken } = pieces(total);
  const answer = postReference(post(UPLOAD, stream, UPLOAD_TYPE), catchAll(UPLOAD, "_ref"));
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.ok(taken.bytes < total / 2, `${taken.bytes} of ${total} taken while the server read nothing`);
  release();
  assert.equal(await (await answer).text(), String(total));
});

test("the server's refusal of an upload arrives before the upload is over", async (t) => {
  await reference(t, (_request, response) => {
    response.writeHead(401).end();
  });
  let answered = () => {};
  const afterAnswer = new Promise<void>((resolve) => {
    answered = resolve;
  });
  const { stream } = pieces(40 * CHUNK, (sent) => (sent === 20 * CHUNK ? afterAnswer : undefined));
  const answer = await postReference(post(UPLOAD, stream, UPLOAD_TYPE), catchAll(UPLOAD, "_ref"));
  answered();
  assert.equal(answer.status, 401);
});

test("after an early answer little more of the body is taken, and the connection ends", async (t) => {
  await reference(t, (_request, response) => {
    response.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: { code: "signed_out" } }));
  });
  const early: Record<string, { most: number; path: string; status: number; type: string }> = {
    "refused by the console": { most: 0, path: UPLOAD, status: 415, type: "application/octet-stream" },
    "refused by the server": { most: 16 * ORDINARY_BODY_MAX_BYTES, path: UPLOAD, status: 401, type: UPLOAD_TYPE["content-type"] },
    "too large": { most: OVER, path: "/_ref/other", status: 413, type: "application/json" },
  };
  for (const [name, { most, path, status, type }] of Object.entries(early)) {
    const { stream, taken } = pieces(LARGE);
    const answer = await postReference(post(path, stream, { "content-type": type }), catchAll(path, "_ref"));
    assert.equal(answer.status, status, name);
    assert.equal(answer.headers.get("connection"), "close", name);
    const answeredAt = performance.now();
    assert.ok(((await answer.json()) as { error: { code: string } }).error.code, name);
    assert.ok(performance.now() - answeredAt > DROPPED_BODY_MAX_MS / 2, `${name}: the connection stays open for a moment`);
    assert.ok(taken.bytes <= most + DROPPED_BODY_MAX_BYTES + 2 * CHUNK, `${name}: ${taken.bytes} bytes taken`);
  }
});

test("an upload over the configured size is refused, with a stated size and without one", async (t) => {
  const previous = process.env.PDPP_MANUAL_UPLOAD_MAX_BYTES;
  process.env.PDPP_MANUAL_UPLOAD_MAX_BYTES = String(20 * CHUNK);
  t.after(() => {
    if (previous === undefined) delete process.env.PDPP_MANUAL_UPLOAD_MAX_BYTES;
    else process.env.PDPP_MANUAL_UPLOAD_MAX_BYTES = previous;
  });
  await reference(t, async (request, response) => {
    await received(request).catch(() => 0);
    response.end();
  });
  const total = 21 * CHUNK;
  for (const headers of [{ ...UPLOAD_TYPE, "content-length": String(total) }, UPLOAD_TYPE] as Record<string, string>[]) {
    const answer = await postReference(post(UPLOAD, pieces(total).stream, headers), catchAll(UPLOAD, "_ref"));
    assert.equal(answer.status, 413);
  }
});

test("a signed-in record batch over the ordinary limit reaches the server", async (t) => {
  await reference(t, async (request, response) => {
    response.end(String(await received(request)));
  });
  const batch = "/_ref/device-exporters/dev_1/ingest-batches";
  const ingest = "/v1/ingest/notes";
  const token = { authorization: "Bearer made-up" };
  assert.equal(await (await postReference(post(batch, pieces(OVER).stream, token), catchAll(batch, "_ref"))).text(), String(OVER));
  assert.equal(await (await postV1(post(ingest, pieces(OVER).stream, token), catchAll(ingest, "v1"))).text(), String(OVER));
});

test("the addresses outside the proxy's matcher check the Host themselves", async (t) => {
  const previous = process.env.HOSTNAME;
  process.env.HOSTNAME = "192.168.1.42";
  t.after(() => {
    if (previous === undefined) delete process.env.HOSTNAME;
    else process.env.HOSTNAME = previous;
  });
  const headers = { host: "elsewhere.example" };
  assert.equal((await postReference(post(UPLOAD, pieces(1).stream, { ...UPLOAD_TYPE, ...headers }), catchAll(UPLOAD, "_ref"))).status, 403);
  assert.equal((await postV1(post("/v1/ingest/x", pieces(1).stream, headers), catchAll("/v1/ingest/x", "v1"))).status, 403);
});

test("a file kept with a record may be larger than a batch of records", () => {
  const signedIn = new Headers({ authorization: "Bearer invented" });
  assert.ok(maxBodyBytes("/v1/blobs", signedIn) > maxBodyBytes("/v1/ingest/files", signedIn));
  assert.equal(maxBodyBytes("/v1/blobs", new Headers()), ORDINARY_BODY_MAX_BYTES);
});

test("the console forwards a file's headers while the sender waits for an answer", { timeout: 5000 }, async (t) => {
  await reference(t, (request, response) => {
    assert.equal(request.headers["content-length"], "16");
    response.writeHead(401);
    response.end("sign in");
  });
  let finish = () => {};
  const pending = new ReadableStream<Uint8Array>({
    start(controller) { finish = () => controller.close(); },
  });
  t.after(() => finish());
  const answer = await postV1(post("/v1/blobs", pending, { "content-length": "16" }), catchAll("/v1/blobs", "v1"));
  assert.equal(answer.status, 401);
  assert.equal(await answer.text(), "sign in");
});
