// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** A throwaway SQLite fixture shaped like fill.ts. Never opens a supplied database. */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { initDb, getDb, closeDb } from "../../reference-implementation/server/db.ts";
import { registerConnector } from "../../reference-implementation/server/auth.ts";
import { assertRecordIdentity } from "../../reference-implementation/server/record-expand-helpers.ts";
import { lexicalIndexBackfillForManifest } from "../../reference-implementation/server/search.ts";
import { declaredRecordEventTimeField, semanticTimeForStorage } from "../../reference-implementation/server/semantic-time-coercion.ts";
import { CONNECTIONS, connectionId, type ConnectionShape, type StreamShape } from "./shape.ts";

const MANIFESTS = join(import.meta.dirname, "../../reference-implementation/test/fixtures/shipped-manifests/connectors");
const OWNER = "owner_local", DAY = 86_400_000, NOW = Date.UTC(2026, 0, 1);
type Property = { type?: string | string[]; format?: string; enum?: unknown[] };
type Stream = { name: string; primary_key: string | string[]; cursor_field?: string; consent_time_field?: string; schema: { properties: Record<string, Property>; required?: string[] }; relationships?: { stream: string; foreign_key: string }[] };
type Manifest = { connector_id: string; streams: Stream[] };
const typeOf = (p:Property) => [p.type ?? "string"].flat().find(t=>t!=="null");
const iso = (ms:number) => new Date(ms).toISOString();
const dateValue = (p:Property, name:string, ms:number) => ["number","integer"].includes(typeOf(p)??"") ? Math.floor(ms/(name.endsWith("_ms")?1:1000)) : p.format==="date" ? iso(ms).slice(0,10) : iso(ms);

export function parseFillArgs(args: string[]): number {
  const { values } = parseArgs({ args, strict: true, allowPositionals: false, options: { records: { type: "string", default: "200000" } } });
  const n=Number(values.records);
  if(!Number.isSafeInteger(n)||n<1) throw new Error("records must be a positive whole number");
  return n;
}
function allocations(wanted:number) {
  const all=CONNECTIONS.flatMap((c,ci)=>c.streams.map((s,si)=>({ci,si,count:s.count})));
  const total=all.reduce((n,s)=>n+s.count,0);
  const min=wanted>=all.length?1:0, rest=wanted-min*all.length;
  const a=all.map(s=>({...s,n:min+Math.floor(rest*s.count/total),remainder:(rest*s.count)%total}));
  let left=wanted-a.reduce((n,s)=>n+s.n,0);
  for(const s of [...a].sort((a,b)=>b.remainder-a.remainder)) if(left-->0)s.n++;
  return a;
}
function makeRow(stream:Stream,shape:StreamShape,c:ConnectionShape,n:number,count:number,counts:Map<string,number>) {
  const keys=[stream.primary_key].flat();
  const ms=NOW-c.years*365*DAY*Math.pow(1-n/(count+1),1.6);
  const data:Record<string,unknown>={};
  for(const [name,p] of Object.entries(stream.schema.properties)){
    if(keys.includes(name)){data[name]=keys[0]===name?`${shape.oneToOne?"messages":stream.name}-${n}`:`${name}-${n}`;continue;}
    if([stream.cursor_field,stream.consent_time_field,declaredRecordEventTimeField(stream)].includes(name)){data[name]=dateValue(p,name,ms);continue;}
    if(shape.oneToOne && name==="message_id"){data[name]=`messages-${n}`;continue;}
    const parent=name==="thread_id"?"threads":stream.relationships?.find(r=>r.foreign_key===name)?.stream;
    if(parent && counts.get(parent) && typeOf(p)==="string"){data[name]=`${parent}-${1+(n-1)%counts.get(parent)!}`;continue;}
    if(p.enum?.length){data[name]=p.enum[n%p.enum.length];continue;}
    if(p.format==="date"||p.format==="date-time"||/(_at|_date|^date)$/.test(name)){data[name]=dateValue(p,name,ms);continue;}
    switch(typeOf(p)){
      case "boolean":data[name]=n%4===0;break;
      case "integer": data[name]=n%500;break;
      case "number": data[name]=(n%50000)/100;break;
      case "array":data[name]=[];break;
      case "object":data[name]={};break;
      case "string":
        if(/email/.test(name))data[name]=`person${n%3000}@example.com`;
        else if(/url|link|image|avatar|homepage/.test(name))data[name]=`https://example.com/${n}`;
        else if(/text|content|body|snippet|subject|title|description|summary|memo|note|label|name/.test(name)){
          const words=n===1?"fixtureunique":"garden";
          const label=`${words} schedule invoice report ${n} `;
          data[name]=label.repeat(Math.max(1,Math.ceil((shape.text??34)/label.length))).slice(0,shape.text??34);
        }else data[name]=`${name.slice(0,6)}-${n%200}`;
        break;
      default:data[name]=null;
    }
  }
  for(const key of keys) if(typeof data[key]!=="string") data[key]=`${key}-${n}`;
  const parts=keys.map(k=>data[k] as string), key=parts.length===1?parts[0]!:parts;
  assertRecordIdentity(keys,key,data);
  return { data, key: typeof key==="string"?key:JSON.stringify(key), at:iso(ms), semantic:semanticTimeForStorage(data,{consentTimeField:stream.consent_time_field,cursorField:stream.cursor_field,eventTimeField:declaredRecordEventTimeField(stream)}) };
}

