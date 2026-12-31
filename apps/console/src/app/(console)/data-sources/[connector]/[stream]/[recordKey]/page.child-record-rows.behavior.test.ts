// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

Object.assign(globalThis, { React });
mock.module("server-only", { namedExports: {} });
mock.module(new URL("../../../../components/recordroom-shell-with-palette.tsx", import.meta.url).href, {
  namedExports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children) },
});
mock.module(new URL("../../../../history/server-day.ts", import.meta.url).href, {
  namedExports: { readPersonLanguage: async () => "en-US", readPersonOffset: async () => 0, readPersonZone: async () => "America/New_York" },
});
mock.module(new URL("../../../../sources/connection-route.ts", import.meta.url).href, {
  namedExports: {
    connectorInstanceIdForConnection: () => "instance-1",
    resolveConnectionForRecordsRoute: async () => ({ connection_id: "cin_fixture", connector_display_name: "Synthetic bank", connector_id: "fixture", display_name: null }),
  },
});

const posted = "2026-09-14";
const emitted = "2026-12-05T12:00:00.000Z";
const transaction = {
  data: { account_id: "account-1", counterparty: "Sample Books", display: "Sample Books", id: "transaction-1", minor: 3495, posted },
  emitted_at: emitted, id: "transaction-1", object: "record", stream: "transactions", warnings: [],
};
const relation = { cardinality: "has_many", child_parent_key_field: "account_id", granted: true, name: "transactions", stream: "transactions", target_stream: "transactions", usable: true };
const account = {
  data: { id: "account-1", name: "Sample card" }, emitted_at: emitted, id: "account-1", object: "record", stream: "accounts", warnings: [],
};
const streams = [
  { name: "accounts", query: { expand: [{ name: "transactions" }] }, schema: { properties: {} } },
  {
    cursor_field: "posted",
    display: { feed_role: "part" },
    name: "transactions",
    query: { range_filters: { posted: ["gte", "lt"] } },
    relationships: [{ cardinality: "has_one", foreign_key: "account_id", name: "account", stream: "accounts" }],
    schema: { properties: {
      counterparty: { x_pdpp_role: "actor" }, display: { x_pdpp_role: "primary-title" },
      minor: { x_pdpp_role: "amount" }, posted: { format: "date", x_pdpp_role: "event-time" },
    } },
  },
];
const metadata = {
  consent_time_field: "posted",
  cursor_field: "posted",
  expand_capabilities: [],
  field_capabilities: {
    account_id: { granted: true, type: "text" },
    counterparty: { role: "actor", type: "text" }, display: { role: "primary-title", type: "text" },
    minor: { role: "amount", type: "currency" }, posted: { role: "event-time", schema: { format: "date" }, type: "text" },
  },
};

let children = [transaction];
let timed = true;
const requestedExpansions: string[][] = [];
const childListReads: { stream: string; connectionId?: string; order?: string; limit?: number; filter?: Record<string, string> }[] = [];

mock.module(new URL("../../../../lib/rs-client.ts", import.meta.url).href, {
  namedExports: {
    getRecord: async (_connector: string, stream: string, id: string, options: { expand?: string[] }) => {
      if (stream === "transactions" && id === transaction.id) return transaction;
      assert.equal(stream, "accounts");
      assert.equal(id, account.id);
      requestedExpansions.push(options.expand ?? []);
      return options.expand?.includes("transactions")
        ? { ...account, expanded: { transactions: { data: children.slice(0, 5), has_more: children.length > 5, total: children.length, object: "list" } } }
        : account;
    },
    getStreamMetadata: async (_connector: string, stream: string) => {
      if (stream !== "transactions") return { expand_capabilities: [relation], field_capabilities: { name: { role: "primary-title" } } };
      if (timed) return metadata;
      return { field_capabilities: { account_id: metadata.field_capabilities.account_id, display: metadata.field_capabilities.display } };
    },
    listConnectorManifests: async () => [{ connector_id: "fixture", display_name: "Synthetic bank", streams }],
    queryRecords: async (_connector: string, stream: string, opts: Omit<(typeof childListReads)[number], "stream">) => {
      const { connectionId, filter, limit, order } = opts;
      childListReads.push({ stream, connectionId, filter, limit, order });
      const rows = children.filter(row => row.data.account_id === filter?.account_id);
      if (order === "desc") rows.reverse();
      return { data: rows.slice(0, limit), has_more: rows.length > (limit ?? rows.length), object: "list", warnings: [] };
    },
  },
});

async function render(stream: string, recordKey: string) {
  const { default: Page } = await import("./page.tsx");
  const page = await Page({ params: Promise.resolve({ connector: "cin_fixture", recordKey, stream }) });
  return renderToStaticMarkup(page as React.ReactElement);
}

test("a transaction address opens the transaction, not its account's reading view", async () => {
  const html = await render("transactions", transaction.id);
  assert.match(html, /<h1[^>]*>Sample Books<\/h1>/);
  assert.doesNotMatch(html, /<h1[^>]*>Sample card<\/h1>/);
});

test("the account shows a child row linked to its exact transaction, with name, amount and transaction date", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-07T12:00:00Z") });
  const html = await render("accounts", account.id);
  const row = html.match(/<a[^>]*href="\/data-sources\/cin_fixture\/transactions\/transaction-1"[^>]*>[\s\S]*?<\/a>/)?.[0];
  assert.ok(row, "transaction should have its own row and address");
  assert.match(row, /Sample Books/);
  assert.match(row, /class="rr-g-record-figure">34\.95</);
  assert.match(row, /Sep\u00a014/);
});

test("the linked preview shows the newest five timed children and All opens that order", async (t) => {
  const prior = children;
  t.after(() => { children = prior; });
  children = Array.from({ length: 7 }, (_, index) => {
    const id = `sample-${index + 1}`;
    return { ...transaction, id, data: { ...transaction.data, id, posted: `2026-09-0${index + 1}` } };
  });
  const renderedOrder = (html: string) => [...html.matchAll(/href="\/data-sources\/cin_fixture\/transactions\/(sample-\d)"/g)].map(match => match[1]);
  requestedExpansions.length = 0;
  childListReads.length = 0;
  const html = await render("accounts", account.id);
  assert.deepEqual(renderedOrder(html), ["sample-7", "sample-6", "sample-5", "sample-4", "sample-3"]);
  assert.match(html, /href="\/data-sources\/cin_fixture\/transactions\?filter\[account_id\]=account-1&amp;order=desc"[^>]*>[\s\S]*?All/);
  assert.deepEqual(requestedExpansions, [[]]);
  assert.deepEqual(childListReads, [{ stream: "transactions", connectionId: "cin_fixture", filter: { account_id: "account-1" }, limit: 5, order: "desc" }]);

  timed = false;
  t.after(() => { timed = true; });
  requestedExpansions.length = 0;
  childListReads.length = 0;
  const untimed = await render("accounts", account.id);
  assert.deepEqual(renderedOrder(untimed), ["sample-1", "sample-2", "sample-3", "sample-4", "sample-5"]);
  assert.match(untimed, /href="\/data-sources\/cin_fixture\/transactions\?filter\[account_id\]=account-1"[^>]*>[\s\S]*?All 7/);
  assert.deepEqual(requestedExpansions, [["transactions"]]);
  assert.deepEqual(childListReads, []);
});
