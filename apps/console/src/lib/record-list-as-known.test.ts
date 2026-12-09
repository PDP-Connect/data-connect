// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { buildRecordPreview } from "@pdpp/display";
import type { ExplorerFeedEntry } from "@pdpp/operator-ui/components/views/explorer-utils";
import { dayItems } from "../app/(console)/explore/explore-feed-grouping.ts";
import { exploreRecordTitle, groupDateFallbackRuns } from "../app/(console)/explore/explore-presentation.ts";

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

test("a declared sender names a missing declared title without exposing an address", () => {
  const preview = buildRecordPreview("message", { label: "Ada Example <ada@example.invalid>", line: "A draft note" }, undefined, { headline: "primary-title", label: "actor", line: "secondary" });
  assert.equal(exploreRecordTitle({ language: "en-US", now: Date.UTC(2026, 11, 7), ...row("sender"), preview: preview ?? undefined }), "From Ada Example");
  const addressOnly = buildRecordPreview("message", { label: "ada@example.invalid" }, undefined, { headline: "primary-title", label: "actor" });
  assert.doesNotMatch(exploreRecordTitle({ language: "en-US", now: Date.UTC(2026, 11, 7), ...row("address"), preview: addressOnly ?? undefined }), /@/u);
});

test("a role-authored body’s first line wins when there is no declared title", () => {
  const preview = buildRecordPreview("message", { label: "Ada Example", line: "Planning lunch\nThe second line" }, undefined, { label: "actor", line: "secondary" });
  assert.equal(exploreRecordTitle({ language: "en-US", now: Date.UTC(2026, 11, 7), ...row("chat"), preview: preview ?? undefined }), "Planning lunch");
});

test("an empty first line does not promote a later body line", () => {
  const preview = buildRecordPreview("message", { line: "\nLater line" }, undefined, { line: "secondary" });
  assert.equal(exploreRecordTitle({ language: "en-US", now: Date.UTC(2026, 11, 7), ...row("blank"), preview: preview ?? undefined }), "Message from Dec\u00a04");
});

test("a human subject wins over the declared actor on a generic card", () => {
  const preview = buildRecordPreview("reader", { headline: "", subject: "Quarterly report", label: "Ada Example", line: "Body" }, undefined, { headline: "primary-title", label: "actor", line: "secondary" });
  assert.equal(exploreRecordTitle({ language: "en-US", now: Date.UTC(2026, 11, 7), ...row("real-subject"), preview: preview ?? undefined }), "Quarterly report");
});

test("Explore can use a safe fallback when a declared title is a bare address", () => {
  const preview = buildRecordPreview("message", { headline: "mailbox@example.invalid", label: "Ada Example" }, undefined, { headline: "primary-title", label: "actor" });
  assert.equal(exploreRecordTitle({ language: "en-US", now: Date.UTC(2026, 11, 7), ...row("opaque-title"), preview: preview ?? undefined }), "From Ada Example");
});

test("actor names with directional controls cannot become a record title", () => {
  const preview = buildRecordPreview("message", { label: "Ada\u202eExample Smith", line: "Draft note" }, undefined, { headline: "primary-title", label: "actor", line: "secondary" });
  assert.equal(exploreRecordTitle({ language: "en-US", now: Date.UTC(2026, 11, 7), ...row("bidi-actor"), preview: preview ?? undefined }), "Draft note");
});

test("actor names with any invisible format or control mark cannot become a record title", () => {
  for (const mark of ["\u061c", "\u2060", "\ufeff", "\u200b", "\u0085"]) {
    const preview = buildRecordPreview("message", { label: `Ada${mark}Example`, line: "Draft note" }, undefined, { headline: "primary-title", label: "actor", line: "secondary" });
    assert.equal(exploreRecordTitle({ language: "en-US", now: Date.UTC(2026, 11, 7), ...row(`mark-${mark.codePointAt(0)}`), preview: preview ?? undefined }), "Draft note", `U+${mark.codePointAt(0)?.toString(16)}`);
  }
});

test("an id split by spaces cannot become a sender title", () => {
  for (const label of ["550e8400 e29b 41d4 a716", "1234 5678 90ab", "550e8400 e29b 41d4 a716 acdefabcdefa"]) {
    const preview = buildRecordPreview("message", { label, line: "Draft note" }, undefined, { headline: "primary-title", label: "actor", line: "secondary" });
    assert.equal(exploreRecordTitle({ language: "en-US", now: Date.UTC(2026, 11, 7), ...row(`spaced-id-${label.length}`), preview: preview ?? undefined }), "Draft note", label);
  }
});

test("ordinary spaced sender names still become a record title", () => {
  for (const name of ["Ada Example", "Zoë O'Brien-Smith", "李 小龙", "R2 D2 Fan Club", "Team 42", "B2B B2C", "Ed Bad"]) {
    const preview = buildRecordPreview("message", { label: name, line: "Draft note" }, undefined, { headline: "primary-title", label: "actor", line: "secondary" });
    assert.equal(exploreRecordTitle({ language: "en-US", now: Date.UTC(2026, 11, 7), ...row(`name-${name.length}`), preview: preview ?? undefined }), `From ${name}`, name);
  }
});
