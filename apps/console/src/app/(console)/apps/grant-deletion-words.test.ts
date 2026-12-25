// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import { approvalEndingTerms, approvalEndingWords, approvalSentenceName } from "@pdpp/display";
import { personDateTime } from "../history/day-cut.ts";
import { grantAppEnding, grantDeletionLine, grantDeletionReceiptLines, unknownAppEndingLines } from "./app-presentation.ts";

const requested = { instruction_id: "i", requested_at: "2026-01-01T00:00:00Z" };
const date = (iso: string) => iso.slice(0, 10);
test("deletion wording follows the observed progress and old rows are quiet", () => {
  assert.equal(grantDeletionLine({}, date), null);
  assert.equal(grantDeletionLine({ lifecycle: {} }, date), null);
  assert.equal(grantDeletionLine({ lifecycle: { erasure: requested } }, date), "Deletion requested. The app has not asked for it yet.");
  assert.equal(grantDeletionLine({ lifecycle: { erasure: { ...requested, sent_at: requested.requested_at } } }, date), "Your delete request was sent. The app has not confirmed that it got it.");
  assert.equal(grantDeletionLine({ lifecycle: { erasure: { ...requested, receipt_reported_at: requested.requested_at, deletion_due_by: "2026-02-01T00:00:00Z" } } }, date), "The app confirmed the request. It must delete by 2026-02-01.");
  assert.equal(grantDeletionLine({ lifecycle: { erasure: { ...requested, completion_reported_at: "2026-01-02T00:00:00Z" } } }, date), "The app says it deleted the data on 2026-01-02.");
});

test("the grant receipt uses local times and the same terms as the delete choice", () => {
  const format = (iso: string) => personDateTime(iso, "America/Chicago", "en-US", Date.parse("2026-01-01T12:00:00Z"));
  const erasure = { ...requested, effective_at: "2026-01-01T01:30:00Z" };
  const row = { lifecycle: { erasure } };
  const lines = grantDeletionReceiptLines(row, format);
  assert.match(lines[0] ?? "", /Dec\s+31,\s+2025.*6:00/);
  assert.match(lines[1] ?? "", /Dec\s+31,\s+2025.*7:30/);
  const terms = approvalEndingTerms(approvalSentenceName(null), []).delete;
  assert.deepEqual(lines.slice(2), [...terms.slice(0, 4), terms.at(-1)]);
  assert.deepEqual(grantDeletionReceiptLines({ lifecycle: {} }, format), []);
  assert.equal(grantDeletionLine(row, date), "Deletion requested. The app has not asked for it yet.");
});

test("reported retention says what the app said and does not claim full deletion", () => {
  assert.equal(grantDeletionLine({ lifecycle: { erasure: { ...requested, completion_reported_at: requested.requested_at, exceptions: [{ retained_until: { kind: "event", value: "the audit closes" }, retention_basis: "Audit" }] } } }, date), "The app says it deleted the data on 2026-01-01, except some data it keeps until the audit closes. Reason: Audit.");
  assert.equal(grantDeletionLine({ lifecycle: { erasure: { ...requested, exceptions: [{ retained_until: { kind: "date", value: "2026-09-01" } }] } } }, date), "The app says it keeps some data until 2026-09-01.");
});

test("an exception stays beside a completed deletion, and an unknown end is said, not left out", () => {
  const line = (evidence: object) => grantDeletionLine({ lifecycle: { erasure: { ...requested, ...evidence } } }, date);
  const done = { completion_reported_at: "2026-01-09T00:00:00Z" };
  const until = { exceptions: [{ retained_until: { kind: "date" as const, value: "2026-09-01" }, retention_basis: "Tax law" }] };
  const unknown = { exceptions: [{ retained_until: { kind: "unknown" as const } }] };
  assert.equal(line(until), "The app says it keeps some data until 2026-09-01. Reason: Tax law.");
  assert.equal(line({ ...until, ...done }), "The app says it deleted the data on 2026-01-09, except some data it keeps until 2026-09-01. Reason: Tax law.");
  assert.equal(line(unknown), "The app says it keeps some data. It does not know until when.");
  assert.equal(line({ ...unknown, ...done }), "The app says it deleted the data on 2026-01-09, except some data it keeps. It does not know until when.");
});

test("old kept and delete answers remain visible without fabricating when access ended", () => {
  const kept = grantAppEnding({ disposition: "keep" });
  const deleted = grantAppEnding({ disposition: "delete" });
  assert.ok(kept);
  assert.ok(deleted);
  assert.equal(kept.at, null);
  assert.equal(deleted.at, null);
  assert.deepEqual(unknownAppEndingLines("Example app", [kept]), [
    "The time this access ended is not known.",
    approvalEndingWords.kept("Example app"),
  ]);
  assert.deepEqual(unknownAppEndingLines("Example app", [deleted]), [
    "The time this access ended is not known.",
    "You asked Example app to delete the data it already has.",
  ]);
  assert.equal(grantAppEnding({}), null);
});
