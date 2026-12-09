// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { appOriginLine, pendingClientLine } from "./app-access-words.ts";

const TECHNICAL_APP_NAMES = /groupGrantAccessByApp\(registrations,\s*now,\s*\[\],\s*sourceNames\)/;

test("Connect's technical app list uses the same data-source names as Apps", async () => {
  const connect = await readFile(new URL("../connect-an-app/technical/page.tsx", import.meta.url), "utf8");
  assert.match(connect, TECHNICAL_APP_NAMES);
});

test("an app DataConnect checked says where it connected through; an unchecked one says nothing here", () => {
  assert.equal(appOriginLine({ verifiedHost: "claude.ai" }), "Connected through claude.ai");
  assert.equal(appOriginLine({ verifiedHost: null }), "");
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
  assert.match(page, /appAccessKindLine\(source\)/);
  assert.doesNotMatch(page, /isOwnerRecordKind/);
});

const PERSON = { language: "en-US", zone: 0 } as const;

test("a request from an app with no name is never described by 'not verified' alone", () => {
  const now = Date.parse("2026-11-29T12:00:00Z");
  const registered_at = "2026-11-29T11:57:00Z";
  assert.equal(
    pendingClientLine({ display_name: null, registered_at, return_host: "tools.example", verified_domain: null }, now, PERSON),
    "Sends you back to tools.example · not verified · registered 3 minutes ago"
  );
  assert.equal(
    pendingClientLine({ display_name: null, registered_at, return_host: "claude.ai", verified_domain: "claude.ai" }, now, PERSON),
    "claude.ai · verified domain · registered 3 minutes ago"
  );
  assert.equal(pendingClientLine(null, now, PERSON), "not verified");
});

test("permission expiry uses the viewer's zone at expiry across daylight saving", async () => {
  const { appAccessEndLine } = await import("./app-access-words.ts");
  const now = Date.parse("2026-03-07T15:00:00Z");
  const expiry = "2026-03-08T15:00:00Z";
  assert.equal(appAccessEndLine(expiry, { offset: -360, timeZone: "America/Chicago" }, "en-US", now), "Ends Mar 8 at 10:00");
  assert.equal(appAccessEndLine(expiry, { offset: -360 }, "en-US", now), "Ends Mar 8 at 09:00");
  assert.equal(appAccessEndLine(null, { offset: -360 }, "en-US", now), "No scheduled end date");
});

test("a live permission names its actual deadline in the reader's time", async () => {
  const { appAccessEndLine } = await import("./app-access-words.ts");
  const now = Date.parse("2026-12-02T18:00:00Z");
  assert.equal(appAccessEndLine("2026-12-02T22:40:00Z", { offset: -360 }, "en-US", now), "Ends today at 16:40");
  assert.equal(appAccessEndLine("2026-12-04T02:00:00Z", { offset: -360 }, "en-US", now), "Ends Dec 3 at 20:00");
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
  assert.equal(render("2026-03-07T22:40:00Z"), "Ends today at 16:40");
  assert.equal(render("2026-03-08T15:00:00Z"), "Ends Mar 8 at 10:00");
  assert.equal(render("2026-03-14T14:00:00Z"), "Ends Mar 14 at 09:00");
  assert.equal(render("2026-03-14T14:00:00.001Z"), "");
  assert.equal(render("2026-03-07T14:00:00Z"), "");
  assert.equal(render("2026-03-08T15:00:00Z", false), "");
});

// Risk: the registered time of an unnamed app was worded in UTC and en-US whatever the viewer's clock said.
test("when an unnamed app registered is worded in the viewer's own day and language", () => {
  const now = Date.parse("2026-12-08T20:00:00Z");
  const client = { display_name: null, registered_at: "2026-11-30T03:00:00Z", return_host: "tools.example", verified_domain: null };
  const line = (person: { language: string; zone: string | number }) => pendingClientLine(client, now, person);
  assert.equal(line({ language: "en-US", zone: "America/Los_Angeles" }), "Sends you back to tools.example · not verified · registered Nov 29");
  assert.equal(line({ language: "en-US", zone: 0 }), "Sends you back to tools.example · not verified · registered Nov 30");
  assert.equal(line({ language: "en-GB", zone: "Asia/Tokyo" }), "Sends you back to tools.example · not verified · registered 30 Nov");
  assert.equal(
    pendingClientLine({ ...client, registered_at: "2026-11-30T20:00:00Z" }, now, { language: "en-GB", zone: "Asia/Tokyo" }),
    "Sends you back to tools.example · not verified · registered 1 Dec",
  );
  assert.equal(pendingClientLine({ ...client, registered_at: "not a time" }, now, PERSON), "Sends you back to tools.example · not verified");
});
