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

test("app detail shows latest records above the day rows only when records resolve", async () => {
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
  assert.ok(!withoutRecords.includes("Latest records it read"));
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
  assert.ok(withRecords.includes("Latest records it read"));
  const recordPosition = withRecords.indexOf("/data-sources/cin_notes/field_notes/note-1");
  assert.ok(recordPosition >= 0 && recordPosition < withRecords.indexOf("read your data 2 times"));
});

const dayReadLine = /<p>([^<]+) · 1 time · 8 records<\/p>/;

for (const [sourceId, expectedName] of [
  ["https://registry.pdpp.dev/sources/field_notes", "Field journal"],
  ["unknown-source", "A data source"],
] as const) {
  test(`the app's day row shows ${expectedName} for a read`, async () => {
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
      language: "en-US",
      offset: 0,
      rows: [{ app, client_id: clientId, day: "2026-12-01", reads: 2, across_sources: 2, sources: [], last_at: null, permission_refusals: 0 }],
      sources: [],
      recordsFailed: true,
    },
  });
  assert.ok(html.includes("What it has read lately"));
  assert.ok(!html.includes("Latest records it read"));
  assert.match(html, /read your data 2 times.*role="status"[^>]*>These records can(?:&#x27;|')t be shown right now\..*href="\/activity\?app=[^"]+">All activity</);
});

test("the sentence about what removing access does is in the confirm step, not standing above the button", async () => {
  const app = buildAppPractice("several").apps.find(item => item.state === "reading");
  assert.ok(app);
  const closed = await renderApp({ app });
  assert.match(closed, /Remove access/);
  assert.doesNotMatch(closed, /will no longer be able to read your data/);
  const open = await renderApp({ app, demo: "app-remove-question" });
  assert.match(open, /will no longer be able to read your data\. It keeps anything it already read\./);
  assert.match(open, /role="alertdialog"/);
});

const unverified = (app: NonNullable<ReturnType<typeof buildAppPractice>["apps"][number]>, over: Record<string, unknown>) =>
  ({ ...app, verified: false, verifiedHost: null, returnsToVerifiedOrigin: false, localSignIns: false, ...over }) as typeof app;
const identityOf = (html: string) => html.match(/<span class="rr-g-second">((?:DataConnect checked|This app gave|After you approve)[^<]*)<\/span>/)?.[1]?.replaceAll("&#x27;", "’");
const OLD_WORDS = /couldn’t confirm who runs this app|Its access goes|not confirmed|Origin not confirmed|sign-in/i;

test("an app page says what is known about who runs it in one sentence, in each state, never what it could not find out", async () => {
  const app = buildAppPractice("several").apps.find(item => item.state === "reading");
  assert.ok(app);
  const cases: Array<[string, typeof app, string]> = [
    ["verified: what was checked, at which address", app, "DataConnect checked this app’s details at chatgpt.com."],
    ["a callback address nobody verified: where the browser returns, not where data goes", unverified(app, { place: "notes.example" }), "This app gave its own name. After you approve, the browser returns to notes.example. If you don’t recognize it, remove its access."],
    ["the address of a verified app of the same name", unverified(app, { place: "chatgpt.com", returnsToVerifiedOrigin: true }), "After you approve, the browser returns to chatgpt.com."],
    ["a local return: the browser comes back here, nothing about where the app runs", unverified(app, { place: "this computer" }), "This app gave its own name. After you approve, the browser returns to this computer. If you don’t recognize it, remove its access."],
    ["connections on this computer", unverified(app, { place: "this computer", localSignIns: true }), "This app gave its own name. After you approve, the browser returns to this computer. If you don’t recognize a connection, remove it below."],
    ["no address", unverified(app, { place: "no address given" }), "This app gave its own name and no address. If you don’t recognize it, remove its access."],
    ["a name made from the app's address is not a name it gave", unverified(app, { place: "notes.example", nameGiven: false }), "This app gave no name. After you approve, the browser returns to notes.example. If you don’t recognize it, remove its access."],
    ["no name and no address", unverified(app, { place: "no address given", nameGiven: false }), "This app gave no name and no address. If you don’t recognize it, remove its access."],
  ];
  for (const [state, item, sentence] of cases) {
    const html = await renderApp({ app: item });
    assert.equal(identityOf(html), sentence, state);
    assert.equal(html.split(sentence).length - 1, 1, `${state}: said once`);
    assert.doesNotMatch(html, OLD_WORDS, state);
    assert.doesNotMatch(html, /Returns to/, state);
    assert.doesNotMatch(identityOf(html) ?? "", /runs this app|access goes|A program on this computer/, `${state}: claims nothing about who runs the app or where its data goes`);
    assert.doesNotMatch(html, /rr-g-statemark[^>]*attention/, state);
  }
});

