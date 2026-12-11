// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// The introspection recorder and the facet built on it, against a fake AS and a fake resource server
// that resolves each bearer the way Data Connect's does: one authenticated RFC 7662 form POST to the
// endpoint it was configured with. Real loopback HTTP and the real recorder process; no product.

import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { closeLoopback, listenLoopback, MissingFamilyInput } from "@pdpp/conformance-suite";
import { dataConnectIntrospection } from "../src/data-connect-introspection.ts";
import type { AliasRelay } from "../src/data-connect-relay.ts";
import { startAliasRelay } from "../src/data-connect-relay.ts";

const RECORDER = join(dirname(fileURLToPath(import.meta.url)), "..", "scripts", "introspection-recorder.mjs");
const BASIC = `Basic ${Buffer.from("conformance-rs:conformance-rs-secret").toString("base64")}`;
const TOKEN = "client-token-for-the-recorder-test";
const SECRET = randomBytes(32).toString("hex");

function body(request: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

function json(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(value));
}

/** Data Connect's answer shape: one granted detail with its streams, and the PDPP context beside it. */
const ANSWER = {
  active: true,
  pdpp_token_kind: "client",
  client_id: "client-1",
  subject_id: "owner-1",
  grant_id: "grant-1",
  exp: Math.floor(Date.now() / 1000) + 600,
  authorization_details: [
    {
      type: "https://pdpp.dev/data-access",
      source: { kind: "connector", id: "https://registry.pdpp.dev/connectors/fixture" },
      streams: [{ name: "items", fields: ["id", "title"], required_fields: ["id"] }],
    },
  ],
  pdpp: { context_kind: "oauth_rar_0_1", client_id: "client-1", subject_id: "owner-1", grant_id: "grant-1" },
};

let as: Server;
let rs: Server;
let recorder: ChildProcess;
let recorderUrl = "";
let relay: AliasRelay | null = null;
/** What the fake resource server last received from the recorder. */
let lastAnswer: Record<string, unknown> = {};

before(async () => {
  as = createServer(async (request, response) => {
    const form = new URLSearchParams(await body(request));
    if (request.headers.authorization !== BASIC) {
      json(response, 401, { error: "unauthenticated" });
      return;
    }
    json(response, 200, form.get("token") === TOKEN ? ANSWER : { active: false });
  });
  const { port: asPort } = await listenLoopback(as);
  // A port nothing holds: bind one, then free it for the recorder.
  const probe = createServer();
  const { port: recorderPort } = await listenLoopback(probe);
  await closeLoopback(probe);
  recorderUrl = `http://127.0.0.1:${recorderPort}`;
  recorder = spawn(process.execPath, [RECORDER], {
    env: {
      RECORDER_PORT: String(recorderPort),
      RECORDER_UPSTREAM: `http://127.0.0.1:${asPort}/introspect`,
      RECORDER_SECRET: SECRET,
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  await new Promise<void>((resolve) => recorder.stdout?.once("data", () => resolve()));
  rs = createServer(async (request, response) => {
    const bearer = /^Bearer (?<token>\S+)$/u.exec(request.headers.authorization ?? "")?.groups?.token ?? "";
    const looked = await fetch(`${recorderUrl}/introspect`, {
      method: "POST",
      headers: {
        Authorization: BASIC,
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: new URLSearchParams({ token: bearer }).toString(),
    });
    lastAnswer = (await looked.json()) as Record<string, unknown>;
    json(response, lastAnswer.active === true ? 200 : 401, { object: "list", data: [] });
  });
  await listenLoopback(rs);
});

after(async () => {
  await relay?.stop();
  recorder.kill("SIGTERM");
  await closeLoopback(rs);
  await closeLoopback(as);
});

async function setUp() {
  const { port } = rs.address() as { port: number };
  let sync: () => Promise<void> = () => Promise.resolve();
  relay = await startAliasRelay(`http://127.0.0.1:${port}`, fetch, undefined, () => sync());
  const introspection = dataConnectIntrospection({ url: recorderUrl, secret: SECRET }, () => relay);
  sync = introspection.sync;
  return { facet: introspection.facet, origin: relay.origin };
}

test("each protected request's lookup is captured shape-only, correlated, authenticated and token-matched", async () => {
  const { facet, origin } = await setUp();
  const before = facet.calls().length;
  const response = await fetch(`${origin}/v1/streams/items/records`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  assert.equal(response.status, 200);
  const [request] = facet.requests().slice(-1);
  assert.ok(request);
  const calls = facet.calls().slice(before);
  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.equal(call?.inbound, request.inbound);
  assert.equal(call?.request.method, "POST");
  assert.equal(call?.requestMedia, "application/x-www-form-urlencoded");
  assert.equal(call?.authenticated, true);
  assert.equal(call?.tokenMatched, true);
  assert.equal(call?.kind, "client");
  assert.equal(call?.active, true);
  assert.deepEqual(call?.context?.streamNames, ["items"]);
  assert.ok(call?.expiresIn !== undefined && call.expiresIn > 500);
  assert.ok(!JSON.stringify(call?.request).includes(TOKEN), "no token in the captured request");
  assert.ok(!call?.body.includes("grant-1"), "the answer is reported by shape only");
  await relay?.stop();
  relay = null;
});

test("an answer change applies to that bearer's later lookups until restored, and refused changes are named", async () => {
  const { facet, origin } = await setUp();
  const read = () => fetch(`${origin}/v1/streams/items/records`, { headers: { Authorization: `Bearer ${TOKEN}` } });

  await facet.answer(TOKEN, "inactive");
  assert.equal((await read()).status, 401);
  assert.equal(facet.calls().at(-1)?.active, false);
  assert.deepEqual(lastAnswer, { active: false });

  await facet.answer(TOKEN, "floor-duplicate", "items");
  assert.equal((await read()).status, 200);
  assert.deepEqual(facet.calls().at(-1)?.floorProblems, [{ stream: "items", kind: "duplicate" }]);

  await facet.answer(TOKEN, "stream-dropped", "items");
  await read();
  assert.deepEqual(facet.calls().at(-1)?.context?.streamNames, []);

  await facet.restore?.(TOKEN);
  await read();
  assert.deepEqual(lastAnswer, ANSWER);

  await assert.rejects(async () => facet.answer(TOKEN, "binding-missing"), MissingFamilyInput);
  await assert.rejects(async () => facet.answer(TOKEN, "owner-subject", "someone"), MissingFamilyInput);
  await relay?.stop();
  relay = null;
});

test("a lookup the AS refuses to authenticate reads as unauthenticated", async () => {
  const { facet } = await setUp();
  const refused = await fetch(`${recorderUrl}/introspect`, {
    method: "POST",
    headers: { Authorization: "Basic d3Jvbmc6d3Jvbmc=", "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ token: TOKEN }).toString(),
  });
  assert.equal(refused.status, 401);
  // A lookup outside any protected request is pulled at the next sync and belongs to no request.
  const { origin } = { origin: relay?.origin ?? "" };
  await fetch(`${origin}/v1/streams/items/records`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  const call = facet.calls().find((entry) => entry.status === 401);
  assert.equal(call?.authenticated, false);
  assert.equal(call?.inbound, 0);
  await relay?.stop();
  relay = null;
});

test("the control API refuses a caller without the run's secret", async () => {
  const response = await fetch(`${recorderUrl}/control/calls`);
  assert.equal(response.status, 401);
});
