// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { buildRecordPreview } from "@pdpp/display";
import { JSDOM } from "jsdom";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ExplorerFeedEntry } from "@pdpp/operator-ui/components/views/explorer-utils";
import { homeTodayRecords, NewRecords } from "./new-records.tsx";
Object.assign(globalThis, { React });

const entry = (recordId: string, at: string): ExplorerFeedEntry => ({
  connectorId: "steam", connectionId: "scene-steam", connectionDisplayName: "Steam", stream: "owned_games", recordId,
  displayAt: at, emittedAt: at, displayIsSemantic: true, feedRole: "row",
});

const NOW = Date.parse("2026-11-30T13:00:00Z");
const DAY = "2026-11-30";
const named = (id: string, hour: string, source = "Library", day = DAY): ExplorerFeedEntry => ({
  ...entry(id, `${day}T${hour}:00Z`),
  connectionId: source,
  connectionDisplayName: source,
  preview: { title: id, kind: "generic" },
});
const show = (entries: ExplorerFeedEntry[], timezoneOffset = 0) => renderToStaticMarkup(
  React.createElement(NewRecords, { language: "en-US", entries, failed: false, now: NOW, timezoneOffset }),
);
const RECORD_NAMES = /rr-g-record-name/g;
const FIGURE = /class="rr-g-record-figure">\$12\.34/;
const TODAY = />Today</;
const YESTERDAY = />Yesterday</;

test("Home gives dated records their declared names, author or source subtitles, amounts and time", () => {
  const message = { ...named("Shelf delivery", "12:00"), stream: "messages", recordLabel: "Messages", preview: { title: "Shelf delivery", kind: "message" as const, author: "Practice sender", } };
  const payment = {
    ...named("Workshop deposit", "10:15", "Pay", "2026-11-29"),
    preview: buildRecordPreview("money",
      { recipient: "Fern Street Studio", memo: "Workshop deposit", total: 1234, currency: "USD" },
      { total: { type: "currency_minor_units", currencyField: "currency" } }, { recipient: "actor", memo: "primary-title", total: "amount" }) ?? undefined,
  };
  const order = {
    ...named("Market pickup", "11:30", "Shop"),
    preview: buildRecordPreview("event",
      { order: "Market pickup", shop: "Cedar Market" },
      null, { shop: "actor", order: "primary-title" }) ?? undefined,
  };
  const html = show([message, order, payment, named("Game night", "09:00", "Games")]);
  assert.ok(html.includes('href="/data-sources/Library/messages/Shelf%20delivery"'));
  assert.ok(html.includes("Shelf delivery"));
  assert.match(html, /title="Practice sender · Messages · Library">Practice sender · Messages · Library</);
  assert.ok(html.includes("Workshop deposit") && html.includes("Fern Street Studio"));
  assert.ok(html.includes("Market pickup") && html.includes("Cedar Market"));
  assert.ok(html.includes("Game night") && html.includes("Owned games · Games"));
  assert.match(html, FIGURE);
  assert.match(html, /12:00\sPM/); assert.match(html, /10:15\sAM/);
  assert.match(html, TODAY);
  assert.match(html, YESTERDAY);
});

test("Home clocks use the person’s offset from the server", () => {
  const rows = [named("Shelf delivery", "12:00")];
  assert.match(show(rows, 360), />6:00\sAM</);
  assert.match(show(rows, 0), />12:00\sPM</);
});

test("day headings use the viewer’s timezone near midnight", () => {
  const html = show([named("First", "23:30", "Library", "2026-11-29"), named("Second", "21:30", "Library", "2026-11-29")], -120);
  assert.match(html, TODAY);
  assert.match(html, YESTERDAY);
});

test("Home shows at most six records and two newest from a source each day", () => {
  const html = show([
    named("Mail third", "09:00", "Mail"),
    named("Mail first", "12:00", "Mail"),
    named("Mail second", "11:30", "Mail"),
    named("Mail earlier day", "12:00", "Mail", "2026-11-29"),
    named("Pay first", "11:45", "Pay"),
    named("Game first", "11:00", "Games"),
    named("Music first", "10:15", "Music"),
    named("Order first", "09:15", "Orders"),
  ]);
  assert.equal((html.match(RECORD_NAMES) ?? []).length, 6);
  assert.ok(!html.includes("Mail third"));
  assert.ok(!html.includes("Mail earlier day"));
  assert.ok(html.indexOf("Mail first") < html.indexOf("Pay first") && html.indexOf("Pay first") < html.indexOf("Mail second"));
  assert.ok(html.includes('href="/explore?connection=Mail"'));
  assert.ok(html.includes("and 1 more from Mail"));
  assert.ok(!html.includes("at least"));
  const twoDays = show([named("Mail today", "11:30", "Mail"), named("Mail yesterday", "12:00", "Mail", "2026-11-29")]);
  assert.equal((twoDays.match(RECORD_NAMES) ?? []).length, 2);
});

