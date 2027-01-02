// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { before, mock, test } from "node:test";
import { pathToFileURL } from "node:url";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

// Risks: (1) the reading list pays for table column discovery and cell
// formatting it never shows; (2) Table view formats each cell once per
// responsive layout; (3) sharing one prepared cell loses a layout's own rules
// (the card skips empty values, truncates and carries detail; the wide cell
// keeps its link and label for an empty value).
// Oracle: call counts on the real rs-client column helpers and the real
// @pdpp/display cell formatters, and the rendered markup of the real page.

Object.assign(globalThis, { React });
mock.module("server-only", { namedExports: {} });
mock.module("next/headers", {
  namedExports: { cookies: async () => ({ get: () => undefined }), headers: async () => new Headers({ "accept-language": "en-US" }) },
});
mock.module(new URL("../../../components/recordroom-shell-with-palette.tsx", import.meta.url).href, {
  namedExports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children) },
});
mock.module(new URL("../../../sources/connection-route.ts", import.meta.url).href, {
  namedExports: {
    connectorInstanceIdForConnection: () => null,
    resolveConnectionForRecordsRoute: async () => ({
      collection_report: [],
      connection_id: "cin_1",
      connector_display_name: "Invented mail",
      connector_id: "mail",
      last_run: null,
      stream_records: [],
    }),
  },
});
mock.module(new URL("../../../lib/show-on-today.ts", import.meta.url).href, {
  namedExports: { readTodayKindChoices: async () => ({ hidden: [], state: "ready" }) },
});

const counts = { computeDefaultColumns: 0, computeDefaultColumnsReenumerated: 0, deriveAllColumns: 0, formatRecordFieldValue: 0, formatStructuredCell: 0, resolveSelectedColumns: 0 };
function resetCounts() {
  for (const key of Object.keys(counts) as (keyof typeof counts)[]) {
    counts[key] = 0;
  }
}
let lastSelected: { columns: string[]; mode: string } | null = null;

type Row = { connection_id: string; data: Record<string, unknown>; emitted_at: string; id: string; instance_id: string; object: string; stream: string };
let rows: Row[] = [];
let streamCount: number | null = null;
let streamDeclaration: { name: string; schema: { properties: Record<string, unknown> }; preview_fields?: string[] } | null = null;
// biome-ignore lint/suspicious/noExplicitAny: the real modules are loaded dynamically to be wrapped.
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the wrapped module is only known at run time.
let realDisplay: any;
// biome-ignore lint/suspicious/noExplicitAny: as above.
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the wrapped module is only known at run time.
let realRs: any;

// A TypeScript module loaded through the CommonJS transform can arrive with its
// exports on `default`; take whichever object holds the named export.
function namespaceOf(loaded: Record<string, unknown>, probe: string) {
  return probe in loaded ? loaded : (loaded.default as Record<string, unknown>);
}

before(async () => {
  // The real modules, loaded before they are mocked so the mocks can wrap them.
  realDisplay = namespaceOf(await import(pathToFileURL(createRequire(import.meta.url).resolve("@pdpp/display")).href), "formatStructuredCell");
  realRs = namespaceOf(await import(new URL("../../../lib/rs-client.ts", import.meta.url).href), "deriveAllColumns");

  mock.module("@pdpp/display", {
    namedExports: {
      ...realDisplay,
      formatRecordFieldValue: (...args: unknown[]) => {
        counts.formatRecordFieldValue += 1;
        return realDisplay.formatRecordFieldValue(...args);
      },
      formatStructuredCell: (...args: unknown[]) => {
        counts.formatStructuredCell += 1;
        return realDisplay.formatStructuredCell(...args);
      },
    },
  });

  mock.module(new URL("../../../lib/rs-client.ts", import.meta.url).href, {
    namedExports: {
      ...realRs,
      computeDefaultColumns: (...args: [Row[], unknown, number | undefined, readonly string[] | undefined]) => {
        counts.computeDefaultColumns += 1;
        if (!args[3]) {
          counts.computeDefaultColumnsReenumerated += 1;
        }
        return realRs.computeDefaultColumns(...args);
      },
      deriveAllColumns: (records: Row[]) => {
        counts.deriveAllColumns += 1;
        return realRs.deriveAllColumns(records);
      },
      getStreamMetadata: async () => streamCount === null ? null : { name: "messages", record_count: streamCount },
      queryRecords: async () => ({ data: rows, has_more: false, next_cursor: undefined, object: "list", warnings: [] }),
      readConnectorManifests: async () => ({ manifests: streamDeclaration ? [{ connector_id: "mail", streams: [streamDeclaration] }] : [], unreadableConnectorIds: [] }),
      resolveSelectedColumns: (...args: [string | undefined, string[], string[]]) => {
        counts.resolveSelectedColumns += 1;
        lastSelected = realRs.resolveSelectedColumns(...args);
        return lastSelected;
      },
    },
  });
});

