// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { appPlaceLine, pendingClientLine } from "./app-access-words.ts";

const TECHNICAL_APP_NAMES = /groupGrantAccessByApp\(registrations,\s*now,\s*\[\],\s*sourceNames\)/;

test("Connect's technical app list uses the same data-source names as Apps", async () => {
  const connect = await readFile(new URL("../connect-an-app/technical/page.tsx", import.meta.url), "utf8");
  assert.match(connect, TECHNICAL_APP_NAMES);
});

test("the place line carries the not-verified mark the same way on the list and the page", () => {
  assert.equal(appPlaceLine({ name: "Scene Assistant", place: "this computer", verified: false }), "this computer · not verified");
  assert.equal(appPlaceLine({ name: "Scene Assistant", place: "no address given", verified: false }), "not verified");
  assert.equal(appPlaceLine({ name: "Scene Assistant", place: "claude.ai", verified: true }), "claude.ai");
});

test("the list says what the app's page says, not 'all your data sources'", async () => {
  const list = await readFile(new URL("./app-rows.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(list, /all your data sources/i);
  // round-5.md: the list carries sources only; kinds belong on the app page.
  assert.match(list, /app.sources/);
  assert.match(list, /Not verified/);
  const page = await readFile(new URL("./[grantId]/app-page.tsx", import.meta.url), "utf8");
  assert.match(page, /appAccessKindLine/);
});

test("on an app's page the warning that explains Remove access comes before the button, and 'has not read anything yet' is said once", async () => {
  const page = await readFile(new URL("./[grantId]/app-page.tsx", import.meta.url), "utf8");
  assert.ok(page.indexOf("could not confirm who runs this app") < page.indexOf('name="Remove access"'), "warning first");
  assert.equal((page.match(/Has not read anything yet\./g) ?? []).length, 0);
});

// Round 7 (F4): the list and the app's page took the kinds from two copies of one expression.
test("the app's page reads a row's kinds from the same function as the list", async () => {
  const { readFileSync } = await import("node:fs");
  const page = readFileSync(new URL("./[grantId]/app-page.tsx", import.meta.url), "utf8");
  assert.match(page, /appAccessKindLine\(source\)/);
  assert.doesNotMatch(page, /isOwnerRecordKind/);
});

test("a request from an app with no name is never described by 'not verified' alone", () => {
  const now = Date.parse("2026-11-29T12:00:00Z");
  const registered_at = "2026-11-29T11:57:00Z";
  assert.equal(
    pendingClientLine({ display_name: null, registered_at, return_host: "tools.example", verified_domain: null }, now),
    "Sends you back to tools.example · not verified · registered 3 minutes ago"
  );
  assert.equal(
    pendingClientLine({ display_name: null, registered_at, return_host: "claude.ai", verified_domain: "claude.ai" }, now),
    "claude.ai · verified domain · registered 3 minutes ago"
  );
  assert.equal(pendingClientLine(null, now), "not verified");
});

test("permission expiry uses the viewer's zone at expiry across daylight saving", async () => {
  const { appAccessEndLine } = await import("./app-access-words.ts");
  const now = Date.parse("2026-03-07T15:00:00Z");
  const expiry = "2026-03-08T15:00:00Z";
  assert.equal(appAccessEndLine(expiry, { offset: -360, timeZone: "America/Chicago" }, now), "Ends 8 Mar 2026 at 10:00");
  assert.equal(appAccessEndLine(expiry, { offset: -360 }, now), "Ends 8 Mar 2026 at 09:00");
  assert.equal(appAccessEndLine(null, { offset: -360 }, now), "No scheduled end date");
});

test("a live permission names its actual deadline in the reader's time", async () => {
  const { appAccessEndLine } = await import("./app-access-words.ts");
  const now = Date.parse("2026-12-02T18:00:00Z");
  assert.equal(appAccessEndLine("2026-12-02T22:40:00Z", { offset: -360 }, now), "Ends today at 16:40");
  assert.equal(appAccessEndLine("2026-12-04T02:00:00Z", { offset: -360 }, now), "Ends 3 Dec 2026 at 20:00");
  assert.equal(appAccessEndLine(null, { offset: -360 }, now), "No scheduled end date");
});

test("near deadlines use the actual time zone at expiry and a seven-day cutoff", async () => {
  const { appAccessEndingSoon } = await import("./app-access-words.ts");
  const { buildAppPractice } = await import("./app-practice.ts");
  const [app] = buildAppPractice("one").apps;
  assert.ok(app);
  const [source] = app.sourceAccess;
  assert.ok(source);
  const now = Date.parse("2026-03-07T14:00:00Z");
  const clock = { offset: -360, timeZone: "America/Chicago" };
  const render = (expires_at: string, in_force = true) =>
    appAccessEndingSoon({ ...app, sourceAccess: [{ ...source, expires_at, in_force }] }, clock, now);
  assert.equal(render("2026-03-07T22:40:00Z"), "Ends today at 16:40");
  assert.equal(render("2026-03-08T15:00:00Z"), "Ends 8 Mar at 10:00");
  assert.equal(render("2026-03-14T14:00:00Z"), "Ends 14 Mar at 09:00");
  assert.equal(render("2026-03-14T14:00:00.001Z"), "");
  assert.equal(render("2026-03-07T14:00:00Z"), "");
  assert.equal(render("2026-03-08T15:00:00Z", false), "");
});
