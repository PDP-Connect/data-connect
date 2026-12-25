// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import type { AffectedGrant, OwnerGrantRecord } from "../operations/as-owner-endings/index.ts";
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
    documentClientIds: async () => [],
    requireOwnerSession: gate,
    requireReadAuthority: authority,
    ownerScope: () => {
      calls.push("handler");
      return owner;
    },
    listOwnerGrants: async () => [grant("one"), grant("two")],
    readSavedAnswers: async () => new Map(),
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

/** What the review of this grant says about a delete. */
async function deleteStatements(f: ReturnType<typeof mount>, id: string): Promise<readonly string[] | undefined> {
  const { body } = await f.request(reviewPath, { query: { action: "revoke", grant_id: id } });
  return (body as { grants: AffectedGrant[] }).grants[0]?.options.delete.statements;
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

test("receipt uses the committed owner row only, and an identical retry returns the same instruction", async () => {
  const f = mount();
  let committed = false;
  const requested_at = "2026-02-01T08:01:02Z";
  const effective_at = "2026-02-01T08:02:00Z";
  const erasure = {
    instruction_id: "stored-instruction", requested_at, effective_at, sent_at: null,
    receipt_reported_at: null, completion_reported_at: null, receipt_recorded_at: null,
    completion_recorded_at: null, deletion_due_by: null, exceptions: [], latest_stage: "requested" as const,
  };
  f.ctx.endAccess = async () => {
    assert.equal(committed, false, "retry must not write the same answer twice");
    committed = true;
    return { ended_grant_ids: ["one", "two"] };
  };
  f.ctx.listOwnerGrants = async scope => {
    if (scope !== f.owner) return [];
    return committed ? [
      { ...grant("one"), read_state: "revoked", ended_at: requested_at, erasure },
      { ...grant("two"), read_state: "revoked", ended_at: requested_at, disposition: "keep" },
    ] : [grant("one"), grant("two")];
  };
  f.ctx.readSavedAnswers = async (ids, scope) => {
    assert.equal(scope, f.owner);
    assert.deepEqual(ids, ["one", "two"]);
    assert.equal(committed, true);
    return new Map([["one", { read_state: "revoked", ended_at: requested_at, ended_by: "owner", ended_reason: null, erasure }]]);
  };
  const request = { body: { action: "revoke", grant_ids: ["one", "two"], dispositions: { one: "delete", two: "keep" } } };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const reply = await f.request(endPath, request);
    const body = reply.body as { grants: { instruction?: unknown }[] };
    assert.deepEqual(body.grants.map(row => row.instruction), [
      { instruction_id: "stored-instruction", accepted_at: requested_at, effective_at }, undefined,
    ]);
  }
  const review = await f.request(reviewPath, { query: { action: "revoke", grant_id: ["one", "two"] } });
  const rows = (review.body as { grants: { statements?: readonly string[] }[] }).grants;
  assert.ok(rows[0]?.statements?.some(line => line.includes("not proof that the data is gone")));
  assert.ok(rows[0]?.statements?.some(line => line.includes("no maximum delay")));
  assert.equal(rows[1]?.statements, undefined);
  f.ctx.ownerScope = () => scopeFor("other-fixture-owner");
  assert.equal((await f.request(reviewPath, { query: { action: "revoke", grant_id: "one" } })).body, undefined);
  assert.equal((await f.request(endPath, request)).body, undefined);
  assert.deepEqual(f.errors.map(error => error.status), [404, 404]);
});

test("a receipt read failure leaves the recorded ending response intact", async () => {
  const f = mount();
  f.ctx.readSavedAnswers = async () => { throw new Error("fixture receipt read failed"); };
  const { body } = await f.request(endPath, { body: { action: "revoke", grant_ids: ["one"], dispositions: { one: "delete" } } });
  assert.deepEqual(body, {
    object: "access_ending_result", complete: true,
    grants: [{ grant_id: "one", state: "recorded", ended: true, disposition: "delete", statements: await deleteStatements(f, "one") }],
  });
  assert.equal(f.writes.length, 1);
  assert.deepEqual(f.errors, []);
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
        {
          grant_id: "one", state: "recorded", ended: true, disposition: choice,
          ...(choice === "delete" && { statements: await deleteStatements(f, "one") }),
        },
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