function row(index: number, data: Record<string, unknown>): Row {
  const at = new Date(Date.UTC(2026, 6, 1, 12, 0, 0) - index * 3_600_000).toISOString();
  return { connection_id: "cin_1", data, emitted_at: at, id: `msg_${index}`, instance_id: "cin_1", object: "record", stream: "messages" };
}

/** A modest mailbox page: every message carries the same handful of fields. */
function mailboxRows(): Row[] {
  return Array.from({ length: 50 }, (_, i) =>
    row(i, {
      date: new Date(Date.UTC(2026, 6, 1, 12) - i * 3_600_000).toISOString(),
      from: { email: `sender${i % 7}@example.invalid`, name: `Sender ${i % 7}` },
      id: `msg_${i}`,
      snippet: `Invented snippet number ${i} about the plans.`,
      subject: `Invented subject ${i}`,
      to: [{ email: "me@example.invalid", name: "Me" }],
    })
  );
}

/** A wide export: sparse fields, long bodies, arrays, dates and empty values. */
function wideExportRows(): Row[] {
  return Array.from({ length: 50 }, (_, i) => {
    const data: Record<string, unknown> = {
      body: `Invented body ${i}. `.repeat(400),
      id: `msg_${i}`,
      labels: ["inbox", i % 2 ? "work" : "home", `tag-${i % 5}`],
      sent_at: new Date(Date.UTC(2026, 5, 1) + i * 86_400_000).toISOString(),
      subject: i % 9 === 0 ? "" : `Wide subject ${i}`,
      thread_size: i % 6,
    };
    for (let f = 0; f < 30; f += 1) {
      if ((i + f) % 4 === 0) {
        data[`extra_${f}`] = f % 3 === 0 ? null : f % 3 === 1 ? `value ${i}-${f}` : [{ name: `P${f}`, email: `p${f}@example.invalid` }];
      }
    }
    if (i % 5 === 0) {
      data.attachments = [];
    }
    return row(i, data);
  });
}

async function renderPage(searchParams: Record<string, string>) {
  const { default: Page } = await import("./page.tsx");
  const element = await Page({ params: Promise.resolve({ connector: "cin_1", stream: "messages" }), searchParams: Promise.resolve(searchParams) });
  return renderToStaticMarkup(React.createElement(AppRouterContext.Provider, { value: { replace: () => undefined } as never }, element));
}

async function cellFormatCalls(searchParams: Record<string, string>) {
  resetCounts();
  const html = await renderPage(searchParams);
  return { html, calls: counts.formatRecordFieldValue, structured: counts.formatStructuredCell, snapshot: { ...counts } };
}

