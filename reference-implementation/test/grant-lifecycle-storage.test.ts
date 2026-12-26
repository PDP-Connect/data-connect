// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { endAppAccess } from "../server/auth.ts";
import { grantLifecycleDependencies } from "../server/stores/grant-lifecycle-operation.ts";
import { disableCompromisedLifecycleCredential, lookupGrantLifecycleByCredentialDigest, readOwnerGrantLifecycles } from "../server/stores/grant-lifecycle-storage.ts";
import { scopeFor } from "./helpers/scope-for.ts";

test("SQLite retained report replays preserve the answer, content, and grant boundary", async (t) => {
  initDb(":memory:");
  try {
    let now = Date.parse("2026-01-05T00:00:00.000Z");
    t.mock.method(Date, "now", () => now);
    const insert = getDb().prepare(`INSERT INTO pdpp_lifecycle_grants
      (grant_id, subject_id, client_id, ended_at, ending, instruction_id, accepted_at, effective_at)
      VALUES (?, 'owner-a', 'client-a', '2026-01-02T00:00:00Z', 'revoked', ?,
        '2026-01-02T00:00:00Z', '2026-01-02T00:00:00Z')`);
    insert.run("grant-one", "instruction-one");
    insert.run("grant-two", "instruction-two");
    const { assessOrdered } = grantLifecycleDependencies({
      authenticateConfidentialClient: async () => "client-a",
      clientMustAuthenticate: async () => true,
      onGrantEnded: async () => assert.fail("a report must not end a grant"),
    });
    const client = { kind: "confidential", clientId: "client-a" } as const;
    const report = {
      kind: "retained", instructionId: "instruction-one",
      reportedAt: "2026-01-03T00:00:00Z", retainedUntil: "2026-02-01T00:00:00Z",
      retentionBasis: "fixture basis",
    } as const;
    const first = await assessOrdered(["grant-one"], report, client, now);
    assert.ok("grants" in first);
    now += 2000;
    assert.deepEqual(await assessOrdered(["grant-one"], {
      retainedUntil: report.retainedUntil, reportedAt: report.reportedAt, retentionBasis: report.retentionBasis,
      instructionId: report.instructionId, kind: report.kind,
    }, client, now), first);
    const counts = async () => {
      const visible = await readOwnerGrantLifecycles(["grant-one", "grant-two"], scopeFor("owner-a"));
      return ["grant-one", "grant-two"].map((id) => visible.get(id)?.erasure?.exceptions.length);
    };
    assert.deepEqual(await counts(), [1, 0]);

    const different = await assessOrdered(["grant-one"], { ...report, retainedUntil: "2026-03-01T00:00:00Z" }, client, now);
    assert.ok("grants" in different);
    assert.deepEqual(await counts(), [2, 0]);

    // The first report again, after a correction, corrects the correction. Then it is the latest, and a repeat changes nothing.
    now += 1000;
    const back = await assessOrdered(["grant-one"], report, client, now);
    assert.ok("grants" in back);
    const answered = back.grants[0];
    assert.ok(answered && "assessed_at" in answered);
    assert.equal(answered.assessed_at, new Date(now).toISOString());
    const shown = (await readOwnerGrantLifecycles(["grant-one"], scopeFor("owner-a"))).get("grant-one")?.erasure?.exceptions;
    assert.deepEqual(shown?.at(-1)?.retained_until, shown?.at(0)?.retained_until);
    assert.deepEqual(await counts(), [3, 0]);
    now += 1000;
    assert.deepEqual(await assessOrdered(["grant-one"], report, client, now), back);
    assert.deepEqual(await counts(), [3, 0]);

    const other = { ...report, instructionId: "instruction-two" };
    const otherFirst = await assessOrdered(["grant-two"], other, client, now);
    assert.ok("grants" in otherFirst);
    now += 2000;
    assert.deepEqual(await assessOrdered(["grant-two"], other, client, now), otherFirst);
    assert.deepEqual(await counts(), [3, 1]);
  } finally {
    closeDb();
  }
});

