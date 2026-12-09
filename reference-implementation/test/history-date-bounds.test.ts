// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { historyBounds, historyDates, type HistoryInput } from "../lib/history-query.ts";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { personScopeFromCheckedSubject, systemScope } from "../server/person-scope.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";

const input = {first:"1970-01-01",last:"2026-11-29",offset:120,days:7};

test("history bounds use UTC for an unknown numeric zone and prefer a reported named zone", () => {
  for (const offset of [-800, -721, 840.5, 841]) {
    const day = "2026-03-08";
    assert.deepEqual(historyBounds({ ...input, day, offset }), ["2026-03-08T00:00:00.000Z", "2026-03-09T00:00:00.000Z"]);
    assert.deepEqual(historyBounds({ ...input, day, offset, time_zone: "America/Los_Angeles" }),
      ["2026-03-08T08:00:00.000Z", "2026-03-09T07:00:00.000Z"]);
  }
});

test("SQLite discovery preserves active-day pages, gaps and global first day", async () => {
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

async function writerFormats(backend: "sqlite" | "postgres", databaseUrl?: string) {
  const {writeSqliteRunHistoryForSpineEventOn,writePostgresRunHistoryForSpineEvent}=await import("../server/stores/run-history-writer.ts");
  const pg=await import("pg");
  const pool=databaseUrl ? new pg.default.Pool({connectionString:databaseUrl}) : null;
  const client=pool ? await pool.connect() : null;
  const formats=[backend==="sqlite"?"2026-11-28 22:00:00":"2026-11-28 14:00:00","2026-11-28T22:00:00.000Z","2026-11-29T12:00:00+14:00","2026-11-28T10:00:00-12:00",
    backend==="sqlite"?"2026-11-29 22:00:00":"2026-11-29 14:00:00","2026-11-29T22:00:00.000Z","2026-11-30T12:00:00+14:00","2026-11-29T10:00:00-12:00",backend==="sqlite"?"2440587.5":"epoch"];
  try {
    if(client) await client.query("SET TIME ZONE 'America/Los_Angeles'");
    for(const [index,occurredAt] of formats.entries()) {
      const connection=`format-${index}`;
      const event={actorType:"runtime",connectorId:"mail",connectorInstanceId:connection,data:{},eventType:"run.started",occurredAt,runId:connection,status:"started"};
      if(client) await writePostgresRunHistoryForSpineEvent(systemScope("test run-history write"), client,event);
      else writeSqliteRunHistoryForSpineEventOn(systemScope("test run-history write"), event,getDb());
      const rows=client ? (await client.query("SELECT started_at FROM run_history WHERE run_id=$1",[connection])).rows : getDb().prepare("SELECT started_at FROM run_history WHERE run_id=?").all(connection);
      assert.equal((rows[0] as {started_at:string}).started_at,occurredAt,"the real writer preserves the admitted string");
    }
    if(client) {
      assert.equal((await client.query("SHOW TimeZone")).rows[0].TimeZone,"America/Los_Angeles");
      const types=(await client.query("SELECT data_type FROM information_schema.columns WHERE table_name='run_history' AND column_name IN ('started_at','completed_at')")).rows;
      assert.deepEqual(types.map(row=>row.data_type),["text","text"]);
    } else {
      const types=getDb().prepare("PRAGMA table_info(run_history)").all() as {name:string;type:string}[];
      assert.deepEqual(types.filter(row=>["started_at","completed_at"].includes(row.name)).map(row=>row.type),["TEXT","TEXT"]);
    }
    for(let index=0;index<formats.length;index++) {
      const request={first:index===8?"1970-01-01":"2026-11-29",last:index===8?"1970-01-01":"2026-11-29",offset:index===8?0:120};
      const query=client ? async(sql:string,values:unknown[])=>client.query(sql,values) : undefined;
      const page=await historyDates(request,backend,query,"FROM run_history","coalesce(completed_at, started_at)","connector_instance_id = ?",[`format-${index}`]);
      assert.equal(page.empty,index>=4&&index<8,`${backend} format ${formats[index]}`);
      if(index<4) {
        const before=await historyDates({...request,before:"2026-11-29"},backend,query,"FROM run_history","coalesce(completed_at, started_at)","connector_instance_id = ?",[`format-${index}`]);
        assert.equal(before.empty,true);
      }
    }
    const {readSyncHistory}=await import("../lib/sync-history.ts");
    // History lists only runs of connections the reading person owns.
    const seed=["INSERT INTO connectors(connector_id, manifest, created_at) VALUES ('mail','{}','2026-11-01T00:00:00.000Z') ON CONFLICT DO NOTHING",
      "INSERT INTO connector_instances(connector_instance_id, owner_subject_id, connector_id, display_name, source_kind, source_binding_key, created_at, updated_at) VALUES ('equal-account','owner_local','mail','Mail','account','equal-account','2026-11-01T00:00:00.000Z','2026-11-01T00:00:00.000Z')"];
    for(const sql of seed) { if(client) await client.query(sql); else getDb().prepare(sql).run(); }
    for(let index=0;index<3;index++) {
      const event={actorType:"runtime",connectorId:"mail",connectorInstanceId:"equal-account",data:{},eventType:"run.completed",occurredAt:"2026-11-28T22:30:00.000Z",runId:`equal-${index}`,status:"succeeded"};
      if(client) await writePostgresRunHistoryForSpineEvent(systemScope("test run-history write"), client,event);
      else writeSqliteRunHistoryForSpineEventOn(systemScope("test run-history write"), event,getDb());
    }
    const query=client ? async(sql:string,values:unknown[])=>client.query(sql,values) : undefined;
    const seen:string[]=[];
    let cursor:string|undefined;
    for(let index=0;index<3;index++) {
      const page=await readSyncHistory({first:"2026-11-29",last:"2026-11-29",day:"2026-11-29",offset:120,connection_id:"equal-account",scope:personScopeFromCheckedSubject("owner_local", "owner_session"),limit:1,...(cursor ? {cursor} : {})},backend,query);
      assert.equal(page.mode,"syncs");
      assert.equal(page.data.length,1);
      if(page.mode!=="syncs")throw Error("mode");
      seen.push(page.data[0]!.id!);
      cursor=page.next_cursor??undefined;
      assert.equal(page.has_more,index<2);
    }
    assert.deepEqual(seen,["equal-2","equal-1","equal-0"]);

    for (const [id, at, day, time_zone, offset] of [
      ["spring", "2026-03-09T03:30:00.000Z", "2026-03-08", "America/New_York", -300],
      ["fall", "2026-11-01T07:30:00.000Z", "2026-11-01", "America/Los_Angeles", -480],
      ["past-midnight", "2026-03-08T07:55:00.000Z", "2026-03-07", "America/Los_Angeles", -480],
      ["unknown-west", "2026-03-11T00:05:00.000Z", "2026-03-11", undefined, -800],
      ["unknown-east", "2026-03-12T23:55:00.000Z", "2026-03-12", undefined, 841],
    ] as const) {
      const event = { actorType:"runtime", connectorId:"mail", connectorInstanceId:"equal-account",
        data:{}, eventType:"run.completed", occurredAt:at, runId:id, status:"succeeded" };
      if (client) await writePostgresRunHistoryForSpineEvent(systemScope("test run-history write"), client,event);
      else writeSqliteRunHistoryForSpineEventOn(systemScope("test run-history write"), event,getDb());
      const range = { first:day, last:day, offset, ...(time_zone ? { time_zone } : {}),
        connection_id:"equal-account", subject_id:"owner_local", scope:personScopeFromCheckedSubject("owner_local", "owner_session") };
      const days = await readSyncHistory({...range, days:1},backend,query);
      assert.equal(days.mode,"days");
      assert.equal(days.data[0]?.last_at,at);
      assert.equal(days.data[0]?.day,day);
      const detail = await readSyncHistory({...range, day},backend,query);
      assert.equal(detail.mode,"syncs");
      if (detail.mode !== "syncs" || days.mode !== "days") throw Error("mode");
      assert.deepEqual(detail.data.map(row => [row.id, row.at]), [[id, at]]);
      assert.equal(detail.data[0]?.at, days.data[0]?.last_at);
    }
  } finally {client?.release();await pool?.end();}
}

test("SQLite writers preserve supported noncanonical text and history discovers each local-day edge",async()=>{
  initDb();try{await writerFormats("sqlite");}finally{closeDb();}
});
test("PostgreSQL text writers and history day edges work in a non-UTC session",{skip:configuredPostgresTestUrl?false:"PDPP_TEST_POSTGRES_URL unset"},async()=>{
  const {randomUUID}=await import("node:crypto");
  const {withTemporaryPostgresDatabase}=await import("./helpers/postgres-temp-database.ts");
  const {initPostgresStorage,closePostgresStorage}=await import("../server/postgres-storage.ts");
  await withTemporaryPostgresDatabase({connectionString:configuredPostgresTestUrl!,databaseName:`dc_followups_${randomUUID().replaceAll("-","")}`,closeConnections:closePostgresStorage},async databaseUrl=>{
    await initPostgresStorage({backend:"postgres",databaseUrl});
    await writerFormats("postgres",databaseUrl);
  });
});
