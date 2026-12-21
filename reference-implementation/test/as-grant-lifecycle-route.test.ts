// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import type { LifecycleCredential } from "../operations/as-grant-lifecycle/index.ts";
import { AS_GRANT_LIFECYCLE_PATH, type MountAsGrantLifecycleContext, mountAsGrantLifecycle } from "../server/routes/as-grant-lifecycle.ts";

const NOW = Date.parse("2026-11-02T08:00:03Z");
const FORM = "application/x-www-form-urlencoded; charset=utf-8";
type Handler = (
  req: { body: unknown; get: (name: string) => string | undefined },
  res: { json: (body: unknown) => void; setHeader: (name: string, value: string) => void; status: (code: number) => unknown },
) => Promise<void>;

function fixture(ctx: MountAsGrantLifecycleContext<LifecycleCredential>) {
  let handle: Handler | undefined;
  mountAsGrantLifecycle({ post: (path, ...args) => {
    assert.equal(path, AS_GRANT_LIFECYCLE_PATH);
    handle = args.at(-1) as Handler;
  } }, ctx);
  return async (body: unknown, sent: Readonly<Record<string, string>> = { "content-type": FORM }) => {
    let status = 0;
    let received: unknown;
    const headers: Record<string, string> = {};
    const reply = {
      json(value: unknown) { received = value; },
      setHeader(name: string, value: string) { headers[name.toLowerCase()] = value; },
      status(code: number) { status = code; return reply; },
    };
    assert.ok(handle);
    await handle({ body, get: (name) => sent[name.toLowerCase()] }, reply);
    return { status, headers, body: received };
  };
}

test("lifecycle form preserves grant request order and emits a private JSON response", async () => {
  const route = fixture({
    now: () => NOW,
    dependenciesFor: (headers) => {
      assert.equal(headers.dpop, "synthetic-proof");
      return {
        authenticate: async (request) => {
          assert.equal(request.clientId, "fixture-client");
          return { credential: { kind: "confidential" } };
        },
        assessOrdered: async (ids, action, _client, time) => {
          assert.equal(action.kind, "query");
          assert.equal(time, NOW);
          assert.deepEqual(ids, ["second", "first", "second"]);
          return { grants: ids.map((id) => ({ grant_id: id, error: "invalid_grant" as const })) };
        },
      };
    },
  });
  const result = await route("grant_id=second&grant_id=first&grant_id=second&client_id=fixture-client", { "content-type": FORM, dpop: "synthetic-proof" });
  assert.equal(result.status, 200);
  assert.equal(result.headers["cache-control"], "no-store");
  assert.equal(result.headers.pragma, "no-cache");
  assert.equal(result.headers["content-type"], "application/json");
  assert.deepEqual(result.body, { grants: [
    { grant_id: "second", error: "invalid_grant" }, { grant_id: "first", error: "invalid_grant" },
    { grant_id: "second", error: "invalid_grant" },
  ] });
});

test("lifecycle rejects coercion, malformed bodies and repeated credential fields", async () => {
  let authCalls = 0;
  const route = fixture({ dependenciesFor: () => ({
    authenticate: async () => { authCalls++; return { status: 401, body: { error: "invalid_client" } }; },
    assessOrdered: async () => assert.fail("Invalid forms must not reach ordered history."),
  }) });
  for (const body of [{ grant_id: ["a", "b"] }, "grant_id=a&%74oken=one&token=two", "grant_id=a%ZZ", "grant_id%5B%5D=a", "?grant_id=a", "grant_id=a&client_secret=one&client_secret=two"]) {
    const response = await route(body);
    assert.equal(response.status, 400);
    assert.equal(response.headers["cache-control"], "no-store");
    assert.equal((response.body as {error: string}).error, "invalid_request");
  }
  assert.equal((await route("grant_id=a", { "content-type": "application/json" })).status, 400);
  assert.equal((await route("grant_id=a&client_secret=synthetic-marker")).status, 401);
  assert.equal(authCalls, 0);
});

test("lifecycle fails closed and never publishes a backend diagnostic", async () => {
  const route = fixture({ dependenciesFor: () => ({
    authenticate: async () => ({ credential: { kind: "public" } }),
    assessOrdered: async () => { throw new Error("private-fixture-marker"); },
  }) });
  const response = await route("grant_id=fixture-grant&token=synthetic-token");
  assert.equal(response.status, 503);
  assert.equal(response.headers["retry-after"], "300");
  assert.deepEqual(response.body, { error: "temporarily_unavailable" });
});
