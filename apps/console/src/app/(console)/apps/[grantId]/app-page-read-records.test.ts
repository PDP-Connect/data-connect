// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test, { mock } from "node:test";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { approvalEnd } from "@pdpp/display";
import { buildAppPractice } from "../app-practice.ts";

const require = createRequire(import.meta.url);
require.cache[require.resolve("server-only")] = { exports: {} } as NodeModule;
Object.assign(globalThis, { React });

async function renderApp(props: Parameters<typeof import("./app-page.tsx").AppPage>[0]) {
  const { AppPage } = await import("./app-page.tsx");
  return renderToStaticMarkup(React.createElement(
    AppRouterContext.Provider,
    { value: {} as never },
    React.createElement(AppPage, props)
  ));
}

test("app detail shows latest records above the day rows under one heading", async () => {
  const app = buildAppPractice("several").apps.find(item => item.state === "reading");
  assert.ok(app);
  const [clientId] = app.clientIds;
  assert.ok(clientId);
  const now = Date.parse("2026-12-01T12:00:00Z");
  const recent = {
    language: "en-US",
    offset: 0,
    now,
    rows: [{ app, client_id: clientId, day: "2026-12-01", reads: 2, across_sources: 2, sources: [], last_at: null, permission_refusals: 0 }],
    sources: [],
  };
  const withoutRecords = await renderApp({ app, recent });
  assert.equal(withoutRecords.split("What it has read lately").length - 1, 1, "one heading for what it read");
  const withRecords = await renderApp({
    app,
    recent: {
      ...recent,
      records: [{
        connectorId: "notebook", connectionId: "cin_notes", connectionDisplayName: "Field journal", displayIsSemantic: true, stream: "field_notes",
        recordId: "note-1", displayAt: "2026-12-01T11:00:00Z", emittedAt: "2026-12-01T11:00:00Z",
      }],
    },
  });
  // One heading names what the app read; the records under it carry no second heading.
  assert.equal(withRecords.split("What it has read lately").length - 1, 1, "one heading for what it read");
  assert.ok(!withRecords.includes("Latest records it read"));
  const recordPosition = withRecords.indexOf("/data-sources/cin_notes/field_notes/note-1");
  assert.ok(recordPosition >= 0 && recordPosition < withRecords.indexOf("read your data 2 times"));
});

test("What it can read shows the limits the person chose under the source they belong to", async () => {
  const app = buildAppPractice("several").apps.find(item => item.state === "reading");
  assert.ok(app);
  const [first, ...rest] = app.sourceAccess;
  assert.ok(first);
  const limited = { ...first, limitedKinds: [{ name: "Your field notes", limits: [{ selectedFields: 5, totalFields: 6, since: "2026-12-02", until: "2026-12-12" }] }] };
  const text = (html: string) => html.replace(/\u00a0/g, " ");
  const html = text(await renderApp({ app: { ...app, sourceAccess: [limited, ...rest] } }));
  assert.match(html, /Your field notes: 5 of 6 fields · from Dec 2, 2026 · through Dec 12, 2026/);
  assert.doesNotMatch(text(await renderApp({ app })), / of 6 fields/);
});

test("each row of approvals says when it was given, and one row that holds several says so", async () => {
  const app = buildAppPractice("several").apps.find(item => item.state === "reading");
  assert.ok(app);
  const now = Date.parse("2026-12-10T12:00:00Z");
  const recent = { language: "en-US", offset: 0, now, rows: [], sources: [] };
  const connection = (clientId: string, ...issued: string[]) => ({
    clientId, grantIds: [`grant_${clientId}`], inForce: true, lastRead: null, since: issued[0] ?? null, sources: ["Notes"], sourceKeys: ["connection:a"],
    approvals: issued.map((issued_at, index) => ({ id: `${clientId}_${index}`, issued_at })),
  });
  const connections = [
    connection("cli_a", "2026-12-04T10:00:00Z"),
    connection("cli_b", "2026-12-04T15:00:00Z"),
    connection("cli_c", "2026-11-20T09:00:00Z", "2026-12-09T09:00:00Z"),
  ];
  const html = (await renderApp({ app: { ...app, clientIds: connections.map((entry) => entry.clientId), connections }, recent })).replace(/\u00a0/g, " ");
  assert.match(html, /Allowed Dec 4 at 10:00 AM ·/);
  assert.match(html, /Allowed Dec 4 at 3:00 PM ·/);
  assert.match(html, /2 approvals, the latest on Dec 9 ·/);
});

