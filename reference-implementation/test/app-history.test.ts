// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { closeDb, getDb, initDb } from "../server/db.ts";
import { closePostgresStorage, getPostgresPool, initPostgresStorage, postgresQuery, postgresQueryWithoutJit } from "../server/postgres-storage.ts";
import { withTemporaryPostgresDatabase } from "./helpers/postgres-temp-database.ts";
import { readAppHistory, readAppLastReads, readRecentAppRecords } from "../lib/app-history.ts";
import { CONSOLE_OWNER_CLIENT_ID, INTERNAL_OWNER_CLIENT_IDS, isInternalOwnerClient, LEGACY_POLYFILL_OWNER_CLIENT_ID } from "../server/reference-local-defaults.ts";
import { postgresListAppAccess } from "../lib/postgres-spine.ts";
import { configuredPostgresTestUrl } from "./helpers/postgres-test-urls.ts";
type Write = (sql: string, values: unknown[]) => Promise<unknown>;
async function fixture(write: Write) {
  await write(`INSERT INTO oauth_clients(client_id,registration_mode,token_endpoint_auth_method,metadata_json,created_at,updated_at)
    VALUES ('app','dynamic','none',?,'2026-11-24T00:00:00.000Z','2026-11-24T00:00:00.000Z')`, [JSON.stringify({client_name:"Test app",redirect_uris:["https://app.example/return"]})]);
  let seq = 0;
  for (const [type, shape, source, count, error] of [
    ["disclosure.served", "record_list", "mail", 20, null],
    ["disclosure.served", "record_detail", "mail", null, null],
    ["disclosure.served", "search", null, 12, null],
    ["disclosure.served", "schema", "mail", null, null],
    ["disclosure.served", "stream_list", "mail", null, null],
    ["query.rejected", "record_list", "mail", null, "grant_revoked"],
    ["query.rejected", "record_list", "mail", null, "invalid_request"],
    ["consent.approved", null, "mail", null, null],
    ["consent.denied", null, null, null, null],
    ["grant.revoked", null, "mail", null, null],
  ]) {
    seq++;
    await write(`INSERT INTO spine_events(event_id,event_seq,event_type,occurred_at,recorded_at,scenario_id,trace_id,
      actor_type,actor_id,subject_id,object_type,object_id,status,client_id,source_kind,source_id,data_json,version)
      VALUES (?, ?, ?, ?, ?, 'test', ?, 'client', 'app', 'owner', 'query', 'q', 'succeeded', 'app', 'connector', ?, ?, '1')`,
      [`event_${seq}`, seq, type, "2026-11-24T23:30:00.000Z", "2026-11-24T23:30:00.000Z", `trace_${seq}`, source,
      JSON.stringify({ query_shape: shape, ...(count !== null ? { record_count: count } : {}), ...(error ? { error: { code: error } } : {}) })]);
  }
  await write(`INSERT INTO spine_events(event_id,event_seq,event_type,occurred_at,recorded_at,scenario_id,trace_id,actor_type,actor_id,subject_id,object_type,object_id,status,client_id,source_kind,source_id,stream_id,data_json,version)
    SELECT 'schema_second',98,event_type,occurred_at,recorded_at,scenario_id,'schema_second',actor_type,actor_id,subject_id,object_type,object_id,status,client_id,source_kind,'another_source','another_kind',data_json,version FROM spine_events WHERE event_id='event_4'`,[]);
  await write("UPDATE spine_events SET connector_instance_id='mail_account' WHERE event_id IN ('event_1','event_2')",[]);
  await write(`INSERT INTO spine_events(event_id,event_seq,event_type,occurred_at,recorded_at,scenario_id,trace_id,actor_type,actor_id,subject_type,subject_id,object_type,object_id,status,request_id,grant_id,run_id,source_kind,source_id,client_id,stream_id,token_id,interaction_id,data_json,version,connector_instance_id) SELECT 'event_12',12,event_type,occurred_at,recorded_at,scenario_id,'trace_12',actor_type,actor_id,subject_type,subject_id,object_type,object_id,status,request_id,grant_id,run_id,source_kind,NULL,client_id,stream_id,token_id,interaction_id,?,version,connector_instance_id FROM spine_events WHERE event_id='event_1'`,[JSON.stringify({query_shape:"field_window",record_count:5})]);
  await write(`INSERT INTO spine_events(event_id,event_seq,event_type,occurred_at,recorded_at,scenario_id,trace_id,
    actor_type,actor_id,subject_id,object_type,object_id,status,client_id,data_json,version)
    VALUES ('foreign', 11, 'disclosure.served', '2026-11-24T23:30:00.000Z','2026-11-24T23:30:00.000Z','test','foreign','client','other','foreign','query','q','succeeded','foreign','{}','1')`, []);
}
async function check(backend: "sqlite" | "postgres") {
  const write: Write = backend === "sqlite" ? async (sql,values) => getDb().prepare(sql).run(...values) : async (sql,values) => {let i=0; return postgresQuery(sql.replaceAll("?",()=>`$${++i}`), values);};
  await write(`INSERT INTO spine_events(event_id,event_seq,event_type,occurred_at,recorded_at,scenario_id,trace_id,actor_type,actor_id,subject_id,object_type,object_id,status,client_id,data_json,version)
    VALUES ('console',99,'grant.issued','2026-11-24T23:30:00.000Z','2026-11-24T23:30:00.000Z','test','console','client','console','owner','grant','g','succeeded','dataconnect-console','{}','1')`,[]);
  const input = { first: "2026-11-25", last: "2026-11-25", offset: 120 };
  const result = await readAppHistory("owner", input, backend);
  assert.equal(result.mode, "days");
  if (result.mode !== "days") throw new Error("wrong mode");
  assert.equal(result.data.length, 1);
  assert.equal(result.identities[0]?.client_name,"Test app");
  assert.equal(result.identities[0]?.return_host,"app.example");
  assert.equal(result.data[0]?.reads, 4);
  assert.equal(result.data[0]?.permission_refusals, 1);
  assert.equal(result.data[0]?.across_sources, 1);
  assert.equal(result.data[0]?.sources[0]?.reads, 3);
  assert.equal(result.data[0]?.sources[0]?.records, 25);
  assert.equal(result.data[0]?.sources[0]?.last_at, "2026-11-24T23:30:00.000Z");
  assert.equal(result.changes.length, 3);
  const dates = await readAppHistory("owner",{...input,first:"1970-01-01",days:7},backend);
  assert.equal(dates.first_day,"2026-11-25");
  assert.equal(dates.before_day,null);
  assert.equal((await readAppHistory("owner",{...input,first:"1970-01-01",days:7,before:"2026-11-25"},backend)).data.length,0);
  const west = await readAppHistory("owner", { ...input, first: "2026-11-24", last: "2026-11-24", offset: -360 }, backend);
  assert.equal(west.data.length, 1);
  const page = await readAppHistory("owner", { ...input, day: input.first, client_ids: ["app"], limit: 3 }, backend);
  assert.equal(page.mode, "reads");
  assert.equal(page.has_more, true);
  if (page.mode !== "reads") throw new Error("wrong mode");
  assert.equal(page.data.length, 3);
  assert.equal(page.data.filter(row => row.refused).length, 2);
  const next = await readAppHistory("owner", { ...input, day: input.first, client_ids: ["app"], limit: 5, ...(page.next_cursor ? { cursor: page.next_cursor } : {}) }, backend);
  assert.equal(next.data.length, 3);
  if(next.mode!=="reads")throw Error("mode");
  assert.equal(next.discovery?.reduce((n,row)=>n+(row.occurrences ?? 0),0),3);
  assert.equal(next.discovery?.filter(row=>row.shape==="schema").length,1);
  assert.equal(next.has_more, false);
  assert.equal((await readAppHistory("owner", { ...input, client_ids: ["foreign"] }, backend)).data.length, 0);
  const scoped = await readAppHistory("owner", { ...input, connection_id: "mail_account" }, backend);
  if (scoped.mode !== "days") throw new Error("wrong mode");
  assert.equal(scoped.data[0]?.reads, 3);
  await write("UPDATE spine_events SET connector_instance_id=NULL, occurred_at='2026-11-24T23:35:00.000Z' WHERE event_id='event_2'",[]);
  await write("UPDATE spine_events SET occurred_at='2026-11-24T23:40:00.000Z' WHERE event_id='event_3'",[]);
  const clocks=await readAppHistory("owner",input,backend);
  if(clocks.mode!=="days")throw Error("mode");
  assert.equal(clocks.data[0]?.last_at,"2026-11-24T23:40:00.000Z");
  assert.equal(clocks.data[0]?.sources.find(source=>source.connection_id==="mail_account")?.last_at,"2026-11-24T23:30:00.000Z");
  assert.equal(clocks.data[0]?.sources.find(source=>source.source_id==="mail" && !source.connection_id)?.last_at,"2026-11-24T23:35:00.000Z");
  await write(`INSERT INTO oauth_clients(client_id,registration_mode,token_endpoint_auth_method,metadata_json,created_at,updated_at)
    VALUES ('second_app','dynamic','none',?,'2026-11-01T00:00:00.000Z','2026-11-01T00:00:00.000Z')`, [JSON.stringify({client_name:"Second app"})]);
  for (let n = 0; n < 12; n++) {
    const at = `2026-11-${String(1 + n * 2).padStart(2,"0")}T12:00:00.000Z`;
    await write(`INSERT INTO spine_events(event_id,event_seq,event_type,occurred_at,recorded_at,scenario_id,trace_id,
      actor_type,actor_id,subject_id,object_type,object_id,status,client_id,source_kind,source_id,data_json,version)
      VALUES (?, ?, 'disclosure.served', ?, ?, 'test', ?, 'client', 'app', 'owner', 'query', 'q', 'succeeded', ?, 'connector', ?, ?, '1')`,
      [`paged_${n}`, 1000+n, at, at, `paged_trace_${n}`, n % 3 ? "app" : "second_app", n % 2 ? "mail" : "calendar", JSON.stringify({query_shape:"record_list",record_count:n})]);
  }
  for (const [id, seq, at, source] of [["cross_old", 2000, "2026-11-02T12:00:00.000Z", "old_source"], ["cross_new", 2001, "2026-11-24T12:00:00.000Z", "new_source"]] as const) {
    await write(`INSERT INTO spine_events(event_id,event_seq,event_type,occurred_at,recorded_at,scenario_id,trace_id,
      actor_type,actor_id,subject_id,object_type,object_id,status,client_id,source_kind,source_id,data_json,version)
      VALUES (?, ?, 'grant.issued', ?, ?, 'test', 'cross_day', 'client', 'app', 'owner', 'grant', 'g', 'succeeded', 'app', 'connector', ?, '{}', '1')`, [id,seq,at,at,source]);
  }
  const range = {first:"1970-01-01",last:"2026-11-30",offset:0};
  await write(`INSERT INTO spine_events(event_id,event_seq,event_type,occurred_at,recorded_at,scenario_id,trace_id,
    actor_type,actor_id,subject_id,object_type,object_id,status,client_id,source_kind,source_id,data_json,version)
    VALUES ('fall_read', 1999, 'disclosure.served', ?, ?, 'test', 'fall_read',
      'client', 'app', 'owner', 'query', 'q', 'succeeded', 'app', 'connector', 'calendar', ?, '1')`,
    ["2026-11-01T07:30:00.000Z", "2026-11-01T07:30:00.000Z", JSON.stringify({query_shape:"record_list"})]);
  const fall = { first:"2026-11-01", last:"2026-11-01", offset:-480, time_zone:"America/Los_Angeles", client_ids:["app"] };
  const fallDays = await readAppHistory("owner", {...fall, days:1}, backend);
  if (fallDays.mode !== "days") throw Error("mode");
  assert.equal(fallDays.data[0]?.day, "2026-11-01");
  assert.equal(fallDays.data[0]?.reads, 1);
  const fallDetail = await readAppHistory("owner", {...fall, day:"2026-11-01"}, backend);
  if (fallDetail.mode !== "reads") throw Error("mode");
  assert.deepEqual(fallDetail.data.map(row=>row.id), ["fall_read"]);

  const full = await readAppHistory("owner",range,backend);
  if (full.mode !== "days") throw Error("mode");
  const queryCalls: {sql:string; values:unknown[]}[] = [];
  const query = async (sql:string, values:unknown[]) => { queryCalls.push({sql,values:[...values]}); return postgresQuery(sql,values); };
  const first = await readAppHistory("owner",{...range,days:7},backend,backend === "postgres" ? query : undefined);
  if (first.mode !== "days") throw Error("mode");
  const occupied = [...new Set([...full.data.map(row=>row.day), ...full.changes.map(row=>row.day)])].sort().reverse();
  assert.deepEqual(first.data,full.data.filter(row=>occupied.slice(0,7).includes(row.day)));
  assert.deepEqual(first.changes,full.changes.filter(row=>occupied.slice(0,7).includes(row.day)));
  const identities = (rows: typeof first.identities) => [...rows].sort((a,b)=>a.client_id.localeCompare(b.client_id));
  assert.deepEqual(identities(first.identities),identities(full.identities));
  assert.equal(first.before_day,occupied[6]);
  assert.equal(first.first_day,occupied.at(-1));
  assert.deepEqual(first.changes.find(row=>row.trace_id==="cross_day")?.sources?.map(row=>row.source_id),["new_source","old_source"]);
  assert.ok(first.before_day);
  const earlier = await readAppHistory("owner",{...range,days:7,before:first.before_day},backend);
  if (earlier.mode !== "days") throw Error("mode");
  assert.deepEqual(earlier.data,full.data.filter(row=>occupied.slice(7,14).includes(row.day)));
  assert.deepEqual(earlier.changes,full.changes.filter(row=>occupied.slice(7,14).includes(row.day)));
  assert.equal(earlier.changes.some(row=>row.trace_id==="cross_day"),false);
  if (backend === "postgres") {
    assert.equal(queryCalls.filter(call=>call.sql.startsWith("WITH relevant AS MATERIALIZED")).length,1);
    const grouping = queryCalls.find(call=>call.sql.includes("AS permission_refusals"));
    assert.ok(grouping);
    assert.notEqual(grouping.values[0],"1970-01-01T00:00:00.000Z","page grouping must use the selected day range");
  }
  for (const [id, client, status, expires] of [["active_g", "grant_app", "active", null], ["revoked_g", "revoked_app", "revoked", null], ["expired_g", "expired_app", "active", "2025-01-01T00:00:00.000Z"]] as const) {
    await write(`INSERT INTO grants(grant_id,subject_id,client_id,grant_json,access_mode,status,issued_at,expires_at)
      VALUES (?,'owner',?,'{}','continuous',?,'2024-01-01T00:00:00.000Z',?)`, [id,client,status,expires]);
  }
  for (const [id, seq, client, grant, actor] of [
    ["former_read",3001,"former_app",null,"former_app"], ["grant_read",3002,null,"active_g","grant_app"],
    ["revoked_read",3003,"revoked_app","revoked_g","revoked_app"], ["expired_read",3004,"expired_app","expired_g","expired_app"],
    ["owner_read",3005,"pdpp-polyfill-owner-bootstrap",null,"owner"], ["missing_client",3006,null,null,"unknown"],
    ["console_read",3007,"dataconnect-console",null,"console"],
    ["client_without_grant",3008,"grant_app",null,"grant_app"],
  ] as const) {
    await write(`INSERT INTO spine_events(event_id,event_seq,event_type,occurred_at,recorded_at,scenario_id,trace_id,
      actor_type,actor_id,subject_id,object_type,object_id,status,client_id,grant_id,source_kind,source_id,data_json,version)
      VALUES (?,?,'disclosure.served','2026-11-29T12:00:00.000Z','2026-11-29T12:00:00.000Z','test',?,'client',?,'owner','query','q','succeeded',?,?,'connector','mail',?,'1')`,
      [id,seq,id,actor,client,grant,JSON.stringify({query_shape:"record_list"})]);
  }
  await write("UPDATE spine_events SET occurred_at='2026-11-28T12:00:00.000Z' WHERE event_id='grant_read'",[]);
  const allReads = await readAppHistory("owner",range,backend);
  if (allReads.mode !== "days") throw Error("mode");
  // Activity is about apps: the person's own reads (the console, and the owner key) are never a row.
  assert.deepEqual(allReads.data.filter(row=>["pdpp-polyfill-owner-bootstrap","dataconnect-console"].includes(row.client_id)),[]);
  const expectedReads = new Map<string,{client_id:string;last_at:string|null;sources:Map<string,{source_id:string;source_kind:string|null;connection_id:string|null;last_at:string|null}>}>();
  for (const row of allReads.data) {
    if (row.client_id === "pdpp-polyfill-owner-bootstrap") continue;
    let app = expectedReads.get(row.client_id);
    if (!app) { app = {client_id:row.client_id,last_at:null,sources:new Map()}; expectedReads.set(row.client_id,app); }
    if (row.last_at && row.last_at > (app.last_at ?? "")) app.last_at=row.last_at;
    for (const source of row.sources) {
      const key=JSON.stringify([source.source_id,source.source_kind,source.connection_id]);
      const old=app.sources.get(key);
      if (!old || (source.last_at ?? "") > (old.last_at ?? "")) app.sources.set(key,{source_id:source.source_id,source_kind:source.source_kind,connection_id:source.connection_id,last_at:source.last_at ?? null});
    }
  }
  const normalize = (rows: {client_id:string;last_at:string|null;looked_at?:string|null;sources:{source_id:string;source_kind:string|null;connection_id:string|null;last_at:string|null}[]}[]) => rows.map(row=>({...row,sources:[...row.sources].sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)))})).sort((a,b)=>a.client_id.localeCompare(b.client_id));
  // Only `app` called a discovery tool (schema, stream list), at 23:30 on the 24th; no other app has looked at what it can read.
  const expected = normalize([...expectedReads.values()].filter(row=>row.last_at).map(row=>({...row,looked_at:row.client_id==="app"?"2026-11-24T23:30:00.000Z":null,sources:[...row.sources.values()]})));
  for (const client of ["former_app","grant_app","revoked_app","expired_app"]) assert.ok(expected.some(row=>row.client_id===client));
  assert.equal(expected.find(row=>row.client_id==="grant_app")?.last_at,"2026-11-29T12:00:00.000Z");
  assert.ok(!expected.some(row=>["pdpp-polyfill-owner-bootstrap","dataconnect-console"].includes(row.client_id)));
  const lastReadModule = await import("../lib/app-history.ts") as unknown as {readAppLastReads: (subject:string,input:typeof range,backend:"sqlite"|"postgres")=>Promise<typeof expected>};
  assert.deepEqual(normalize(await lastReadModule.readAppLastReads("owner",range,backend)),expected);
  // The recent-records read leaves out both of the person's own clients, and keeps a real app whose id only looks like one.
  const sample = JSON.stringify({query_shape:"record_list",record_count:2,records_sample:[{connection_id:"mail",stream:"messages",record_id:"r1"}]});
  for (const [id, seq, client] of [["own_console_records",4001,CONSOLE_OWNER_CLIENT_ID],["own_key_records",4002,LEGACY_POLYFILL_OWNER_CLIENT_ID],["lookalike_records",4003,`${CONSOLE_OWNER_CLIENT_ID}-notes`]] as const) {
    await write(`INSERT INTO spine_events(event_id,event_seq,event_type,occurred_at,recorded_at,scenario_id,trace_id,
      actor_type,actor_id,subject_id,object_type,object_id,status,client_id,source_kind,source_id,data_json,version)
      VALUES (?,?,'disclosure.served','2026-11-29T13:00:00.000Z','2026-11-29T13:00:00.000Z','test',?,'client',?,'owner','query','q','succeeded',?,'connector','mail',?,'1')`,
      [id,seq,id,client,client,sample]);
  }
  for (const own of [CONSOLE_OWNER_CLIENT_ID, LEGACY_POLYFILL_OWNER_CLIENT_ID]) {
    assert.deepEqual((await readRecentAppRecords("owner",{client_ids:[own]},backend)).latest,null,`${own} is not an app`);
  }
  assert.equal((await readRecentAppRecords("owner",{client_ids:[`${CONSOLE_OWNER_CLIENT_ID}-notes`]},backend)).latest?.count,2);
  // The lookalike is an app in the history, and neither of the person's own clients is.
  const withOwn = await readAppHistory("owner",range,backend);
  if (withOwn.mode !== "days") throw Error("mode");
  assert.ok(withOwn.data.some(row=>row.client_id===`${CONSOLE_OWNER_CLIENT_ID}-notes`));
  assert.ok(!withOwn.data.some(row=>isInternalOwnerClient(row.client_id)));
  assert.ok(!(await lastReadModule.readAppLastReads("owner",range,backend)).some(row=>isInternalOwnerClient(row.client_id)));
}
test("the person's own clients are the console and the owner key, matched exactly", () => {
  assert.deepEqual([...INTERNAL_OWNER_CLIENT_IDS].sort(), [CONSOLE_OWNER_CLIENT_ID, LEGACY_POLYFILL_OWNER_CLIENT_ID].sort());
  assert.equal(isInternalOwnerClient(CONSOLE_OWNER_CLIENT_ID), true);
  assert.equal(isInternalOwnerClient(LEGACY_POLYFILL_OWNER_CLIENT_ID), true);
  for (const real of [`${CONSOLE_OWNER_CLIENT_ID}-notes`, `${LEGACY_POLYFILL_OWNER_CLIENT_ID}2`, "dataconnect-console.example", "", null, undefined]) {
    assert.equal(isInternalOwnerClient(real), false, String(real));
  }
});
test("SQLite app days exclude discovery, retain unknown source reads and separate permission refusals", async () => {
  initDb();
  try {
    const index = getDb().prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_spine_events_client_read_time'").get() as {sql:string}|undefined;
    assert.match(index?.sql ?? "", /client_id, occurred_at DESC/);
    await fixture(async (sql, values) => getDb().prepare(sql).run(...values)); await check("sqlite");
  }
  finally { closeDb(); }
});
test("Postgres app days and single reads match the SQLite fixture", { skip: configuredPostgresTestUrl ? false : "PDPP_TEST_POSTGRES_URL unset" }, async () => {
  await withTemporaryPostgresDatabase({ connectionString: configuredPostgresTestUrl as string,
    databaseName: `dc_hist_test_${randomUUID().replaceAll("-", "")}`, closeConnections: closePostgresStorage }, async databaseUrl => {
      await initPostgresStorage({ backend: "postgres", databaseUrl });
      const index = await postgresQuery<{indexdef:string}>("SELECT indexdef FROM pg_indexes WHERE schemaname=current_schema() AND indexname='idx_pg_spine_events_app_history_time'");
      assert.match(index.rows[0]?.indexdef ?? "", /occurred_at/);
      for (const type of ["disclosure.served", "query.rejected", "consent.approved", "consent.denied", "grant.issued", "grant.revoked", "grant_package.issued", "grant_package.revoked", "client.deleted"]) {
        assert.ok(index.rows[0]?.indexdef.includes(type), `missing ${type} from activity index`);
      }
      const lastIndex = await postgresQuery<{indexdef:string}>("SELECT indexdef FROM pg_indexes WHERE schemaname=current_schema() AND indexname='idx_pg_spine_events_client_read_time'");
      assert.match(lastIndex.rows[0]?.indexdef ?? "", /client_id, occurred_at DESC/);
      await fixture(async (sql, values) => { let n = 0; return postgresQuery(sql.replaceAll("?", () => `$${++n}`), values); });
      await check("postgres");

      // The statements that group every served event run with JIT off (only those, on a borrowed connection), and give
      // the rows they gave before: the same reads through a caller-supplied query, which is left as it is, match.
      const pool = getPostgresPool();
      const connect = pool.connect.bind(pool) as (...args: unknown[]) => Promise<{ query: (...args: unknown[]) => unknown }>;
      // One list of statements per borrowed client, in the order the client ran them.
      const borrowed: string[][] = [];
      const wrapped = new WeakMap<object, string[]>();
      (pool as unknown as { connect: unknown }).connect = async (...args: unknown[]) => {
        // pool.query borrows through the callback form of connect; only the promise form is observed here.
        if (typeof args[0] === "function") return connect(...args);
        const client = await connect();
        let trace = wrapped.get(client);
        if (!trace) {
          trace = [];
          wrapped.set(client, trace);
          const run = client.query.bind(client);
          const log = trace;
          client.query = (...args: unknown[]) => {
            log.push(String(typeof args[0] === "string" ? args[0] : (args[0] as { text?: string })?.text));
            return run(...args);
          };
        }
        // A borrow starts a fresh list, so each entry is what one borrow ran.
        const borrow: string[] = [];
        borrowed.push(borrow);
        const log = trace;
        const mark = log.length;
        const release = (client as unknown as { release: (...a: unknown[]) => unknown }).release.bind(client);
        (client as unknown as { release: unknown }).release = (...a: unknown[]) => {
          borrow.push(...log.slice(mark));
          return release(...a);
        };
        return client;
      };
      // Each borrow that ran a target statement ran exactly BEGIN, SET LOCAL jit = off, the target, COMMIT, in that order.
      const jitOffBorrows = () => borrowed.filter((run) => run.includes("SET LOCAL jit = off"));
      const assertJitOffShape = (runs: string[][], count: number, message: string) => {
        assert.equal(runs.length, count, message);
        for (const run of runs) {
          assert.equal(run.length, 4, `${message}: ${JSON.stringify(run)}`);
          assert.deepEqual([run[0], run[1], run[3]], ["BEGIN", "SET LOCAL jit = off", "COMMIT"], message);
          assert.match(run[2] ?? "", /^\s*(WITH|SELECT)/i, `${message}: the target statement runs between SET LOCAL and COMMIT`);
        }
      };
      const range = { first: "1970-01-01", last: "2026-11-30", offset: 0 };
      const asGiven = async (sql: string, values: unknown[]) => postgresQuery(sql, values);
      try {
        const lastRead = await readAppLastReads("owner", range, "postgres");
        assertJitOffShape(jitOffBorrows(), 2, "both last-read statements run with JIT off");
        borrowed.length = 0;
        const access = await postgresListAppAccess("owner", "2026-11-30T00:00:00.000Z");
        assertJitOffShape(jitOffBorrows(), 3, "the event counts and both projection statements run with JIT off");
        borrowed.length = 0;
        const given = await readAppLastReads("owner", range, "postgres", asGiven);
        assert.equal(jitOffBorrows().length, 0, "a caller-supplied query is not wrapped");
        assert.deepEqual(given, lastRead);
        assert.deepEqual(await postgresListAppAccess("owner", "2026-11-30T00:00:00.000Z", asGiven as typeof postgresQuery), access);
        assert.equal(jitOffBorrows().length, 0, "a caller-supplied query function is not wrapped");
        // The shared default function is also a caller-supplied query when it is passed in: it is used as given.
        borrowed.length = 0;
        assert.deepEqual(await postgresListAppAccess("owner", "2026-11-30T00:00:00.000Z", postgresQuery), access);
        assert.equal(jitOffBorrows().length, 0, "passing the default query function by reference is still a supplied query");
        // A statement that fails rolls back, never commits, and the error reaches the caller.
        borrowed.length = 0;
        await assert.rejects(postgresQueryWithoutJit("SELECT * FROM table_that_does_not_exist"), /table_that_does_not_exist/);
        assert.equal(borrowed.length, 1);
        assert.deepEqual(borrowed[0]?.slice(0, 2), ["BEGIN", "SET LOCAL jit = off"]);
        assert.match(borrowed[0]?.[2] ?? "", /table_that_does_not_exist/);
        assert.equal(borrowed[0]?.at(-1), "ROLLBACK");
        assert.ok(!borrowed[0]?.includes("COMMIT"));
      } finally {
        (pool as unknown as { connect: unknown }).connect = connect;
      }
    });
});
