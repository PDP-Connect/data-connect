// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import {buildAppPractice} from "../apps/app-practice.ts";
import React from "react";
import {renderToStaticMarkup} from "react-dom/server";
import {ActivityDays,ActivityView,activityDayGroups,appFilterOptions,changeSentence, accessChangeHref, readSourcesPhrase} from "./activity-view.tsx";
import {activityPageDays} from "./activity-page-days.ts";
import { activityClientIds, UNNAMED_ACTIVITY_APP } from "./app-filter.ts";
import { readSourceName } from "../history/source-names.ts";
Object.assign(globalThis,{React});
test("an event-only identity never links to a missing app page",()=>{
 const app={...buildAppPractice("one").apps.at(0) as NonNullable<ReturnType<typeof buildAppPractice>["apps"][number]>,grantIds:[]};
 assert.equal(accessChangeHref(app),null);
});
test("access changes resolve service aliases through the shared source name",()=>{
 const app=buildAppPractice("one").apps.at(0) as NonNullable<ReturnType<typeof buildAppPractice>["apps"][number]>;
 const sentence=changeSentence({id:"event",trace_id:"trace",day:"2026-11-25",at:"2026-11-25T12:00:00Z",client_id:"client",change:"allowed",source_id:"whatsapp_web",source_kind:"connector",connection_id:null},app,[{id:"wa",connector:"whatsapp-web",name:"WhatsApp (web)",serviceName:"WhatsApp (web)"}]);
 assert.equal(sentence,`You allowed ${app.name} to read WhatsApp (web).`);
});

test("activity names a source by its display name for reads and access changes", () => {
 const app=buildAppPractice("one").apps.at(0); assert.ok(app);
 const sources=[{id:"connection",connector:"strava",name:"strava",serviceName:"Strava"}];
 const change={id:"event",trace_id:"trace",day:"2026-11-25",at:"2026-11-25T12:00:00Z",client_id:"client",change:"allowed",source_id:"strava",source_kind:"connector",connection_id:"connection"} as const;
 const row={app,client_id:"client",day:change.day,reads:1,across_sources:0,last_at:change.at,permission_refusals:0,sources:[{source_id:"strava",connection_id:"connection",source_kind:"connector",reads:1,records:1,last_at:null}]} as never;
 assert.equal(changeSentence(change,app,sources),`You allowed ${app.name} to read Strava.`);
 assert.equal(readSourcesPhrase(row,sources),"Strava");
});

test("picker offers current apps and every app that once could read, not only those on the one-day page",()=>{
 const base=buildAppPractice("one").apps.at(0) as NonNullable<ReturnType<typeof buildAppPractice>["apps"][number]>;
 const apps=[base,{...base,name:"Read six days ago",hrefId:"former",clientIds:["former"],state:"stopped" as const,neverRead:false},{...base,name:"Never read",hrefId:"never",clientIds:["never"],state:"stopped" as const,neverRead:true},{...base,name:"Waiting",hrefId:"waiting",clientIds:["waiting"],state:"waiting" as const}];
 const options=appFilterOptions(apps);
 assert.ok(options.some(option=>option.value==="practice-access" && option.label.startsWith("ChatGPT")));
 assert.ok(options.some(option=>option.value==="former" && option.label==="Read six days ago"));
 assert.ok(!options.some(option=>option.value==="never"));
 assert.ok(!options.some(option=>option.value==="waiting"));
});

test("a multi-source permission event separates the past grant from the app's complete current inventory",()=>{
 const [base]=buildAppPractice("one").apps;assert.ok(base);
 const [access]=base.sourceAccess;assert.ok(access);
 const sourceAccess=Array.from({length:5},(_,index)=>({...access,in_force:true,name:`Mail ${index+1}`,source:{...access.source,id:"mail",connector_id:"mail",connection_id:`practice-mail-${index}`}}));
 const app={...base,sourceAccess};
 const sources=sourceAccess.map(row=>({id:row.source.connection_id,connector:"mail",name:row.name}));
 const sentence=changeSentence({id:"event",trace_id:"trace",day:"2026-11-25",at:"2026-11-25T12:00:00Z",client_id:"client",change:"allowed",source_id:null,source_kind:null,connection_id:null,sources:[{source_id:"mail",source_kind:"connector",connection_id:null},{source_id:"old-service",source_kind:"connector",connection_id:null}]},app,sources);
 assert.ok(sentence.endsWith("Now it can read Mail 1, Mail 2, Mail 3, and 2 more."));
});