test("parts, facets and accounts are never promoted to Home rows", () => {
  const excluded = (["part", "facet", "account"] as const).map(role => ({
    ...named(role, "12:05"), feedRole: role,
  }));
  assert.equal((show(excluded).match(RECORD_NAMES) ?? []).length, 0);
  assert.match(show(excluded), /New records came in/);
  assert.match(show(excluded), /href="\/explore\?stream=owned_games&amp;connection=Library"[^>]*>See them/);
  assert.ok(!show(excluded).includes("Your newest records will appear here."));
  assert.ok(show([]).includes("Your newest records will appear here."));
  const titleFallback = { ...named("unnamed", "12:00"), preview: undefined, recordLabel: "Book" };
  const html = show([...excluded, titleFallback]);
  assert.equal((html.match(RECORD_NAMES) ?? []).length, 1);
  assert.ok(html.includes(">Book from Nov\u00a030<"));
});

test("only an eligible lookahead from the same source and day proves an overflow is incomplete", () => {
  const sample = [
    ...Array.from({ length: 4 }, (_, index) => named(`Mail ${index}`, `12:0${index}`, "Mail")),
    ...Array.from({ length: 28 }, (_, index) => named(`Library ${index}`, "11:00")),
  ];
  const html = show([...sample, named("Next mail", "10:00", "Mail")]);
  assert.ok(html.includes("and at least 2 more from Mail"));
  assert.ok(html.includes("and 26 more from Library"));
  assert.ok(!html.includes("Next mail"));
  for (const beyond of [
    named("Other day", "10:00", "Mail", "2026-11-29"),
    { ...named("Next body", "10:00", "Mail"), feedRole: "part" as const },
  ]) {
    const complete = show([...sample, beyond]);
    assert.ok(!complete.includes("at least") && complete.includes("and 2 more from Mail"));
  }
});

test("a matching lookahead alone can supply one more record", () => {
  const sample = [
    named("Latest mail", "12:00", "Mail"),
    named("Earlier mail", "11:00", "Mail"),
    ...Array.from({ length: 30 }, (_, index) => named(`Hidden part ${index}`, "10:30"))
      .map(item => ({ ...item, feedRole: "part" as const })),
  ];
  const html = show([...sample, named("Next mail", "10:00", "Mail")]);
  assert.ok(html.includes("and 1 more from Mail"));
  assert.ok(!html.includes("Next mail"));
});

const mailAccount = (id: string, name: string) => ({
  id, connector: "gmail", name: `Gmail - ${name}`, serviceName: "Gmail",
});

test("'and N more from' uses the shared account label with any number of accounts", () => {
  const sample = [
    named("Mail a", "12:00", "m1"), named("Mail b", "11:30", "m1"), named("Mail c", "11:00", "m1"),
  ].map(item => ({ ...item, connectorId: "gmail", connectionDisplayName: "Gmail - avery.rivera-with-a-long-account-name@example.com" }));
  const render = (sources: ReturnType<typeof mailAccount>[]) => renderToStaticMarkup(
    React.createElement(NewRecords, { language: "en-US", entries: sample, failed: false, now: NOW, sources, timezoneOffset: 0 }),
  );
  const one = render([mailAccount("m1", "avery.rivera-with-a-long-account-name@example.com")]);
  const several = render([mailAccount("m1", "avery.rivera-with-a-long-account-name@example.com"), mailAccount("m2", "other@example.com")]);
  for (const markup of [one, several]) {
    const { window } = new JSDOM(markup);
    try {
      assert.equal(window.document.querySelector("a.rr-g-row__more")?.textContent, "and 1 more from Gmail · avery.rivera-with-a-long-account-name@example.com");
    } finally {
      window.close();
    }
  }
});

test("a long timeline source label keeps its full text available", () => {
  const label = "Archive for weekly purchases and games across family accounts. ".repeat(3);
  const html = renderToStaticMarkup(React.createElement(NewRecords, { language: "en-US",
    entries: [{ ...entry("first", "2026-11-29T12:00:00Z"), connectionDisplayName: label }],
    failed: false, now: Date.parse("2026-11-29T13:00:00Z"), timezoneOffset: 0,
  }));
  assert.ok(html.includes(`title="${label}"`), "the full source label remains reachable after truncation");
});

test("Home groups an 08:00 Chicago ride by its event time and gives date-only records no clock", () => {
  const ride = { ...named("Canal ride", "00:00", "Rides"), displayAt: "2026-11-27", eventAt: "2026-11-27T08:00:00-06:00" };
  const dateOnly = { ...named("Park ride", "00:00", "Rides"), displayAt: "2026-11-25" };
  const html = show([ride, dateOnly], 360);
  assert.match(html, />Friday, November\u00a027</);
  assert.match(html, />8:00\sAM</);
  assert.match(html, />Wednesday, November\u00a025</);
  assert.doesNotMatch(html, />Thursday, November\u00a026<|>Tuesday, November\u00a024<|>18:00</);
});

