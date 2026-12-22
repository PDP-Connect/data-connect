// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { ENDING_DISPOSITION_REQUIRED } from "../lib/remove-app-access.ts";
import { projectAppAccess } from "../lib/app-access.ts";
import { mountRefAppAccess, type AppAccessRouteContext } from "../server/routes/ref-app-access.ts";
import { scopeFor } from "./helpers/scope-for.ts";
import { initDb, closeDb, getDb } from "../server/db.ts";
import { checkEndingDisposition } from "./app-ending-disposition-storage.ts";

const issued = "2025-01-01T00:00:00.000Z";
const now = "2026-12-22T00:00:00.000Z";
type Handler = (req: { body: unknown; headers: Record<string, string> }, res: { json: (body: unknown) => unknown }) => Promise<unknown>;

// Route-adapter fixture only: owner identity is a synthetic dependency;
// production session, database transaction and bearer reads are not exercised.
function fixture() {
  let remove: Handler | undefined;
  const calls: { grantIds: string[]; packageIds: string[]; context: { ownerErasureSubjectId?: string } }[] = [];
  const grants = ["fixture-a", "fixture-b"].map(grant_id => ({
    grant_id, client_id: "fixture-app", status: "active",
    issued_at: issued, expires_at: null, trust_signal_json: null, metadata_json: null,
    storage_binding_json: { connector_id: "mail" },
    grant_json: { source: { kind: "connector", id: "mail" }, access_mode: "continuous", streams: [{ name: "messages" }] },
  }));
  const ctx: AppAccessRouteContext = {
    requireOwnerSession: () => undefined,
    requireReadAuthority: () => undefined,
    ownerSubjectId: () => "fixture-owner",
    ownerScope: () => scopeFor("fixture-owner"),
    list: () => projectAppAccess(grants, [], [], [], now),
    listRegisteredConnectorManifests: async () => ({ data: [] }),
    warn: () => undefined,
    getPackage: async () => null,
    endAccess: async (_scope, ids, context) => {
      calls.push({ ...ids, context });
      for (const grant of grants) if (ids.grantIds.includes(grant.grant_id)) grant.status = "revoked";
      return { ended_grant_ids: ids.grantIds };
    },
    applyRevokeSideEffects: async () => undefined,
    pdppError: (_res, status, code, message) => ({ status, code, message }),
    handleError: (_res, error) => { throw error; },
  };
  mountRefAppAccess({
    get: () => undefined,
    post: (path, ...handlers) => {
      if (path === "/_ref/app-access/remove") remove = handlers.at(-1) as Handler;
    },
  }, ctx);
  return {
    calls, grants,
    request: async (body: unknown) => {
      assert.ok(remove);
      return await remove({ body, headers: {} }, { json: (value) => value });
    },
  };
}

test("owner removal rejects omitted disposition before calling the ending dependency", async () => {
  const f = fixture();
  assert.deepEqual(await f.request({ client_ids: ["fixture-app"] }), {
    status: 400, code: "invalid_request", message: ENDING_DISPOSITION_REQUIRED,
  });
  assert.equal(f.calls.length, 0);
  assert.ok(f.grants.every(grant => grant.status === "active"));
});

test("owner removal maps explicit keep and delete across the selected grant set", async () => {
  for (const disposition of ["keep", "delete"] as const) {
    const f = fixture();
    await f.request({ client_ids: ["fixture-app"], pdpp_disposition: disposition });
    assert.equal(f.calls.length, 1);
    assert.deepEqual([...f.calls[0]!.grantIds].sort(), ["fixture-a", "fixture-b"]);
    assert.equal(f.calls[0]!.context.ownerErasureSubjectId, disposition === "delete" ? "fixture-owner" : undefined);
    assert.ok(f.grants.every(grant => grant.status === "revoked"));
  }
});

test("SQLite explicit keep/delete ends two singles and two package grants with stable instruction evidence", async () => {
  initDb();
  try {
    for (const disposition of ["keep", "delete"] as const) {
      await checkEndingDisposition(async (sql, values) => getDb().prepare(sql).run(...values), disposition);
    }
  } finally { closeDb(); }
});
