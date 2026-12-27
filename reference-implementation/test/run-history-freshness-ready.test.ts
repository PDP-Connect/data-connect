// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { runHistoryFreshnessReady, proveRunHistoryFreshnessComplete } from "../server/stores/run-history-freshness-ready.ts";

test("starts closed, proves whole-history completeness once before becoming ready",async()=>{
  assert.equal(runHistoryFreshnessReady(),false);
  let called=0;
  await proveRunHistoryFreshnessComplete(async()=>{called++;return true;});
  assert.equal(runHistoryFreshnessReady(),true);
  await proveRunHistoryFreshnessComplete(async()=>{called++;return false;});
  assert.equal(called,1);
});
