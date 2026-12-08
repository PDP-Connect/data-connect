// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { earlierConnectionHref, earlierConnectionTechnicalHref, earlierRowKey, earlierRowsAfterRemoval, earlierConnectionWords, earlierRemovalClientId } from "../app-presentation.ts";

const connectedAt = "2026-11-12T12:00:00Z";
const lastRead = "2026-12-05T12:00:00Z";
const now = Date.parse("2026-12-05T12:00:10Z");

test("real calendar formatting never puts relative time after on or last used", () => {
  assert.equal(earlierConnectionWords({ connectedAt, lastRead, primaryConnectedAt: "2026-12-01T00:00:00Z" }, 0, "en-US", now),
    "Connected earlier, on Nov 12 · last used Dec 5");
  assert.equal(earlierConnectionWords({ connectedAt: lastRead, lastRead, primaryConnectedAt: "2026-12-06T00:00:00Z" }, 0, "en-US", now),
    "Connected earlier, on Dec 5 · last used Dec 5");
  assert.equal(earlierConnectionWords({ connectedAt: null, lastRead }, 0, "en-US", now),
    "Connection · last used Dec 5");
  assert.equal(earlierConnectionWords({ connectedAt: "invalid", lastRead: null }, 0, "en-US", now),
    "Connection · never used");
  assert.equal(earlierConnectionWords({ connectedAt: "2025-01-01T00:00:00Z", lastRead: null, primaryConnectedAt: "2026-01-01T00:00:00Z" }, -360, "en-US", now),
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

test("a connection not before the primary one is never called earlier", () => {
  const newer = "2026-12-05T12:00:00Z";
  const older = "2026-11-12T12:00:00Z";
  assert.equal(earlierConnectionWords({ connectedAt: newer, lastRead: null, primaryConnectedAt: older }, 0, "en-US", now),
    "Connected on Dec 5 · never used");
  assert.equal(earlierConnectionWords({ connectedAt: newer, lastRead: null, primaryConnectedAt: newer }, 0, "en-US", now),
    "Connected on Dec 5 · never used");
  assert.equal(earlierConnectionWords({ connectedAt: newer, lastRead: null, primaryConnectedAt: null }, 0, "en-US", now),
    "Connected on Dec 5 · never used");
  assert.equal(earlierConnectionWords({ connectedAt: newer, lastRead: null }, 0, "en-US", now),
    "Connected on Dec 5 · never used");
});

test("a removed earlier row stays in the list with its link; only the selected row is marked removed", () => {
  const rows = [{ rowId: "a", href: "/apps/a", grantIds: ["g1"] }, { rowId: "b", href: "/apps/b", grantIds: ["g2"] }];
  const after = earlierRowsAfterRemoval(rows, [earlierRowKey(rows[0]!)]);
  assert.deepEqual(after.map((row) => [row.rowId, row.href, row.removed]), [["a", "/apps/a", true], ["b", "/apps/b", false]]);
});

test("an earlier row's failure link opens its own technical page", () => {
  assert.equal(earlierConnectionTechnicalHref("old/one", "d"), "/apps/old%2Fone/technical?demo=d");
  assert.equal(earlierConnectionTechnicalHref("old"), "/apps/old/technical");
});

test("a removal key names the grants removed, so a later grant on the same row is not hidden", () => {
  const first = [{ rowId: "a", grantIds: ["g1"] }];
  const later = [{ rowId: "a", grantIds: ["g2"] }];
  assert.notEqual(earlierRowKey(first[0]!), earlierRowKey(later[0]!));
  assert.equal(earlierRowsAfterRemoval(first, [earlierRowKey(first[0]!)])[0]?.removed, true);
  assert.equal(earlierRowsAfterRemoval(later, [earlierRowKey(first[0]!)])[0]?.removed, false);
});
