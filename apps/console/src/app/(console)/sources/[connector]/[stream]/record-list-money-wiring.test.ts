// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Record-list value-formatting pin — proves the stream LIST page renders a declared
 * currency field with minor-unit formatting (chase `amount` 3000 -> `30.00`) on
 * BOTH list surfaces: the desktop `<table>` cell and the mobile `RecordCard`,
 * which read one prepared value per cell from `prepareTableCells`.
 *
 * Why this exists on top of `record-format.test.ts`: formatter tests prove
 * `formatRecordFieldValue` in isolation. They do NOT prove the list `page.tsx`
 * actually *applies* it. The page's money formatting was wired but pinned by no
 * test — a refactor dropping the shared formatter from `cellText` or the
 * `RecordCard` map would silently regress a Chase `amount` table cell back to the
 * raw `3000` with zero test failures. The relationship wiring on the same page is
 * already source-pinned by `relationship-navigation-smoke.test.ts`; the money
 * wiring was the symmetric, untested gap. This file closes it two ways, mirroring
 * that sibling smoke test's source-pin + behavior-replica style:
 *
 *   1. Wiring: the RSC `page.tsx` cannot be imported in a plain node test (it
 *      pulls in `next/navigation`), and `stringifyCell` lives in `rs-client.ts`
 *      which transitively imports `next/headers`. So the call sites are guarded by
 *      source-pin: the shared `prepareTableCells` (read by the desktop table and
 *      the mobile `RecordCard`) must call `formatRecordFieldValue(raw, column,
 *      declaredFieldTypes[column], ...)` and fall back to `stringifyCell` for the
 *      non-monetary case.
 *   2. Behavior: replicate each surface's exact one-line cell expression —
 *      `const formatted = formatRecordFieldValue(value, column, declaredType); return formatted ?
 *      formatted.text : stringifyCell(value)` — against the REAL
 *      shared formatter and a local mirror of `stringifyCell`'s empty/plain
 *      contract (the function itself can't be imported without dragging in next),
 *      and assert the displayed cell text for the money, undeclared, and null
 *      cases the page must get right.
 *
 * No network, no credentials, no next runtime.
 */

// Round-6 lead currency correction: units alone no longer imply dollars.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildRecordPreview,
  classifyRecordKind,
  type DeclaredFieldRoles,
  type DeclaredFieldTypes,
  formatRecordFieldValue,
  formatStructuredCell,
  type RecordPreview,
} from "@pdpp/display";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const LIST_PAGE = `${HERE}../../../data-sources/[connector]/[stream]/page.tsx`;
const TABLE_CELLS = `${HERE}../../../data-sources/[connector]/[stream]/table-cells.ts`;

