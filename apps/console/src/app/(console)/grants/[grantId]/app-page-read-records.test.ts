// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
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
  const recordPosition = withRecords.indexOf("/sources/cin_notes/field_notes/note-1");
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
      offset: 0,
      rows: [{ app, client_id: clientId, day: "2026-12-01", reads: 2, across_sources: 2, sources: [], last_at: null, permission_refusals: 0 }],
      sources: [],
      recordsFailed: true,
    },
  });
  assert.ok(html.includes("What it has read lately"));
  assert.ok(!html.includes("Latest records it read"));
  assert.match(html, /read your data 2 times.*role="status"[^>]*>These records can(?:&#x27;|')t be shown right now\..*href="\/audit\?app=[^"]+">All activity</);
});
