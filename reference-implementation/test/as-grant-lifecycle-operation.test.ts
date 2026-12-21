// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  executeAsGrantLifecycle,
  LIFECYCLE_SUCCESS_HEADERS,
  type LifecycleDependencies,
  parseLifecycleRequest,
} from "../operations/as-grant-lifecycle/index.ts";

const NOW = Date.parse("2026-11-02T08:00:03Z");
const REPORTED = "2026-11-02T07:00:03Z";
const form = (values: Record<string, string>): URLSearchParams => new URLSearchParams({ grant_id: "grant-a", ...values });

test("malformed lifecycle writes fail before client authentication or storage", async () => {
  let accesses = 0;
  const deps: LifecycleDependencies<{ readonly kind: "confidential" }> = {
    authenticate: async () => {
      accesses++;
      return { credential: { kind: "confidential" } };
    },
    assessOrdered: async () => {
      accesses++;
      return { grants: [{ grant_id: "grant-a", error: "invalid_grant" }] };
    },
  };
  const examples = [
    new URLSearchParams(),
    new URLSearchParams("grant_id=a&grant_id=b&pdpp_disposition=delete"),
    new URLSearchParams("grant_id=a&client_assertion=one&client_assertion=two"),
    form({ report: "received", instruction_id: "instruction-a", reported_at: REPORTED, pdpp_disposition: "delete" }),
    form({ report: "completed", instruction_id: "instruction-a" }),
    form({ report: "completed", instruction_id: "instruction-a", reported_at: "2026-11-02T09:00:03Z" }),
    form({ report: "completed", instruction_id: "instruction-a", reported_at: "2026-10-32T07:00:03Z" }),
    form({ report: "completed", instruction_id: "instruction-a", reported_at: "2026-10-01T24:00:00Z" }),
    form({ report: "completed", instruction_id: "instruction-a", reported_at: "2026-02-30T07:00:03Z" }),
    form({ report: "retained", instruction_id: "instruction-a", reported_at: REPORTED, retained_until: "event:  " }),
    form({ report: "retained", instruction_id: "instruction-a", reported_at: REPORTED, retained_until: "2026-11-02T06:00:00Z" }),
    form({ report: "received", instruction_id: "instruction-a", reported_at: REPORTED, retention_scope: "invoices" }),
    form({ reported_at: REPORTED }),
    form({ token_type_hint: "id_token" }),
  ];
  for (const invalid of examples) {
    const result = await executeAsGrantLifecycle(invalid, NOW, deps);
    assert.equal(result.status, 400);
    assert.ok(result.status === 400 && result.body.error === "invalid_request");
  }
  assert.equal(accesses, 0);
});

test("delete does not invent a receipt; legal-retention forms are passed through unchanged", () => {
  const withoutReceipt = parseLifecycleRequest(form({ pdpp_disposition: "delete" }), NOW);
  assert.ok("action" in withoutReceipt);
  assert.deepEqual(withoutReceipt.action, { kind: "delete" });
  const withReceipt = parseLifecycleRequest(form({ pdpp_disposition: "delete", reported_at: REPORTED }), NOW);
  assert.ok("action" in withReceipt);
  assert.deepEqual(withReceipt.action, { kind: "delete", reportedAt: REPORTED });
  for (const retainedUntil of ["2027-03-02T01:30:00+01:00", "event:close of the audit", "unknown"]) {
    const value = parseLifecycleRequest(form({
      report: "retained", instruction_id: "instruction-a", reported_at: REPORTED, retained_until: retainedUntil,
    }), NOW);
    assert.ok("action" in value && value.action.kind === "retained");
    assert.equal(value.action.retainedUntil, retainedUntil);
  }
});

test("confidential queries keep request order and never decode a grant error into another shape", async () => {
  const requested = new URLSearchParams("grant_id=unknown&grant_id=own&grant_id=not-covered&grant_id=own");
  const deps: LifecycleDependencies<{ readonly kind: "confidential" }> = {
    authenticate: async () => ({ credential: { kind: "confidential" } }),
    assessOrdered: async (ids) => ({
      grants: ids.map((id) => id === "own"
        ? { grant_id: id, assessed_at: new Date(NOW).toISOString(), held_data: "permitted" as const, read_state: "active" as const }
        : { grant_id: id, error: "invalid_grant" as const }),
    }),
  };
  const result = await executeAsGrantLifecycle(requested, NOW, deps);
  assert.equal(result.status, 200);
  assert.ok(result.status === 200);
  assert.deepEqual(result.body.grants.map((entry) => entry.grant_id), requested.getAll("grant_id"));
  assert.deepEqual(result.body.grants[0], { grant_id: "unknown", error: "invalid_grant" });
  assert.deepEqual(result.body.grants[2], { grant_id: "not-covered", error: "invalid_grant" });
  assert.equal(LIFECYCLE_SUCCESS_HEADERS["Cache-Control"], "no-store");
  assert.equal(LIFECYCLE_SUCCESS_HEADERS.Pragma, "no-cache");
});

test("unavailable history refuses the entire batch in one ordered store call", async () => {
  const calls: string[][] = [];
  const response = await executeAsGrantLifecycle(new URLSearchParams("grant_id=a&grant_id=b&grant_id=a"), NOW, {
    authenticate: async () => ({ credential: { kind: "confidential" as const } }),
    assessOrdered: async (ids) => {
      calls.push([...ids]);
      return { status: 503, body: { error: "temporarily_unavailable" }, retryAfterSeconds: 120 };
    },
  });
  assert.deepEqual(calls, [["a", "b", "a"]]);
  assert.deepEqual(response, { status: 503, body: { error: "temporarily_unavailable" }, retryAfterSeconds: 120 });
});

test("a misordered or incomplete store result cannot appear as a successful lifecycle reply", async () => {
  const response = await executeAsGrantLifecycle(new URLSearchParams("grant_id=a&grant_id=b"), NOW, {
    authenticate: async () => ({ credential: { kind: "confidential" as const } }),
    assessOrdered: async () => ({ grants: [{ grant_id: "b", error: "invalid_grant" }] }),
  });
  assert.equal(response.status, 503);
});

test("public queries cannot name multiple grants, and unavailable history never gains an answer", async () => {
  let reads = 0;
  const deps: LifecycleDependencies<{ readonly kind: "public" }> = {
    authenticate: async () => ({ credential: { kind: "public" } }),
    assessOrdered: async () => {
      reads++;
      return { status: 503, body: { error: "temporarily_unavailable" }, retryAfterSeconds: 300 };
    },
  };
  const repeated = await executeAsGrantLifecycle(new URLSearchParams("grant_id=a&grant_id=b"), NOW, deps);
  assert.equal(repeated.status, 400);
  assert.equal(reads, 0);
  const refused = await executeAsGrantLifecycle(form({}), NOW, deps);
  assert.deepEqual(refused, { status: 503, body: { error: "temporarily_unavailable" }, retryAfterSeconds: 300 });
  assert.equal(reads, 1);
});
