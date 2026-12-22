// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import type { OwnerGrantRecord } from "../operations/as-owner-endings/index.ts";
import { type AccessEndingsRouteContext, mountRefAccessEndings } from "../server/routes/ref-access-endings.ts";
import { scopeFor } from "./helpers/scope-for.ts";

const reviewPath = "GET /_ref/access-endings/review";
const endPath = "POST /_ref/access-endings";
const grant = (grant_id: string): OwnerGrantRecord => ({
  grant_id,
  client_id: "fixture-app",
  client_name: null,
  source_id: "fixture-source",
  purpose_code: null,
  package_id: null,
  issued_at: "2026-01-01T00:00:00Z",
  access_mode: "continuous",
  read_state: "active",
  ended_at: null,
  retention: null,
  erasure: null,
});
type Request = {
  headers: Record<string, string>;
  query?: Record<string, unknown>;
  body?: unknown;
};
type Response = {
  json: (body: unknown) => void;
  setHeader: (name: string, value: string) => void;
};
type Handler = (req: Request, res: Response) => Promise<unknown>;

function mount() {
  const owner = scopeFor("fixture-owner");
  const calls: string[] = [];
  const gate = () => { calls.push("owner session"); };
  const authority = () => { calls.push("read authority"); };
  const routes = new Map<string, unknown[]>();
  const errors: { status: number; code: string }[] = [];
  const writes: Parameters<AccessEndingsRouteContext["endAccess"]>[] = [];
  const warns: { error: unknown; message: string }[] = [];
  const ctx: AccessEndingsRouteContext = {
    requireOwnerSession: gate,
    requireReadAuthority: authority,
    ownerScope: () => {
      calls.push("handler");
      return owner;
    },
    listOwnerGrants: async () => [grant("one"), grant("two")],
    endAccess: async (...args) => {
      writes.push(args);
      return { ended_grant_ids: [...args[1].grantIds] };
    },
    applyRevokeSideEffects: async () => undefined,
    warn: (error, message) => { warns.push({ error, message }); },
    pdppError: (_res, status, code) => { errors.push({ status, code }); },
    handleError: (_res, error) => { throw error; },
  };
  mountRefAccessEndings({
    get: (path, ...handlers) => routes.set(`GET ${path}`, handlers),
    post: (path, ...handlers) => routes.set(`POST ${path}`, handlers),
  }, ctx);

  async function request(path: string, fields: Partial<Request> = {}) {
    const handlers = routes.get(path);
    assert.ok(handlers);
    assert.equal(handlers.length, 3);
    // The recording router supplies the same invocation order as the mounted route.
    const [first, second, handler] = handlers as [() => void, () => void, Handler];
    const headers = new Map<string, string>();
    let body: unknown;
    first();
    second();
    await handler({ headers: {}, ...fields }, {
      json: (value) => { body = value; },
      setHeader: (name, value) => { headers.set(name, value); },
    });
    return { body, headers };
  }

  return { owner, calls, gate, authority, routes, errors, writes, warns, ctx, request };
}

test("both routes put owner session and read authority before the handler", async () => {
  const f = mount();
  for (const path of [reviewPath, endPath]) {
    assert.deepEqual(f.routes.get(path)?.slice(0, 2), [f.gate, f.authority]);
  }
  await f.request(reviewPath, { query: { action: "revoke", grant_id: "one" } });
  await f.request(endPath, { body: { action: "revoke", grant_ids: ["one"], dispositions: { one: "keep" } } });
  assert.deepEqual(f.calls, ["owner session", "read authority", "handler", "owner session", "read authority", "handler"]);
});

test("review accepts a single grant_id or repeated grant_id values", async () => {
  for (const [grant_id, expected] of [["one", ["one"]], [["one", "two"], ["one", "two"]]] as const) {
    const f = mount();
    const reply = await f.request(reviewPath, { query: { action: "revoke", grant_id } });
    const body = reply.body as { object: string; grants: { grant_id: string }[] };
    assert.equal(body.object, "access_ending_review");
    assert.deepEqual(body.grants.map((item) => item.grant_id), expected);
    assert.deepEqual(f.errors, []);
  }
});

