// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import {mock,test} from "node:test";
import {buildAppPractice} from "../apps/app-practice.ts";
const registration=buildAppPractice("mixed").registrations[0]!;
let query: Record<string,unknown>={};
let historyOverride: Record<string,unknown>={};
let viewerZone: string | number = 120;
mock.module("../lib/ref-client.ts",{exports:{listAppAccess:async()=>({data:[registration]}),listAppHistory:async(input:Record<string,unknown>)=>{query=input;return {mode:"days",identities:[{...registration,client_id:"https://chatgpt.com/metadata/repeat",sources:[]},{...registration,client_id:"cli_lookalike",domain_control_verified:false,sources:[]},{...registration,client_id:"never-allowed",client_name:"Claude",return_host:"claude.ai",sources:[]}],data:[registration.client_id,"https://chatgpt.com/metadata/repeat","cli_lookalike","never-allowed"].map(client_id=>({day:"2026-11-25",client_id,reads:3,across_sources:3,sources:[],permission_refusals:0,last_at:"2026-11-25T12:00:00.000Z"})),changes:[],looks:[registration.client_id,"cli_lookalike"].map(client_id=>({id:`look-${client_id}`,client_id,grant_id:null,day:"2026-11-25",at:"2026-11-25T12:00:00.000Z"})),has_more:false,next_cursor:null,...historyOverride};}}});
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
    assert.deepEqual((await loadActivity({only_failed:"true"})).removals,[]);
    assert.equal(removalQueries.length,reads,"an access or failure filter should never request admin removals");
  } finally {
    removalRows=[];
    removalTruncated = false;
  }
});

test("the last page keeps an older look through the load and the render, with and without a connector removal", async (t) => {
  const { loadActivity } = await import("./load-activity.ts");
  const { activityDayGroups } = await import("./activity-view.tsx");
  const { groupAppHistory } = await import("../history/history-apps.ts");
  t.mock.method(Date, "now", () => Date.parse("2026-11-26T18:00:00Z"));
  const row = { day: "2026-11-25", client_id: registration.client_id, reads: 3, across_sources: 3, sources: [], permission_refusals: 0, last_at: "2026-11-25T12:00:00.000Z" };
  const older = { id: "look-g", client_id: registration.client_id, grant_id: "g", day: "2026-11-20", at: "2026-11-20T09:00:00.000Z" };
  // One ordinary day, one older look, no next page: what the server sends for the last page.
  historyOverride = { data: [row], looks: [older], has_more: false, before_day: null, first_day: "2026-11-25" };
  const shown = async (params: Record<string, string | undefined>) => {
    const model = await loadActivity(params);
    if (model.history.mode !== "days") throw new Error("wrong mode");
    const groups = activityDayGroups({
      rows: groupAppHistory(model.history.data, model.apps), changes: model.history.changes, looks: model.history.looks, apps: model.apps,
      sources: model.sources, removals: model.removals, offset: model.offset, language: model.language, zone: model.zone, now: model.now, days: 1, params,
    });
    return { model, days: groups.map((group) => group.id), titles: groups.flatMap((group) => group.rows.map((item) => item.title)) };
  };
  try {
    const plain = await shown({});
    assert.deepEqual(plain.days, ["2026-11-25", "2026-11-20"]);
    assert.ok(plain.titles.some((title) => /looked at the list of what it can read$/.test(String(title))));
    assert.equal(plain.model.history.before_day, null);
    // A removal on the same day as the ordinary day leaves nothing earlier to page to: the look stays.
    removalRows = [{ id: "same-day", actor: "Sam", source: "Example", at: "2026-11-25T08:00:00.000Z" }];
    const sameDay = await shown({});
    assert.equal(sameDay.model.history.mode === "days" ? sameDay.model.history.looks.length : 0, 1);
    assert.ok(sameDay.days.includes("2026-11-20"));
    // A removal on a newer day makes the older days the next page: the look waits for it, and that page lists it.
    removalRows = [{ id: "newer", actor: "Sam", source: "Example", at: "2026-11-26T12:00:00.000Z" }];
    const newer = await shown({});
    assert.equal(newer.model.history.before_day, "2026-11-26");
    assert.deepEqual(newer.model.history.mode === "days" ? newer.model.history.looks : [], []);
    const next = await shown({ before: "2026-11-26" });
    assert.ok(next.days.includes("2026-11-20"));
    assert.ok(next.days.includes("2026-11-25"));
  } finally {
    historyOverride = {};
    removalRows = [];
  }
});