test("a new approval keeps the question about data from access that ended before it", async () => {
  const app = buildAppPractice("several").apps.find(item => item.state === "reading");
  assert.ok(app);
  const page = (ending: Partial<NonNullable<Parameters<typeof renderApp>[0]["endings"]>[number]>) =>
    renderApp({ app, endings: [{ at: "2026-12-01T11:00:00Z", cause: "owner", deletionAsked: false, ...ending }] });
  const unanswered = await page({});
  assert.match(unanswered, /Choose what happens to it/);
  assert.match(unanswered, /What .+ can read now does not change\./);
  const kept = await page({ disposition: "keep" });
  assert.match(kept, /You let .+ keep the data it already has\./);
  assert.match(kept, /Ask .+ to delete it/);
  assert.match(kept, /Remove access/, "the app's present access still has its own action");
  for (const nothingToAsk of [{ disposition: "delete" as const, deletionAsked: true }, { cause: "server" as const, serverReason: "approval_not_completed" as const }]) {
    assert.doesNotMatch(await page(nothingToAsk), /Data from earlier access/);
  }
});

const dayReadLine = /<p>([^<]+) · 8\u00a0records<\/p>/;

test("app detail uses the shared relative time for recently removed access", async () => {
  const [app] = buildAppPractice("several").apps;
  assert.ok(app);
  const now = Date.parse("2026-12-01T12:00:00Z");
  const html = await renderApp({
    app: { ...app, state: "stopped", stoppedAt: new Date(now - 55_000).toISOString(), stoppedReason: "removed" },
    endings: [{ at: new Date(now - 55_000).toISOString(), cause: "owner", deletionAsked: false }],
    recent: { language: "en-US", offset: 0, now, rows: [], sources: [] },
  });
  assert.match(html, /You ended this access just now\./);
  assert.match(html, /Choose what happens to it/, "the question about the data stays open until deletion is asked for");
});

for (const [sourceId, expectedName] of [
  ["https://registry.pdpp.dev/sources/field_notes", "Field journal"],
  ["unknown-source", "A data source"],
] as const) {
  test(`the app’s day row shows ${expectedName} for a read`, async () => {
    const app = buildAppPractice("several").apps.find((item) => item.state === "reading");
    assert.ok(app);
    const [clientId] = app.clientIds;
    const [access] = app.sourceAccess;
    assert.ok(clientId);
    assert.ok(access);
    app.sourceAccess = [{
      ...access,
      name: "Field journal",
      declaredSourceId: "https://registry.pdpp.dev/sources/field_notes",
      source: { kind: "connector", id: "notebook", connector_id: "notebook", connection_id: "cin_notes" },
    }];
    const recent = {
      language: "en-US",
      offset: 0,
      rows: [{
        app,
        client_id: clientId,
        day: "2026-12-01",
        reads: 1,
        across_sources: 0,
        sources: [{ source_id: sourceId, source_kind: "connector", connection_id: null, reads: 1, records: 8 }],
        last_at: null,
        permission_refusals: 0,
      }],
      sources: [],
    };

    const html = await renderApp({ app, recent });
    assert.ok(html.includes(">Field journal</a>"));
    assert.match(html, /read your data once/);
    assert.doesNotMatch(html, /1\s+time/);
    const dayLine = html.match(dayReadLine)?.[1];
    assert.equal(dayLine, expectedName);
  });
}

