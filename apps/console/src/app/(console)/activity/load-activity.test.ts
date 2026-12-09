// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import {mock,test} from "node:test";
import {buildAppPractice} from "../apps/app-practice.ts";
const registration=buildAppPractice("mixed").registrations[0]!;
let query: Record<string,unknown>={};
let viewerZone: string | number = 120;
mock.module("../lib/ref-client.ts",{exports:{listAppAccess:async()=>({data:[registration]}),listAppHistory:async(input:Record<string,unknown>)=>{query=input;return {mode:"days",identities:[{...registration,client_id:"https://chatgpt.com/metadata/repeat",sources:[]},{...registration,client_id:"cli_lookalike",domain_control_verified:false,sources:[]},{...registration,client_id:"never-allowed",client_name:"Claude",return_host:"claude.ai",sources:[]}],data:[registration.client_id,"https://chatgpt.com/metadata/repeat","cli_lookalike","never-allowed"].map(client_id=>({day:"2026-11-25",client_id,reads:3,across_sources:3,sources:[],permission_refusals:0,last_at:"2026-11-25T12:00:00.000Z"})),changes:[],has_more:false,next_cursor:null};}}});
mock.module("../history/server-day.ts",{exports:{readPersonLanguage: async () => "en-US", readPersonOffset:async()=>120, readPersonDateSettings: async () => ({ language: "en-US", zone: viewerZone })}});
mock.module("../history/load-sources.ts",{exports:{loadHistorySources:async()=>[]}});
test("app filtering keeps to one identity document's reads, never another document at the same address or a lookalike",async()=>{
  const {loadActivity}=await import("./load-activity.ts");
  const result=await loadActivity({app:"practice-access"});
  assert.equal(result.history.mode,"days");
  assert.equal(result.history.data.length,1);
  assert.equal(query.client_ids,undefined);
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
  } finally {
    viewerZone = 120;
  }
});

test("an app without a permission can still be selected from its stored identity",async()=>{
  const {loadActivity}=await import("./load-activity.ts");
  const result=await loadActivity({app:"never-allowed"});
  assert.equal(result.history.data.length,1);
});
