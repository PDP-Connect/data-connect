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
// What the owner's own connection list says about each connection of the service: the status the page's naming rests on.
let statuses: Array<{ connector_instance_id: string; status: string }> = [];
let statusFailure: Error | null = null;
const statusCalls: string[] = [];

mock.module("server-only", { namedExports: {} });
mock.module(new URL("./ref-client.ts", import.meta.url).href, {
  namedExports: {
    listConnectorSummaries: async (options: Record<string, unknown>) => {
      calls.push(options);
      if (failure) throw failure;
      return pages.shift() ?? { data: [], has_more: false };
    },
    listConnectionsByConnector: async (connectorId: string) => {
      statusCalls.push(connectorId);
      if (statusFailure) throw statusFailure;
      return statuses;
    },
  },
});
const { readOtherConnections } = await import("./other-connections.ts");
const { connectionPresentationName } = await import("./connection-display-name.ts");

/** Every named connection active, unless the test says otherwise. */
const allActive = (...ids: string[]) => ids.map((id) => ({ connector_instance_id: id, status: "active" }));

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
  statuses = allActive("cin_own", "cin_other");
  const others = await readOtherConnections({ connector_id: "steam" }, ["cin_own"]);
  assert.deepEqual(calls, [{ connectorId: "steam", limit: 100, profile: "identity_inventory" }]);
  assert.deepEqual(others, [{ connection_account_label: "Game room", connection_id: "cin_other", connector_display_name: "Steam", connector_id: "steam", display_name: "Steam" }]);
});

test("a row of another service is dropped even if the read returns one, and only the name fields cross", async () => {
  calls.length = 0;
  pages = [{ data: [row("cin_a"), row("cin_b", { connector_id: "chase", streams: ["secret_stream"] })], has_more: false }];
  statuses = allActive("cin_a", "cin_b");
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
  statuses = allActive("cin_1", "cin_2");
  const others = await readOtherConnections({ connector_id: "steam" }, ["cin_own"]);
  assert.deepEqual(others?.map((other) => other.connection_id), ["cin_1", "cin_2"]);
  assert.deepEqual(calls.map((call) => [call.connectorId, call.cursor]), [["steam", undefined], ["steam", "next"]]);
});

// A revoked connection is not "connected": it does not make the page's name carry an account, and it is not listed as another account.
test("a revoked sibling is not another connection, so a lone live connection keeps the service's name", async () => {
  calls.length = 0;
  pages = [{ data: [row("cin_own"), row("cin_gone", { connection_account_label: "Old account" })], has_more: false }];
  statuses = [...allActive("cin_own"), { connector_instance_id: "cin_gone", status: "revoked" }];
  const others = await readOtherConnections({ connector_id: "steam" }, ["cin_own"]);
  assert.deepEqual(others, []);
  const own = { connection_account_label: "Game room", connection_id: "cin_own", connector_display_name: "Steam", connector_id: "steam", display_name: "Steam" };
  assert.equal(connectionPresentationName(own, others).line, "Steam");
});

test("a live sibling still counts beside a revoked one, and is named as the lists name it", async () => {
  calls.length = 0;
  pages = [{ data: [row("cin_own"), row("cin_gone"), row("cin_live", { connection_account_label: "Lounge" })], has_more: false }];
  statuses = [...allActive("cin_own", "cin_live"), { connector_instance_id: "cin_gone", status: "revoked" }];
  const others = await readOtherConnections({ connector_id: "steam" }, ["cin_own"]);
  assert.deepEqual(others?.map((other) => other.connection_id), ["cin_live"]);
  const own = { connection_account_label: "Game room", connection_id: "cin_own", connector_display_name: "Steam", connector_id: "steam", display_name: "Steam" };
  assert.equal(connectionPresentationName(own, others).line, "Steam · Game room");
});

test("a connection the status read does not name as active is not counted, and a status read that fails leaves the name unknown", async () => {
  calls.length = 0;
  statusCalls.length = 0;
  pages = [{ data: [row("cin_unlisted", { connection_account_label: "Lounge" })], has_more: false }];
  statuses = allActive("cin_own");
  assert.deepEqual(await readOtherConnections({ connector_id: "steam" }, ["cin_own"]), []);
  assert.deepEqual(statusCalls, ["steam"], "the owner's existing connection list, for this one service");
  pages = [{ data: [row("cin_live")], has_more: false }];
  statusFailure = Object.assign(new Error("offline"), { name: "ReferenceServerUnreachableError" });
  assert.equal(await readOtherConnections({ connector_id: "steam" }, ["cin_own"]), undefined);
  statusFailure = null;
});