test("unknown actions and unknown grants answer 400 and 404 without writing", async () => {
  const f = mount();
  for (const [action, id] of [["unknown", "one"], ["revoke", "absent"]]) {
    await f.request(reviewPath, { query: { action, grant_id: id } });
    await f.request(endPath, { body: { action, grant_ids: [id], dispositions: {} } });
  }
  assert.deepEqual(f.errors, [
    { status: 400, code: "invalid_request" },
    { status: 400, code: "invalid_request" },
    { status: 404, code: "not_found" },
    { status: 404, code: "not_found" },
  ]);
  assert.deepEqual(f.writes, []);
});

test("unavailable lifecycle history answers 503 with Retry-After on both routes", async () => {
  const f = mount();
  f.ctx.listOwnerGrants = async () => {
    throw Object.assign(new Error("fixture history is unavailable"), { code: "grant_lifecycle_history_unavailable" });
  };
  const review = await f.request(reviewPath, { query: { action: "revoke", grant_id: "one" } });
  const end = await f.request(endPath, { body: { action: "revoke", grant_ids: ["one"], dispositions: { one: "keep" } } });
  assert.equal(review.headers.get("Retry-After"), "60");
  assert.equal(end.headers.get("Retry-After"), "60");
  assert.deepEqual(f.errors, [
    { status: 503, code: "temporarily_unavailable" },
    { status: 503, code: "temporarily_unavailable" },
  ]);
  assert.deepEqual(f.writes, []);
});

test("end passes erasure scope only when a grant is chosen for deletion", async () => {
  for (const choice of ["delete", "keep"] as const) {
    const f = mount();
    const { body } = await f.request(endPath, {
      headers: { "x-request-id": "fixture-request" },
      body: { action: "revoke", grant_ids: ["one", "two"], dispositions: { one: choice, two: "keep" } },
    });
    assert.deepEqual(f.writes, [[f.owner, { grantIds: ["one", "two"], packageIds: [] }, {
      endedBy: "owner",
      request_id: "fixture-request",
      ...(choice === "delete" && { ownerErasureSubjectId: "fixture-owner", ownerErasureGrantIds: ["one"] }),
      ownerKeepGrantIds: choice === "delete" ? ["two"] : ["one", "two"],
    }]]);
    assert.deepEqual(f.errors, []);
    assert.deepEqual(body, {
      object: "access_ending_result",
      complete: true,
      grants: [
        { grant_id: "one", state: "recorded", ended: true, disposition: choice },
        { grant_id: "two", state: "recorded", ended: true, disposition: "keep" },
      ],
    });
  }
});

test("audit and revoke-hook failures warn without turning an ended grant into an error", async () => {
  const f = mount();
  const audit = new Error("fixture audit failure");
  f.ctx.endAccess = async () => ({ ended_grant_ids: ["one", "two"], event_failures: [audit] });
  const hooks: string[] = [];
  f.ctx.applyRevokeSideEffects = async (id) => {
    hooks.push(id);
    if (id === "one") throw new TypeError("fixture detail");
  };
  const { body } = await f.request(endPath, {
    body: { action: "revoke", grant_ids: ["one", "two"], dispositions: { one: "keep", two: "keep" } },
  });
  assert.equal((body as { complete: boolean }).complete, true);
  assert.deepEqual(f.errors, []);
  assert.deepEqual(hooks, ["one", "two"]);
  assert.deepEqual(f.warns, [
    { error: audit, message: "access ended but an audit event was not written" },
    { error: { error_class: "TypeError", grant_id: "one" }, message: "access ended but a grant's revoke hook failed" },
  ]);
});
