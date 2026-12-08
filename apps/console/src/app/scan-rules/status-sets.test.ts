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
    'if (["failed", "error"].includes(sync.status)) return 1;',
    'if ((["failed", "error"] as string[]).includes((sync.status))) return 1;',
    'return ["cancelled", "canceled", "rejected"].includes(sync["status"]);',
    'return ["pending", "started"].indexOf(run.status) >= 0;',
    'return run.status !== "succeeded" && run.status !== "succeeded_with_gaps";',
    'return run.status != "started" && run.status != "waiting_for_owner";',
    'return (run.status) === "succeeded" || ("started") === run?.status;',
    'switch (run.status) { case "succeeded": case "succeeded_with_gaps": return 1; default: return 0; }',
    'switch (sync.status) { case "failed": case "error": return 1; }',
    'if (sync.status === "failed" || sync.status === "error") return 1;',
    'const CONTROLLER_RUN_STATUSES = new Set(["abandoned", "active", "cancelled", "completed", "deferred", "expired", "failed", "leased", "released", "starting_surface", "surface_failed", "unknown", "waiting_for_browser_surface"]);',
    'const BROWSER_SURFACE_TERMINAL_STATUSES = new Set(["cancelled", "deferred", "expired", "released", "surface_failed"]);',
    'const LABELS: Readonly<Record<string, string>> = { cancelled: "cancelled", completed: "succeeded", failed: "failed", success: "succeeded" };',
    'return new Set(["failed", "error"]).has(run.status);',
    'return new Set(["failed", "error"] as string[]).has(run["status"]);',
    'return ["failed", "error"]["includes"](run.status);',
    'return run.status === "succeeded" || run["status"] === "started";',
    'function f(status) { return status === "started"; } const g = (status) => status === "succeeded"; function h(status) { if (status === "started") return 1; return status === "succeeded"; }',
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
    'function outer(item) { const status = item.status; if (status === "succeeded") return 1; return (() => { const status = other(); return status === "started"; })(); }',
    'function outer(status) { if (status === "succeeded") return 1; return ((status) => status === "started")(1); }',
    'const LEASE_STATES = new Set(["active", "cancelled", "expired", "leased", "released", "unknown", "waiting"]);',
    'if (body.status !== "success" && body.status !== "cancelled") return 1;',
    'return { deferred: true, failed: false, persisted: true, row: {} };',
    'return { abandoned: true, cancelled: false };',
    'const reply = { color: "red", success: 1, cancelled: 2, size: 3 };',
    'return new Set(["failed", "error"]).has(value);',
    'return ["failed", "error"]["includes"](item.kind);',
    'return run.status === "succeeded" || other["status"] === "started";',
    'return ["failed", "error"].includes(value);',
    'return ["failed", "error"].includes(item.kind);',
    'const errors = ["failed", "error"];',
    'switch (item.status) { case "pending": return 1; case "error": return 2; }',
    'switch (a.status) { case "failed": return 1; } switch (b.status) { case "cancelled": return 2; }',
  ]) {
    assert.deepEqual(rule.violations(source, file), [], source);
  }
});