test("Home keeps a written day and clock before the viewer zone is known", () => {
  const ride = { ...named("Canal ride", "00:00", "Rides"), displayAt: "2026-11-24", eventAt: "2026-11-25T00:30:00" };
  const html = renderToStaticMarkup(React.createElement(NewRecords, {
    entries: [ride], failed: false, language: "en-US", now: NOW, timezoneOffset: null,
  }));
  assert.match(html, /Nov\u00a025.*12:30\u00a0AM/u);
  assert.doesNotMatch(html, /Nov\u00a024|ago/u);
});

test("the subtitle's count of today's records is exact only when the read returned every record", () => {
  const todays = (count: number, source = "Library") => Array.from({ length: count }, (_, index) => named(`${source}-${index}`, "10:00", source));
  const count = (entries: ExplorerFeedEntry[], extra: Partial<Parameters<typeof homeTodayRecords>[1]> = {}) =>
    homeTodayRecords(entries, { hasMore: false, now: NOW, offset: 0, ...extra });
  // Records from two sources today and one from yesterday.
  const mixed = [...todays(3), ...todays(2, "Pay"), named("old", "23:00", "Library", "2026-11-29")];
  assert.deepEqual(count(mixed), { partial: false, records: 5, sources: 2 });
  // With more behind the page, an older row proves nothing about where today ended: it is a floor.
  assert.deepEqual(count(mixed, { hasMore: true }), { partial: true, records: 5, sources: 2 });
  assert.deepEqual(count(todays(4), { hasMore: true }), { partial: true, records: 4, sources: 1 });
  // A kind the person hid from Home is not counted, as it is not listed.
  assert.equal(count(mixed, { hiddenKinds: [{ connectionId: "Pay", stream: "owned_games" }] })?.records, 3);
  // Without the person's day, "today" is not known.
  assert.equal(count(mixed, { offset: null }), null);
  // The person's own day decides: 23:00 on the 29th is the 30th for a person ahead of UTC.
  assert.equal(count([named("late", "23:00", "Library", "2026-11-29")], { offset: 120 })?.records, 1);
});

const unnamed = (id: string, hour: string): ExplorerFeedEntry => {
  return { ...named(id, hour, "x"), connectionId: "gone", connectionDisplayName: "this data source", sourceName: undefined };
};

test("when the data source list cannot be read a row shows its kind alone and never a stand-in name", () => {
  const html = show([unnamed("Portal 2", "12:00"), unnamed("Portal 1", "11:00"), unnamed("Portal 0", "10:00")]);
  assert.ok(!html.includes("this data source"), html);
  assert.ok(html.includes("Owned games<"), html);
  assert.ok(html.includes(">and 1 more<"), html);
});

test("a dated group on Home leaves out the source when its name is unknown", () => {
  const html = show([
    { ...unnamed("a", "12:00"), preview: undefined },
    { ...unnamed("b", "11:00"), preview: undefined },
  ]);
  assert.match(html, />2 owned games</);
  assert.doesNotMatch(html, /this data source/);
});

test("the subtitle count is the number of today's records the rows account for; a hidden remainder makes it a floor", () => {
  const todays = (count: number, source: string) => Array.from({ length: count }, (_, index) => named(`${source}-${index}`, "10:00", source));
  const count = (entries: ExplorerFeedEntry[], extra: Partial<Parameters<typeof homeTodayRecords>[1]> = {}) =>
    homeTodayRecords(entries, { hasMore: false, now: NOW, offset: 0, ...extra });
  // Seven sources with a record each: Home lists six rows, so the seventh record is on no row.
  const seven = ["a", "b", "c", "d", "e", "f", "g"].flatMap((source) => todays(1, source));
  assert.deepEqual(count(seven), { partial: true, records: 6, sources: 6 });
  // Everything on the rows, nothing behind the page: exact.
  assert.deepEqual(count(seven.slice(0, 6)), { partial: false, records: 6, sources: 6 });
  // Records past a row's own "and N more" still count: the person can count them on the page.
  assert.deepEqual(count(todays(5, "a")), { partial: false, records: 5, sources: 1 });
});

test("Home keeps Today's date-only records ahead of Yesterday and samples the newest local days", () => {
  const today = { ...named("Current payment", "00:00", "Bank"), displayAt: "2026-11-30" };
  const morning = named("Morning message", "14:00", "Mail");
  const yesterday = named("Late message", "05:45", "Mail");
  const older = Array.from({ length: 32 }, (_, index) => named(`Old record ${index}`, "12:00", "Archive", "2026-11-28"));
  for (const entries of [[yesterday, today, morning], [...older, yesterday, today, morning]]) {
    const html = show(entries, 360);
    const headings = [...html.matchAll(/class="rr-g-record-day">([^<]+)/gu)].map(match => match[1]);
    assert.deepEqual(headings.slice(0, 2), ["Today", "Yesterday"]);
    assert.equal(headings.filter(heading => heading === "Today").length, 1);
    assert.ok(html.indexOf("Morning message") < html.indexOf("Current payment"));
    assert.ok(html.indexOf("Current payment") < html.indexOf(">Yesterday<"));
    assert.match(html, /Late message/);
  }
});
