// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { LocalDeviceOutbox } from "./local-device-outbox.ts";
import { gateScan, recordScanOutcome, type ScanRun } from "./scan-progress.ts";

const SOURCE = "src-1";
const OWN = { scope: "scope-own", sourceInstanceId: SOURCE };
const OTHER = { scope: "scope-other", sourceInstanceId: SOURCE };
const STORED_LIMIT = 4;
const OTHER_ROW = { basis: "basis-other", batchLimit: 9, cursors: { stream: "other" } };

type Outcome = "budget with STATE" | "budget without STATE" | "success";

interface Case {
  basis: "same" | "different";
  cursors: "empty" | "saved";
  limit: "equal" | "raised";
  outcome: Outcome;
  resumable: boolean;
  scope: "same" | "different";
}

function cases(): Case[] {
  const out: Case[] = [];
  for (const scope of ["same", "different"] as const) {
    for (const basis of ["same", "different"] as const) {
      for (const cursors of ["empty", "saved"] as const) {
        for (const resumable of [true, false]) {
          for (const limit of ["equal", "raised"] as const) {
            for (const outcome of ["budget with STATE", "budget without STATE", "success"] as const) {
              out.push({ basis, cursors, limit, outcome, resumable, scope });
            }
          }
        }
      }
    }
  }
  return out;
}

// What the gate must decide, written out from the rules, not from the implementation.
function expectedGate(c: Case): "fresh" | "restart" | "resume" | "blocked" {
  if (c.scope === "different") {
    return "fresh";
  }
  if (c.basis === "different") {
    return "restart";
  }
  if (c.resumable && c.cursors === "saved") {
    return "resume";
  }
  return c.limit === "raised" ? "fresh" : "blocked";
}

test("the scan gate and the progress row, for every scope, basis, cursor, release, limit and stop", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scan-progress-"));
  try {
    const outbox = new LocalDeviceOutbox({ path: join(dir, "q.sqlite") });
    for (const c of cases()) {
      outbox.clearScanProgress(OWN);
      outbox.clearScanProgress(OTHER);
      const label = JSON.stringify(c);
      // The row the earlier stop of the run's own scope left, and one another scope left.
      const savedKey = c.scope === "same" ? OWN : OTHER;
      const savedRow = {
        basis: "basis-1",
        batchLimit: STORED_LIMIT,
        cursors: c.cursors === "saved" ? { stream: "saved" } : {},
      };
      outbox.saveScanProgress(savedKey, savedRow);
      if (c.scope === "same") {
        outbox.saveScanProgress(OTHER, OTHER_ROW);
      }
      const run: ScanRun = {
        basis: c.basis === "same" ? "basis-1" : "basis-2",
        batchLimit: c.limit === "raised" ? STORED_LIMIT + 1 : STORED_LIMIT,
        resumable: c.resumable,
      };
      const before = outbox.readScanProgress(OWN);

      const gate = gateScan(outbox, OWN, run);
      assert.equal(gate.action, expectedGate(c), `gate: ${label}`);
      if (gate.action === "resume") {
        assert.deepEqual(gate.cursors, { stream: "saved" }, `resume position: ${label}`);
      }
      assert.deepEqual(
        outbox.readScanProgress(OTHER),
        c.scope === "same" ? OTHER_ROW : savedRow,
        `another scope's row is never touched by the gate: ${label}`
      );
      if (gate.action === "restart") {
        assert.equal(outbox.readScanProgress(OWN), null, `a changed basis deletes the row: ${label}`);
      }
      if (gate.action === "blocked") {
        assert.deepEqual(outbox.readScanProgress(OWN), before, `a blocked scan leaves the row alone: ${label}`);
        continue;
      }

      // The scan ran. Record how it ended.
      if (c.outcome === "success") {
        recordScanOutcome(outbox, OWN, run, { kind: "success" });
        assert.equal(outbox.readScanProgress(OWN), null, `a finished scan clears its own row: ${label}`);
      } else {
        const partial = c.outcome === "budget with STATE" ? { stream: "new" } : {};
        recordScanOutcome(outbox, OWN, run, { kind: "budget", partialCursors: partial });
        assert.deepEqual(
          outbox.readScanProgress(OWN),
          { basis: run.basis, batchLimit: run.batchLimit, cursors: run.resumable ? partial : {} },
          `a budget stop writes its row, never carrying an old position: ${label}`
        );
      }
      if (c.scope === "same") {
        assert.deepEqual(
          outbox.readScanProgress(OTHER),
          OTHER_ROW,
          `another scope's row survives the outcome: ${label}`
        );
      }
    }
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

test("a row is per source: another source's row for the same scope is not read", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scan-progress-"));
  try {
    const outbox = new LocalDeviceOutbox({ path: join(dir, "q.sqlite") });
    outbox.saveScanProgress({ scope: "s", sourceInstanceId: "a" }, { basis: "b", batchLimit: 1, cursors: {} });
    const gate = gateScan(
      outbox,
      { scope: "s", sourceInstanceId: "b" },
      { basis: "b", batchLimit: 1, resumable: true }
    );
    assert.equal(gate.action, "fresh");
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});
