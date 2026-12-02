// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { closeDb, getDb, initDb } from "../../../server/db.ts";
import { createPeopleStore } from "../../../server/stores/people-store.ts";

initDb(":memory:");
const db = getDb();
db.exec("CREATE TEMP TABLE fence_probe (value TEXT)");
let entered!: () => void;
let release!: () => void;
const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
const released = new Promise<void>((resolve) => { release = resolve; });
const fence = createPeopleStore().withPeopleWriteFence(["people"], async () => {
  entered();
  await released;
  throw new Error("rollback fence");
});
await enteredPromise;
db.prepare("INSERT INTO fence_probe VALUES (?)").run("survives");
release();
try { await fence; } catch (error) {
  if (!(error instanceof Error) || error.message !== "rollback fence") throw error;
}
const rows = db.prepare("SELECT value FROM fence_probe").all();
console.log(JSON.stringify(rows));
closeDb();
