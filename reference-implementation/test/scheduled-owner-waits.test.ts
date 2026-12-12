// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { readScheduledOwnerWaits, SCHEDULED_OWNER_WAIT_EVENT } from "../lib/scheduled-owner-waits.ts";
import { personScopeFromCheckedSubject } from "../server/person-scope.ts";

function fixture() {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE people (person_id TEXT PRIMARY KEY);
    INSERT INTO people VALUES ('a'), ('b');
    CREATE TABLE connector_instances (connector_instance_id TEXT PRIMARY KEY, owner_subject_id TEXT);
    CREATE TABLE run_history (id INTEGER PRIMARY KEY, connector_instance_id TEXT, run_id TEXT, trigger_kind TEXT, started_at TEXT, completed_at TEXT);
    CREATE TABLE spine_events (connector_instance_id TEXT, run_id TEXT, event_type TEXT);`);
  let n = 0;
  const run = (connection: string, kind: string, waited: boolean) => {
    n += 1;
    const at = `2026-12-01T00:${String(n).padStart(2, "0")}:00Z`;
    db.prepare("INSERT INTO run_history VALUES (?, ?, ?, ?, ?, ?)").run(n, connection, `run-${n}`, kind, at, at);
    if (waited) db.prepare("INSERT INTO spine_events VALUES (?, ?, ?)").run(connection, `run-${n}`, SCHEDULED_OWNER_WAIT_EVENT);
  };
  const query = async (sql: string, values: unknown[]) => ({ rows: db.prepare(sql).all(...(values as string[])) as unknown[] });
  return { db, run, query };
}

const person = (id: string) => personScopeFromCheckedSubject(id, "owner_session");

test("only the last three scheduled syncs count, a finished one resets the streak, and only the owner's connections return", async () => {
  const { db, run, query } = fixture();
  for (const [id, owner] of [["waits", "a"], ["reset", "a"], ["two", "a"], ["other", "b"], ["manual", "a"]] as const)
    db.prepare("INSERT INTO connector_instances VALUES (?, ?)").run(id, owner);
  // Old finished run, then three waits: flagged.
  run("waits", "scheduled", false);
  for (let i = 0; i < 3; i++) run("waits", "scheduled", true);
  // Three waits, then one finished scheduled sync: not flagged.
  for (let i = 0; i < 3; i++) run("reset", "scheduled", true);
  run("reset", "scheduled", false);
  // Only two scheduled runs: not flagged.
  for (let i = 0; i < 2; i++) run("two", "scheduled", true);
  // Another person's connection with three waits: never returned to person a.
  for (let i = 0; i < 3; i++) run("other", "scheduled", true);
  // Manual runs between scheduled waits do not break the streak.
  run("manual", "scheduled", true);
  run("manual", "manual", false);
  run("manual", "scheduled", true);
  run("manual", "scheduled", true);

  const ids = ["waits", "reset", "two", "other", "manual"];
  assert.deepEqual(await readScheduledOwnerWaits(person("a"), ids, "sqlite", query), ["manual", "waits"]);
  assert.deepEqual(await readScheduledOwnerWaits(person("b"), ids, "sqlite", query), ["other"]);
});
