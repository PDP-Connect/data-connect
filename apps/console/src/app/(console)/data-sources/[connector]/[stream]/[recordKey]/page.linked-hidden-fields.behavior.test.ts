// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

// Risk: a record's page shows other records too (the one it belongs to, its child rows, the messages read in
// order on it) and sends a field of theirs that the viewer may not read to the browser.
// Oracle: the page markup, for each linked record with a hidden field, and the same page with the field readable.

Object.assign(globalThis, { React });
mock.module("server-only", { namedExports: {} });
mock.module(new URL("../../../../components/recordroom-shell-with-palette.tsx", import.meta.url).href, {
  namedExports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children) },
});
mock.module(new URL("../../../../history/server-day.ts", import.meta.url).href, { namedExports: { readPersonLanguage: async () => "en-US", readPersonOffset: async () => 0, readPersonZone: async () => 0 } });
mock.module(new URL("../../../../sources/connection-route.ts", import.meta.url).href, {
  namedExports: {
    connectorInstanceIdForConnection: () => "inst-1",
    resolveConnectionForRecordsRoute: async () => ({ connection_id: "cin_1", connector_display_name: "Notebook", connector_id: "c", display_name: null }),
  },
});

const at = (n: number) => new Date(Date.UTC(2026, 11, 1, 0, 0, n)).toISOString();
const streams = [
  { name: "threads", display: { singular_label: "Conversation" }, primary_key: ["id"], schema: { properties: { id: { type: "string" }, topic: { type: "string", x_pdpp_role: "primary-title" } } } },
  {
    cursor_field: "written_at",
    name: "notes",
    primary_key: ["id"],
    query: { range_filters: { written_at: ["gte", "lt"] } },
    relationships: [{ cardinality: "has_one", foreign_key: "thread_id", name: "thread", stream: "threads" }],
    schema: {
      properties: {
        body: { type: "string", x_pdpp_role: "primary-title" },
        id: { type: "string" },
        thread_id: { type: "string" },
        writer: { type: "string", x_pdpp_role: "actor" },
        written_at: { format: "date-time", type: "string", x_pdpp_role: "event-time" },
      },
    },
  },
  { name: "accounts", primary_key: ["id"], query: { expand: [{ name: "entries" }] }, schema: { properties: { id: { type: "string" }, name: { type: "string", x_pdpp_role: "primary-title" } } } },
  { name: "reports", primary_key: ["id"], schema: { properties: { title: { type: "string", x_pdpp_role: "primary-title" } } } },
  { name: "report_lines", display: { feed_role: "part" }, primary_key: ["id"], relationships: [{ cardinality: "has_one", foreign_key: "report_key", name: "report", stream: "reports" }], schema: { properties: { report_key: { type: "string" } } } },
  {
    cursor_field: "posted",
    display: { feed_role: "part" },
    name: "entries",
    primary_key: ["id"],
    relationships: [{ cardinality: "has_one", foreign_key: "account_id", name: "account", stream: "accounts" }],
    schema: { properties: { account_id: { type: "string" }, id: { type: "string" }, label: { type: "string", x_pdpp_role: "primary-title" }, memo: { type: "string" }, posted: { format: "date", type: "string" } } },
  },
];

const thread = { data: { id: "t-1", topic: "SECRET-topic" }, emitted_at: at(0), id: "t-1", object: "record", stream: "threads", warnings: [] };
const notes = [
  { data: { body: "SECRET-note-body", id: "n-1", thread_id: "t-1", writer: "me", written_at: at(1) }, emitted_at: at(1), id: "n-1", object: "record", stream: "notes", warnings: [] },
  // A note with nothing to read: its page is named after the thread it belongs to.
  { data: { body: "", id: "n-empty", thread_id: "t-1", written_at: at(2) }, emitted_at: at(2), id: "n-empty", object: "record", stream: "notes", warnings: [] },
];
const report = { data: { id: "r-1", title: "Quarterly report" }, emitted_at: at(0), id: "r-1", object: "record", stream: "reports", warnings: [] };
const entry = { data: { account_id: "a-1", id: "e-1", label: "SECRET-label", memo: "Coffee", posted: "2019-03-04" }, emitted_at: at(3), id: "e-1", object: "record", stream: "entries", warnings: [] };
const account = {
  data: { id: "a-1", name: "Card" },
  emitted_at: at(0),
  expanded: { entries: { data: [entry], has_more: false, object: "list" } },
  id: "a-1",
  object: "record",
  stream: "accounts",
  warnings: [],
};

