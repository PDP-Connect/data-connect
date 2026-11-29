// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { historyDates, type HistoryInput } from "../lib/history-query.ts";

const input = {first:"1970-01-01",last:"2026-11-29",offset:120,days:7};
test("date discovery binds the requested first, last and exclusive before on PostgreSQL", async () => {
  const calls: {sql:string;values:unknown[]}[]=[];
  await historyDates({...input,before:"2026-11-25"}, "postgres", async (sql,values) => {
    calls.push({sql,values});
    return {rows: sql.includes("MIN(") ? [{first_at:"2026-11-01T00:00:00Z"}] : []};
  }, "FROM run_history", "coalesce(completed_at, started_at)", "connector_instance_id = ?", ["account"]);
  const discovery=calls.find(call=>call.sql.includes("SELECT DISTINCT"))!;
  assert.match(discovery.sql, /coalesce\(completed_at, started_at\) >= \$2/);
  assert.match(discovery.sql, /coalesce\(completed_at, started_at\) < \$3/);
  assert.match(discovery.sql, /coalesce\(completed_at, started_at\) < \$4/);
  assert.deepEqual(discovery.values, ["account","1969-12-31T22:00:00.000Z","2026-11-29T22:00:00.000Z","2026-11-24T22:00:00.000Z"]);
});

test("bounded SQLite discovery preserves active-day pages, gaps and global first day", async () => {
  initDb();
  try {
    const db=getDb();
    db.exec("CREATE TEMP TABLE followup_dates(at TEXT, account TEXT)");
    for(const day of [1,2,3,4,5,8,12,13,14,18,20,23,25,27,28])
      db.prepare("INSERT INTO followup_dates VALUES (?,?)").run(`2026-11-${String(day).padStart(2,"0")}T23:30:00.000Z`,"chosen");
    db.prepare("INSERT INTO followup_dates VALUES (?,?)").run("2026-01-01T00:00:00Z","other");
    const all=db.prepare("SELECT DISTINCT date(at, '120 minutes') AS day FROM followup_dates WHERE account = ? ORDER BY day DESC").all("chosen") as {day:string}[];
    for(const patch of [{},{before:"2026-11-20"},{first:"2026-11-10",last:"2026-11-22"},{before:"2026-01-01"}]) {
      const request:HistoryInput={...input,...patch};
      const eligible=all.filter(row=>row.day>=request.first&&row.day<=request.last&&(!request.before||row.day<request.before));
      const selected=eligible.slice(0,7);
      const result=await historyDates(request,"sqlite",undefined,"FROM followup_dates","at","account = ?",["chosen"]);
      assert.deepEqual(result,{empty:selected.length===0,input:{...request,first:selected.at(-1)?.day??request.last,last:selected[0]?.day??request.last},dates:{first_day:all.at(-1)?.day??null,before_day:eligible.length>selected.length?selected.at(-1)?.day??null:null}});
    }
  } finally { closeDb(); }
});
