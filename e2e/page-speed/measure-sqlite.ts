// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Times the real owner reads against a fresh, synthetic SQLite fixture. */
import { rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { availableParallelism, totalmem } from "node:os";
import { getDb, closeDb } from "../../reference-implementation/server/db.ts";
import { startServer } from "../../reference-implementation/server/index.ts";
import { fillSqlite, parseFillArgs } from "./fill-sqlite.ts";
import { connectionId } from "./shape.ts";

type Fixture = Awaited<ReturnType<typeof fillSqlite>>;
type Sample = { sql: string; ms: number; args: unknown[] };
type Statement = { source: string; [key: string]: unknown };
type Envelope = { data?: unknown[]; next_cursor?: string | null };

function instrument() {
  const db = getDb();
  // Cached statements share this prototype, including statements prepared during
  // startup. Wrap execution (not preparation) and restore it on completion.
  const proto = Object.getPrototypeOf(db.prepare("SELECT 1")) as Record<string, unknown>;
  const saved = new Map<string, unknown>();
  type Window = { count: number; slow: Map<string, Sample> };
  let samples: Window | null = null;
  function record(active: Window, sample: Sample) {
    active.count++;
    const prior=active.slow.get(sample.sql);
    if(prior && prior.ms>=sample.ms)return;
    if(active.slow.size>=3&&!prior){
      const least=[...active.slow.values()].sort((a,b)=>a.ms-b.ms)[0]!;
      if(least.ms>=sample.ms)return;
      active.slow.delete(least.sql);
    }
    active.slow.set(sample.sql,sample);
  }
  for (const key of ["get", "all", "run", "iterate"]) {
    const original = proto[key] as (this: Statement, ...args: unknown[]) => unknown;
    if (typeof original !== "function") continue;
    saved.set(key, original);
    proto[key] = function(this: Statement, ...args: unknown[]) {
      const at=performance.now(), active=samples;
      try {
        const result=original.apply(this,args);
        if (key==="iterate" && active) {
          // Timing initialization alone misses SQLite's lazy execution.
          const iterator=result as IterableIterator<unknown>;
          const sql=String(this.source);
          return (function*() {
            const began=performance.now();
            try { yield* iterator; }
            finally { record(active,{sql,ms:performance.now()-began,args}); }
          })();
        }
        return result;
      } finally {
        if (active && key!=="iterate") record(active,{sql:String(this.source),ms:performance.now()-at,args});
      }
    };
  }
  return {
    begin:()=>{samples={count:0,slow:new Map()};},
    end:()=>{const result={count:samples?.count??0,slow:[...(samples?.slow.values()??[])]};samples=null;return result;},
    restore:()=>{samples=null;for(const [key,value] of saved) proto[key]=value;},
    plan(sample: Sample) {
      try {
        const stmt=db.prepare("EXPLAIN QUERY PLAN "+sample.sql);
        return stmt.all(...sample.args);
      } catch (error) {
        return { unavailable: error instanceof Error ? error.message : String(error) };
      }
    },
  };
}

async function login(base:string,password:string) {
  const initial=await fetch(base+"/owner/login",{redirect:"manual",headers:{accept:"text/html"}});
  const field=(await initial.text()).match(/name="_csrf" value="([^"]+)"/)?.[1];
  const csrf=initial.headers.getSetCookie().find(s=>s.startsWith("pdpp_owner_csrf="))?.split(";")[0];
  if(!field||!csrf) throw Error("Owner login did not issue the form and CSRF cookie");
  const response=await fetch(base+"/owner/login",{method:"POST",redirect:"manual",
    headers:{"content-type":"application/x-www-form-urlencoded",accept:"text/html",cookie:csrf},
    body:new URLSearchParams({_csrf:field,password,return_to:"/"})});
  const session=response.headers.getSetCookie().find(s=>s.startsWith("pdpp_owner_session="))?.split(";")[0];
  await response.text();
  if(!session) throw Error("Fixture owner login failed: "+response.status);
  return session;
}

/** After a start on a fresh fixture the server builds its search index. Waits for ten seconds with almost no database work. */
async function waitForRest(collector: ReturnType<typeof instrument>) {
  const began=performance.now(), giveUpAfterMs=30*60_000;
  for(let quiet=0;quiet<10;){
    if(performance.now()-began>giveUpAfterMs)throw Error("The server did not come to rest within 30 minutes");
    collector.begin();
    await new Promise(resolve=>setTimeout(resolve,1000));
    quiet=collector.end().count<20?quiet+1:0;
  }
  return performance.now()-began;
}

