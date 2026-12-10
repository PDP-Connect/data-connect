// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { AppLastRead } from "../lib/ref-client.ts";
import { AppAccessList } from "./app-access-list.tsx";
import { appHomeReadingLine, appLookedPhrase } from "./app-access-words.ts";
import { buildAppPractice } from "./app-practice.ts";
import { presentAppRegistrations } from "./app-presentation.ts";
import { applyAppReading } from "./app-reading.ts";
import { appLastReadPhrase } from "./app-rows.tsx";
import { recentReadingEmptyLine } from "./[grantId]/recent-reading.tsx";

const NOW = Date.parse("2026-11-30T12:02:00Z");
const TWO_MINUTES_AGO = "2026-11-30T12:00:00Z";
const PERSON = { language: "en-US", zone: 0 as const };
const WORDS = "Looked at what it can read 2 minutes ago · no records read yet";
// After a middle dot the phrase continues the line, so it starts lowercase; a phrase that starts a row starts with a capital.
const AFTER_DOT = "looked at what it can read 2 minutes ago · no records read yet";

/** The server's own shape for one app's reading (reference-implementation/lib/app-history.ts), so a dropped field fails to compile. */
function reading(app: { clientIds: string[] }, over: Partial<AppLastRead>): AppLastRead {
  return { client_id: app.clientIds[0]!, last_at: null, looked_at: null, sources: [], ...over };
}

test("an app that only asked what it can read keeps the last record read empty and records the look", () => {
  const app = buildAppPractice("one").apps[0]!;
  const looked = applyAppReading(app, [reading(app, { looked_at: TWO_MINUTES_AGO })], NOW);
  assert.equal(looked.lastLooked, TWO_MINUTES_AGO);
  assert.equal(looked.lastRead, null);
});

test("a look does not move the last record read, and a read does not hide a look", () => {
  const app = buildAppPractice("one").apps[0]!;
  const both = applyAppReading(app, [reading(app, { last_at: "2026-11-30T10:00:00Z", looked_at: TWO_MINUTES_AGO })], NOW);
  assert.equal(both.lastRead, "2026-11-30T10:00:00Z");
  assert.equal(both.lastLooked, TWO_MINUTES_AGO);
});

test("only the app's own client ids count, a look after now is not a look, and no look is null", () => {
  const app = buildAppPractice("one").apps[0]!;
  assert.equal(applyAppReading(app, [{ ...reading(app, { looked_at: TWO_MINUTES_AGO }), client_id: "someone-else" }], NOW).lastLooked, null);
  assert.equal(applyAppReading(app, [reading(app, { looked_at: "2026-12-01T00:00:00Z" })], NOW).lastLooked, null);
  assert.equal(applyAppReading(app, [reading(app, {})], NOW).lastLooked, null);
});

test("the Apps row, the Home line and the words agree: a look is not 'never read'", () => {
  const read = "Read 2 hours ago";
  assert.equal(appLastReadPhrase({ lastRead: "2026-11-30T10:02:00Z", lastLooked: TWO_MINUTES_AGO }, NOW, PERSON), read);
  assert.equal(appLastReadPhrase({ lastRead: null, lastLooked: TWO_MINUTES_AGO }, NOW, PERSON), WORDS);
  assert.equal(appLastReadPhrase({ lastRead: null, lastLooked: null }, NOW, PERSON), "Never read");
  assert.equal(appLastReadPhrase({ lastRead: null }, NOW, PERSON), "Never read");
  assert.equal(appLookedPhrase("2 minutes ago"), WORDS);
  assert.equal(appHomeReadingLine("Gmail", null, "2 minutes ago"), `Gmail · ${AFTER_DOT}`);
  assert.equal(appLookedPhrase("2 minutes ago", false), AFTER_DOT);
  assert.equal(appLastReadPhrase({ lastRead: null, lastLooked: TWO_MINUTES_AGO }, NOW, PERSON, false), AFTER_DOT);
  assert.equal(appLastReadPhrase({ lastRead: "2026-11-30T10:02:00Z" }, NOW, PERSON, false), "read 2 hours ago");
  assert.equal(appLastReadPhrase({ lastRead: null }, NOW, PERSON, false), "never read");
  assert.equal(appHomeReadingLine("Gmail", "3 hours ago", "2 minutes ago"), "Gmail · read 3 hours ago");
  assert.equal(appHomeReadingLine("Gmail", null, null), "Gmail · has not read anything yet");
  assert.equal(appHomeReadingLine("Gmail", null), "Gmail · has not read anything yet");
});

test("the Apps list shows the look on the row of the app that made it, and 'Never read' only on an app that made no call", () => {
  const [app] = buildAppPractice("one").apps;
  assert.ok(app);
  const apps = [
    { ...app, hrefId: "looked", name: "Looked app", lastRead: null, lastLooked: TWO_MINUTES_AGO },
    { ...app, hrefId: "silent", name: "Silent app", lastRead: null, lastLooked: null },
    { ...app, hrefId: "reader", name: "Reader app", lastRead: "2026-11-30T10:02:00Z", lastLooked: TWO_MINUTES_AGO },
  ];
  const html = renderToStaticMarkup(React.createElement(AppAccessList, { language: "en-US", now: NOW, apps }));
  // The practice app names where it connects from, so each phrase follows a middle dot and starts lowercase.
  assert.equal(html.match(/· looked at what it can read 2 minutes ago · no records read yet/g)?.length, 1);
  assert.equal(html.match(/· never read/g)?.length, 1);
  assert.match(html, /· read 2 hours ago/);
  assert.doesNotMatch(html, /· (?:Looked|Never|Read) /);
});

test("a grouped app shows the newest look of any of its registrations", () => {
  const base = { sources: [], state: "reading" as const, presentationIdentity: "same", lastRead: null };
  const [row] = presentAppRegistrations([
    { ...base, hrefId: "a", lastLooked: "2026-11-30T11:00:00Z" },
    { ...base, hrefId: "b", lastLooked: TWO_MINUTES_AGO },
    { ...base, hrefId: "c", lastLooked: null },
  ]);
  assert.equal(row?.lastLooked, TWO_MINUTES_AGO);
  const [none] = presentAppRegistrations([{ ...base, hrefId: "a" }]);
  assert.equal(none?.lastLooked, null);
});

test("the app page does not say 'has not read anything yet' of an app that asked what it can read", () => {
  assert.equal(recentReadingEmptyLine({ state: "reading", lastRead: null, lastLooked: TWO_MINUTES_AGO }), "It has looked at what it can read, but has read no records yet.");
  assert.equal(recentReadingEmptyLine({ state: "reading", lastRead: null, lastLooked: null }), "It has not read anything yet.");
  assert.equal(recentReadingEmptyLine({ state: "reading", lastRead: null }), "It has not read anything yet.");
  assert.equal(recentReadingEmptyLine({ state: "stopped", lastRead: null, lastLooked: null }), "No reading is recorded from when it had access.");
});
