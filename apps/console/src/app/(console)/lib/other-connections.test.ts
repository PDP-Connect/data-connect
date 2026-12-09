// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import type { RefConnectorIdentitySummary } from "./ref-client.ts";

// The route reads other connections through the same owner-scoped identity inventory the lists read. Which rows the
// server returns for which owner is pinned server-side (reference-implementation/test/ref-connectors-identity-inventory-profile.test.ts);
// these tests pin what the console asks for and what it lets cross into a name.
const calls: Array<Record<string, unknown>> = [];
let pages: Array<{ data: RefConnectorIdentitySummary[]; has_more: boolean; next_cursor?: string | null }> = [];
let failure: Error | null = null;

mock.module("server-only", { namedExports: {} });
mock.module(new URL("./ref-client.ts", import.meta.url).href, {
  namedExports: {
    listConnectorSummaries: async (options: Record<string, unknown>) => {
      calls.push(options);
      if (failure) throw failure;
      return pages.shift() ?? { data: [], has_more: false };
    },
  },
});
const { readOtherConnections } = await import("./other-connections.ts");

const row = (id: string, extra: Partial<RefConnectorIdentitySummary> = {}): RefConnectorIdentitySummary => ({
  connection_account_label: "",
  connection_id: id,
  connector_display_name: "Steam",
  connector_id: "steam",
  connector_instance_id: id,
  display_name: "Steam",
  membership_state: "complete",
  streams: ["owned_games"],
  ...extra,
});

test("the other connections are read through the owner identity inventory, for this one service only", async () => {
  calls.length = 0;
  pages = [{ data: [row("cin_own"), row("cin_other", { connection_account_label: "Game room" })], has_more: false }];
  const others = await readOtherConnections({ connector_id: "steam" }, ["cin_own"]);
  assert.deepEqual(calls, [{ connectorId: "steam", limit: 100, profile: "identity_inventory" }]);
  assert.deepEqual(others, [{ connection_account_label: "Game room", connection_id: "cin_other", connector_display_name: "Steam", connector_id: "steam", display_name: "Steam" }]);
});

test("a row of another service is dropped even if the read returns one, and only the name fields cross", async () => {
  calls.length = 0;
  pages = [{ data: [row("cin_a"), row("cin_b", { connector_id: "chase", streams: ["secret_stream"] })], has_more: false }];
  const others = await readOtherConnections({ connector_id: "steam" }, ["cin_own"]);
  assert.deepEqual(others?.map((other) => other.connection_id), ["cin_a"]);
  assert.deepEqual(Object.keys(others?.[0] ?? {}).sort(), ["connection_account_label", "connection_id", "connector_display_name", "connector_id", "display_name"]);
});

test("a read that fails or cannot be read in full is unavailable, so the page keeps the account it was saved with", async () => {
  calls.length = 0;
  failure = Object.assign(new Error("offline"), { name: "ReferenceServerUnreachableError" });
  assert.equal(await readOtherConnections({ connector_id: "steam" }, ["cin_own"]), undefined);
  failure = null;
  pages = Array.from({ length: 6 }, (_, index) => ({ data: [row(`cin_${index}`)], has_more: true, next_cursor: `c${index}` }));
  assert.equal(await readOtherConnections({ connector_id: "steam" }, ["cin_own"]), undefined, "more pages than the cap");
  pages = [{ data: [row("cin_1")], has_more: true, next_cursor: null }];
  assert.equal(await readOtherConnections({ connector_id: "steam" }, ["cin_own"]), undefined, "a next page with no cursor");
});

test("a service with more than one page is read page by page, never widened past the connector", async () => {
  calls.length = 0;
  pages = [{ data: [row("cin_1")], has_more: true, next_cursor: "next" }, { data: [row("cin_2")], has_more: false }];
  const others = await readOtherConnections({ connector_id: "steam" }, ["cin_own"]);
  assert.deepEqual(others?.map((other) => other.connection_id), ["cin_1", "cin_2"]);
  assert.deepEqual(calls.map((call) => [call.connectorId, call.cursor]), [["steam", undefined], ["steam", "next"]]);
});
