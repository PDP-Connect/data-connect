// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { classifyHeartbeatFreshness } from "./render.ts";

test("classifyHeartbeatFreshness preserves never, stale, and fresh states", () => {
  assert.equal(classifyHeartbeatFreshness(null, false), "never");
  assert.equal(classifyHeartbeatFreshness("2026-04-30T12:00:00.000Z", true), "stale");
  assert.equal(classifyHeartbeatFreshness("2026-04-30T12:00:00.000Z", false, Date.parse("2026-04-30T12:00:00.000Z")), "fresh");
});
