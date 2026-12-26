// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import {
  endOwnerAccess,
  OwnerEndingError,
  type OwnerGrantRecord,
  reviewOwnerEnding,
} from "../operations/as-owner-endings/index.ts";

const at = "2026-01-01T00:00:00Z";
const grant = (id: string, fields: Partial<OwnerGrantRecord> = {}): OwnerGrantRecord => ({
  grant_id: id,
  client_id: "app",
  client_name: "Fixture app",
  package_id: null,
  source_id: "fixture-source",
  purpose_code: null,
  issued_at: at,
  access_mode: "continuous",
  read_state: "active",
  ended_at: null,
  retention: null,
  erasure: null,
  ...fields,
});
type Erasure = NonNullable<OwnerGrantRecord["erasure"]>;
const erasure = (fields: Partial<Erasure> = {}): Erasure => ({
  instruction_id: "instruction",
  requested_at: at,
  effective_at: at,
  sent_at: null,
  receipt_reported_at: null,
  completion_reported_at: null,
  receipt_recorded_at: null,
  completion_recorded_at: null,
  deletion_due_by: null,
  exceptions: [],
  latest_stage: "requested",
  ...fields,
});
const expired = grant("expired", { read_state: "expired", ended_at: at });
const revoked = grant("revoked", { read_state: "revoked", ended_at: at });
const unknown = grant("unknown", { read_state: "unknown" });
const locked = grant("locked", { read_state: "revoked", ended_at: at, erasure: erasure() });
const done = grant("done", { read_state: "revoked", ended_at: at, erasure: erasure({ completion_reported_at: at }) });

function fixture(first: readonly OwnerGrantRecord[], second = first) {
  const writes: { grantIds: readonly string[]; packageIds: readonly string[]; eraseGrantIds: readonly string[] }[] = [];
  let reads = 0;
  const deps = {
    listOwnerGrants: () => (++reads === 1 ? first : second),
    endAccess: async (ids: (typeof writes)[number]) => {
      writes.push(ids);
    },
    onRecheckFailed: () => assert.fail("the second read must not fail here"),
  };
  return { deps, writes, reads: () => reads };
}

const hasCode = (code: OwnerEndingError["code"]) => (error: unknown) =>
  error instanceof OwnerEndingError && error.code === code;
const disconnect = { action: "disconnect_client", client_id: "app" } as const;

test("revoke reviews exactly the named grants and refuses unknown or empty selections", async () => {
  const { deps } = fixture([grant("first"), grant("second"), grant("third")]);
  const review = await reviewOwnerEnding({ action: "revoke", grant_ids: ["first", "third"] }, deps);
  assert.deepEqual(review.map((row) => row.grant_id), ["first", "third"]);
  await assert.rejects(reviewOwnerEnding({ action: "revoke", grant_ids: ["first", "absent"] }, deps), hasCode("not_found"));
  await assert.rejects(reviewOwnerEnding({ action: "revoke", grant_ids: [] }, deps), hasCode("invalid_request"));
});

test("deleting says how long the app may use the data if this server never answers again", async () => {
  const limited = grant("limited", { retention: { max_duration: "P7D", on_expiry: "delete" } });
  const { deps } = fixture([limited, grant("open")]);
  const [first, second] = await reviewOwnerEnding({ action: "revoke", grant_ids: ["limited", "open"] }, deps);
  const outage = (row: typeof first) => row?.options.delete.statements.filter((line) => /never answers again/.test(line));
  assert.deepEqual(outage(first), ["If this server never answers again, Fixture app may keep and use the data for the approved purpose until its retention limit: 7 days after it first received each record."]);
  assert.deepEqual(outage(second), ["If this server never answers again, Fixture app may keep and use the data for the approved purpose with no time limit, because it stated none."]);
});