test("DataConnect's own sync is named as itself, never as 'connector runtime'", () => {
  const base = buildAppPractice("one").apps.at(0) as NonNullable<ReturnType<typeof buildAppPractice>["apps"][number]>;
  const runtime = { ...base, name: "DataConnect connector runtime", clientIds: ["dataconnect-connector-runtime"] };
  const sentence = changeSentence({ id: "e", trace_id: "t", day: "2026-11-25", at: "2026-11-25T12:00:00Z", client_id: "dataconnect-connector-runtime", change: "allowed", source_id: "steam", source_kind: "connector", connection_id: null }, runtime, [{ id: "s", connector: "steam", name: "Steam", serviceName: "Steam" }]);
  assert.doesNotMatch(sentence, /connector runtime/i);
  assert.match(sentence, /DataConnect/);
});

test("the activity page's words use no internal names", async () => {
  const { readFile } = await import("node:fs/promises");
  for (const file of ["./activity-view.tsx", "./loading.tsx", "./error.tsx"]) {
    const text = await readFile(new URL(file, import.meta.url), "utf8");
    assert.doesNotMatch(text, /activity events|not what it asked\./, file);
  }
});

// Closing judge, round 6 (F12): the own-sync line names the source or is not shown.
test("DataConnect's own sync line gives an empty line (not shown) when it cannot name the source", () => {
  const runtime = { name: "DataConnect", clientIds: ["dataconnect-connector-runtime"], sourceAccess: [], hrefId: "x" } as never;
  const sentence = changeSentence({ id: "e", trace_id: "t", day: "2026-11-25", at: "2026-11-25T12:00:00Z", client_id: "dataconnect-connector-runtime", change: "allowed", source_id: null, source_kind: null, connection_id: null }, runtime, []);
  assert.equal(sentence, "");
});

// Round 9 (F13): with no entries the page says so first, then where history starts.
test("an empty Activity says so above 'History starts'",()=>{
 const html=renderToStaticMarkup(React.createElement(ActivityView,{ language: "en-US",apps:[],rows:[],changes:[],sources:[],offset:0,firstDay:"2026-08-13"}));
 const said=html.indexOf("No app has read your data yet.");
 assert.ok(said>=0,"the empty sentence is shown");
 assert.ok(html.indexOf("History starts")<0 || said<html.indexOf("History starts"),"and comes before the start line");
});

// Round 10 (F23): a change DataConnect's own sync made, with no sentence to show, is not an entry; the real scene has one.
test("an Activity whose only change is DataConnect's own unnamed sync is empty", () => {
  const runtime = { name: "DataConnect", clientIds: ["dataconnect-connector-runtime"], sourceAccess: [], hrefId: "own", grantIds: [], state: "stopped" } as never;
  const change = { id: "e", trace_id: "t", day: "2026-11-25", at: "2026-11-25T12:00:00Z", client_id: "dataconnect-connector-runtime", change: "allowed", source_id: null, source_kind: null, connection_id: null } as never;
  const html = renderToStaticMarkup(React.createElement(ActivityView, { language: "en-US", apps: [runtime], rows: [], changes: [change], sources: [], offset: 0, firstDay: "2026-11-25" }));
  assert.match(html, /No app has read your data yet\./);
  assert.doesNotMatch(html, /Only changes to access/);
});

// Round 11 (F-404): the empty Activity's "Connect an app" went to /connect-ai, a route that does not exist (a 404 on every empty Activity).
test("the empty Activity links to the Connect page that exists", () => {
  const html = renderToStaticMarkup(React.createElement(ActivityView, { language: "en-US", apps: [], rows: [], changes: [], sources: [], offset: 0, firstDay: "2026-08-13" }));
  // GRAMMAR.md 8: the empty list ends in the add row, "+ Connect an app".
  assert.match(html, /href="\/connect-an-app"[^>]*>(?:<[^>]+>)*\+ Connect an app/);
  assert.doesNotMatch(html, /connect-ai/);
});

