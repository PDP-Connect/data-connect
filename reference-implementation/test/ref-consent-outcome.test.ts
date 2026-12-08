// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { scopeFor } from "./helpers/scope-for.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { getConsentRequestOutcome } from "../server/ref-control.ts";
import { ownPersonScope } from "../server/person-scope.ts";
import { mountRefApprovals } from "../server/routes/ref-admin.ts";
import { closeTestServer } from "./helpers/close-test-server.ts";
import { mintReadAuthority } from "./helpers/people/read-authority.ts";

test("outcome reads each persisted state and exposes only its allowlist", async () => {
  initDb(":memory:");
  try {
    const insert = getDb().prepare("INSERT INTO pending_consents(device_code,user_code,params_json,status,created_at,expires_at,approval_id) VALUES(?,?,?,?,?,?,?)");
    for (const [id, status, expiry, expected] of [
      ["wait", "pending", "2099-01-01T00:00:00.000Z", "waiting"],
      ["yes", "approved", "2000-01-01T00:00:00.000Z", "approved"],
      ["no", "denied", "2000-01-01T00:00:00.000Z", "refused"],
      ["late", "pending", "2000-01-01T00:00:00.000Z", "expired"],
      ["expired", "expired", "2099-01-01T00:00:00.000Z", "expired"],
    ] as const) {
      insert.run(`device-${id}`, `user-${id}`, "{}", status, "2026-01-01T00:00:00.000Z", expiry, id);
      const result = await getConsentRequestOutcome(id, scopeFor("owner_local"), true);
      assert.deepEqual(result, { state: expected, name: null, address: null, clientId: null });
    }
    assert.equal(await getConsentRequestOutcome("unknown", scopeFor("owner_local"), true), null);
  } finally { closeDb(); }
});

test("outcome route enforces its owner middleware and uses one not-found response", async () => {
  const routes = new Map<string, unknown[]>();
  const app = { get: (path: string, ...args: unknown[]) => { routes.set(path, args); return app; } };
  const owner = (req: { owner?: boolean }, res: { status: number }, next: () => void) => { if (req.owner) next(); else res.status = 401; };
  const ctx = { ownerPersonScope: ownPersonScope, requireOwnerSession: owner, requireReadAuthority: owner, getConsentRequestOutcome: async () => null, pdppError: (res: { status: number; body: unknown }, status: number, code: string, message: string) => { res.status = status; res.body = { code, message }; } };
  mountRefApprovals(app as never, ctx as never);
  type OutcomeRequest = {
    params: { approvalId: string };
    readAuthority: Awaited<ReturnType<typeof mintReadAuthority>>;
  };
  type OutcomeResponse = { status: number; body: unknown };
  type OutcomeHandler = (request: OutcomeRequest, response: OutcomeResponse) => Promise<void>;
  const outcomeRoute = routes.get("/_ref/approvals/:approvalId/outcome") as
    | [typeof owner, unknown, OutcomeHandler]
    | undefined;
  assert.ok(outcomeRoute);
  const [middleware, , handler] = outcomeRoute;
  const denied = { status: 200, body: null }; let called = false;
  middleware({}, denied, () => { called = true; });
  assert.equal(denied.status, 401); assert.equal(called, false);
  const missing = { status: 200, body: null };
  await handler({ params: { approvalId: "unknown" }, readAuthority: await mintReadAuthority("person_session", "owner_local") }, missing);
  assert.deepEqual(missing, { status: 404, body: { code: "not_found", message: "Request not found" } });
});

test("HTTP outcome requires an owner session and exposes only the outcome", async () => {
  const { startServer } = await import("../server/index.ts");
  const server = await startServer({ asPort: 0, rsPort: 0, dbPath: ":memory:", quiet: true, ownerAuthPassword: "test-owner-password" });
  const base = `http://localhost:${server.asPort}`;
  try {
    getDb().prepare("INSERT INTO pending_consents(device_code,user_code,params_json,status,created_at,expires_at,approval_id) VALUES(?,?,?,?,?,?,?)")
      .run("http-device", "http-user", "{}", "approved", "2026-01-01T00:00:00.000Z", "2099-01-01T00:00:00.000Z", "http-request");
    const anonymous = await fetch(`${base}/_ref/approvals/http-request/outcome`, { headers: { Accept: "application/json" }, redirect: "manual" });
    assert.equal(anonymous.status, 401);
    const form = await fetch(`${base}/owner/login`);
    const csrfCookie = form.headers.getSetCookie().find((c) => c.startsWith("pdpp_owner_csrf="))?.split(";")[0];
    const csrf = (await form.text()).match(/name="_csrf" value="([^"]+)"/)?.[1];
    assert.ok(csrfCookie && csrf);
    const login = await fetch(`${base}/owner/login`, { method: "POST", redirect: "manual", headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: csrfCookie }, body: new URLSearchParams({ _csrf: csrf, password: "test-owner-password", return_to: "/" }) });
    const cookie = login.headers.getSetCookie().find((c) => c.startsWith("pdpp_owner_session="))?.split(";")[0];
    assert.ok(cookie);
    const read = (id: string) => fetch(`${base}/_ref/approvals/${id}/outcome`, { headers: { Cookie: cookie } });
    const known = await read("http-request");
    assert.equal(known.status, 200);
    assert.deepEqual(await known.json(), { state: "approved", name: null, address: null, clientId: null });
    const missing = await read("unknown");
    assert.equal(missing.status, 404);
    assert.equal((await missing.json() as { error: { code: string } }).error.code, "not_found");
  } finally {
    await closeTestServer(server);
    closeDb();
  }
});
