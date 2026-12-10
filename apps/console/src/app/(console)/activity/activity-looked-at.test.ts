// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { buildAppPractice } from "../apps/app-practice.ts";
import type { AppLook } from "../lib/ref-client.ts";
import { activityDayGroups, activityItems, ActivityView } from "./activity-view.tsx";

Object.assign(globalThis, { React });

const app = buildAppPractice("one").apps[0]!;
const look = (over: Partial<AppLook> = {}): AppLook => ({
  id: "look-g1",
  client_id: app.clientIds[0]!,
  grant_id: "g1",
  day: "2026-11-25",
  at: "2026-11-25T12:00:00.000Z",
  ...over,
});
const days = (looks: AppLook[], params: Record<string, string | undefined> = {}) =>
  activityDayGroups({ rows: [], changes: [], looks, apps: [app], sources: [], offset: 0, language: "en-US", now: Date.parse("2026-11-26T00:00:00Z"), params });

test("Activity says an app looked at the list of what it can read, once per approval", () => {
  const groups = days([look(), look({ id: "look-g2", grant_id: "g2", at: "2026-11-25T13:00:00.000Z" })]);
  const titles = groups.flatMap((group) => group.rows.map((row) => row.title));
  assert.deepEqual(titles, [`${app.name} looked at the list of what it can read.`, `${app.name} looked at the list of what it can read.`]);
  assert.equal(groups.length, 1);
});

test("a look by an app this person has no approval of is not shown, and 'Only changes to access' hides looks", () => {
  assert.deepEqual(days([look({ client_id: "another-persons-app" })]), []);
  assert.deepEqual(days([look()], { only_access: "true" }), []);
});

test("a day with only a look is not an empty Activity page", () => {
  const items = activityItems({ rows: [], changes: [], looks: [look()], apps: [app], sources: [] });
  assert.equal(items.length, 1);
  const html = renderToStaticMarkup(
    React.createElement(ActivityView, { rows: [], changes: [], looks: [look()], apps: [app], sources: [], offset: 0, language: "en-US", now: Date.parse("2026-11-26T00:00:00Z"), days: 7 }),
  );
  assert.match(html, /looked at the list of what it can read\./);
  assert.doesNotMatch(html, /No app has read your data yet/);
});
