// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { JSDOM } from "jsdom";
import { AppAccessList } from "./app-access-list.tsx";
import { sortAppsByRecentReading } from "./app-rows.tsx";
import { buildAppPractice } from "./app-practice.ts";
test("whole app rows open the app, name its data, and have no actions menu", () => {
  const apps = buildAppPractice("one").apps.map(app => ({ ...app, lastRead: "2026-11-30T12:00:00Z" }));
  const html = renderToStaticMarkup(React.createElement(AppAccessList, { language: "en-US", now: Date.parse("2026-11-30T13:00:00Z"), apps }));
  assert.match(html, /ChatGPT/); assert.match(html, /Gmail/); assert.match(html, /Read 1 hour ago/); assert.match(html, /href="\/apps\/practice-access"/); assert.doesNotMatch(html, /More actions/);
});
test("every app row says when it last read, or Never read, and ends in a chevron", () => {
  const [app] = buildAppPractice("one").apps; assert.ok(app);
  const html = renderToStaticMarkup(React.createElement(AppAccessList, { language: "en-US", now: Date.parse("2026-11-30T13:00:00Z"), apps: [{ ...app, lastRead: "2026-11-30T12:00:00Z" }, { ...app, hrefId: "other", name: "Other", lastRead: null }] }));
  assert.equal(html.match(/rr-g-row__chevron/g)?.length, 2);
  assert.match(html, /Read 1 hour ago/); assert.match(html, /Never read/);
  assert.doesNotMatch(html, /rr-g-row__time/);
});
test("stopped rows do not promise present access", () => {
  const apps = buildAppPractice("one").apps; for (const app of apps) { app.state = "stopped"; app.stoppedReason = "removed"; }
  const html = renderToStaticMarkup(React.createElement(AppAccessList, { language: "en-US", now: Date.now(), apps, stopped: true }));
  assert.match(html, /Removed/); assert.doesNotMatch(html, /Can read|Last read/);
});

test("a verified app's row says where it connected through, and that it is verified", () => {
  const [app] = buildAppPractice("one").apps; assert.ok(app);
  const html = renderToStaticMarkup(React.createElement(AppAccessList, { language: "en-US", now: Date.now(), apps: [{ ...app, verified: true, verifiedHost: "chatgpt.com" }] }));
  assert.match(html, /Connected through chatgpt\.com · verified/);
  assert.doesNotMatch(html, /not verified|not confirmed|couldn.t confirm/i);
});

test("a row says what is known about where an app goes, and only a verified app says verified", () => {
  const [app] = buildAppPractice("one").apps; assert.ok(app);
  const apps = [
    { ...app, hrefId: "good", name: "ChatGPT", verified: true, verifiedHost: "chatgpt.com" },
    { ...app, hrefId: "bad", name: "ChatGPT", verified: false, verifiedHost: null },
  ];
  const rows = renderToStaticMarkup(React.createElement(AppAccessList, { language: "en-US", now: Date.now(), apps })).split(/(?=<a )/).filter(row => row.includes("/apps/"));
  assert.equal(rows.length, 2);
  const [good, bad] = rows as [string, string];
  assert.match(good, /Connected through chatgpt\.com · verified/);
  assert.match(bad, /Connected through chatgpt\.com · Read/);
  for (const row of [good, bad]) assert.doesNotMatch(row, /not confirmed|not verified|Origin not confirmed|Returns to/i);
  const stopped = renderToStaticMarkup(React.createElement(AppAccessList, { language: "en-US", now: Date.now(), apps: [{ ...apps[1]!, state: "stopped" as const, stoppedReason: "removed" as const }], stopped: true }));
  assert.doesNotMatch(stopped, /Connected through|No address given/);
});

