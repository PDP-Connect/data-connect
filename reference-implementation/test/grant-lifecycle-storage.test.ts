// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { closeDb, getDb, initDb } from "../server/db.ts";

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