/** Each stream's field permissions as the viewer reads them; `null` when they cannot be read. */
type Policy = Record<string, { granted: boolean; role?: string }> | null;
const granted = (names: string[]) => Object.fromEntries(names.map((name) => [name, { granted: true }]));
const policies: Record<string, Policy> = {};
const policyErrors = new Map<string, () => never>();
function resetPolicies() {
  policyErrors.clear();
  policies.reports = granted(["id", "title"]);
  policies.report_lines = granted(["report_key"]);
  policies.threads = granted(["id", "topic"]);
  policies.notes = granted(["body", "id", "thread_id", "writer", "written_at"]);
  policies.accounts = granted(["id", "name"]);
  policies.entries = { ...granted(["account_id", "id", "memo", "posted"]), label: { granted: true, role: "primary-title" } };
}

mock.module(new URL("../../../../lib/rs-client.ts", import.meta.url).href, {
  namedExports: {
    getRecord: async (_c: string, stream: string, id: string) => {
      const found = [thread, ...notes, account, entry, report].find((record) => record.stream === stream && record.id === id);
      if (!found) throw Object.assign(new Error("not found"), { name: "ResourceServerHttpError", status: 404 });
      return found;
    },
    getStreamMetadata: async (_c: string, stream: string) => {
      policyErrors.get(stream)?.();
      const policy = policies[stream];
      if (policy === null) return null;
      return {
        consent_time_field: stream === "entries" ? "posted" : null,
        cursor_field: stream === "notes" ? "written_at" : null,
        expand_capabilities: stream === "accounts"
          ? [{ cardinality: "has_many", child_parent_key_field: "account_id", granted: true, name: "entries", stream: "entries", target_stream: "entries", usable: true }]
          : [],
        field_capabilities: policy ?? {},
      };
    },
    listConnectorManifests: async () => [{ connector_id: "c", streams }],
    queryRecords: async (_c: string, stream: string, options: { filter?: Record<string, string>; order?: "asc" | "desc" }) => {
      const rows = stream === "notes"
        ? notes.filter((note) => note.data.thread_id === options.filter?.thread_id)
        : stream === "entries" && options.filter?.account_id === account.id ? [entry] : [];
      return { data: options.order === "desc" ? [...rows].reverse() : rows, has_more: false, object: "list", warnings: [] };
    },
  },
});

async function render(stream: string, recordKey: string, searchParams: Record<string, string> = {}) {
  const { default: Page } = await import("./page.tsx");
  const element = await Page({ params: Promise.resolve({ connector: "cin_1", recordKey, stream }), searchParams: Promise.resolve(searchParams) });
  return renderToStaticMarkup(element as React.ReactElement);
}

test("a record named after the record it belongs to does not take that name from a field hidden there", async () => {
  resetPolicies();
  const readable = await render("notes", "n-empty");
  assert.ok(readable.includes("Open the conversation"), "the note's page links to its thread");
  assert.ok(readable.includes("SECRET-topic"), "with the field readable, the page is named after the thread");

  policies.threads = { id: { granted: true }, topic: { granted: false, role: "primary-title" } };
  const html = await render("notes", "n-empty");
  assert.ok(html.includes("Open the conversation"));
  assert.ok(!html.includes("SECRET-topic"), "the thread's hidden title is not on the page");

  policies.threads = null;
  assert.ok(!(await render("notes", "n-empty")).includes("SECRET-topic"), "nor when the thread's permissions cannot be read");
});

test("a failed parent policy keeps the record and its plain parent link visible", async () => {
  resetPolicies();
  policyErrors.set("threads", () => { throw new Error("Fixture permissions read failure"); });
  const html = await render("notes", "n-empty");
  assert.match(html, /This is a behind-the-scenes step/);
  assert.match(html, /Open the conversation/);
  assert.doesNotMatch(html, /SECRET-topic|Fixture permissions read failure/);
});