test("lifecycle schema retains independent records across SQLite reopen and rejects mismatched bindings", () => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-lifecycle-store-"));
  const file = join(dir, "store.db");
  try {
    initDb(file);
    const db = getDb();
    db.prepare("INSERT INTO grants (grant_id, subject_id, client_id, grant_json, access_mode, issued_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run("grant-lifecycle", "owner-a", "client-a", "{}", "continuous", "2026-01-01T00:00:00Z");
    db.prepare(`INSERT INTO pdpp_lifecycle_grants
      (grant_id, subject_id, client_id, ended_at, ending, instruction_id, accepted_at, effective_at, first_returned_at, receipt_reported_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run("grant-lifecycle", "owner-a", "client-a", "2026-01-02T00:00:00Z", "revoked", "instruction-a",
        "2026-01-02T00:00:00Z", "2026-01-02T00:00:00Z", "2026-01-03T00:00:00Z", "2026-01-04T00:00:00Z");
    const retain = db.prepare(`INSERT INTO pdpp_lifecycle_retained_reports
      (report_id, instruction_id, subject_id, arrived_at, reported_at, retained_until) VALUES (?, ?, ?, ?, ?, ?)`);
    retain.run("report-a", "instruction-a", "owner-a", "2026-01-05T00:00:00Z", "2026-01-04T00:00:00Z", "unknown");
    retain.run("report-b", "instruction-a", "owner-a", "2026-01-06T00:00:00Z", "2026-01-04T00:00:00Z", "event:audit ends");
    assert.throws(() => retain.run("wrong-owner", "instruction-a", "owner-b", "2026-01-05T00:00:00Z", "2026-01-04T00:00:00Z", "unknown"));
    const digest = "a".repeat(64);
    const credential = db.prepare("INSERT INTO pdpp_lifecycle_credentials (token_digest, subject_id, client_id, token_kind) VALUES (?, ?, ?, ?)");
    credential.run(digest, "owner-a", "client-a", "access_token");
    const cover = db.prepare("INSERT INTO pdpp_lifecycle_credential_grants (token_digest, grant_id, subject_id, client_id) VALUES (?, ?, ?, ?)");
    cover.run(digest, "grant-lifecycle", "owner-a", "client-a");
    assert.throws(() => cover.run(digest, "grant-lifecycle", "owner-b", "client-a"));
    assert.throws(() => cover.run(digest, "grant-lifecycle", "owner-a", "client-b"));
    assert.throws(() => db.prepare("INSERT INTO pdpp_lifecycle_grants (grant_id, subject_id, client_id, ending) VALUES (?, ?, ?, ?)")
      .run("missing-time", "owner-a", "client-a", "revoked"));
    db.prepare("DELETE FROM grants WHERE grant_id = ?").run("grant-lifecycle");
    closeDb();
    initDb(file);
    const reread = getDb();
    assert.deepEqual(reread.prepare("SELECT first_returned_at, receipt_reported_at, completed_reported_at FROM pdpp_lifecycle_grants WHERE grant_id = ?")
      .get("grant-lifecycle"), { first_returned_at: "2026-01-03T00:00:00Z", receipt_reported_at: "2026-01-04T00:00:00Z", completed_reported_at: null });
    assert.deepEqual(reread.prepare("SELECT retained_until FROM pdpp_lifecycle_retained_reports WHERE instruction_id = ? ORDER BY arrived_at")
      .all("instruction-a"), [{ retained_until: "unknown" }, { retained_until: "event:audit ends" }]);
    assert.ok(reread.prepare("SELECT 1 FROM pdpp_lifecycle_credential_grants WHERE token_digest = ?").get(digest));
  } finally {
    closeDb();
    rmSync(dir, { force: true, recursive: true });
  }
});
test("SQLite keeps an explicit answer across reopen and does not let Keep undo Delete", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-ending-answer-"));
  const path = join(dir, "answer.sqlite");
  initDb(path);
  try {
    getDb().prepare(`INSERT INTO grants (grant_id, subject_id, client_id, grant_json, access_mode, issued_at, status)
      VALUES ('fixture-grant', 'owner-a', 'fixture-client', '{}', 'continuous', '2020-01-01T00:00:00Z', 'active')`).run();
    const owner = scopeFor("owner-a");
    const ids = { grantIds: ["fixture-grant"], packageIds: [] };
    await endAppAccess(owner, ids, { endedBy: "owner", ownerKeepGrantIds: ids.grantIds });
    closeDb();
    initDb(path);
    assert.equal((await readOwnerGrantLifecycles(ids.grantIds, owner)).get("fixture-grant")?.disposition, "keep");
    assert.equal((await readOwnerGrantLifecycles(ids.grantIds, scopeFor("owner-b"))).size, 0);
    await endAppAccess(owner, ids, { endedBy: "owner", ownerErasureSubjectId: "owner-a", ownerErasureGrantIds: ids.grantIds });
    await endAppAccess(owner, ids, { endedBy: "owner", ownerKeepGrantIds: ids.grantIds });
    const result = (await readOwnerGrantLifecycles(ids.grantIds, owner)).get("fixture-grant");
    assert.equal(result?.disposition, "delete");
    assert.ok(result?.erasure?.instruction_id);

    // Ended before the server kept this history: no row, and the owner's answer must still be saved.
    getDb().prepare(`INSERT INTO grants (grant_id, subject_id, client_id, grant_json, access_mode, issued_at, status)
      VALUES ('old-grant', 'owner-a', 'fixture-client', '{}', 'continuous', '2019-01-01T00:00:00Z', 'revoked')`).run();
    await endAppAccess(owner, { grantIds: ["old-grant"], packageIds: [] }, { endedBy: "owner", ownerKeepGrantIds: ["old-grant"] });
    const old = (await readOwnerGrantLifecycles(["old-grant"], owner)).get("old-grant");
    assert.deepEqual([old?.read_state, old?.ended_at, old?.disposition], ["unknown", null, "keep"]);

    // The kept answer can become a delete request, and one old permission never stops the rest of the action.
    getDb().prepare(`INSERT INTO grants (grant_id, subject_id, client_id, grant_json, access_mode, issued_at, status)
      VALUES ('live-grant', 'owner-a', 'fixture-client', '{}', 'continuous', '2020-01-01T00:00:00Z', 'active'),
             ('older-grant', 'owner-a', 'fixture-client', '{}', 'continuous', '2019-01-01T00:00:00Z', 'revoked')`).run();
    const all = ["old-grant", "older-grant", "live-grant"];
    await endAppAccess(owner, { grantIds: all, packageIds: [] },
      { endedBy: "owner", ownerErasureSubjectId: "owner-a", ownerErasureGrantIds: ["old-grant", "older-grant"] });
    const after = await readOwnerGrantLifecycles(all, owner);
    assert.equal(after.get("live-grant")?.read_state, "revoked");
    for (const id of ["old-grant", "older-grant"]) {
      const saved = after.get(id);
      assert.deepEqual([saved?.read_state, saved?.ended_at, saved?.disposition], ["unknown", null, "delete"]);
      assert.ok(saved?.erasure?.effective_at, "a request made now takes effect now");
    }
  } finally {
    closeDb();
    rmSync(dir, { force: true, recursive: true });
  }
});

test("grant revocation durably records the first ending in the same SQLite transaction", () => {
  initDb(":memory:");
  try {
    const db = getDb();
    const insert = db.prepare(`INSERT INTO grants (grant_id, subject_id, client_id, grant_json, access_mode, issued_at, expires_at, status)
      VALUES (?, 'owner-a', 'client-a', '{}', 'continuous', '2020-01-01T00:00:00Z', ?, ?)`);
    const end = db.prepare("UPDATE grants SET status = 'revoked' WHERE grant_id = ?");
    const history = db.prepare("SELECT ending, ended_at FROM pdpp_lifecycle_grants WHERE grant_id = ?");
    const past = "2021-01-01T00:00:00Z";
    insert.run("live", null, "active");
    insert.run("expired", past, "active");
    insert.run("legacy", null, "revoked");
    insert.run("rollback", null, "active");
    insert.run("invalid-clock", "not-an-instant", "active");
    end.run("live");
    const first = history.get("live") as { ending: string; ended_at: string } | undefined;
    assert.equal(first?.ending, "revoked");
    assert.ok(first && Number.isFinite(Date.parse(first.ended_at)));
    end.run("live");
    assert.deepEqual(history.get("live"), first);
    end.run("expired");
    assert.deepEqual(history.get("expired"), { ending: "expired", ended_at: past });
    end.run("legacy");
    assert.equal(history.get("legacy"), undefined);
    end.run("invalid-clock");
    assert.deepEqual(history.get("invalid-clock"), { ending: null, ended_at: null });
    assert.throws(() => db.transaction(() => { end.run("rollback"); throw new Error("fixture rollback"); })());
    assert.equal(history.get("rollback"), undefined);
    assert.deepEqual(db.prepare("SELECT status FROM grants WHERE grant_id = ?").get("rollback"), { status: "active" });
  } finally {
    closeDb();
  }
});

test("explicit compromise disable is owner-and-client bound and never ends the grant", async () => {
  initDb(":memory:");
  try {
    const db = getDb();
    const digest = "e".repeat(64);
    db.prepare("INSERT INTO pdpp_lifecycle_grants (grant_id, subject_id, client_id) VALUES ('held-grant', 'owner-a', 'client-a')").run();
    db.prepare("INSERT INTO pdpp_lifecycle_credentials (token_digest, subject_id, client_id, token_kind) VALUES (?, 'owner-a', 'client-a', 'access_token')").run(digest);
    db.prepare("INSERT INTO pdpp_lifecycle_credential_grants (token_digest, grant_id, subject_id, client_id) VALUES (?, 'held-grant', 'owner-a', 'client-a')").run(digest);
    assert.equal(await disableCompromisedLifecycleCredential(digest, scopeFor("owner-b"), "client-a"), false);
    assert.equal(await disableCompromisedLifecycleCredential(digest, scopeFor("owner-a"), "client-b"), false);
    const before = await lookupGrantLifecycleByCredentialDigest(digest);
    assert.ok(before);
    assert.equal(before.disabledAt, null);
    assert.equal(await disableCompromisedLifecycleCredential(digest, scopeFor("owner-a"), "client-a"), true);
    const after = await lookupGrantLifecycleByCredentialDigest(digest);
    assert.ok(after?.disabledAt);
    assert.deepEqual(after.grants, before.grants);
    assert.equal(await disableCompromisedLifecycleCredential(digest, scopeFor("owner-a"), "client-a"), true);
    assert.equal((await lookupGrantLifecycleByCredentialDigest(digest))?.disabledAt, after.disabledAt);
  } finally {
    closeDb();
  }
});

test("digest lookup keeps complete coverage and the retained erasure fact without product rows", async () => {
  initDb(":memory:");
  try {
    const db = getDb();
    const digest = "b".repeat(64);
    const first = "2026-01-02T00:00:00Z";
    const later = "2026-01-03T00:00:00Z";
    db.prepare("INSERT INTO pdpp_lifecycle_credentials (token_digest, subject_id, client_id, token_kind, disabled_at) VALUES (?, 'owner-a', 'client-a', 'refresh_token', ?)").run(digest, later);
    db.prepare("INSERT INTO pdpp_lifecycle_grants (grant_id, subject_id, client_id) VALUES ('b-no-proven-ending', 'owner-a', 'client-a')").run();
    db.prepare(`INSERT INTO pdpp_lifecycle_grants (grant_id, subject_id, client_id, ending, ended_at, instruction_id, accepted_at, effective_at)
      VALUES ('a-retained', 'owner-a', 'client-a', 'revoked', ?, 'instruction-r', ?, ?)`).run(first, first, first);
    const cover = db.prepare("INSERT INTO pdpp_lifecycle_credential_grants (token_digest, grant_id, subject_id, client_id) VALUES (?, ?, 'owner-a', 'client-a')");
    cover.run(digest, "b-no-proven-ending");
    cover.run(digest, "a-retained");
    assert.equal(await lookupGrantLifecycleByCredentialDigest("not a valid digest"), undefined);
    assert.equal(await lookupGrantLifecycleByCredentialDigest("c".repeat(64)), undefined);
    const bound = await lookupGrantLifecycleByCredentialDigest(digest);
    assert.ok(bound);
    assert.equal(bound.clientId, "client-a");
    assert.equal(bound.disabledAt, later);
    assert.deepEqual(bound.grants.map(({ grantId, readState, endedAt }) => [grantId, readState, endedAt]),
      [["a-retained", "revoked", first], ["b-no-proven-ending", "unknown", null]]);
    assert.deepEqual(bound.grants[0]?.instruction, { instructionId: "instruction-r", acceptedAt: first,
      effectiveAt: first, firstReturnedAt: null, receiptReportedAt: null, completedReportedAt: null });
  } finally {
    closeDb();
  }
});

test("an owner reads each recorded deletion stage of their own grants, and never another person's", async () => {
  initDb(":memory:");
  try {
    const db = getDb();
    const at = (day: number) => `2026-01-0${day}T00:00:00Z`;
    const add = db.prepare(`INSERT INTO pdpp_lifecycle_grants (grant_id, subject_id, client_id, ending, ended_at, instruction_id,
      accepted_at, effective_at, first_returned_at, receipt_reported_at, completed_reported_at)
      VALUES (?, ?, 'client-a', 'revoked', ?, ?, ?, ?, ?, ?, ?)`);
    add.run("requested", "owner-a", at(1), "i-requested", at(1), at(1), null, null, null);
    add.run("sent", "owner-a", at(1), "i-sent", at(1), at(1), at(2), null, null);
    add.run("received", "owner-a", at(1), "i-received", at(1), at(1), at(2), at(3), null);
    add.run("kept", "owner-a", at(1), "i-kept", at(1), at(1), at(2), at(3), null);
    add.run("completed", "owner-a", at(1), "i-completed", at(1), at(1), at(2), at(3), at(4));
    add.run("ended", "owner-a", at(1), null, null, null, null, null, null);
    add.run("other-person", "owner-b", at(1), "i-other", at(1), at(1), null, null, null);
    db.prepare(`INSERT INTO pdpp_lifecycle_retained_reports (report_id, instruction_id, subject_id, arrived_at, reported_at,
      retained_until, retention_basis, retention_scope) VALUES ('r', 'i-kept', 'owner-a', ?, ?, 'event: audit closes', 'tax law', 'invoices')`).run(at(5), at(4));
    const ids = ["requested", "sent", "received", "kept", "completed", "ended", "other-person", "no-record"];
    const read = await readOwnerGrantLifecycles(ids, scopeFor("owner-a"));
    assert.deepEqual(Object.fromEntries([...read].map(([id, { erasure }]) => [id, erasure && erasure.latest_stage])), {
      completed: "completion_reported", ended: null, kept: "exception_reported", received: "receipt_reported", requested: "requested", sent: "sent",
    });
    assert.deepEqual(read.get("kept"), {
      read_state: "revoked",
      ended_at: at(1),
      ended_by: null,
      ended_reason: null,
      disposition: "delete",
      erasure: {
        instruction_id: "i-kept", requested_at: at(1), effective_at: at(1), sent_at: at(2), receipt_reported_at: at(3),
        completion_reported_at: null, receipt_recorded_at: null, completion_recorded_at: null,
        deletion_due_by: "2026-02-02T00:00:00.000Z", latest_stage: "exception_reported",
        exceptions: [{
          reported_at: at(4), received_at: at(5), retained_until: { kind: "event", value: "audit closes" },
          retention_basis: "tax law", retention_scope: "invoices",
        }],
      },
    });
    assert.equal((await readOwnerGrantLifecycles([], scopeFor("owner-a"))).size, 0);
  } finally {
    closeDb();
  }
});
