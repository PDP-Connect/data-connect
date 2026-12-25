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
  assert.deepEqual(titles, [`${app.name} looked at the list of what it can read`, `${app.name} looked at the list of what it can read`]);
  assert.equal(groups.length, 1);
});

test("a look by an app this person has no approval of is not shown, and 'Only changes to access' hides looks", () => {
  assert.deepEqual(days([look({ client_id: "another-persons-app" })]), []);
  assert.deepEqual(days([look()], { only_access: "true" }), []);
});

test("'Only failed activity' lists what apps were refused, and nothing else", () => {
  const refused = { day: "2026-11-25", client_id: app.clientIds[0]!, app, reads: 3, across_sources: 3, sources: [], permission_refusals: 2, last_at: "2026-11-25T12:00:00.000Z", last_refusal_at: "2026-11-25T11:00:00.000Z" };
  const list = (params: Record<string, string | undefined>) =>
    activityItems({ rows: [refused], changes: [], looks: [look()], apps: [app], sources: [], params }).map((item) => item.key);
  assert.equal(list({}).length, 3);
  assert.deepEqual(list({ only_failed: "true" }), [`refused-${app.hrefId}`]);
});

test("a day with only a look is not an empty Activity page", () => {
  const items = activityItems({ rows: [], changes: [], looks: [look()], apps: [app], sources: [] });
  assert.equal(items.length, 1);
  const html = renderToStaticMarkup(
    React.createElement(ActivityView, { rows: [], changes: [], looks: [look()], apps: [app], sources: [], offset: 0, language: "en-US", now: Date.parse("2026-11-26T00:00:00Z"), days: 7 }),
  );
  assert.match(html, /looked at the list of what it can read/);
  assert.doesNotMatch(html, /No app has read your data yet/);
});

const change = (day: string, at: string) => ({
  id: `change-${day}`, trace_id: `trace-${day}`, day, at, client_id: app.clientIds[0]!, change: "allowed" as const,
  source_id: null, source_kind: null, connection_id: null,
});
const onePage = (looks: AppLook[], params: Record<string, string | undefined> = {}) =>
  activityDayGroups({ rows: [], changes: [change("2026-11-23", "2026-11-23T10:00:00.000Z")], looks, apps: [app], sources: [], offset: 0, language: "en-US", days: 1, now: Date.parse("2026-11-26T00:00:00Z"), params });

test("a newer day with only a look does not take the one-day page from an older access change", () => {
  const titles = (params?: Record<string, string | undefined>) =>
    onePage([look({ day: "2026-11-24", at: "2026-11-24T10:00:00.000Z" })], params).map((group) => [group.id, group.rows.map((row) => row.title)]);
  const withLook = titles();
  assert.deepEqual(withLook.map(([day]) => day), ["2026-11-24", "2026-11-23"]);
  assert.equal(withLook[0]?.[1]?.[0], `${app.name} looked at the list of what it can read`);
  assert.match(String(withLook[1]?.[1]?.[0]), /You allowed/);
  // "Only changes to access" keeps the change and drops the look, instead of saying nothing matches.
  assert.deepEqual(titles({ only_access: "true" }).map(([day]) => day), ["2026-11-23"]);
  const html = renderToStaticMarkup(
    React.createElement(ActivityView, {
      rows: [], changes: [change("2026-11-23", "2026-11-23T10:00:00.000Z")], looks: [look({ day: "2026-11-24", at: "2026-11-24T10:00:00.000Z" })],
      apps: [app], sources: [], offset: 0, language: "en-US", days: 1, params: { only_access: "true" }, now: Date.parse("2026-11-26T00:00:00Z"),
    }),
  );
  assert.doesNotMatch(html, /Nothing matches/);
});

test("every look the server sent for the page is shown: a one-day page keeps an older look and the day limit trims only the other items", () => {
  const groups = onePage([look({ day: "2026-11-21", at: "2026-11-21T10:00:00.000Z" })]);
  assert.deepEqual(groups.map((group) => group.id), ["2026-11-23", "2026-11-21"]);
  assert.equal(groups[1]?.rows[0]?.title, `${app.name} looked at the list of what it can read`);
  // Two ordinary days on a one-day view: the older one is trimmed, the look is not.
  const trimmed = activityDayGroups({
    rows: [], changes: [change("2026-11-23", "2026-11-23T10:00:00.000Z"), change("2026-11-22", "2026-11-22T10:00:00.000Z")],
    looks: [look({ day: "2026-11-21", at: "2026-11-21T10:00:00.000Z" })], apps: [app], sources: [], offset: 0, language: "en-US", days: 1, now: Date.parse("2026-11-26T00:00:00Z"),
  });
  assert.deepEqual(trimmed.map((group) => group.id), ["2026-11-23", "2026-11-21"]);
});
