// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { earlierConnectionHref, earlierConnectionTechnicalHref, earlierConnectionWords, earlierRemovalClientId } from "../app-presentation.ts";

const connectedAt = "2026-11-12T12:00:00Z";
const lastRead = "2026-12-05T12:00:00Z";
const now = Date.parse("2026-12-05T12:00:10Z");

test("real calendar formatting never puts relative time after on or last used", () => {
  assert.equal(earlierConnectionWords({ connectedAt, lastRead, primaryConnectedAt: "2026-12-01T00:00:00Z" }, 0, "en-US", now),
    "Connected earlier, on Nov\u00a012 · last used Dec\u00a05");
  assert.equal(earlierConnectionWords({ connectedAt: lastRead, lastRead, primaryConnectedAt: "2026-12-06T00:00:00Z" }, 0, "en-US", now),
    "Connected earlier, on Dec\u00a05 · last used Dec\u00a05");
  assert.equal(earlierConnectionWords({ connectedAt: null, lastRead }, 0, "en-US", now),
    "Connection · last used Dec\u00a05");
  assert.equal(earlierConnectionWords({ connectedAt: "invalid", lastRead: null }, 0, "en-US", now),
    "Connection · never used");
  assert.equal(earlierConnectionWords({ connectedAt: "2025-01-01T00:00:00Z", lastRead: null, primaryConnectedAt: "2026-01-01T00:00:00Z" }, -360, "en-US", now),
    "Connected earlier, on Dec\u00a031,\u00a02024 · never used");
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

test("a connection not before the primary one is never called earlier", () => {
  const newer = "2026-12-05T12:00:00Z";
  const older = "2026-11-12T12:00:00Z";
  assert.equal(earlierConnectionWords({ connectedAt: newer, lastRead: null, primaryConnectedAt: older }, 0, "en-US", now),
    "Connected on Dec\u00a05 · never used");
  assert.equal(earlierConnectionWords({ connectedAt: newer, lastRead: null, primaryConnectedAt: newer }, 0, "en-US", now),
    "Connected on Dec\u00a05 · never used");
  assert.equal(earlierConnectionWords({ connectedAt: newer, lastRead: null, primaryConnectedAt: null }, 0, "en-US", now),
    "Connected on Dec\u00a05 · never used");
  assert.equal(earlierConnectionWords({ connectedAt: newer, lastRead: null }, 0, "en-US", now),
    "Connected on Dec\u00a05 · never used");
});

test("an earlier row's failure link opens its own technical page", () => {
  assert.equal(earlierConnectionTechnicalHref("old/one", "d"), "/apps/old%2Fone/technical?demo=d");
  assert.equal(earlierConnectionTechnicalHref("old"), "/apps/old/technical");
});
