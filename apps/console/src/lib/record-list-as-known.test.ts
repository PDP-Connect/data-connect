// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import type { ExplorerFeedEntry } from "@pdpp/operator-ui/components/views/explorer-utils";
import { dayItems } from "../app/(console)/explore/explore-feed-grouping.ts";
import { groupDateFallbackRuns } from "../app/(console)/explore/explore-presentation.ts";

const when = "2026-12-04T10:00:00Z";
const row = (recordId: string) => ({
  connectionId: "account-a",
  connectorId: "mail",
  displayAt: when,
  recordId,
  stream: "messages",
}) as ExplorerFeedEntry;

test("an explicit record kind leaves each row accessible without a grouping click", () => {
  const entries = [row("a"), row("b")];
  const units = entries.map((entry) => ({ entry, kind: "single", latestAt: when }) as const);
  assert.deepEqual(dayItems(units, false), entries.map((entry) => ({ item: { entry }, kind: "row" })));
  // The same untitled records still fold into one row when no kind is chosen.
  const grouped = dayItems(units);
  assert.equal(grouped.length, 1);
  assert.ok(grouped[0]?.kind === "row" && "run" in grouped[0].item);
});

test("mixed-kind feeds can still group repetitive date fallback rows", () => {
  const items = groupDateFallbackRuns([row("a"), row("b"), { ...row("c"), stream: "other" }]);
  assert.equal(items.length, 2);
  assert.ok("run" in (items[0] ?? {}));
});