test("disconnect includes one app's active and ended grants, except completed erasure", async () => {
  const { deps } = fixture([grant("active"), expired, revoked, unknown, done, grant("other", { client_id: "other" })]);
  const review = await reviewOwnerEnding(disconnect, deps);
  assert.deepEqual(review.map((row) => [row.grant_id, row.read_state, row.effect]), [
    ["active", "active", "end"],
    ["expired", "expired", "record"],
    ["revoked", "revoked", "record"],
    ["unknown", "unknown", "end"],
  ]);
  assert.ok(review.every((row) => row.preselected === null && row.disposition_required));
  await assert.rejects(reviewOwnerEnding({ ...disconnect, client_id: "absent" }, deps), hasCode("not_found"));
});

test("decommission covers all apps and warns only before an erasure receipt is reported", async () => {
  const { deps } = fixture([
    grant("offered"),
    locked,
    grant("sent", { client_id: "second-app", erasure: erasure({ sent_at: at }) }),
    grant("received", { client_id: "second-app", erasure: erasure({ sent_at: at, receipt_reported_at: at }) }),
    done,
  ]);
  const review = await reviewOwnerEnding({ action: "decommission" }, deps);
  assert.deepEqual(review.map((row) => [row.grant_id, row.stage, Object.hasOwn(row, "warning"), row.disposition_required, row.preselected]), [
    ["offered", "offered", false, true, null],
    ["locked", "recorded", true, false, null],
    ["sent", "sent", true, false, null],
    ["received", "receipt_reported", false, false, null],
  ]);
});

test("missing or invalid dispositions refuse before any write", async () => {
  for (const dispositions of [
    { active: "keep" },
    { active: "keep", expired: "delete", outside: "keep" },
    { active: "maybe", expired: "keep" },
  ]) {
    const { deps, writes } = fixture([grant("active"), expired, locked]);
    await assert.rejects(endOwnerAccess({ ...disconnect, dispositions }, deps), hasCode("invalid_request"));
    assert.deepEqual(writes, []);
  }
});

test("one write ends active or unknown grants and adds only newly requested erasures", async () => {
  const { deps, writes } = fixture([grant("active"), expired, revoked, unknown, locked], [expired, revoked, locked]);
  const result = await endOwnerAccess({
    ...disconnect,
    dispositions: { active: "keep", expired: "delete", revoked: "keep", unknown: "delete", locked: "delete" },
  }, deps);
  assert.deepEqual(writes, [{ grantIds: ["active", "unknown", "expired", "revoked"], packageIds: [], eraseGrantIds: ["expired", "unknown"], keepGrantIds: ["active", "revoked"] }]);
  assert.deepEqual(result.grants.map((row) => [row.grant_id, row.ended, row.disposition]), [
    ["active", true, "keep"],
    ["expired", false, "delete"],
    ["revoked", false, "keep"],
    ["unknown", true, "delete"],
    ["locked", false, "delete"],
  ]);
  const noWrite = fixture([expired, locked]);
  await endOwnerAccess({ action: "revoke", grant_ids: ["expired", "locked"], dispositions: { expired: "keep" } }, noWrite.deps);
  assert.deepEqual(noWrite.writes, [{ grantIds: ["expired"], packageIds: [], eraseGrantIds: [], keepGrantIds: ["expired"] }]);
});

test("a package credential ends only if no active member stays outside the action", async () => {
  const rows = [grant("one", { package_id: "p" }), grant("two", { package_id: "p" }), grant("three", { package_id: "q" })];
  const partial = fixture(rows);
  await endOwnerAccess({ action: "revoke", grant_ids: ["one", "three"], dispositions: { one: "keep", three: "keep" } }, partial.deps);
  assert.deepEqual(partial.writes, [{ grantIds: ["one", "three"], packageIds: ["q"], eraseGrantIds: [], keepGrantIds: ["one", "three"] }]);
  const all = fixture(rows);
  await endOwnerAccess({ action: "revoke", grant_ids: ["one", "two"], dispositions: { one: "keep", two: "keep" } }, all.deps);
  assert.deepEqual(all.writes, [{ grantIds: ["one", "two"], packageIds: ["p"], eraseGrantIds: [], keepGrantIds: ["one", "two"] }]);
});

