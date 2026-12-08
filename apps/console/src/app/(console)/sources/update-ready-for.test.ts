// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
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