test("app detail keeps day counts and links to Activity when record lookups fail", async () => {
  const app = buildAppPractice("several").apps.find(item => item.state === "reading");
  assert.ok(app);
  const [clientId] = app.clientIds;
  assert.ok(clientId);
  const html = await renderApp({
    app,
    recent: {
      language: "de-DE",
      offset: 0,
      rows: [{ app, client_id: clientId, day: "2026-12-01", reads: 1234, across_sources: 2, sources: [], last_at: null, permission_refusals: 0 }],
      sources: [],
      recordsFailed: true,
    },
  });
  assert.ok(html.includes("What it has read lately"));
  assert.ok(!html.includes("Latest records it read"));
  assert.match(html, /read your data 1\.234 times.*role="status"[^>]*>These records can’t be shown right now\..*href="\/activity\?app=[^"]+">All activity</);
});

test("the sentence about what removing access does is in the confirm step, not standing above the button", async () => {
  const app = buildAppPractice("several").apps.find(item => item.state === "reading");
  assert.ok(app);
  const closed = await renderApp({ app });
  assert.match(closed, /Remove access/);
  assert.doesNotMatch(closed, /can’t read anything new/);
  const open = await renderApp({ app, demo: "app-remove-question" });
  assert.match(open, /role="alertdialog"/);
  assert.match(open, /<strong>Remove [^<]+access\?<\/strong>/, "the question is in heading weight");
  assert.equal(open.match(/>Remove access</g)?.length, 1, "only the question's own Remove access button shows");
});

test("an unverified app says so once in plain text, with no warning mark", async () => {
  const app = buildAppPractice("several").apps.find(item => item.state === "reading");
  assert.ok(app);
  const html = await renderApp({ app: { ...app, verified: false, verifiedHost: null } });
  assert.equal(html.match(/This app gave its own name\./g)?.length, 1);
  assert.match(html, /When you approved it, it went back to [^<]+\./);
  assert.doesNotMatch(html, /not confirmed|not verified|Returns to|couldn’t confirm|access goes/);
  assert.doesNotMatch(html, /rr-g-statemark[^>]*attention/);
});

test("an unverified app puts Remove access right under the sentence that asks for it, and nowhere else", async () => {
  const app = buildAppPractice("several").apps.find(item => item.state === "reading");
  assert.ok(app);
  const html = await renderApp({ app: { ...app, verified: false, verifiedHost: null } });
  const sentence = html.indexOf("remove its access.");
  const action = html.indexOf("Remove access</button>");
  assert.ok(sentence >= 0 && action > sentence, "the action follows the sentence");
  assert.ok(action < html.indexOf("What it can read"), "the action comes before the list of sources");
  assert.equal(html.match(/>Remove access</g)?.length, 1, "one Remove access, not a second one at the foot");
  assert.doesNotMatch(html, />Remove<\/h2>/);
  const verified = await renderApp({ app: { ...app, verified: true } });
  assert.equal(verified.match(/>Remove access</g)?.length, 1, "a verified app keeps its one action at the foot");
  assert.ok(verified.indexOf("Remove access") > verified.indexOf("What it can read"));
});

test("a removed app no longer asks the owner to remove its access", async () => {
  const app = buildAppPractice("app-removed").apps.find(item => item.state === "stopped");
  assert.ok(app);
  const html = await renderApp({ app: { ...app, verified: false } });
  assert.match(html, /can’t read your data any more\./);
  assert.doesNotMatch(html, /remove its access/);
});

test("What it can read folds after eight data sources and counts them from six", async () => {
  const base = buildAppPractice("several").apps.find(item => item.state === "reading");
  assert.ok(base);
  const row = base.sourceAccess[0];
  assert.ok(row);
  const withSources = (count: number) => renderApp({ app: { ...base, sourceAccess: Array.from({ length: count }, (_, index) => ({
    ...structuredClone(row),
    name: `Data source ${index + 1}`,
    source: { ...row.source, connection_id: `many-${index}` },
  })) } });
  const rows = (html: string) => html.match(/data-row="source"/g)?.length ?? 0;
  const one = await withSources(1);
  assert.match(one, />What it can read</);
  assert.doesNotMatch(one, /Show all/);
  assert.match(await withSources(6), />What it can read · 6</);
  const eight = await withSources(8);
  assert.equal(rows(eight), 8);
  assert.doesNotMatch(eight, /Show all/);
  const many = await withSources(34);
  assert.equal(rows(many), 8);
  assert.match(many, />What it can read · 34</);
  assert.match(many, />Show all 34</);
  // A row with nothing under it gets no padded box, so it is as tall as a row of any other list.
  assert.doesNotMatch(eight.slice(eight.indexOf('What it can read'), eight.indexOf('</section>', eight.indexOf('What it can read'))), /rr-g-row__more/, eight.slice(eight.indexOf('rr-g-row__more') - 300, eight.indexOf('rr-g-row__more') + 300));
});