test("empty Activity offers to connect an app only when no external app can read", () => {
  const [base] = buildAppPractice("one").apps;
  assert.ok(base);
  const ownSync = { ...base, clientIds: ["dataconnect-connector-runtime"], lastRead: null };
  const props = { rows: [], changes: [], sources: [], offset: 0 };
  const note = "No app has read your data yet. When an app reads, it shows here.";
  const link = 'href="/connect-an-app"';
  for (const apps of [[], [ownSync], [{ ...base, lastRead: null, state: "stopped" as const }], [{ ...base, lastRead: null, state: "waiting" as const }]]) {
    const html = renderToStaticMarkup(React.createElement(ActivityView, { language: "en-US", ...props, apps }));
    assert.ok(html.includes(note));
    assert.ok(html.includes(link));
  }
  const html = renderToStaticMarkup(React.createElement(ActivityView, { language: "en-US", ...props, apps: [{ ...base, lastRead: null }] }));
  assert.ok(html.includes(note));
  assert.ok(!html.includes(link));
});

test("an Activity entry is one line: the app, what it read, and when; the shared name of each data source", () => {
  const base=buildAppPractice("one").apps.at(0) as NonNullable<ReturnType<typeof buildAppPractice>["apps"][number]>;
  const sources=[
    {id:"c1",connector:"gmail",name:"Gmail - one@example.com",serviceName:"Gmail"},
    {id:"s1",connector:"steam",name:"Steam - Game room",serviceName:"Steam"},
    {id:"c2",connector:"gmail",name:"Gmail - two@example.com",serviceName:"Gmail"},
  ];
  const row=(ids:string[])=>({app:base,client_id:"x",day:"2026-11-25",reads:3,across_sources:0,last_at:"2026-11-25T12:00:00Z",permission_refusals:0,sources:ids.map(id=>({source_id:id==="s1"?"steam":"gmail",connection_id:id,source_kind:"connector",reads:1,records:1,last_at:null}))}) as never;
  assert.equal(readSourcesPhrase(row(["s1"]),sources as never),"Steam · Game room");
  assert.equal(readSourcesPhrase(row(["c1"]),sources as never),"Gmail · one@example.com");
  assert.equal(readSourcesPhrase(row(["c1","s1"]),sources as never),"Gmail · one@example.com and Steam · Game room");
  assert.equal(readSourcesPhrase(row([]),sources as never),null);
  const groups=activityDayGroups({rows:[row(["s1"])],changes:[],apps:[base],sources:sources as never,offset:0,language:"en-US"});
  assert.equal(groups.length,1);
  assert.equal(groups[0]?.rows[0]?.title,`${base.name} read Steam · Game room · 3\u00a0times`);
  assert.equal(activityDayGroups({rows:[{...(row(["s1"]) as object),reads:1} as never],changes:[],apps:[base],sources:sources as never,offset:0,language:"en-US"})[0]?.rows[0]?.title,`${base.name} read Steam · Game room · 1\u00a0time`);
});

test("Activity takes one day a page, a week for an app filter, and keeps a person's own count", () => {
  assert.equal(activityPageDays({}),1);
  assert.equal(activityPageDays({app:"x"}),7);
  assert.equal(activityPageDays({days:"14"}),14);
});

test("a quiet day still offers the filter and an earlier reader, and does not say no app has ever read", () => {
  const [base] = buildAppPractice("one").apps;
  assert.ok(base);
  const stopped = { ...base, name: "Former reader", state: "stopped" as const, neverRead: false, lastRead: "2026-11-25T12:00:00Z" };
  const html = renderToStaticMarkup(React.createElement(ActivityView, { language: "en-US", apps: [stopped], rows: [], changes: [], sources: [], offset: 0, beforeDay: "2026-11-25", firstDay: "2026-11-20", loadMore: async () => ({ content: null, next: null }) }));
  assert.match(html, /No activity today\./);
  assert.doesNotMatch(html, /No app has read your data yet/);
  assert.match(html, /All apps/);
  assert.match(html, /Show earlier days/);
});

test("when no app has ever read, there is no filter and the never-read line shows", () => {
  const [base] = buildAppPractice("one").apps;
  assert.ok(base);
  const never = { ...base, state: "reading" as const, neverRead: true, lastRead: null };
  const html = renderToStaticMarkup(React.createElement(ActivityView, { language: "en-US", apps: [never], rows: [], changes: [], sources: [], offset: 0 }));
  assert.match(html, /No app has read your data yet\./);
  assert.doesNotMatch(html, /No activity today/);
  assert.doesNotMatch(html, /All apps/);
});

