// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import type { RefConnectorIdentitySummary } from "../lib/ref-client.ts";
import { explorerPeekParam } from "../components/views/explorer-utils.ts";
import { buildPeek } from "./explore-data-assembler.ts";

const dataSource = {
  getRecord: async () => ({ data: { name: "Portal" }, emitted_at: "2026-12-01T00:00:00Z", id: "r1" }),
  getStreamMetadata: async () => ({ consent_time_field: null, cursor_field: null }),
} as never;

const summary = (id: string, label: string): RefConnectorIdentitySummary => ({
  connection_account_label: label,
  connection_id: id,
  connector_display_name: "Steam",
  connector_id: "steam",
  connector_instance_id: id,
  display_name: "Steam",
  membership_state: "complete",
  streams: ["owned_games"],
});

const peekOf = (connectionId: string) => explorerPeekParam({ connectionId, connectorId: "steam", recordId: "r1", stream: "owned_games" });

test("the inspector names its source as the lists do: the service when connected once, the full name when connected more than once", async () => {
  const room = summary("cin_room", "Game room");
  const lounge = summary("cin_lounge", "Lounge");
  const once = await buildPeek(peekOf("cin_room"), new Map([[room.connection_id, room]]), dataSource, "http://rs");
  assert.equal(once?.connectionSourceName, "Steam");
  assert.equal(once?.connectionServiceName, "Steam");
  const twice = await buildPeek(peekOf("cin_room"), new Map([[room.connection_id, room], [lounge.connection_id, lounge]]), dataSource, "http://rs");
  assert.equal(twice?.connectionSourceName, "Steam - Game room");
  assert.equal(twice?.connectionServiceName, "Steam");
});