test("when it last read is under the title, once, and leads to its Activity", async () => {
  const app = buildAppPractice("several").apps.find(item => item.state === "reading");
  assert.ok(app);
  const now = Date.parse("2026-12-03T12:00:00Z");
  const recent = { language: "en-US", offset: 0, now, rows: [], sources: [] };
  const read = await renderApp({ app: { ...app, lastRead: "2026-12-03T11:31:00Z" }, recent });
  assert.match(read, new RegExp(`<a href="/activity\\?app=${encodeURIComponent(app.hrefId)}">Last read 29 minutes ago\\.</a>`));
  assert.ok(read.indexOf("Last read") < read.indexOf("What it can read"));
  assert.doesNotMatch(read, /No recent reading to show/);
  const never = await renderApp({ app: { ...app, lastRead: null, lastLooked: null }, recent });
  assert.equal(never.split("It has not read anything yet.").length - 1, 1);
  assert.ok(never.indexOf("It has not read anything yet.") < never.indexOf("What it can read"));
});

test("when the sources end at different times, each source row says its own end, with its time", async () => {
  const app = buildAppPractice("several").apps.find((item) => item.state === "reading");
  const row = app?.sourceAccess[0];
  assert.ok(app && row);
  const now = Date.parse("2026-12-03T12:00:00Z");
  mock.timers.enable({ apis: ["Date"], now });
  try {
    const ends = ["2026-12-09T23:59:59.999Z", "2027-06-01T12:00:00Z"];
    const differing = {
      ...app,
      // Not short-lived access, whose rows always say their end: these rows say it because the ends differ.
      sourceAccess: ends.map((expires_at, index) => {
        const longLived = { ...structuredClone(row), expires_at, in_force: true, name: `Data source ${index + 1}`, source: { ...row.source, connection_id: `ends-${index}` } };
        delete longLived.short_lived;
        return longLived;
      }),
    };
    const html = (await renderApp({ app: differing, recent: { language: "en-US", offset: 540, now, rows: [], sources: [], timeZone: "Asia/Tokyo" } })).replace(/\s/gu, " ");
    assert.doesNotMatch(html, /Can read your data until/, "no single end to say at the top");
    assert.ok(html.includes("Ends Dec 10 at 8:59 AM"), "the first source’s end, on the reader’s calendar");
    assert.ok(html.includes("Ends Jun 1, 2027 at 9:00 PM"), "the second source’s end, with its year");
  } finally {
    mock.timers.reset();
  }
});