for (const [name, make] of [["mailbox", mailboxRows], ["wide export", wideExportRows]] as const) {
  test(`${name}: the reading list does no table column discovery or cell formatting`, async () => {
    rows = make();
    const reading = await cellFormatCalls({});
    // Changed expression: `tableView ? deriveAllColumns(...) : []` and the
    // matching guards on computeDefaultColumns / resolveSelectedColumns.
    assert.equal(reading.snapshot.deriveAllColumns, 0);
    assert.equal(reading.snapshot.computeDefaultColumns, 0);
    assert.equal(reading.snapshot.resolveSelectedColumns, 0);
    assert.doesNotMatch(reading.html, /<table/);
    assert.equal(reading.html.match(/<li class="py-2"/g)?.length, 50);
    const order = [...reading.html.matchAll(/href="\/data-sources\/cin_1\/messages\/(msg_\d+)"/g)].map((m) => m[1]);
    assert.deepEqual(order, rows.map((r) => r.id), "same rows in the same order");
    assert.match(reading.html, />\s*Show as table\s*</);
  });

  for (const columnsParam of [undefined, "*", "subject,missing_field,id"]) {
    test(`${name}: table view (${columnsParam ?? "default"}) enumerates fields once and formats each selected cell once`, async () => {
      rows = make();
      const reading = await cellFormatCalls({});
      const table = await cellFormatCalls(columnsParam ? { columns: columnsParam, view: "table" } : { view: "table" });
      // Changed expression: computeDefaultColumns(page.data, streamManifest, undefined, allColumns).
      assert.equal(table.snapshot.deriveAllColumns, 1);
      assert.equal(table.snapshot.computeDefaultColumns, 1);
      assert.equal(table.snapshot.computeDefaultColumnsReenumerated, 0);
      const selected = lastSelected?.columns ?? [];
      assert.ok(selected.length > 0);
      // Changed expression: prepareTableCells(r, columns, cellContext), read by both layouts.
      assert.equal(table.calls - reading.calls, rows.length * selected.length, "one formatting pass per record and selected column");

      const expectedAll = realRs.deriveAllColumns(rows);
      const expectedDefault = realRs.computeDefaultColumns(rows, null).filter((c: string) => c !== "id");
      if (columnsParam === undefined) {
        assert.deepEqual(lastSelected, { columns: expectedDefault, mode: "default" });
      } else if (columnsParam === "*") {
        assert.deepEqual(lastSelected, { columns: expectedAll, mode: "all" });
      } else {
        assert.deepEqual(lastSelected, { columns: ["subject", "id"], mode: "custom" }, "a missing key is dropped");
      }
      assert.equal(table.html.match(/<table class="min-w-full">/g)?.length, rows.length);
    });
  }
}

test("both responsive layouts keep their own rules over one prepared value", async () => {
  const many = Array.from({ length: 12 }, (_, k) => ({ email: `n${k}@example.invalid`, name: `Name ${k}` }));
  rows = [
    row(0, { body: "x".repeat(300), cc: many, empty: "", sent_at: "2026-07-01T09:30:00.000Z" }),
    row(1, { body: "short", cc: [], sent_at: "2026-07-02T09:30:00.000Z" }),
  ];
  const html = await renderPage({ columns: "body,cc,empty,sent_at", view: "table" });
  const cards = [...html.matchAll(/<div class="sm:hidden">([\s\S]*?)<\/dl>/g)].map((m) => m[1] ?? "");
  const tables = [...html.matchAll(/<table class="min-w-full">([\s\S]*?)<\/table>/g)].map((m) => m[1] ?? "");
  assert.equal(cards.length, 2);
  assert.equal(tables.length, 2);
  const [card0, card1] = cards as [string, string];
  const [table0, table1] = tables as [string, string];

  // Narrow card: empty value skipped, long text cut at 120, structured detail as title, date component.
  assert.doesNotMatch(card0, />Empty</, "the empty field has no card entry");
  assert.match(card0, new RegExp(`>${"x".repeat(119)}…<`));
  const structured = realDisplay.formatStructuredCell(many);
  assert.ok(structured?.detail, "the invented cc list is long enough to carry detail");
  assert.match(card0, /title="[^"]+"/);
  assert.match(card0, /<time/);
  // Missing key in row 1 ("empty") is skipped too; an empty array reads "None".
  assert.doesNotMatch(card1, />Empty</);
  assert.match(card1, />None</);

  // Wide table: every selected column keeps a cell with its record link; an
  // empty value keeps an accessible label; dates use the timestamp component.
  assert.equal(table0.match(/<td /g)?.length, 4);
  assert.equal(table1.match(/<td /g)?.length, 4);
  assert.match(table0, /aria-label="Open record, Empty not set"/);
  assert.match(table1, /aria-label="Open record, Empty not set"/, "a missing key keeps its linked cell");
  assert.equal(table0.match(/href="\/data-sources\/cin_1\/messages\/msg_0"/g)?.length, 4);
  assert.match(table0, /<time/);
  assert.match(table0, new RegExp(`>${"x".repeat(300)}<`), "the wide cell is not cut by the card's limit");
});

