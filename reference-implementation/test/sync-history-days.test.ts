// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { historyDates, type HistoryInput, type HistoryQuery } from "../lib/history-query.ts";

test("sync history discovers and pages converted days, not raw timestamp text", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE TABLE invented_runs (
      started_at TEXT NOT NULL, completed_at TEXT, source TEXT NOT NULL
    );
    CREATE INDEX invented_latest ON invented_runs(source, (coalesce(completed_at, started_at)) DESC);`);
    const insert = db.prepare("INSERT INTO invented_runs VALUES (?, ?, ?)");
    // These two valid offsets reverse the ordering of raw timestamp text and UTC days.
    // Use only one invented source, and exercise both arms of the history time expression.
    insert.run("2026-11-29T00:30:00+14:00", null, "one");
    insert.run("2026-11-28T22:00:00-12:00", "2026-11-28T23:59:00-12:00", "one");
    const query: HistoryQuery = async (sql, values) => ({
      rows: db.prepare(sql).all(...(values as string[])),
    });
    const input: HistoryInput = { first: "2026-11-28", last: "2026-11-29", offset: 0, days: 1 };
    const time = "coalesce(completed_at, started_at)";
    const page = (request: HistoryInput) =>
      historyDates(request, "sqlite", query, "FROM invented_runs", time, "source = ?", ["one"]);

    // Show exactly why probing the raw-text index for the newest/oldest is not equivalent.
    assert.deepEqual(
      db.prepare(`SELECT date(${time}) AS day FROM invented_runs WHERE source = ? ORDER BY ${time} DESC`)
        .all("one").map(row => row.day),
      ["2026-11-28", "2026-11-29"],
    );
    const newest = await page(input);
    assert.deepEqual(newest, {
      empty: false, input: { ...input, first: "2026-11-29" },
      dates: { first_day: "2026-11-28", before_day: "2026-11-29" },
    });
    const olderInput = { ...input, before: "2026-11-29" };
    assert.deepEqual(await page(olderInput), {
      empty: false, input: { ...olderInput, last: "2026-11-28" },
      dates: { first_day: "2026-11-28", before_day: null },
    });
    const onlyNewest = { ...input, first: "2026-11-29" };
    assert.deepEqual(await page(onlyNewest), {
      empty: false, input: onlyNewest, dates: { first_day: "2026-11-28", before_day: null },
    });
    const beforeAll = { ...input, before: "2026-11-28" };
    assert.deepEqual(await page(beforeAll), {
      empty: true, input: { ...beforeAll, first: input.last },
      dates: { first_day: "2026-11-28", before_day: null },
    });
  } finally {
    db.close();
  }
});
