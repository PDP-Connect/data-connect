// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { buildRecordPreview, rowPrimary } from "@pdpp/display";
import { recordCrumbLabel, recordTitlePreview } from "./record-title.ts";

// DIRECTION.md, “One data source”: the record page identifies its own content; round 4 item 2 adopts the kind-row title rule.

test("a declared title is the record title and the last breadcrumb", () => {
  const preview = recordTitlePreview({ kind: "generic", title: "Blue Monday" }, "generic", "top_tracks", undefined, { language: "en-US", now: Date.UTC(2026, 11, 7), zone: 0 });
  assert.equal(rowPrimary(preview), "Blue Monday");
  assert.equal(recordCrumbLabel(preview, "top_tracks"), "Blue Monday");
});

test("a message with a body but no title uses its first line", () => {
  const preview = recordTitlePreview({ body: "See you at six", kind: "message" }, "message", "messages", undefined, { language: "en-US", now: Date.UTC(2026, 11, 7), zone: 0 });
  assert.equal(rowPrimary(preview), "See you at six");
  assert.equal(recordCrumbLabel(preview, "messages"), "See you at six");
});

test("a record with only generic fields is named from its date, not a field line", () => {
  const preview = recordTitlePreview(
    { fields: [{ label: "Play count", name: "play_count", value: "12" }], kind: "generic" },
    "generic",
    "top_artists",
    undefined,
    { language: "en-US", now: Date.UTC(2026, 11, 7), displayAt: "2026-11-30T12:00:00Z", zone: 0 }
  );
  assert.equal(rowPrimary(preview), "Top artist from Nov 30");
});

test("a record with no preview or a blank title is named from its source", () => {
  const from = { language: "en-US", now: Date.UTC(2026, 11, 7), sourceName: "Reader", zone: 0 };
  assert.equal(rowPrimary(recordTitlePreview(null, "generic", "saved_posts", undefined, from)), "Saved post from Reader");
  assert.equal(rowPrimary(recordTitlePreview({ kind: "generic", title: "  " }, "generic", "saved_posts", undefined, from)), "Saved post from Reader");
});

test("record page uses the same human title as the kind row", () => {
  const data = {
    followers: 98_000_000,
    id: "spotify:artist:0L8ExT028jH3ddEcZwqJJ5",
    name: "Taylor Swift",
    popularity: 100,
  };
  const preview = buildRecordPreview("generic", data, {}, {});
  const title = recordTitlePreview(preview, "generic", "top_artists", undefined, { language: "en-US", now: Date.UTC(2026, 11, 7), zone: 0 });

  // DIRECTION.md, “What must stay true” #4: keep working addresses; round 4 item 2 aligns the detail title with its kind row.
  assert.equal(rowPrimary(title), "Taylor Swift");
  assert.doesNotMatch(rowPrimary(title), /•/);
});

test("round-6: a payment with no title is named from its date", () => {
  // The header shows one line, so the amount would otherwise be missing from it.
  const preview = recordTitlePreview({ amount: "$12.50", kind: "money" }, "money", "transactions", undefined, { language: "en-US", now: Date.UTC(2026, 11, 7), displayAt: "2026-11-30T12:00:00Z", zone: 0 });
  assert.equal(rowPrimary(preview), "Transaction from Nov 30");
});
