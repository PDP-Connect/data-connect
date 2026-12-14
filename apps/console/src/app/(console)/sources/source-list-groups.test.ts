// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { groupSourcesForList, type SourceInstanceView } from "./sources-view-model.ts";

const row = (displayName: string, opts: { at?: string; scheduled?: boolean; overdue?: boolean; running?: boolean; needsYou?: boolean }) => ({
  displayName,
  isRunning: opts.running ?? false,
  isLocalDevicePush: false,
  statusWords: { needsYou: opts.needsYou ?? false },
  listSync: { at: opts.at ?? null, scheduled: opts.scheduled ?? false, overdue: opts.overdue ?? false, olderNeed: false },
}) as SourceInstanceView;

test("sources keep action priority and a late scheduled row keeps the chosen order", () => {
  const rows = [
    row("A on time", { scheduled: true, at: "2026-11-29" }),
    row("Z overdue", { scheduled: true, overdue: true, at: "2026-12-10" }),
    row("Waiting for me", { running: true, needsYou: true }),
    row("Running", { running: true }),
    row("Recently manual", { at: "2026-12-10" }),
    row("Never synced", {}),
  ];
  for (const sort of ["name", "last-synced"] as const) {
    const groups = groupSourcesForList(rows, sort);
    assert.deepEqual(groups.needs.map((source) => source.displayName), ["Waiting for me"]);
    assert.deepEqual(groups.running.map((source) => source.displayName), ["Running"]);
    assert.deepEqual(groups.manual.map((source) => source.displayName), ["Never synced", "Recently manual"]);
    assert.deepEqual(groups.scheduled.map((source) => source.displayName), sort === "name" ? ["A on time", "Z overdue"] : ["Z overdue", "A on time"], sort);
  }
});
