// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { explorerPeekParam } from "../components/views/explorer-utils.ts";
import type { DashboardDataSource } from "../lib/data-source.ts";
import type { RefConnectorIdentitySummary } from "../lib/ref-client.ts";
import { buildPeek, exploreSourceLines } from "./explore-data-assembler.ts";

const summary = (id: string, account?: string, added?: string): RefConnectorIdentitySummary => ({
  connection_id: id,
  connector_id: "example-mail",
  connector_instance_id: id,
  connector_display_name: "Example Mail",
  display_name: account ? `Example Mail - ${account}` : "Example Mail",
  membership_state: "complete",
  streams: ["messages"],
  ...(account ? { connection_account_label: account } : {}),
  ...(added ? { connection_added_at: added } : {}),
});

test("only a complete Explore inventory allows a one-account name", () => {
  const work = summary("cin_work", "Work");
  const home = summary("cin_home", "Home");
  assert.equal(exploreSourceLines([work], true).get("cin_work"), "Example Mail");
  assert.equal(exploreSourceLines([work], false).get("cin_work"), "Example Mail · Work");
  assert.equal(exploreSourceLines([work, home], false).get("cin_work"), "Example Mail · Work");
  assert.equal(exploreSourceLines([work, home], true).get("cin_home"), "Example Mail · Home");
});

test("only observed unnamed siblings get added-day names", () => {
  const first = summary("cin_first", undefined, "2026-11-07T12:00:00Z");
  const second = summary("cin_second", undefined, "2026-11-09T12:00:00Z");
  assert.equal(exploreSourceLines([first], false).get("cin_first"), "Example Mail");
  assert.equal(exploreSourceLines([first, second], true).get("cin_first"), "Example Mail · added Nov 7");
  assert.equal(exploreSourceLines([first, second], true).get("cin_second"), "Example Mail · added Nov 9");
});

test("peek uses the same source line without changing the selected connection or record", async () => {
  const work = summary("cin_work", "Work");
  const home = summary("cin_home", "Home");
  const byId = new Map([[work.connection_id, work], [home.connection_id, home]]);
  const calls: unknown[] = [];
  const dataSource = {
    getRecord: async (...args: unknown[]) => {
      calls.push(args);
      return { data: { title: "Example" }, emitted_at: "2026-12-01T00:00:00Z", id: "note.example-1" };
    },
    getStreamMetadata: async () => ({ field_capabilities: {} }),
  } as unknown as DashboardDataSource;
  const key = explorerPeekParam({ connectionId: work.connection_id, connectorId: work.connector_id, recordId: "note.example-1", stream: "messages" });
  const peek = await buildPeek(key, byId, dataSource, "http://fixture.invalid", exploreSourceLines([work, home], true));
  assert.deepEqual(calls, [["example-mail", "messages", "note.example-1", { connectorInstanceId: "cin_work" }]]);
  assert.equal(peek?.connectionId, "cin_work");
  assert.equal(peek?.recordId, "note.example-1");
  assert.equal(peek?.connectionDisplayName, "Example Mail · Work");
});

test("archived labels remain separate even when the service and account match", () => {
  const work = summary("cin_work", "Work");
  const retired = { ...work, source_visibility: "archived" };
  const first = { ...retired, connection_id: "cin_old_one", archive: { record_count: 1, saved_from: null, saved_until: null, name_detail: "saved until Nov 7" } };
  const second = { ...retired, connection_id: "cin_old_two", archive: { record_count: 1, saved_from: null, saved_until: null, name_detail: "saved until Nov 9" } };
  const names = exploreSourceLines([work, first, second], true);
  assert.equal(names.get(work.connection_id), "Example Mail");
  assert.equal(names.get(first.connection_id), "Example Mail · Work (removed) · saved until Nov 7");
  assert.equal(names.get(second.connection_id), "Example Mail · Work (removed) · saved until Nov 9");
});