test("a grant whose state cannot be read is never taken for ended", async () => {
  const rows = [grant("one", { package_id: "p" }), grant("two", { package_id: "p", read_state: "unknown" })];
  const partial = fixture(rows);
  await endOwnerAccess({ action: "revoke", grant_ids: ["one"], dispositions: { one: "keep" } }, partial.deps);
  assert.deepEqual(partial.writes, [{ grantIds: ["one"], packageIds: [], eraseGrantIds: [], keepGrantIds: ["one"] }]);
  const deletedButActive = grant("late", { erasure: erasure({ completion_reported_at: at }) });
  const all = fixture([deletedButActive], []);
  await endOwnerAccess({ action: "decommission", dispositions: {} }, all.deps);
  assert.deepEqual(all.writes, [{ grantIds: ["late"], packageIds: [], eraseGrantIds: [] }]);
});

test("disconnect reports incomplete only if its app has active access on the second read", async () => {
  const ended = [grant("one", { read_state: "revoked", ended_at: at })];
  for (const [after, complete] of [
    [ended, true],
    [[...ended, grant("new")], false],
    [[...ended, grant("other", { client_id: "other" })], true],
  ] as const) {
    const f = fixture([grant("one")], after);
    const result = await endOwnerAccess({ ...disconnect, dispositions: { one: "keep" } }, f.deps);
    assert.equal(f.reads(), 2);
    assert.equal(result.complete, complete);
    assert.deepEqual(f.writes, [{ grantIds: ["one"], packageIds: [], eraseGrantIds: [], keepGrantIds: ["one"] }]);
  }
});

test("the result of a delete carries the statements that the review shows, and a keep has none", async () => {
  const both = [grant("deleted"), grant("kept")];
  const review = await reviewOwnerEnding(disconnect, fixture(both).deps);
  const result = await endOwnerAccess({ ...disconnect, dispositions: { deleted: "delete", kept: "keep" } }, fixture(both).deps);
  const [deleted, kept] = result.grants;
  assert.ok(deleted?.statements?.length);
  assert.deepEqual(deleted.statements, review[0]?.options.delete.statements);
  assert.equal(kept && "statements" in kept, false);
});

test("saved Keep suppresses only that offer and can become Delete; stale Keep cannot undo Delete", async () => {
  const kept = { ...revoked, disposition: "keep" as const };
  const stated = fixture([kept, expired, locked]);
  const review = await reviewOwnerEnding(disconnect, stated.deps);
  assert.deepEqual(review.map(row => [row.grant_id, row.disposition, row.disposition_required]), [
    ["revoked", "keep", false], ["expired", null, true], ["locked", "delete", false],
  ]);
  const answer = fixture([kept, locked]);
  const result = await endOwnerAccess({
    action: "revoke", grant_ids: ["revoked", "locked"], dispositions: { revoked: "delete", locked: "keep" },
  }, answer.deps);
  assert.deepEqual(answer.writes, [{ grantIds: ["revoked"], packageIds: [], eraseGrantIds: ["revoked"] }]);
  assert.deepEqual(result.grants.map(row => row.disposition), ["delete", "delete"]);
});

test("a failed second read still reports the saved endings, as not complete", async () => {
  const { deps, writes } = fixture([grant("active")]);
  const failures: unknown[] = [];
  const unavailable = new Error("history unavailable");
  let reads = 0;
  const result = await endOwnerAccess(
    { ...disconnect, dispositions: { active: "delete" } },
    {
      ...deps,
      listOwnerGrants: () => {
        reads += 1;
        if (reads > 1) {
          throw unavailable;
        }
        return deps.listOwnerGrants();
      },
      onRecheckFailed: (error) => failures.push(error),
    }
  );
  assert.equal(writes.length, 1);
  assert.equal(result.complete, false);
  assert.deepEqual(result.grants.map((row) => [row.grant_id, row.state, row.ended, row.disposition]), [["active", "recorded", true, "delete"]]);
  assert.deepEqual(failures, [unavailable]);
});
