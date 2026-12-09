// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";


const TECHNICAL_APP_NAMES = /groupGrantAccessByApp\(registrations,\s*now,\s*\[\],\s*sourceNames\)/;

test("Connect's technical app list uses the same data-source names as Apps", async () => {
  const connect = await readFile(new URL("../connect-an-app/technical/page.tsx", import.meta.url), "utf8");
  assert.match(connect, TECHNICAL_APP_NAMES);
});

test("the list says what the app's page says, not 'all your data sources'", async () => {
  const list = await readFile(new URL("./app-rows.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(list, /all your data sources/i);
  // round-5.md: the list carries sources only; kinds belong on the app page.
  assert.match(list, /app.sources/);
  assert.doesNotMatch(list, /Not verified/);
  const page = await readFile(new URL("./[grantId]/app-page.tsx", import.meta.url), "utf8");
  assert.match(page, /appAccessKindLine/);
});

test("source: 'has not read anything yet' is said once on an app's page", async () => {
  const page = await readFile(new URL("./[grantId]/app-page.tsx", import.meta.url), "utf8");
  assert.equal((page.match(/Has not read anything yet\./g) ?? []).length, 0);
});

// Round 7 (F4): the list and the app's page took the kinds from two copies of one expression.
test("the app's page reads a row's kinds from the same function as the list", async () => {
  const { readFileSync } = await import("node:fs");
  const page = readFileSync(new URL("./[grantId]/app-page.tsx", import.meta.url), "utf8");
  assert.match(page, /appAccessKindLine\(source, language\)/);
  assert.doesNotMatch(page, /isOwnerRecordKind/);
});

test("permission expiry uses the viewer's zone at expiry across daylight saving", async () => {
  const { appAccessEndLine } = await import("./app-access-words.ts");
  const now = Date.parse("2026-03-07T15:00:00Z");
  const expiry = "2026-03-08T15:00:00Z";
  assert.equal(appAccessEndLine(expiry, { offset: -360, timeZone: "America/Chicago" }, "en-US", now), "Ends Mar\u00a08\u00a0at\u00a010:00");
  assert.equal(appAccessEndLine(expiry, { offset: -360 }, "en-US", now), "Ends Mar\u00a08\u00a0at\u00a009:00");
  assert.equal(appAccessEndLine(null, { offset: -360 }, "en-US", now), "No scheduled end date");
});

test("a live permission names its actual deadline in the reader's time", async () => {
  const { appAccessEndLine } = await import("./app-access-words.ts");
  const now = Date.parse("2026-12-02T18:00:00Z");
  assert.equal(appAccessEndLine("2026-12-02T22:40:00Z", { offset: -360 }, "en-US", now), "Ends today\u00a0at\u00a016:40");
  assert.equal(appAccessEndLine("2026-12-04T02:00:00Z", { offset: -360 }, "en-US", now), "Ends Dec\u00a03\u00a0at\u00a020:00");
  assert.equal(appAccessEndLine(null, { offset: -360 }, "en-US", now), "No scheduled end date");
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
    appAccessEndingSoon({ ...app, sourceAccess: [{ ...source, expires_at, in_force }] }, clock, now, "en-US");
  assert.equal(render("2026-03-07T22:40:00Z"), "Ends today\u00a0at\u00a016:40");
  assert.equal(render("2026-03-08T15:00:00Z"), "Ends Mar\u00a08\u00a0at\u00a010:00");
  assert.equal(render("2026-03-14T14:00:00Z"), "Ends Mar\u00a014\u00a0at\u00a009:00");
  assert.equal(render("2026-03-14T14:00:00.001Z"), "");
  assert.equal(render("2026-03-07T14:00:00Z"), "");
  assert.equal(render("2026-03-08T15:00:00Z", false), "");
});
