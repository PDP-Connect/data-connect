// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";


const TECHNICAL_APP_NAMES = /groupGrantAccessByApp\(registrations,\s*now,\s*\[\],\s*sourceNames\)/;

test("grant ending words distinguish recorded causes and do not invent a legacy cause", async () => {
  const { approvalEndingReason } = await import("@pdpp/display");
  assert.equal(approvalEndingReason("owner"), "You ended this access.");
  assert.equal(approvalEndingReason("client", "Example App"), "Example App ended this access.");
  assert.equal(approvalEndingReason("client"), "This app ended this access.");
  assert.equal(approvalEndingReason("server"), "This server ended this access. It did not record why.");
  assert.equal(approvalEndingReason("expired"), "This access reached its end date.");
  assert.equal(approvalEndingReason(null), "This access was ended. This server did not record why.");
});

test("the app page says who ended the access last, and says so when nobody recorded it", async () => {
  const { appEndingLine } = await import("./app-presentation.ts");
  const ending = (at: string, cause: "owner" | "client" | "server" | "expired" | null) => ({ at, cause, deletionAsked: false });
  const older = ending("2026-01-01T00:00:00Z", "owner");
  assert.equal(appEndingLine("Daybook", "3 days ago", [older, ending("2026-02-01T00:00:00Z", "client")]), "Daybook ended this access 3 days ago.");
  assert.equal(appEndingLine("Daybook", "3 days ago", [older]), "You ended this access 3 days ago.");
  assert.equal(appEndingLine("Daybook", "3 days ago", [ending(older.at, "expired")]), "This access reached its end date 3 days ago.");
  assert.equal(appEndingLine("Daybook", "3 days ago", [ending(older.at, null)]), "It ended 3 days ago. DataConnect did not record why.");
  assert.equal(appEndingLine("Daybook", "3 days ago", []), "It ended 3 days ago.");
  const byServer = (serverReason: "client_security_changed" | "person_access_ended" | "approval_not_completed" | null) =>
    appEndingLine("Daybook", "3 days ago", [{ ...ending(older.at, "server"), serverReason }]);
  assert.equal(byServer("client_security_changed"), "This server ended this access 3 days ago because Daybook changed its security details, such as its keys or return addresses.");
  assert.equal(byServer("person_access_ended"), "This server ended this access 3 days ago because the person it belonged to no longer has access to this server.");
  assert.equal(byServer("approval_not_completed"), "This server ended this access 3 days ago because the approval could not be completed.");
  assert.equal(byServer(null), "This server ended this access 3 days ago. It did not record why.");
});

