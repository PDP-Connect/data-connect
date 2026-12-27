// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The scheduler's durable recovery probes must not count or project permanent
 * source loss (`retryable: false`). Two copies of the probes exist
 * (`server/scheduler-manager-factory.ts` and an inline pair in
 * `server/index.ts`); the fix extracts/exports the factory functions and has
 * index.ts reuse them, so one test pins both. Rows are read back from a REAL
 * SQLite store, not hand-built.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { closeDb, initDb } from "../server/db.ts";
import { mapPressureGaps, probeNextDetailTurnAt } from "../server/scheduler-manager-factory.ts";
import { createSqliteConnectorDetailGapStore } from "../server/stores/connector-detail-gap-store.ts";

const CONNECTOR = "probe_conn";
const INSTANCE = "cin_probe";

async function seededRows() {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-permanent-gap-probes-"));
  initDb(join(dir, "pdpp.sqlite"));
  const store = createSqliteConnectorDetailGapStore();
  const seed = (recordKey: string, reason: string, retryable?: boolean) =>
    store.upsertPendingGap({
      connectorId: CONNECTOR,
      connectorInstanceId: INSTANCE,
      detailLocator: { item: recordKey, kind: "test.item" },
      reason,
      recordKey,
      ...(retryable === undefined ? {} : { retryable }),
      stream: "messages",
    });
  await seed("p1", "source_unrepresentable", false);
  await seed("p2", "rate_limited", false); // pressure-looking reason, explicit false
  await seed("t1", "temporary_unavailable", true);
  await seed("t2", "rate_limited", true);
  await seed("l1", "retry_exhausted"); // legacy NULL
  const rows = await store.listPendingGapsForConnector(CONNECTOR);
  return {
    cleanup: () => {
      closeDb();
      rmSync(dir, { force: true, recursive: true });
    },
    rows,
  };
}

test("permanent loss alone never makes a run for left-over details due; retryable and legacy rows do", async () => {
  const { cleanup, rows } = await seededRows();
  const turnFor = (keep: (row: (typeof rows)[number]) => boolean) => {
    const kept = rows.filter(keep);
    const read = () => Promise.resolve(kept);
    return probeNextDetailTurnAt(
      { listPendingGapsForConnector: read, listPendingGapsForConnectorInstance: read } as unknown as Parameters<
        typeof probeNextDetailTurnAt
      >[0],
      CONNECTOR,
      INSTANCE,
      null,
      Date.now()
    );
  };
  try {
    assert.equal(rows.length, 5, "all five losses are inspectable");
    assert.equal(await turnFor((row) => row.retryable === false), null, "p1 and p2 would start a doomed run");
    for (const key of ["t1", "l1"]) {
      const at = await turnFor((row) => row.record_key === key);
      assert.ok(at !== null && at <= Date.now(), `${key} is due now`);
    }
  } finally {
    cleanup();
  }
});

test("pressure probe never projects a permanent gap into the cooldown, even with a pressure-looking reason", async () => {
  const { cleanup, rows } = await seededRows();
  try {
    const pressure = mapPressureGaps(rows as Parameters<typeof mapPressureGaps>[0], INSTANCE, CONNECTOR);
    assert.deepEqual(
      pressure.map((gap) => gap.reason),
      ["rate_limited"],
      "only the retryable rate_limited row (t2) arms the cooldown; p2 (false) does not"
    );
  } finally {
    cleanup();
  }
});
