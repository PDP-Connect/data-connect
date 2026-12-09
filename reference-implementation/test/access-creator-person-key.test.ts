// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { approveGrant } from "../server/auth.ts";
import { getDb } from "../server/db.ts";
import { closeStorage, openStorage, seedBase, startReviewedConsent } from "./helpers/auth-kill-fixture.ts";

test("SQLite: a paused owner cannot approve until their own access resumes", async () => {
  const spec = { backend: "sqlite" as const, sqlitePath: ":memory:" };
  await openStorage(spec);
  try {
    await seedBase();
    const reviewed = await startReviewedConsent(spec);
    const owner = "owner_local";
    const db = getDb();
    // This fixture only changes the test person's own state.
    db.prepare(
      `INSERT INTO people(person_id, subject_id, name, verifier_json, is_admin, created_at, paused_at)
       VALUES (?, ?, 'Fixture owner', NULL, 1, ?, ?)`
    ).run(randomUUID(), owner, Date.now(), Date.now());
    const approve = () => approveGrant(reviewed.deviceCode, owner, { approval_review_revision: reviewed.reviewRevision });
    await assert.rejects(approve, { code: "person_cannot_approve" });
    assert.equal(
      db.prepare("SELECT status FROM pending_consents WHERE device_code = ?").get<{ status: string }>(reviewed.deviceCode)?.status,
      "pending"
    );
    assert.equal(db.prepare("SELECT grant_id FROM grants WHERE subject_id = ?").get(owner), undefined);

    db.prepare("UPDATE people SET paused_at = NULL WHERE subject_id = ?").run(owner);
    const approved = await approve();
    assert.ok(approved.grant.grant_id);
  } finally {
    await closeStorage(spec);
  }
});