test("an app on this computer has no address line, an app with no address says so, and several registrations are counted", () => {
  const [app] = buildAppPractice("one").apps; assert.ok(app);
  const base = { ...app, verified: false, verifiedHost: null, localSignIns: false };
  const connection = (clientId: string) => ({ clientId, inForce: true, lastRead: null, since: null, sources: [] }) as never;
  const second = (patch: Record<string, unknown>) => {
    const html = renderToStaticMarkup(React.createElement(AppAccessList, { language: "en-US", now: Date.now(), apps: [{ ...base, ...patch }] }));
    return new JSDOM(html).window.document.querySelector(".rr-g-row__second")?.textContent ?? "";
  };
  assert.match(second({ place: "this computer" }), /^Read /);
  assert.match(second({ place: "this computer", connections: [connection("a"), connection("b")] }), /^2 connections · Read /);
  assert.match(second({ place: "no address given" }), /^No address given · Read /);
  assert.match(second({ place: "notes.example", connections: [connection("a"), connection("b"), connection("c")] }), /^Connected through notes\.example · 3 connections · Read /);
  assert.equal(second({ place: "this computer", localSignIns: true, connections: [connection("a"), connection("b")] }), "2 connections");
  assert.equal(second({ place: "this computer", localSignIns: true, connections: [connection("a")] }), "");
});

test("apps that no longer have access show at most three", () => {
  const [app] = buildAppPractice("one").apps; assert.ok(app);
  const apps = Array.from({ length: 7 }, (_, index) => ({ ...app, hrefId: `gone-${index}`, name: `Gone ${index}`, state: "stopped" as const, stoppedReason: "removed" as const }));
  const html = renderToStaticMarkup(React.createElement(AppAccessList, { language: "en-US", now: Date.now(), apps, stopped: true }));
  assert.equal(html.match(/href="\/apps\/gone-/g)?.length, 3);
  assert.doesNotMatch(html, /Show all/);
});

test("apps sort by last read, then by name with numbers in order", () => {
  const names=sortAppsByRecentReading([
    {name:"Reading app 39",lastRead:null},{name:"Reading app 4",lastRead:null},{name:"Old",lastRead:"2026-11-01T00:00:00Z"},{name:"New",lastRead:"2026-11-30T00:00:00Z"},
  ]).map(app=>app.name);
  assert.deepEqual(names,["New","Old","Reading app 4","Reading app 39"]);
});

test("apps sort by the instant of the last read, not by its text", () => {
  const names = sortAppsByRecentReading([
    { name: "Earlier", lastRead: "2026-12-01T10:00:00.100Z" },
    { name: "Later", lastRead: "2026-12-01T10:00:00Z" },
    { name: "Offset", lastRead: "2026-12-01T12:30:00+02:00" },
  ]).map((app) => app.name);
  // 10:00:00.100Z is after 10:00:00Z; 12:30+02:00 is 10:30Z, the newest.
  assert.deepEqual(names, ["Offset", "Earlier", "Later"]);
});

test("the app's read time is the same on both sides of a hydration clock boundary", (context) => {
  const readAt = Date.parse("2026-11-30T12:00:00Z");
  const now = readAt + 44_000;
  const apps = buildAppPractice("one").apps.map(app => ({ ...app, lastRead: new Date(readAt).toISOString() }));
  const props = { apps, language: "en-US", now };
  const clock = context.mock.method(Date, "now", () => now);
  const html = renderToStaticMarkup(React.createElement(AppAccessList, props));
  clock.mock.mockImplementation(() => readAt + 46_000);
  const hydrated = renderToStaticMarkup(React.createElement(AppAccessList, props));
  assert.ok(html.includes("Read just now"));
  assert.equal(hydrated, html);
});

test("Apps appends the nearest live deadline and keeps the existing row facts", () => {
  const [app] = buildAppPractice("one").apps;
  assert.ok(app);
  const [source] = app.sourceAccess;
  assert.ok(source);
  const now = Date.parse("2026-12-02T18:00:00Z");
  const clock = { offset: -360, timeZone: "America/Chicago" };
  const soon = { ...source, in_force: true, expires_at: "2026-12-03T12:23:00Z" };
  const late = { ...source, in_force: true, expires_at: "2026-12-10T18:00:00Z" };
  const permanent = { ...source, in_force: true, expires_at: null };
  const render = (sourceAccess: typeof app.sourceAccess, viewerClock: typeof clock | null = clock) =>
    renderToStaticMarkup(React.createElement(AppAccessList, { language: "en-US", now, clock: viewerClock, apps: [{ ...app, lastRead: null, sourceAccess }] }));
  assert.match(render([late, permanent, soon]), /Never read · Gmail · Ends Dec 3 at 06:23/);
  assert.doesNotMatch(render([late, permanent]), /Ends /);
  assert.doesNotMatch(render([soon], null), /Ends /);
});
