// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import type { ConnectorAutoUpdateView, SourceAutoUpdateView } from "../lib/connector-auto-update-contract.ts";
import { connectorLookupKey } from "../lib/connector-install-presentation.ts";
import { ALL_ENTRIES, installed } from "./add/add-flow-fixtures.ts";
import { readUpdateReadyFor, updateReadyFromPackages } from "./update-ready-for.ts";

const notFailed = { last_run: { status: "succeeded" } } as never;
const needsUpdate = { last_run: { status: "failed", terminal_reason: "connector_reported_failed", connector_error: { message: "x", retryable: false, recovery_hint: "update_selector" } } } as never;
const input = { catalog: [], existingConnectionCounts: {}, lifecycleFor: () => null };

test("no package read happens unless a source's newest stop needs an update", async () => {
  let reads = 0;
  const read = async () => { reads += 1; return input; };
  assert.equal(await readUpdateReadyFor([notFailed], read), undefined);
  assert.equal(reads, 0);
  const answer = await readUpdateReadyFor([notFailed, needsUpdate], read);
  assert.equal(reads, 1);
  assert.equal(answer?.("any_connector"), false);
});

test("a package list that is stale or incomplete answers unknown, not none", async () => {
  assert.equal(updateReadyFromPackages({ ...input, catalogNotFresh: { fetchedAt: null } }), undefined);
  assert.equal(updateReadyFromPackages({ ...input, packageInventoryIncomplete: true }), undefined);
  assert.equal(await readUpdateReadyFor([needsUpdate], async () => { throw new Error("catalog down"); }), undefined);
});

// Risk: Home and the list called a release ready that the source page hides: one that stopped a sync (skipped) or one that
// installs on its own. All three now read one fact (Dot, #1479, P2). Chase has 1.3.0 ready over its installed version.
const chase = { ...installed("chase"), catalog: { bindings: {}, connector_id: "chase", connector_key: "chase", digest: "sha256:bbbb", latest: true, version: "1.3.0" } as never };
const packages = (autoUpdate: ConnectorAutoUpdateView | null) => ({
  autoUpdate,
  catalog: ALL_ENTRIES,
  existingConnectionCounts: {},
  lifecycleFor: (entry: (typeof ALL_ENTRIES)[number]) => (connectorLookupKey(entry.connectorKey) === "chase" ? chase : { catalog: null, installed: null }),
});
const sourceView = (skippedDigests: string[]): SourceAutoUpdateView => ({ blocked: null, held: null, installFailed: null, mayBeCause: null, skipped: null, skippedDigests, updatedAt: null, updatedVersion: null });

test("a release that installs on its own, or one that stopped a sync, is not an update for the person to make", () => {
  assert.equal(updateReadyFromPackages(packages(null))?.("chase"), true, "automatic updates unknown: the person decides");
  assert.equal(updateReadyFromPackages(packages({ enabled: false, connectors: new Map() }))?.("chase"), true, "automatic updates off");
  assert.equal(updateReadyFromPackages(packages({ enabled: true, connectors: new Map() }))?.("chase"), false, "installs on its own");
  assert.equal(updateReadyFromPackages(packages({ enabled: false, connectors: new Map([["chase", sourceView(["sha256:bbbb"])]]) }))?.("chase"), false, "a skipped release is never offered");
});