test("an app that is not reading says nothing about who runs it", async () => {
  const stopped = buildAppPractice("app-removed").apps.find(item => item.state !== "reading");
  assert.ok(stopped);
  const html = await renderApp({ app: stopped });
  assert.equal(identityOf(html), undefined);
  assert.doesNotMatch(html, OLD_WORDS);
});

test("an unverified app puts Remove access right under the sentence that asks for it, and nowhere else", async () => {
  const app = buildAppPractice("several").apps.find(item => item.state === "reading");
  assert.ok(app);
  const html = await renderApp({ app: { ...app, verified: false } });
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
  assert.match(html, /No longer has access/);
  assert.doesNotMatch(html, /remove its access/);
});

test("an app that can read many data sources lists them all on its page", async () => {
  const base = buildAppPractice("several").apps.find(item => item.state === "reading");
  assert.ok(base);
  const row = base.sourceAccess[0];
  assert.ok(row);
  const many = Array.from({ length: 31 }, (_, index) => ({
    ...structuredClone(row),
    name: `Data source ${index + 1}`,
    source: { ...row.source, connection_id: `many-${index}` },
  }));
  const html = await renderApp({ app: { ...base, sourceAccess: many } });
  assert.equal(html.match(/data-row="source"/g)?.length, 31);
});

test("the app's page says when access ends in the words of the Allow bar: fixed end, no end, under two days", async () => {
  const app = buildAppPractice("several").apps.find((item) => item.state === "reading");
  assert.ok(app);
  const now = Date.parse("2026-12-03T12:00:00Z");
  mock.timers.enable({ apis: ["Date"], now });
  try {
    const ends = { fixed: now + 90 * 24 * 60 * 60 * 1000, none: null, soon: Date.parse("2026-12-04T14:05:00Z") } as const;
    for (const [name, end] of Object.entries(ends)) {
      const ending = { ...app, sourceAccess: app.sourceAccess.map((row) => ({ ...row, expires_at: end === null ? null : new Date(end).toISOString(), in_force: true })) };
      const html = await renderApp({ app: ending, recent: { language: "en-US", offset: 0, now, rows: [], sources: [], timeZone: "UTC" } });
      const phrase = approvalEnd(end, { now, timeZone: "UTC" });
      assert.ok(html.includes(`Can read your data ${phrase}.`), `${name}: "Can read your data ${phrase}."`);
    }
    assert.equal(approvalEnd(ends.fixed, { now, timeZone: "UTC" }), "until 3 Mar 2027");
    assert.equal(approvalEnd(ends.soon, { now, timeZone: "UTC" }), "until 4 Dec, 14:05");
    // The person's own time: the same instant is a different day for a person ahead of UTC.
    const ahead = { ...app, sourceAccess: app.sourceAccess.map((row) => ({ ...row, expires_at: "2027-03-03T20:00:00Z", in_force: true })) };
    const html = await renderApp({ app: ahead, recent: { language: "en-US", offset: 780, now, rows: [], sources: [], timeZone: "Pacific/Auckland" } });
    assert.ok(html.includes("Can read your data until 4 Mar 2027."));
  } finally {
    mock.timers.reset();
  }
});
