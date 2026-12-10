// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { approvalNeedsConfirmation, approvalNotCompleted, approvalPageChanged } from "@pdpp/display";
import { buildConsentDemoModel } from "./consent-screen-demo.ts";
import {
  decisionFromFields,
  isPickProblem,
  PICK_FIELD,
  pickerSources,
  pickProblemMessage,
  selectionFromFields,
} from "./consent-form-decision.ts";

const demo = buildConsentDemoModel("picker");
const model = { ...demo, sources: pickerSources(demo.sources) };
const firstSource = model.sources[0]!;

function form(entries: ReadonlyArray<readonly [string, string]>) {
  const params = new URLSearchParams();
  for (const [name, value] of entries) params.append(name, value);
  return params;
}

const confirmed = [
  [PICK_FIELD.confirm, "1"],
  [PICK_FIELD.duration, model.grantExpiry.defaultId],
  [PICK_FIELD.reviewDigest, model.reviewDigest],
] as const;

test("a ticked source stands for its ordinary lists, as the page's own source tick does", () => {
  const selection = selectionFromFields(model.sources, form([[PICK_FIELD.source, firstSource.id]]));
  for (const stream of firstSource.streams) {
    assert.equal(selection[firstSource.id]![stream.name], !stream.inventoryOnly, `${stream.name}`);
  }
});

test("a ticked kind is chosen by its own tick, and an id naming nothing on the page is ignored", () => {
  const stream = firstSource.streams[0]!;
  const selection = selectionFromFields(model.sources, form([[PICK_FIELD.stream, stream.id], [PICK_FIELD.stream, "not-a-kind"], [PICK_FIELD.source, "not-a-source"]]));
  assert.equal(selection[firstSource.id]![stream.name], true);
  assert.equal(Object.values(selection).flatMap(kinds => Object.values(kinds)).filter(Boolean).length, 1);
});

test("a form with a source, the tick and a length is the decision the scripted page would send", () => {
  const read = decisionFromFields(model, form([[PICK_FIELD.source, firstSource.id], ...confirmed]));
  assert.equal(read.ok, true);
  if (!read.ok) return;
  const chosen = firstSource.streams.filter(stream => !stream.inventoryOnly);
  assert.deepEqual(read.decision.sources, [{ sourceId: firstSource.id, streamIds: chosen.map(stream => stream.id), streamNames: chosen.map(stream => stream.name) }]);
  assert.equal(read.decision.confirmed, true);
  assert.equal(read.decision.reviewDigest, model.reviewDigest);
  assert.equal(read.decision.grantExpiry, model.grantExpiry.defaultId);
  assert.equal(read.decision.accessMode, "continuous");
  assert.deepEqual(read.decision.streamRanges, {});
  for (const stream of chosen) {
    assert.deepEqual(read.decision.streamFields[stream.id] ?? [], stream.fields.map(field => field.name), "every field of a ticked kind");
  }
});

test("nothing ticked is refused before anything else is asked", () => {
  assert.deepEqual(decisionFromFields(model, form([...confirmed])), { ok: false, problem: "no-source" });
  assert.deepEqual(decisionFromFields(model, form([])), { ok: false, problem: "no-source" });
});

test("a form without the person's own tick is refused", () => {
  const withoutTick = confirmed.filter(([name]) => name !== PICK_FIELD.confirm);
  assert.deepEqual(decisionFromFields(model, form([[PICK_FIELD.source, firstSource.id], ...withoutTick])), { ok: false, problem: "unconfirmed" });
  assert.deepEqual(decisionFromFields(model, form([[PICK_FIELD.source, firstSource.id], [PICK_FIELD.confirm, "0"], ...withoutTick])), { ok: false, problem: "unconfirmed" });
});

test("a length the page did not offer, or a missing digest, is refused", () => {
  const without = (name: string) => confirmed.filter(([field]) => field !== name);
  assert.deepEqual(decisionFromFields(model, form([[PICK_FIELD.source, firstSource.id], ...without(PICK_FIELD.duration), [PICK_FIELD.duration, "custom"]])), { ok: false, problem: "refused" });
  assert.deepEqual(decisionFromFields(model, form([[PICK_FIELD.source, firstSource.id], ...without(PICK_FIELD.duration)])), { ok: false, problem: "refused" });
  assert.deepEqual(decisionFromFields(model, form([[PICK_FIELD.source, firstSource.id], ...without(PICK_FIELD.reviewDigest)])), { ok: false, problem: "stale" });
});

test("a page drawn from an older picture of the owner's sources is out of date", () => {
  const withOldDigest = confirmed.map(([name, value]) => (name === PICK_FIELD.reviewDigest ? [name, `${model.reviewDigest}-older`] : [name, value]) as [string, string]);
  assert.deepEqual(decisionFromFields(model, form([[PICK_FIELD.source, firstSource.id], ...withOldDigest])), { ok: false, problem: "stale" });
  assert.equal(pickProblemMessage("stale"), approvalPageChanged);
});

test("one-time access is single use with no end date, as on the scripted page", () => {
  const withoutDuration = confirmed.filter(([name]) => name !== PICK_FIELD.duration);
  const read = decisionFromFields(model, form([[PICK_FIELD.source, firstSource.id], ...withoutDuration, [PICK_FIELD.duration, "once"]]));
  assert.equal(read.ok && read.decision.accessMode, "single_use");
  assert.equal(read.ok && read.decision.grantExpiry, "never");
});

test("the reason shown for a returned form is fixed words chosen by code, never text from the request", () => {
  assert.equal(pickProblemMessage("no-source"), "Tick at least one data source.");
  assert.equal(pickProblemMessage("unconfirmed"), approvalNeedsConfirmation);
  assert.equal(pickProblemMessage("refused"), approvalNotCompleted);
  assert.equal(pickProblemMessage("<script>alert(1)</script>"), null);
  assert.equal(pickProblemMessage("toString"), null);
  assert.equal(pickProblemMessage(undefined), null);
  assert.equal(isPickProblem("refused"), true);
  assert.equal(isPickProblem("constructor"), false);
});