test("computeDefaultColumns with the observed field list matches its own enumeration and does not enumerate again", () => {
  for (const make of [mailboxRows, wideExportRows]) {
    let ownKeys = 0;
    const proxied = make().map((r) => ({
      ...r,
      data: new Proxy(r.data, {
        ownKeys(target) {
          ownKeys += 1;
          return Reflect.ownKeys(target);
        },
      }),
    }));
    const expected = realRs.computeDefaultColumns(make(), null);
    const observed = realRs.deriveAllColumns(make());
    ownKeys = 0;
    // Changed branch: `observedColumns ? [...observedColumns] : deriveAllColumns(records)`.
    assert.deepEqual(realRs.computeDefaultColumns(proxied, null, undefined, observed), expected);
    assert.equal(ownKeys, 0);
    assert.deepEqual(realRs.computeDefaultColumns(proxied, { name: "messages", preview_fields: ["subject", "nope"] }, undefined, observed), ["subject"]);
    realRs.computeDefaultColumns(proxied, null);
    assert.equal(ownKeys, proxied.length, "without the list it still enumerates, for existing callers");
  }
});

test("declared table columns stay in order as values arrive on later pages", async () => {
  streamDeclaration = {
    name: "messages",
    schema: { properties: { state: { type: "string" }, label: { type: "string" }, note: { type: "string" } } },
    preview_fields: ["note", "state"],
  };
  try {
    rows = [row(0, { label: "first label", extra: "first extra" })];
    const first = await renderPage({ view: "table", columns: "*" });
    assert.deepEqual(lastSelected, { columns: ["state", "label", "note", "extra"], mode: "all" });
    assert.match(first, /aria-label="Open record, Note not set"/);

    const firstDefault = await renderPage({ view: "table" });
    assert.deepEqual(lastSelected, { columns: ["state", "note"], mode: "default" });
    assert.match(firstDefault, /Use Columns to show all fields/);

    rows = [row(1, { note: "later note", state: "later state", extra: "later extra" })];
    const later = await renderPage({ view: "table", columns: "*", cursors: "next" });
    assert.deepEqual(lastSelected, { columns: ["state", "label", "note", "extra"], mode: "all" });
    assert.match(later, /later note/);

    await renderPage({ view: "table", cursors: "next" });
    assert.deepEqual(lastSelected, { columns: ["state", "note"], mode: "default" });
    await renderPage({ view: "table", columns: "label", cursors: "next" });
    assert.deepEqual(lastSelected, { columns: ["label"], mode: "custom" });

    // Without preview fields, the default is still fixed by declarations,
    // rather than inferred from whatever values this page happens to carry.
    delete streamDeclaration.preview_fields;
    await renderPage({ view: "table", cursors: "next" });
    assert.deepEqual(lastSelected, { columns: ["state", "label", "note"], mode: "default" });
  } finally {
    streamDeclaration = null;
  }
});

test("records without text remain visible, unlike a truly empty stream", async () => {
  try {
    streamCount = 2;
    rows = [row(0, {}), row(1, {})];
    const saved = await renderPage({});
    assert.match(saved, /2 records/);
    assert.match(saved, /href="\/data-sources\/cin_1\/messages\/msg_0"/);
    assert.match(saved, /href="\/data-sources\/cin_1\/messages\/msg_1"/);
    assert.doesNotMatch(saved, /No records\./);

    streamCount = 0;
    rows = [];
    const empty = await renderPage({});
    assert.match(empty, /No records\./);
  } finally {
    streamCount = null;
  }
});