test("an existing stop is not told as an owner action; current owner removal still is", async () => {
  const list = await readFile(new URL("./app-rows.tsx", import.meta.url), "utf8");
  const page = await readFile(new URL("./[grantId]/app-page.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(list, /stoppedReason/);
  assert.doesNotMatch(page, /stoppedReason/);
  assert.match(page, /justRemoved\s*\? ` You ended this access/);
});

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

// Times are said in the reader's language; ICU may put a narrow space before AM/PM, so compare with plain spaces.
const plain = (text: string) => text.replace(/\s/gu, " ");

test("permission expiry uses the viewer's zone at expiry across daylight saving", async () => {
  const { appAccessEndLine } = await import("./app-access-words.ts");
  const now = Date.parse("2026-03-07T15:00:00Z");
  const expiry = "2026-03-08T15:00:00Z";
  assert.equal(plain(appAccessEndLine(expiry, { offset: -360, timeZone: "America/Chicago" }, "en-US", now)), "Ends Mar 8 at 10:00 AM");
  assert.equal(plain(appAccessEndLine(expiry, { offset: -360 }, "en-US", now)), "Ends Mar 8 at 9:00 AM");
  assert.equal(appAccessEndLine(null, { offset: -360 }, "en-US", now), "No scheduled end date");
});

test("a live permission names its actual deadline in the reader's time", async () => {
  const { appAccessEndLine } = await import("./app-access-words.ts");
  const now = Date.parse("2026-12-02T18:00:00Z");
  assert.equal(plain(appAccessEndLine("2026-12-02T22:40:00Z", { offset: -360 }, "en-US", now)), "Ends today at 4:40 PM");
  assert.equal(plain(appAccessEndLine("2026-12-04T02:00:00Z", { offset: -360 }, "en-US", now)), "Ends Dec 3 at 8:00 PM");
  // The reader's time settings: a 24-hour language says the same moment its own way.
  assert.equal(plain(appAccessEndLine("2026-12-02T22:40:00Z", { offset: -360 }, "en-GB", now)), "Ends today at 16:40");
  assert.equal(appAccessEndLine("2026-12-02T22:40:00Z", { offset: -360 }, "en-US", now), "Ends today\u00a0at\u00a04:40\u00a0PM");
  assert.equal(appAccessEndLine("2026-12-04T02:00:00Z", { offset: -360 }, "en-US", now), "Ends Dec\u00a03\u00a0at\u00a08:00\u00a0PM");
  assert.equal(appAccessEndLine(null, { offset: -360 }, "en-US", now), "No scheduled end date");
});

test("a day picked without a zone is read on the reader's own calendar: Dec 9 in UTC ends on Dec 10 in Tokyo", async () => {
  const { appAccessEndLine, appAccessNextEnd } = await import("./app-access-words.ts");
  const { buildAppPractice } = await import("./app-practice.ts");
  const [app] = buildAppPractice("one").apps;
  const [source] = app?.sourceAccess ?? [];
  assert.ok(app && source);
  // The native page saved 2026-12-09 as the end of that day in UTC.
  const stored = "2026-12-09T23:59:59.999Z";
  const tokyo = { offset: 540, timeZone: "Asia/Tokyo" };
  const now = Date.parse("2026-11-01T00:00:00Z");
  assert.equal(plain(appAccessEndLine(stored, tokyo, "en-US", now)), "Ends Dec 10 at 8:59 AM");
  // The Apps list says the end of every reading app, not only one within a week.
  const reading = { ...app, state: "reading" as const, sourceAccess: [{ ...source, expires_at: stored, in_force: true }] };
  assert.equal(plain(appAccessNextEnd(reading, tokyo, now, "en-US")), "Ends Dec 10 at 8:59 AM");
  assert.equal(appAccessNextEnd({ ...reading, sourceAccess: [{ ...source, expires_at: null, in_force: true }] }, tokyo, now, "en-US"), "");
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
    plain(appAccessEndingSoon({ ...app, sourceAccess: [{ ...source, expires_at, in_force }] }, clock, now, "en-US"));
  assert.equal(render("2026-03-07T22:40:00Z"), "Ends today at 4:40 PM");
  assert.equal(render("2026-03-08T15:00:00Z"), "Ends Mar 8 at 10:00 AM");
  assert.equal(render("2026-03-14T14:00:00Z"), "Ends Mar 14 at 9:00 AM");
  assert.equal(render("2026-03-14T14:00:00.001Z"), "");
  assert.equal(render("2026-03-07T14:00:00Z"), "");
  assert.equal(render("2026-03-08T15:00:00Z", false), "");
});

test("the question before removing one approval is a sentence, with the day it was given when that is known", async () => {
  const { removeConnectionEffect, removeConnectionQuestion } = await import("./app-access-words.ts");
  assert.equal(removeConnectionQuestion("Concert Finder", ["Dec 9"]), "Remove the access you gave Concert Finder on Dec 9?");
  assert.equal(removeConnectionQuestion("Concert Finder", ["Dec 9, 2025"]), "Remove the access you gave Concert Finder on Dec 9, 2025?");
  assert.equal(removeConnectionQuestion("Concert Finder", []), "Remove this access?");
  assert.equal(removeConnectionEffect(["Gmail"], null), "It can no longer read Gmail through this access.");
  const page = await readFile(new URL("./[grantId]/app-page.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(page, /name\.toLowerCase\(\)/);
});

test("a row that holds several approvals names them all, before and in the question", async () => {
  const { connectionName, removeConnectionEffect, removeConnectionQuestion } = await import("./app-access-words.ts");
  const days = ["Nov 20", "Dec 1", "Dec 9"];
  const plain = (words: string) => words.replace(/\u00a0/g, " ");
  assert.equal(plain(connectionName(days)), "3 approvals, the latest on Dec 9");
  assert.equal(plain(removeConnectionQuestion("Concert Finder", days)), "Remove the access you gave Concert Finder in 3 approvals?");
  assert.equal(removeConnectionEffect(["Gmail", "Notes"], "Concert Finder keeps its other access."), "It can no longer read Gmail and Notes through this access. Concert Finder keeps its other access.");
});

test("a list of approvals names every day, oldest first, and counts those of one day", async () => {
  const { approvedDays } = await import("./app-access-words.ts");
  const days: Record<string, string> = { "2026-11-01": "Nov 1", "2026-11-12": "Nov 12", "2026-12-09": "Dec 9" };
  const write = (at: string) => days[at.slice(0, 10)] ?? "on an unknown date";
  assert.equal(approvedDays(["2026-12-09T12:00:00Z", "2026-11-01T12:00:00Z", "2026-11-12T12:00:00Z"], write), "Nov 1, Nov 12 and Dec 9");
  assert.equal(approvedDays(["2026-11-12T12:00:00Z", "2026-11-12T15:00:00Z"], write), "2 on Nov 12");
  assert.equal(approvedDays(["2026-11-01T12:00:00Z", "2026-11-12T12:00:00Z", "2026-11-12T15:00:00Z"], write), "Nov 1 and 2 on Nov 12");
  assert.equal(approvedDays(["", "?"], write), "2 on an unknown date");
});

test("an approval says the time only beside another one of the same day", async () => {
  const { approvedOn } = await import("./app-access-words.ts");
  const write = { date: (at: string) => at.slice(0, 10), time: (at: string) => at.slice(11, 16) };
  const at = "2026-12-04T10:00:00Z";
  assert.equal(approvedOn(at, [at, "2026-12-05T10:00:00Z"], write), "2026-12-04");
  const later = "2026-12-04T10:00:30Z";
  const plain = (value: string) => approvedOn(value, [later, at], write).replace(/\u00a0/g, " ");
  assert.equal(plain(at), "2026-12-04 at 10:00 (1 of 2)", "two approvals of one minute never read the same");
  assert.equal(plain(later), "2026-12-04 at 10:00 (2 of 2)");
  assert.equal(approvedOn(at, [at, "2026-12-04T15:00:00Z"], write).replace(/\u00a0/g, " "), "2026-12-04 at 10:00");
});

test("limits from two approvals read as two parts, not as one narrower limit", async () => {
  const { appAccessLimitLines } = await import("./app-access-words.ts");
  const row = {
    limitedKinds: [{ name: "Messages", limits: [
      { selectedFields: 2, since: "2026-12-01", totalFields: 10 },
      { selectedFields: 5, totalFields: 10, until: "2026-12-12" },
      { selectedFields: 5, totalFields: 10, until: "2026-12-12" },
    ] }, { name: "Calls", limits: [] }],
  } as unknown as Parameters<typeof appAccessLimitLines>[0];
  assert.deepEqual(appAccessLimitLines(row).map((line) => line.replace(/\u00a0/g, " ")), [
    "Messages: 2 of 10 fields \u00b7 from Dec 1, 2026, and also 5 of 10 fields \u00b7 through Dec 12, 2026",
  ]);
});

test("an app's only approval row is a sentence about the app", async () => {
  const { approvedThisApp } = await import("./app-access-words.ts");
  const plain = (words: string) => words.replace(/\u00a0/g, " ");
  assert.equal(approvedThisApp(["Dec 24"]), "You approved this app on Dec 24");
  assert.equal(plain(approvedThisApp(["Nov 20", "Dec 1", "Dec 24"])), "You approved this app 3 times, last on Dec 24");
  assert.equal(approvedThisApp(["on an unknown date"]), "You approved this app on an unknown date");
});
