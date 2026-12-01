// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppAccessList } from "./app-access-list.tsx";
import { buildAppPractice } from "./app-practice.ts";
test("whole app rows open the app, name its data, and have no actions menu", () => {
  const apps = buildAppPractice("one").apps.map(app => ({ ...app, lastRead: "2026-11-30T12:00:00Z" }));
  const html = renderToStaticMarkup(React.createElement(AppAccessList, { now: Date.parse("2026-11-30T13:00:00Z"), apps }));
  assert.match(html, /ChatGPT/); assert.match(html, />Gmail</); assert.match(html, /Read 1 hour ago/); assert.match(html, /href="\/grants\/practice-access"/); assert.doesNotMatch(html, /More actions/);
});
test("stopped rows do not promise present access", () => {
  const apps = buildAppPractice("one").apps; for (const app of apps) { app.state = "stopped"; app.stoppedReason = "removed"; }
  const html = renderToStaticMarkup(React.createElement(AppAccessList, { now: Date.now(), apps, stopped: true }));
  assert.match(html, /Removed/); assert.doesNotMatch(html, /Can read|Last read/);
});

test("round 5: an unverified app has one attention line, with reading at the right", () => {
  const apps = buildAppPractice("one").apps.map(app=>({...app,verified:false}));
  const html=renderToStaticMarkup(React.createElement(AppAccessList,{ now: Date.now(), apps}));
  assert.match(html,/Not verified/); assert.match(html,/rr-g-row__time/);
  assert.doesNotMatch(html,/this computer|Has not read anything yet|Your owned games/);
});

test("the app's read time is the same on both sides of a hydration clock boundary", (context) => {
  const readAt = Date.parse("2026-11-30T12:00:00Z");
  const now = readAt + 44_000;
  const apps = buildAppPractice("one").apps.map(app => ({ ...app, lastRead: new Date(readAt).toISOString() }));
  const props = { apps, now };
  const clock = context.mock.method(Date, "now", () => now);
  const html = renderToStaticMarkup(React.createElement(AppAccessList, props));
  clock.mock.mockImplementation(() => readAt + 46_000);
  const hydrated = renderToStaticMarkup(React.createElement(AppAccessList, props));
  assert.ok(html.includes("Read just now"));
  assert.equal(hydrated, html);
});