test("the app’s page says when access ends with its time, in the reader’s zone and language: fixed end, no end, under two days", async () => {
  const app = buildAppPractice("several").apps.find((item) => item.state === "reading");
  assert.ok(app);
  const now = Date.parse("2026-12-03T12:00:00Z");
  mock.timers.enable({ apis: ["Date"], now });
  // ICU may put a narrow space before AM/PM; compare with plain spaces.
  const plain = (text: string) => text.replace(/\s/gu, " ");
  const withEnd = (end: string | null) => ({ ...app, sourceAccess: app.sourceAccess.map((row) => ({ ...row, expires_at: end, in_force: true })) });
  try {
    const ends = { fixed: now + 90 * 24 * 60 * 60 * 1000, none: null, soon: Date.parse("2026-12-04T14:05:00Z") } as const;
    for (const [name, end] of Object.entries(ends)) {
      const html = plain(await renderApp({ app: withEnd(end === null ? null : new Date(end).toISOString()), recent: { language: "en-US", offset: 0, now, rows: [], sources: [], timeZone: "UTC" } }));
      const phrase = plain(approvalEnd(end, { includeTime: true, language: "en-US", now, timeZone: "UTC" }));
      assert.ok(html.includes(`Can read your data ${phrase}.`), `${name}: "Can read your data ${phrase}."`);
    }
    assert.equal(plain(approvalEnd(ends.fixed, { includeTime: true, language: "en-US", now, timeZone: "UTC" })), "until Mar 3, 2027, 12:00 PM", "a far end keeps its time");
    assert.equal(plain(approvalEnd(ends.soon, { includeTime: true, language: "en-US", now, timeZone: "UTC" })), "until Dec 4, 2026, 2:05 PM");
    // The person's own time: the same instant is a different day for a person ahead of UTC.
    const auckland = plain(await renderApp({ app: withEnd("2027-03-03T20:00:00Z"), recent: { language: "en-US", offset: 780, now, rows: [], sources: [], timeZone: "Pacific/Auckland" } }));
    assert.ok(auckland.includes("Can read your data until Mar 4, 2027, 9:00 AM."));
    // A day picked on the page without scripts ends at the end of that day in UTC: 9 Dec ends on 10 Dec in Tokyo.
    const tokyo = plain(await renderApp({ app: withEnd("2026-12-09T23:59:59.999Z"), recent: { language: "en-US", offset: 540, now, rows: [], sources: [], timeZone: "Asia/Tokyo" } }));
    assert.ok(tokyo.includes("Can read your data until Dec 10, 2026, 8:59 AM."), "the stored moment on the reader’s calendar");
  } finally {
    mock.timers.reset();
  }
});

test("an app that looked through another registration and got nothing is not said never to have read", async () => {
  const found = buildAppPractice("several").apps.find(item => item.state === "reading");
  assert.ok(found);
  const app = { ...found, presentationIdentity: "verified-app", lastRead: null, lastLooked: null };
  const other = { ...app, hrefId: "other-registration", lastLooked: "2026-12-01T10:00:00Z" };
  const recent = { language: "en-US", offset: 0, now: Date.parse("2026-12-01T12:00:00Z"), rows: [], sources: [] };
  const html = await renderApp({ app, recent, registrations: [app, other] });
  assert.match(html, /It has looked at what it can read, but has read no records yet\./);
  assert.doesNotMatch(html, /It has not read anything yet\./);
});

test("what an app can read is listed by the name shown", async () => {
  const app = buildAppPractice("several").apps.find(item => item.state === "reading");
  assert.ok(app);
  const [first] = app.sourceAccess;
  assert.ok(first);
  const named = (name: string, id: string) => ({ ...first, name, accountNames: [name], source: { ...first.source, connection_id: id } });
  const html = await renderApp({ app: { ...app, sourceAccess: [named("Zebra notes", "cin_z"), named("Apple notes", "cin_a")] } });
  assert.ok(html.indexOf("Apple notes") < html.indexOf("Zebra notes"));
});

test("the only row says how often the app was approved and when last, and nothing that is higher on the page", async () => {
  const app = buildAppPractice("several").apps.find(item => item.state === "reading");
  assert.ok(app);
  const now = Date.parse("2026-12-10T12:00:00Z");
  const recent = { language: "en-US", offset: 0, now, rows: [], sources: [] };
  const connection = {
    clientId: "cli_only", grantIds: ["grant_only"], inForce: true, lastRead: "2026-12-10T11:00:00Z", since: "2026-12-04T10:00:00Z", sources: ["Notes"], sourceKeys: ["connection:a"],
    approvals: ["2026-12-04T10:00:00Z", "2026-12-09T09:00:00Z", "2026-12-09T09:00:00Z"].map((issued_at, index) => ({ id: `only_${index}`, issued_at })),
  };
  const html = (await renderApp({ app: { ...app, clientIds: ["cli_only"], returnsToThisComputer: true, localSignIns: true, connections: [connection] }, recent })).replace(/\u00a0/g, " ");
  assert.match(html, /You approved this app 3 times, last on Dec 9\.</);
  assert.doesNotMatch(html, /last on Dec 9 (?:at|·)/);
});