export async function measureSqlite(fixture:Fixture) {
  // The caller must use fillSqlite; there is deliberately no database-path CLI.
  const oldData=process.env.PDPP_DATA_DIR, oldDownload=process.env.PDPP_EMBEDDING_DOWNLOAD_ALLOWED;
  process.env.PDPP_DATA_DIR=fixture.root;
  process.env.PDPP_EMBEDDING_DOWNLOAD_ALLOWED="0";
  const password=randomUUID();
  const began=performance.now();
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  let collector: ReturnType<typeof instrument> | undefined;
  try {
    server=await startServer({
      asPort:0,rsPort:0,bindHost:"127.0.0.1",dbPath:fixture.path,storageBackend:"sqlite",
      ownerAuthPassword:password,ownerAuthSubjectId:"owner_local",
      autoEnrollEligibleSchedules:false,warmConnectorCatalog:false,quiet:true,
    });
    const startupMs=performance.now()-began;
    const base="http://127.0.0.1:"+server.asPort, session=await login(base,password);
    collector=instrument();
    const restAfterMs=await waitForRest(collector);
    const ask=async(path:string):Promise<Envelope>=>{
      const response=await fetch(base+path,{headers:{cookie:session,accept:"application/json"}});
      if(!response.ok) { await response.text(); throw Error(path+" returned "+response.status); }
      return await response.json() as Envelope;
    };
    const cases=[
      ["sources","/_ref/connections"],["one source","/_ref/connections/"+connectionId(0)],
      ["runs","/_ref/runs?limit=32"],["Explore","/_ref/explore/records?limit=32"],
      ["Explore page 2",""],["one stream","/_ref/explore/records?limit=32&connection="+connectionId(0)+"&stream=messages"],
      ["frequent word","/_ref/explore/records?limit=32&q=garden"],
      ["rare word","/_ref/explore/records?limit=32&q=fixtureunique"],["grants","/_ref/grants?limit=32"],
    ] as const;
    const report=[];
    let nextCursor:string|null=null;
    // First request per read after startup, then five repetitions. Page 2
    // uses the real cursor from page 1; never manufacture an offset.
    for(const [name,path] of cases){
      const timings:number[]=[], counts:number[]=[], samples:Sample[]=[];
      let firstRows:number|undefined;
      for(let round=0;round<6;round++){
        if(!path&&!nextCursor)throw Error("Explore did not supply a second-page cursor");
        const actual=path||"/_ref/explore/records?limit=32&cursor="+encodeURIComponent(nextCursor!);
        collector.begin();
        const begin=performance.now();
        const result=await ask(actual);
        timings.push(performance.now()-begin);
        const observed=collector.end();
        counts.push(observed.count);samples.push(...observed.slow);
        if(round===0) firstRows=result.data?.length;
        if(name==="Explore" && round===0)nextCursor=result.next_cursor??null;
      }
      const bySql=new Map<string,Sample>();
      for(const sample of samples)if((bySql.get(sample.sql)?.ms??-1)<sample.ms)bySql.set(sample.sql,sample);
      const slow=[...bySql.values()].sort((a,b)=>b.ms-a.ms).slice(0,3).map(sample=>({
        sql:sample.sql,ms:sample.ms,plan:collector!.plan(sample),
      }));
      report.push({name,firstMs:timings[0],medianMs:timings.slice(1).sort((a,b)=>a-b)[2],
        firstStatements:counts[0],medianStatements:counts.slice(1).sort((a,b)=>a-b)[2],firstRows,slow});
    }
    return {fixture:fixture.counts,startupMs,restAfterMs,machine:{cores:availableParallelism(),memoryBytes:totalmem()},statementScope:"All database executions in each request window, including concurrent startup/background tasks; plans are for the sampled bindings when still available.",reads:report};
  }finally{
    collector?.restore();
    if(server){
      server.schedulerManager?.stop?.();
      server.stopBrowserSurfaceLeaseSweep();
      server.stopClientEventDeliveryWorker();
      server.stopConnectorMaintenanceSweep();
      server.stopPostgresDerivedIndexMaintenance();
      await server.stopReachability();
      server.asServer.closeAllConnections();
      server.rsServer.closeAllConnections();
      await Promise.allSettled([
        new Promise(resolve=>server!.asServer.close(resolve)),
        new Promise(resolve=>server!.rsServer.close(resolve)),
        server.drainPairwiseBackfill(1000),
      ]);
    }
    closeDb();
    if(oldData===undefined)delete process.env.PDPP_DATA_DIR;else process.env.PDPP_DATA_DIR=oldData;
    if(oldDownload===undefined)delete process.env.PDPP_EMBEDDING_DOWNLOAD_ALLOWED;else process.env.PDPP_EMBEDDING_DOWNLOAD_ALLOWED=oldDownload;
  }
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  const fixture=await fillSqlite(parseFillArgs(process.argv.slice(2)));
  try{console.log(JSON.stringify(await measureSqlite(fixture),null,2));}
  finally{rmSync(fixture.root,{recursive:true,force:true});}
}
