// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import type { DeviceExporter } from "../lib/ref-client.ts";
import { collectorGroups } from "./collector-model.ts";

test("only a valid heartbeat no more than 30 days old can show as sending", () => {
  const now = Date.UTC(2026, 10, 30);
  const cutoff = now - 30 * 86_400_000;
  const device = (id: string, heartbeat: string | null, stale = false): DeviceExporter => ({
    object: "device_exporter", device_id: id, subject_id: "owner", display_name: id,
    created_at: new Date(cutoff).toISOString(), last_heartbeat_at: heartbeat,
    status: "active", stale, source_instances: [],
  });
  const groups = collectorGroups([
    device("one ms past cutoff", new Date(cutoff - 1).toISOString()),
    device("at cutoff", new Date(cutoff).toISOString()),
    device("server says stale", new Date(now).toISOString(), true),
    device("invalid", "not-a-timestamp"),
    device("never", null),
  ], now);
  assert.deepEqual(groups[0]!.devices.map(({ device_id }) => device_id), ["at cutoff"]);
  assert.deepEqual(groups[1]!.devices.map(({ device_id }) => device_id), [
    "one ms past cutoff", "server says stale", "invalid",
  ]);
  assert.deepEqual(groups[2]!.devices.map(({ device_id }) => device_id), ["never"]);
});
