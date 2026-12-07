// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import {kindPlacement, sourceKindLine} from "./source-kind-line.ts";
import {agreementPractice} from "../sources/[connector]/agreement-practice.ts";
for(const [state,line] of [["zero-summary-positive-tally","1 record"],["retry-partial","207 records"],["archived-partial","428 records"]] as const) { test(`kind count and line: ${state}`,()=>{
 const model=agreementPractice(state);assert.ok(model);const {source}=model;
 const [kind]=source.streams;assert.ok(kind);assert.equal(sourceKindLine(source,kind).line,line);
}); }
test("a kind without records always has a line, with and without a last-sync gap",()=>{
 const model=agreementPractice("maintainer-failure");assert.ok(model);const {source}=model;
 const partial=agreementPractice("retry-partial");assert.ok(partial);const [report]=partial.source.collection_report ?? [];assert.ok(report);
 assert.equal(sourceKindLine(source,"empty").line,"Nothing yet");
 assert.equal(sourceKindLine({...source,collection_report:[{...report,stream:"empty",collected:0}]},"empty").line,"Nothing yet","a row says what is held, not what is missing");
});

test("the latest sync's receipt never places a kind: a measured zero is empty even when one sync collected",()=>{
 const model=agreementPractice("zero-summary-positive-tally");assert.ok(model);
 const source={...model.source,collection_report:[],stream_records:[{stream:"profile",record_count:0,retained_record_count:0,count_state:"known_zero" as const,last_updated:null}],last_run:{...model.source.last_run,run_id:"practice-sync",status:"succeeded",event_count:0,failure_reason:null,first_at:"2026-11-25T12:00:00Z",last_at:"2026-11-25T12:00:00Z",started_at:"2026-11-25T12:00:00Z",finished_at:"2026-11-25T12:00:00Z",collection_facts:{streams:[{stream:"profile",collected:1}]}}};
 const kind=sourceKindLine(source,"profile");
 assert.equal(kind.line,"None","the line says the measured held count, never one sync's tally");
 assert.equal(kindPlacement(kind),"empty","the receipt's tally is not a held count, so a measured zero stays on the empty line");
});

test("the What-is-here line says the held count alone: a receipt's tally is never shown as a number",()=>{
 const model=agreementPractice("maintainer-failure");assert.ok(model);
 const base={...model.source,collection_report:[],last_run:{...model.source.last_run,collection_facts:{streams:[{stream:"profile",collected:5}]}}} as unknown as Parameters<typeof sourceKindLine>[0];
 const unknown=sourceKindLine({...base,stream_records:[]},"profile");
 assert.equal(unknown.held,null);
 assert.equal(unknown.line,"Nothing yet","with no held count the line says no number");
 const zero=sourceKindLine({...base,stream_records:[{stream:"profile",record_count:0,retained_record_count:0,count_state:"known_zero" as const,last_updated:null}]},"profile");
 assert.equal(zero.held,0);
 assert.equal(zero.line,"None","a measured zero is the held count");
});

test("a kind that did not come still says only what is held; the cause is on the main line",()=>{
 const model=agreementPractice("maintainer-failure");assert.ok(model);const {source}=model;
 const partial=agreementPractice("retry-partial");assert.ok(partial);const [report]=partial.source.collection_report ?? [];assert.ok(report);
 const withGap={...source,connector_display_name:"Venmo",collection_report:[{...report,stream:"empty",collected:0}],last_run:{...source.last_run,known_gaps:[{stream:"empty",code:"session_expired"}]}} as unknown as Parameters<typeof sourceKindLine>[0];
 assert.deepEqual(sourceKindLine(withGap,"empty"),{count:null,held:null,copied:0,line:"Nothing yet",missing:true});
});

test("no count for a kind says 'Nothing yet' and keeps the count null; a measured zero says 'None'",()=>{
 const model=agreementPractice("maintainer-failure");assert.ok(model);
 const base={...model.source,collection_report:[],stream_records:[],last_run:{...model.source.last_run,known_gaps:[],collection_facts:undefined}} as unknown as Parameters<typeof sourceKindLine>[0];
 assert.deepEqual(sourceKindLine(base,"empty"),{count:null,held:null,copied:0,line:"Nothing yet",missing:false});
 const zero={...base,stream_records:[{stream:"empty",record_count:0,retained_record_count:0,count_state:"known_zero" as const,last_updated:null}]};
 assert.deepEqual(sourceKindLine(zero,"empty"),{count:0,held:0,copied:0,line:"None",missing:false});
});

test("only a measured zero is empty; an unknown held count makes no claim of emptiness", () => {
  assert.equal(kindPlacement({ held: 0, missing: false }), "empty");
  assert.equal(kindPlacement({ held: null, missing: false }), "unknown");
  assert.equal(kindPlacement({ held: null, missing: true }), "row");
  assert.equal(kindPlacement({ held: 3, missing: false }), "row");
});
