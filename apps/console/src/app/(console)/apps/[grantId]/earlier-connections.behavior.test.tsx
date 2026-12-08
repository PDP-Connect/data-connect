// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { earlierConnectionHref, earlierConnectionWords, earlierRemovalClientId } from "../app-presentation.ts";

const connectedAt = "2026-11-12T12:00:00Z";
const lastRead = "2026-12-05T12:00:00Z";
const now = Date.parse("2026-12-05T12:00:10Z");

test("real calendar formatting never puts relative time after on or last used", () => {
  assert.equal(earlierConnectionWords({ connectedAt, lastRead }, 0, "en-US", now),
    "Connected earlier, on Nov 12 · last used Dec 5");
  assert.equal(earlierConnectionWords({ connectedAt: lastRead, lastRead }, 0, "en-US", now),
    "Connected earlier, on Dec 5 · last used Dec 5");
  assert.equal(earlierConnectionWords({ connectedAt: null, lastRead }, 0, "en-US", now),
    "Connected earlier · last used Dec 5");
  assert.equal(earlierConnectionWords({ connectedAt: "invalid", lastRead: null }, 0, "en-US", now),
    "Connected earlier · never used");
  assert.equal(earlierConnectionWords({ connectedAt: "2025-01-01T00:00:00Z", lastRead: null }, -360, "en-US", now),
    "Connected earlier, on Dec 31, 2024 · never used");
});

test("earlier details have a same-site encoded path and preserve only the chosen demo", () => {
  assert.equal(earlierConnectionHref("old/reader?one", "demo & one"), "/apps/old%2Freader%3Fone?demo=demo%20%26%20one");
  assert.equal(earlierConnectionHref("earlier"), "/apps/earlier");
});

test("removal requires exactly one active connection with its matching registration id", () => {
  const active = { clientId: "old", inForce: true };
  assert.equal(earlierRemovalClientId({ clientIds: ["old"], connections: [active] }), "old");
  assert.equal(earlierRemovalClientId({ clientIds: ["old"], connections: [{ ...active, inForce: false }] }), null);
  assert.equal(earlierRemovalClientId({ clientIds: ["old", "other"], connections: [active] }), null);
  assert.equal(earlierRemovalClientId({ clientIds: ["old"], connections: [active, { ...active, clientId: "other" }] }), null);
  assert.equal(earlierRemovalClientId({ clientIds: ["other"], connections: [active] }), null);
  assert.equal(earlierRemovalClientId({ clientIds: ["old"] }), null);
});
