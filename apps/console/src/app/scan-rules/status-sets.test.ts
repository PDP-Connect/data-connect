// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { defineScanRule } from "../../lib/source-scan.ts";
import { rule } from "./status-sets.rule.ts";

const file = "apps/console/src/app/example.tsx";
defineScanRule(rule);

test("source: inline lists, sets, and repeated comparisons of the same run status are reported", () => {
  for (const source of [
    'const done = ["succeeded", "completed"];',
    'const done = new Set(["succeeded", "succeeded_with_gaps"]);',
    'return run?.status === "succeeded" || "completed" === run?.status;',
    'if (run.status === "pending") return 1; if (run.status === "started") return 2;',
    'const stopped = new Set(["failed", "cancelled"]);',
    'const closed = new Set(["abandoned", "failed"]);',
  ]) {
    assert.equal(rule.violations(source, file).length, 1, source);
  }
});

test("source: the shared guards, single-value checks, and commented examples are not copies", () => {
  for (const source of [
    "return isActiveRunStatus(run.status);",
    'const done = ["failed", "not_a_status"];',
    'return current.status === "failed" || previous.status === "cancelled";',
    'const instructions = "Use run.status === \\"pending\\" or run.status === \\"started\\".";',
    '// return ["pending", "started"];',
    'const counts = ["backlog_open", "dead_letter", "leased", "pending", "retrying", "stale_leases", "succeeded", "total"];',
    'const next = { acknowledged: ["in_progress", "resolved", "expired", "cancelled", "superseded"] };',
    'const lease = ["waiting_for_browser_surface", "leased", "released", "expired", "deferred", "cancelled"];',
    'return exchange.status === "running" || exchange.status === "completed";',
    'return status === "pending" || status === "error";',
    'function left(status) { return status === "pending"; } function right(status) { return status === "started"; }',
  ]) {
    assert.deepEqual(rule.violations(source, file), [], source);
  }
});