export async function fillSqlite(wanted:number) {
  if(!Number.isSafeInteger(wanted)||wanted<1)throw new Error("records must be a positive whole number");
  const root=mkdtempSync(join(tmpdir(),"pdpp-page-speed-")), path=join(root,"fixture.sqlite");
  const began=Date.now();
  initDb(path);
  try {
    const db=getDb(), allocation=allocations(wanted);
    const instance=db.prepare("INSERT INTO connector_instances(connector_instance_id,owner_subject_id,connector_id,display_name,status,source_kind,source_binding_key,source_binding_json,created_at,updated_at) VALUES(?,?,?,?,'active',?,?,'{}',?,?)");
    const insert=db.prepare("INSERT INTO records(connector_id,connector_instance_id,stream,record_key,record_json,emitted_at,first_copied_at,semantic_time,version) VALUES(?,?,?,?,?,?,?,?,?)");
    const change=db.prepare("INSERT INTO record_changes(connector_id,connector_instance_id,stream,record_key,version,record_json,emitted_at) VALUES(?,?,?,?,?,?,?)");
    const version=db.prepare("INSERT INTO version_counter(connector_id,connector_instance_id,stream,max_version) VALUES(?,?,?,?)");
    const runInsert=db.prepare("INSERT INTO run_history(run_id,connector_instance_id,connector_id,trigger_kind,source_json,status,records_emitted,checkpoint_summary_json,trace_id,started_at,completed_at,facts_json,scheduler_managed,actor_type) VALUES(?,?,?,'scheduled','{}',?,?,'{}',?,?,?,'{}',1,'runtime')");
    const eventInsert=db.prepare("INSERT INTO spine_events(event_id,event_seq,event_type,occurred_at,recorded_at,scenario_id,trace_id,actor_type,actor_id,subject_type,subject_id,object_type,object_id,status,run_id,source_kind,source_id,connector_instance_id,data_json,version) VALUES(?,?,?,?,?,'scn_made_up',?,'runtime','runtime','subject',?,'run',?, ?,?,'connector',?,?,'{}','v1')");
    let total=0, eventSeq=0, totalRuns=0;
    for(const [ci,c] of CONNECTIONS.entries()){
      const manifest=JSON.parse(readFileSync(join(MANIFESTS,c.connector,"manifest.json"),"utf8")) as Manifest;
      const connectorId=await registerConnector(manifest as unknown as Parameters<typeof registerConnector>[0],{backfillRetrievalIndexes:false});
      const id=connectionId(ci), connected=iso(NOW-Math.min(c.years,1.5)*365*DAY);
      instance.run(id,OWNER,connectorId,c.name,c.kind??"account",id,connected,connected);
      const counts=new Map(c.streams.map((s,si)=>[s.stream,allocation.find(a=>a.ci===ci&&a.si===si)!.n]));
      db.transaction(()=>{
        for(const shape of c.streams){
          const stream=manifest.streams.find(s=>s.name===shape.stream); if(!stream) throw Error(`missing stream ${shape.stream}`);
          const count=counts.get(shape.stream)!;
          for(let n=1;n<=count;n++){
            const row=makeRow(stream,shape,c,n,count,counts), json=JSON.stringify(row.data);
            insert.run(connectorId,id,shape.stream,row.key,json,row.at,row.at,row.semantic,n);
            change.run(connectorId,id,shape.stream,row.key,n,json,row.at);
            total++;
          }
          if(count) version.run(connectorId,id,shape.stream,count);
        }
      })();
      db.transaction(()=>{
        const runs=Math.max(1,Math.round(c.runs*wanted/1_000_000));
        const startMs=Date.parse(connected);
        for(let n=1;n<=runs;n++){
          const start=startMs+(NOW-1_800_000-startMs)*n/(runs+1), runId=`run_${id}_${n}`, trace=`trc_${id}_${n}`;
          const status=n%37===0?"failed":"succeeded";
          runInsert.run(runId,id,connectorId,status,n%90,trace,iso(start),iso(start+60_000));totalRuns++;
          for(let step=1;step<=c.eventsPerRun;step++){
            const at=iso(start+1000*step), last=step===c.eventsPerRun;
            eventInsert.run(`evt_${id}_${n}_${step}`,++eventSeq,step===1?"run.started":last?status==="failed"?"run.failed":"run.completed":"run.progress_reported",at,at,trace,OWNER,runId,last?status:"in_progress",runId,connectorId,id);
          }
        }
      })();
      await lexicalIndexBackfillForManifest({manifest:{...manifest,storage_binding:{connector_instance_id:id}}} as Parameters<typeof lexicalIndexBackfillForManifest>[0]);
    }
    // No ANALYZE: the server never runs it on SQLite, and with its statistics SQLite chooses other, slower indexes.
    const counts = {records:total,runs:totalRuns,events:eventSeq,indexed:Number((db.prepare("SELECT count(*) n FROM lexical_search_index").get() as {n:number}).n)};
    return {root,path,counts,elapsedMs:Date.now()-began};
  } catch(error) { closeDb(); rmSync(root,{recursive:true,force:true});throw error; }
  finally { closeDb(); }
}

if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const n=parseFillArgs(process.argv.slice(2));
  console.log(JSON.stringify(await fillSqlite(n)));
}
