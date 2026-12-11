// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { closeDb, getDb, initDb } from "../../../server/db.ts";
import { runFirstInviteCheck } from "../../../server/people-upgrade.ts";
import { createPeopleStore } from "../../../server/stores/people-store.ts";

initDb(":memory:");
const db = getDb();
db.exec("CREATE TEMP TABLE fence_probe (value TEXT)");
const people = createPeopleStore();
const admin = await people.adoptInstallOwner("owner_local");
await assert.rejects(runFirstInviteCheck(people, admin, "ada", {
  async checkpoint(step) {
    if (step !== "checked") return;
    await Promise.resolve();
    db.prepare("INSERT INTO fence_probe VALUES (?)").run("failed");
    throw new Error("rollback fence");
  },
}), /rollback fence/);
const outcome = await runFirstInviteCheck(people, admin, "ada", {
  async checkpoint(step) {
    if (step !== "checked") return;
    await Promise.resolve();
    db.prepare("INSERT INTO fence_probe VALUES (?)").run("successful");
    db.prepare("INSERT INTO owner_sessions(id_hash, session_id, subject_id, label, created_at, expires_at, last_seen_at) VALUES('late', 'late', 'stray', 'late', 1, 4000000000, 1)").run();
  },
});
assert.equal(outcome.kind, "ok");
if (outcome.kind === "ok") assert.equal(outcome.invitingAllowed, false);
db.prepare("DELETE FROM owner_sessions WHERE id_hash = 'late'").run();
await assert.rejects(runFirstInviteCheck(people, admin, "ada", {
  checkpoint(step) {
    if (step === "checked") db.prepare("UPDATE people SET is_admin = 0 WHERE subject_id = ?").run(admin.subjectId);
  },
}), /person_inactive/);
db.prepare("UPDATE people SET is_admin = 1 WHERE subject_id = ?").run(admin.subjectId);
const passed = await runFirstInviteCheck(people, admin, "ada", {
  checkpoint(step) {
    if (step === "checked") db.prepare("INSERT INTO fence_probe VALUES (?)").run("passed");
  },
});
assert.equal(passed.kind === "ok" && passed.invitingAllowed, true);
console.log(JSON.stringify(db.prepare("SELECT value FROM fence_probe ORDER BY value").all()));
closeDb();