test("refused expanded child policy keeps the parent and an honest, unfiltered list link", async () => {
  resetPolicies();
  policyErrors.set("entries", () => { throw Object.assign(new Error("Fixture denied"), { name: "ResourceServerHttpError", status: 403 }); });
  const html = await render("accounts", "a-1");
  assert.match(html, /<h1[^>]*>Card<\/h1>/);
  assert.match(html, /href="\/data-sources\/cin_1\/entries"/);
  assert.match(html, /Open the full list of entries/);
  assert.doesNotMatch(html, /entries\/e-1|SECRET-label|filter\[|Fixture denied/);
});

test("a framework redirect from a secondary permissions read still propagates", async () => {
  resetPolicies();
  const { redirect } = await import("next/navigation");
  policyErrors.set("report_lines", () => redirect("/data-sources"));
  await assert.rejects(render("reports", "r-1"), (error: { digest?: string }) => /NEXT_REDIRECT/.test(String(error.digest)));
});

test("a reverse-only relation keeps its granted filtered link and has a plain fallback when unknown", async () => {
  resetPolicies();
  const technical = await render("reports", "r-1", { technical: "1" });
  assert.match(technical, /href="\/data-sources\/cin_1\/report_lines\?filter\[report_key\]=r-1"/);
  policyErrors.set("report_lines", () => { throw new Error("Fixture permissions read failure"); });
  const html = await render("reports", "r-1");
  assert.match(html, /Quarterly report/);
  assert.match(html, /href="\/data-sources\/cin_1\/report_lines"/);
  assert.match(html, /Open the full list of report lines/);
  assert.doesNotMatch(html, /report_key|filter\[|Fixture permissions read failure/);
});

test("an authorized child row stays visible without making its denied relation key a URL", async () => {
  resetPolicies();
  policies.entries = { ...granted(["id", "memo", "posted"]), account_id: { granted: false }, label: { granted: true, role: "primary-title" } };
  const html = await render("accounts", "a-1");
  assert.match(html, /href="\/data-sources\/cin_1\/entries\/e-1"/);
  assert.match(html, /SECRET-label/);
  assert.doesNotMatch(html, /account_id|filter\[/);
});

test("a child row shows no field hidden on the child: not its title, not its date", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-07T12:00:00Z") });
  resetPolicies();
  const readable = await render("accounts", "a-1");
  assert.ok(readable.includes("SECRET-label"), "with the fields readable, the row is titled from the child");

  policies.entries = { account_id: { granted: true }, id: { granted: true }, label: { granted: false, role: "primary-title" }, memo: { granted: true }, posted: { granted: false } };
  const html = await render("accounts", "a-1");
  assert.ok(html.includes("/data-sources/cin_1/entries/e-1"), "the child still has its row");
  assert.ok(!html.includes("SECRET-label"), "the child's hidden title is not on the page");
  assert.ok(!html.includes("Mar 4") && !html.includes("Mar\u00a04") && !html.includes("2019"), "the child's hidden date is not on the page");

  policies.entries = null;
  const unknown = await render("accounts", "a-1");
  assert.ok(!unknown.includes("SECRET-label") && !unknown.includes("Mar 4") && !unknown.includes("Mar\u00a04"), "rows whose permissions cannot be read are not drawn");
});

test("messages read in order on a record show no field hidden on the messages", async () => {
  resetPolicies();
  const readable = await render("threads", "t-1");
  assert.ok(readable.includes("SECRET-note-body"), "with the field readable, the thread reads its notes");

  policies.notes = { body: { granted: false, role: "primary-title" }, id: { granted: true }, thread_id: { granted: true }, writer: { granted: true }, written_at: { granted: true } };
  assert.ok(!(await render("threads", "t-1")).includes("SECRET-note-body"), "a note's hidden text is not on the page");

  policies.notes = null;
  assert.ok(!(await render("threads", "t-1")).includes("SECRET-note-body"), "nor when the notes' permissions cannot be read");
});

test("a parent never exposes a hidden child foreign key in its related record links", async () => {
  resetPolicies();
  assert.ok((await render("accounts", "a-1", { technical: "1" })).includes("account_id"), "a granted key still links to the filtered child list");
  policies.entries = { ...granted(["id", "memo", "posted"]), account_id: { granted: false }, label: { granted: true, role: "primary-title" } };
  assert.ok(!(await render("accounts", "a-1", { technical: "1" })).includes("account_id"), "a hidden child key is not included in a relation URL");
  policies.entries = null;
  assert.ok(!(await render("accounts", "a-1", { technical: "1" })).includes("account_id"), "a missing child policy is not permission to show the key");
});