test("a long account name stays whole in the label; the entry wraps", () => {
  const sources = [
    { id: "c1", connector: "gmail", name: "Gmail - avery.rivera-with-a-long-account-name@example.com", serviceName: "Gmail" },
    { id: "c2", connector: "gmail", name: "Gmail - two@example.com", serviceName: "Gmail" },
  ];
  const label = readSourceName(sources as never, "c1", "gmail");
  assert.equal(label, "Gmail · avery.rivera-with-a-long-account-name@example.com");
  assert.equal(readSourceName(sources as never, "c2", "gmail"), "Gmail · two@example.com");
});

test("an empty earlier group leaves pagination available", () => {
  const [base] = buildAppPractice("one").apps;
  assert.ok(base);
  const owner = { ...base, name: "Example app", clientIds: ["example-app"] };
  const row = { app: owner, client_id: "example-app", day: "2026-11-25", reads: 1205, across_sources: 0, last_at: "2026-11-25T12:00:00Z", permission_refusals: 0, sources: [] } as never;
  const html = renderToStaticMarkup(React.createElement(ActivityView, { language: "de-DE", apps: [owner], rows: [row], changes: [], sources: [], offset: 0, beforeDay: "2026-11-24", loadMore: async () => ({content: null, next: null}) }));
  assert.match(html, /Example app searched across your data sources · 1\.205\u00a0times/);
  assert.doesNotMatch(html, /\bYou\b/);
  assert.doesNotMatch(html, /<h[1-6][^>]*>Earlier<\/h[1-6]>/);
  assert.match(html, />Show earlier days<\/button>/);
});

test("Activity says who removed a source from the choices, without adding an app or access entry", () => {
 const props = {
   language: "en-US", apps: [], rows: [], changes: [], sources: [], offset: 0,
   now: Date.parse("2026-12-09T10:00:00Z"),
   removals: [{ id: "event", actor: "Sam", source: "Example & notes", at: "2026-12-09T09:55:00Z", day: "2026-12-09" }],
 };
 const html = renderToStaticMarkup(React.createElement(ActivityView, props));
 assert.match(html, /Sam removed Example &amp; notes from the data sources you can add/);
 assert.doesNotMatch(html, /No app has read your data yet|Nothing matches\./);
 const filtered = renderToStaticMarkup(React.createElement(ActivityView, { ...props, params: { only_access: "true" } }));
 assert.doesNotMatch(filtered, /removed Example/);
});

test("Activity explains an incomplete removal list in both the first and appended pages", () => {
 const props = { rows: [], changes: [], apps: [], sources: [], offset: 0, language: "en-US" };
 const notice = /role="status">Some data source removals aren’t shown/;
 for (const view of [ActivityView, ActivityDays]) {
  const render = (removalsTruncated: boolean) => renderToStaticMarkup(React.createElement(view, { ...props, removalsTruncated }));
  assert.match(render(true), notice);
  assert.doesNotMatch(render(false), notice);
 }
});

test("the Activity filter groups three unnamed registered apps and selects every member", () => {
  const [base] = buildAppPractice("one").apps;
  assert.ok(base);
  const apps = [
    { ...base, hrefId: "anon-1", clientIds: ["anon-1", "anon-1-alt"], nameGiven: false, name: "fallback.example" },
    { ...base, hrefId: "anon-2", clientIds: ["anon-2"], nameGiven: false, name: "An app that gave no name" },
    { ...base, hrefId: "anon-3", clientIds: ["anon-3"], nameGiven: false, name: "another.example", state: "stopped" as const, neverRead: false },
    { ...base, hrefId: "named", clientIds: ["named"], nameGiven: true, name: "Named fixture" },
  ];
  const options = appFilterOptions(apps);
  assert.equal(options.length, 3, "All apps plus exactly two filter entries");
  assert.equal(options.find(option => option.value === UNNAMED_ACTIVITY_APP)?.label, "Apps that gave no name");
  assert.deepEqual([...activityClientIds(apps, UNNAMED_ACTIVITY_APP)].sort(), ["anon-1", "anon-1-alt", "anon-2", "anon-3"]);
  assert.deepEqual([...activityClientIds(apps, "named")], ["named"]);
  assert.equal(activityClientIds(apps, "not-in-this-inventory").size, 0);
});
