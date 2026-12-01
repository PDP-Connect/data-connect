// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { getConsentRequestOutcome } from "../server/ref-control.ts";
import { mountRefApprovals } from "../server/routes/ref-admin.ts";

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
    ]) {
      insert.run(`device-${id}`, `user-${id}`, "{}", status, "2026-01-01T00:00:00.000Z", expiry, id);
      const result = await getConsentRequestOutcome(id);
      assert.deepEqual(result, { state: expected, name: null, address: null });
    }
    assert.equal(await getConsentRequestOutcome("unknown"), null);
  } finally { closeDb(); }
});

test("outcome route enforces its owner middleware and uses one not-found response", async () => {
  const routes = new Map<string, unknown[]>();
  const app = { get: (path: string, ...args: unknown[]) => { routes.set(path, args); return app; } };
  const owner = (req: { owner?: boolean }, res: { status: number }, next: () => void) => { if (req.owner) next(); else res.status = 401; };
  const ctx = { requireOwnerSession: owner, getConsentRequestOutcome: async () => null, pdppError: (res: { status: number; body: unknown }, status: number, code: string, message: string) => { res.status = status; res.body = { code, message }; } };
  mountRefApprovals(app as never, ctx as never);
  const [middleware, handler] = routes.get("/_ref/approvals/:approvalId/outcome") as [(...args: any[]) => void, (...args: any[]) => Promise<void>];
  const denied = { status: 200, body: null }; let called = false;
  middleware({}, denied, () => { called = true; });
  assert.equal(denied.status, 401); assert.equal(called, false);
  const missing = { status: 200, body: null };
  await handler({ params: { approvalId: "unknown" } }, missing);
  assert.deepEqual(missing, { status: 404, body: { code: "not_found", message: "Request not found" } });
});
