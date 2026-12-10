// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import {mock,test} from "node:test";
import {buildAppPractice} from "../apps/app-practice.ts";
const registration=buildAppPractice("mixed").registrations[0]!;
let query: Record<string,unknown>={};
let viewerZone: string | number = 120;
mock.module("../lib/ref-client.ts",{exports:{listAppAccess:async()=>({data:[registration]}),listAppHistory:async(input:Record<string,unknown>)=>{query=input;return {mode:"days",identities:[{...registration,client_id:"https://chatgpt.com/metadata/repeat",sources:[]},{...registration,client_id:"cli_lookalike",domain_control_verified:false,sources:[]},{...registration,client_id:"never-allowed",client_name:"Claude",return_host:"claude.ai",sources:[]}],data:[registration.client_id,"https://chatgpt.com/metadata/repeat","cli_lookalike","never-allowed"].map(client_id=>({day:"2026-11-25",client_id,reads:3,across_sources:3,sources:[],permission_refusals:0,last_at:"2026-11-25T12:00:00.000Z"})),changes:[],looks:[registration.client_id,"cli_lookalike"].map(client_id=>({id:`look-${client_id}`,client_id,grant_id:null,day:"2026-11-25",at:"2026-11-25T12:00:00.000Z"})),has_more:false,next_cursor:null};}}});
mock.module("../history/server-day.ts",{exports:{readPersonLanguage: async () => "en-US", readPersonOffset:async()=>120, readPersonDateSettings: async () => ({ language: "en-US", zone: viewerZone })}});
mock.module("../history/load-sources.ts",{exports:{loadHistorySources:async()=>[]}});
const removalQueries: string[]=[];
let removalTruncated = false;
let removalRows: { id: string; actor: string; source: string; at: string }[]=[];
mock.module("./load-connector-removal-activity.ts",{exports:{loadConnectorRemovalActivity:async(before: string)=>{
  removalQueries.push(before);
  return { removals: removalRows.filter(row=>row.at < before), truncated: removalTruncated };
}}});
test("app filtering keeps to one identity document's reads, never another document at the same address or a lookalike",async()=>{
  const {loadActivity}=await import("./load-activity.ts");
  const result=await loadActivity({app:"practice-access"});
  assert.equal(result.history.mode,"days");
  assert.equal(result.history.data.length,1);
  assert.equal(query.client_ids,undefined);
  // The same filter keeps one app's look at what it can read, not a lookalike's.
  assert.deepEqual(result.history.mode==="days" ? result.history.looks.map(look=>look.client_id) : [],[registration.client_id]);
});
test("Activity uses the named viewer zone for both the list query and its date settings", async (t) => {
  const { loadActivity } = await import("./load-activity.ts");
  t.mock.method(Date, "now", () => Date.parse("2026-11-01T07:30:00Z"));
  viewerZone = "America/Los_Angeles";
  try {
    const result = await loadActivity({});
    assert.equal(result.zone, viewerZone);
    assert.equal(result.now, Date.now());
    assert.equal(query.time_zone, viewerZone);
    assert.equal(query.last, "2026-11-01");
    // The page reads up to the instant it calls now, so a later call the same day is not read.
    assert.equal(query.as_of, "2026-11-01T07:30:00.000Z");
  } finally {
    viewerZone = 120;
  }
});

test("an app without a permission can still be selected from its stored identity",async()=>{
  const {loadActivity}=await import("./load-activity.ts");
  const result=await loadActivity({app:"never-allowed"});
  assert.equal(result.history.data.length,1);
});

test("a removal-only day comes before the existing app day, and Earlier still reaches the app day", async (t) => {
  const {loadActivity}=await import("./load-activity.ts");
  t.mock.method(Date, "now", () => Date.parse("2026-11-26T18:00:00Z"));
  removalTruncated = true;
  removalRows=[{id:"removed",actor:"Sam",source:"Example",at:"2026-11-26T12:00:00.000Z"}];
  try {
    const head=await loadActivity({});
    assert.equal(head.history.mode,"days");
    assert.equal(head.history.data.length,0);
    assert.deepEqual(head.removals.map(row=>row.day),["2026-11-26"]);
    assert.equal(head.removalsTruncated, true);
    assert.equal(head.history.before_day,"2026-11-26");
    const earlier=await loadActivity({before:head.history.before_day ?? ""});
    assert.equal(earlier.history.mode,"days");
    assert.ok(earlier.history.data.some(row=>row.day==="2026-11-25"));
    assert.deepEqual(earlier.removals,[]);
    assert.equal(removalQueries.at(-1),"2026-11-25T22:00:00.000Z");
    const reads=removalQueries.length;
    const access=await loadActivity({only_access:"true"});
    assert.deepEqual(access.removals,[]);
    assert.equal(access.removalsTruncated, false);
    assert.equal(removalQueries.length,reads,"an access filter should never request admin removals");
  } finally {
    removalRows=[];
    removalTruncated = false;
  }
});