// Source-pin regexes for the wiring tests, hoisted to module scope per the
// project's `useTopLevelRegex` lint rule and the sibling
// `relationship-navigation-smoke.test.ts` convention.
const LIST_IMPORTS_FORMAT = /formatRecordFieldValue[\s\S]*from "@pdpp\/display"/;
const LIST_IMPORTS_CELLS = /prepareTableCells[\s\S]*from "\.\/table-cells\.ts"/;
const LIST_PREPARES_CELLS = /const cells = tableView \? prepareTableCells\(r, columns, cellContext\) : \[\]/;
const LIST_CARD_READS_CELLS = /<RecordCard cells=\{cells\} \/>/;
const LIST_TABLE_READS_CELLS = /\{cells\.map\(\(\{ column: c, dateValue, text: display \}\)/;
// Both cell surfaces must derive the amount from the value + the declared type
// for that column, then fall back to plain stringification (via the readable
// structured-value tier for arrays/objects, `formatStructuredCell` from
// `@pdpp/display`).
const LIST_FORMATS_CELL_AMOUNT =
  /formatRecordFieldValue\(raw, column, declaredFieldTypes\[column\], fieldSchemaTypes\[column\], record\.data, language\)/;
const LIST_CELL_FALLS_BACK = /structured \? structured\.text : stringifyCell\(raw\)/;
// Grouping reads the JSON-Schema type; the declared presentation type never carries `integer`.
const LIST_DERIVES_SCHEMA_TYPES = /fieldSchemaTypes = deriveFieldSchemaTypes\(streamMetadata\)/;
const JSON_SYNTAX_RE = /[{}[\]"]/;

// Local mirror of `rs-client.ts`'s `stringifyCell` empty/plain contract. The real
// function can't be imported here without dragging in `next/headers` via the
// rs-client module chain; this replica is exercised only for the NON-monetary
// fallback, exactly the branch the page takes when `formatRecordFieldValue` returns
// null. Kept byte-faithful to the source for null/undefined -> "" and number ->
// String(n), which are the cases this test asserts.
function stringifyCellReplica(v: unknown): string {
  if (v === null || v === undefined) {
    return "";
  }
  if (typeof v === "string") {
    return v;
  }
  if (typeof v === "number" || typeof v === "boolean") {
    return String(v);
  }
  return JSON.stringify(v);
}

// The exact composition `prepareTableCells` performs for both layouts:
// shared declared-field formatting, then readable structured values, then
// plain stringification.
function displayCell(
  value: unknown,
  fieldName: string,
  declaredType: unknown,
  schemaType?: string
): string {
  const formatted = formatRecordFieldValue(value, fieldName, declaredType, schemaType);
  if (formatted) {
    return formatted.text;
  }
  const structured = formatStructuredCell(value);
  return structured ? structured.text : stringifyCellReplica(value);
}

const CHASE_AMOUNT_CAPS: DeclaredFieldTypes = { amount: "currency" };

test("BEHAVIOR declared-currency minor-units cell renders as scaled dollars, not the raw integer", () => {
  assert.equal(
    displayCell(3000, "amount", CHASE_AMOUNT_CAPS.amount),
    "30.00",
    "a chase `amount` of 3000 with a declared `currency` type must render as 30.00, not 3000"
  );
  assert.equal(displayCell(-1245, "amount", CHASE_AMOUNT_CAPS.amount), "-12.45", "negative minor-units keeps its sign");
});

test("BEHAVIOR an UNDECLARED numeric cell is left as the plain integer (no magnitude guess)", () => {
  // No field cap for this column -> declaredFieldTypes[column] is undefined.
  assert.equal(
    displayCell(3000, "followers", undefined),
    "3000",
    "an undeclared 3000 must NOT be reinterpreted as cents — it stays 3000"
  );
});

test("BEHAVIOR null/absent cell values render empty, matching stringifyCell", () => {
  assert.equal(displayCell(null, "amount", CHASE_AMOUNT_CAPS.amount), "", "null renders empty even under a currency cap");
  assert.equal(displayCell(undefined, "followers", undefined), "", "absent renders empty");
});

test("BEHAVIOR an array-of-objects cell (e.g. a Gmail `cc` field) renders readable names, never raw JSON", () => {
  const cc = [
    { email: "rowan.diaz@example.edu", name: "Rowan Diaz" },
    { email: "sasha.lindqvist@example.org", name: "Sasha Lindqvist" },
  ];
  const text = displayCell(cc, "cc", undefined);
  assert.equal(text, "Rowan Diaz, Sasha Lindqvist");
  assert.doesNotMatch(text, JSON_SYNTAX_RE, "must never contain JSON syntax characters");
});

test("BEHAVIOR field cells share list and large-number formatting", () => {
  // Spotify `followers` and `genres` carry only a JSON-Schema type, no declared presentation type.
  assert.equal(displayCell(["pop", "country pop"], "genres", undefined, "array"), "pop, country pop");
  assert.equal(displayCell(98_000_000, "followers", undefined, "integer"), "98,000,000");
  assert.equal(displayCell(19_870, "release_year", undefined, "integer"), "19870");
  assert.equal(displayCell(98_000_000, "id", undefined, "integer"), "98000000");
});

test("WIRING list page reads field types and imports the shared cell preparation", async () => {
  const src = await readFile(LIST_PAGE, "utf8");
  assert.match(src, LIST_DERIVES_SCHEMA_TYPES, "list page must read each field's JSON-Schema type");
  assert.match(src, LIST_IMPORTS_CELLS, "list page must prepare table cells with the shared helper");
  const cells = await readFile(TABLE_CELLS, "utf8");
  assert.match(cells, LIST_IMPORTS_FORMAT, "the cell helper must import formatRecordFieldValue from @pdpp/display");
});

test("WIRING the shared cell preparation applies declared-currency formatting with a stringify fallback", async () => {
  const cells = await readFile(TABLE_CELLS, "utf8");
  assert.match(cells, LIST_FORMATS_CELL_AMOUNT, "each cell value must be formatted against the column's declared type");
  assert.match(cells, LIST_CELL_FALLS_BACK, "a cell must use the formatted amount, falling back to stringifyCell");
});

test("WIRING desktop cell and mobile RecordCard both read the prepared cells", async () => {
  const src = await readFile(LIST_PAGE, "utf8");
  assert.match(src, LIST_PREPARES_CELLS, "cells are prepared once per record, in table view only");
  assert.match(src, LIST_CARD_READS_CELLS, "the mobile card must read the prepared cells");
  assert.match(src, LIST_TABLE_READS_CELLS, "the desktop table must read the prepared cells");
});

test("BEHAVIOR a money record shows its declared amount at the end of the visible row", async () => {
  // Round 2 sources brief 5c: a declared money preview stays visible at row end.
  const data = { amount: 3000, merchant: "Acme" };
  const fieldTypes: DeclaredFieldTypes = { amount: "currency" };
  const roles: DeclaredFieldRoles = { amount: "amount", merchant: "primary-title" };
  const { kind } = classifyRecordKind("transactions", data, fieldTypes, undefined, roles);
  const preview = buildRecordPreview(kind, data, fieldTypes, roles);
  assert.ok(preview);
  assert.equal(preview.amount, "30.00");

  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { StreamRecordRow } = await import("../../../data-sources/[connector]/[stream]/record-row.tsx");
  const { RecordRow } = await import("../../../components/record-row.tsx");
  for (const [kind, at] of [["saved", "2026-04-12T00:00:00.000Z"], ["added", "2026-04-11T00:00:00.000Z"]] as const) {
    const placement = { kind, at };
    const rawEventAt = "2026-03-01T00:00:00.000Z";
    const datedPreview: RecordPreview = { ...preview, eventAt: rawEventAt };
    const base = { displayAt: at, language: "en-US", now: Date.parse("2026-05-01T00:00:00Z"), zone: 0 };
    const source = renderToStaticMarkup(createElement(StreamRecordRow, {
      ...base, connectionDisplayName: "Fixture", href: "/data-sources/example/transactions/a",
      placement, preview: datedPreview, stream: "transactions",
    }));
    const explore = renderToStaticMarkup(createElement(RecordRow, {
      ...base, hideMark: true, entry: {
        connectionDisplayName: "Fixture", connectionId: "example", connectorId: "fixture",
        displayAt: at, displayIsSemantic: false, emittedAt: at, placement, preview: datedPreview,
        recordId: "a", stream: "transactions",
      },
    }));
    for (const html of [source, explore]) {
      assert.ok(html.includes(`<time dateTime="${at}">${kind} `));
      assert.ok(!html.includes(rawEventAt), "the raw preview date cannot override placement");
    }
    assert.match(source, /rr-g-row__time[^>]*>\s*<span>\s*<span class="rr-g-record-figure">30\.00<\/span>/);
  }
});
