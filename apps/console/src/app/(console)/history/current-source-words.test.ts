// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import {buildSourcesDemoSummaries} from "../sources/sources-demo-data.ts";
import {sourceStatusWords} from "../lib/source-status-words.ts";
import {applyCurrentSourceWords} from "./current-source-words.ts";
import { currentStateAddsToFailure, oneSyncPractice } from "../syncs/[runId]/one-sync-model.ts";
test("stored collection gaps survive a successful last sync on the current history row",()=>{
 const [base]=buildSourcesDemoSummaries("mixed");assert.ok(base);
 const row={...base,collection_report:[{checkpoint:"unknown",collected:0,considered:"unknown" as const,coverage_condition:"retryable_gap" as const,forward_disposition:"resumable" as const,pending_detail_gaps:1,skipped:null,stream:"messages"}]};
 const source={id:row.connector_instance_id || row.connection_id,connector:row.connector_id,name:"Northwind",currentState:"",currentProblem:false,kinds:[{name:"messages",display:{label:"Your messages"}}]};
 applyCurrentSourceWords([row],[source]);
 assert.equal(source.currentProblem,true);assert.ok(source.currentState.includes(sourceStatusWords(row,{now:new Date(),streams:source.kinds}).words));
 const ordinary={...source,currentState:"",currentProblem:false};applyCurrentSourceWords([base],[ordinary]);
 assert.ok(ordinary.currentState.includes(sourceStatusWords(base,{now:new Date()}).words));
});

test("a kind with no count reaches history as 'Not counted yet' with a null count, never zero",()=>{
 const [base]=buildSourcesDemoSummaries("mixed");assert.ok(base);
 const [kind]=base.streams;assert.ok(kind);
 const row={...base,connector_id:"northwind",collection_report:[],stream_records:[]};
 const source={id:row.connector_instance_id || row.connection_id,connector:row.connector_id,name:"Northwind",currentState:"",currentProblem:false,kinds:[{name:kind}]} as Parameters<typeof applyCurrentSourceWords>[1][number];
 applyCurrentSourceWords([row],[source]);
 const current=source.currentKinds?.[kind];
 assert.deepEqual(current && {count:current.count,line:current.line},{count:null,line:"Not counted yet"});
});

test("a finished sync keeps the outstanding retry on its own line", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-11-24T12:00:00.000Z") });
  const [base] = buildSourcesDemoSummaries("mixed");
  assert.ok(base?.schedule);
  const entry = {
    checkpoint: "committed", collected: 2, considered: "unknown", coverage_condition: "retryable_gap",
    forward_disposition: "resumable", pending_detail_gaps: 1, detail_gap_retry: "pending", skipped: null, stream: "messages",
  } as const;
  const row = {
    ...base,
    schedule: { ...base.schedule, scheduler_backoff: null, next_due_at: "2026-11-24T12:10:00.000Z" },
    collection_report: [entry],
  };
  const source = { id: row.connector_instance_id || row.connection_id, connector: row.connector_id, name: "Northwind", currentState: "" };
  const model = { ...oneSyncPractice("finished"), currentSource: source };
  applyCurrentSourceWords([row], [source]);

  assert.equal(model.outcome, "finished");
  assert.equal(source.currentState, "Now: Up to date. A few older items are still being copied.");
  assert.equal(currentStateAddsToFailure(model.outcome, "", source.currentState), true);
});
