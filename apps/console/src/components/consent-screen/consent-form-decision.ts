// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The permission page as a plain HTML form.
 *
 * The page's scripts add the live count, "Select all" and the per-kind limits. They are not what makes the
 * page work: the kind ticks, the length and Allow are ordinary form fields (Allow posts the confirmation with its own
 * press), so a browser whose scripts never load (a slow link, a blocked chunk) can still tick a source and press Allow. This
 * module is the one place that reads those fields back into a decision. The server action that receives the form
 * and the page's own mount step both use it, so the two never read the same ticks differently.
 *
 * What a form without scripts can say is smaller than what the scripted page can: the kinds ticked one by one,
 * every field of a ticked kind, no date limits, and the length the page opened on (or one-time access). Nothing here widens what an owner can
 * grant; the AS still validates every field.
 */

import { approvalNeedsConfirmation, approvalNotCompleted, approvalPageChanged, approvalSubmissionRetry } from "@pdpp/display";
import { approvalChooseSource } from "../../../../../reference-implementation/vendor/display/src/identity/approval-words.ts";
import { isPickerOfferedKind } from "@/app/(console)/lib/source-record-label.ts";
import type { ConsentDecision, ConsentScreenModel, ConsentSourceModel } from "./consent-screen-model.ts";

/** The form the Allow button belongs to. Fields elsewhere on the page join it with the `form` attribute. */
export const PICK_FORM_ID = "console-consent-pick";

/** Field names, shared by the page that renders them and the code that reads them. */
export const PICK_FIELD = {
  confirm: "confirm_reviewed_decision",
  duration: "duration",
  reviewDigest: "review_digest",
  stream: "stream",
} as const;

/** Why a form could not be turned into a decision. The page shows fixed words for each code, never text from the request. */
export type PickProblem = "no-source" | "unconfirmed" | "stale" | "refused" | "retry";

const PROBLEM_MESSAGES: Readonly<Record<PickProblem, string>> = {
  "no-source": approvalChooseSource,
  unconfirmed: approvalNeedsConfirmation,
  stale: approvalPageChanged,
  refused: approvalNotCompleted,
  retry: approvalSubmissionRetry,
};

export function pickProblemMessage(code: string | undefined): string | null {
  return code !== undefined && Object.hasOwn(PROBLEM_MESSAGES, code) ? PROBLEM_MESSAGES[code as PickProblem] : null;
}

export function isPickProblem(code: string): code is PickProblem {
  return Object.hasOwn(PROBLEM_MESSAGES, code);
}

/** The kinds a picker offers: a review shows every kind a request names, a picker leaves out kinds an owner cannot choose. */
export function pickerSources(sources: readonly ConsentSourceModel[]): ConsentSourceModel[] {
  return sources
    .map(source => ({ ...source, streams: source.streams.filter(stream => isPickerOfferedKind(stream.name, source.connectorId ?? "")) }))
    .filter(source => source.streams.length > 0);
}

/** The model as the picker offers it: the page, its form post and its technical details all read this one. */
export function offeredModel(model: ConsentScreenModel): ConsentScreenModel {
  return { ...model, sources: pickerSources(model.sources) };
}

/** Only what the ticks name matters; form data, a URLSearchParams and a test double all fit. */
export interface PickFields {
  getAll(name: string): unknown[];
  get(name: string): unknown;
}

function strings(fields: PickFields, name: string): string[] {
  return fields.getAll(name).filter((value): value is string => typeof value === "string");
}

/**
 * Which kinds are chosen, in the page's own shape (source id, then kind name): exactly the kinds whose own box is
 * ticked, and no others. A source's box is not a form field. On the scripted page it ticks every ordinary kind of
 * its source, but a page without scripts cannot do that, and a box that stands for kinds whose own boxes read
 * "unticked" would send what the person can see they did not choose. Ids that name nothing on this page are ignored.
 */
export function selectionFromFields(sources: readonly ConsentSourceModel[], fields: PickFields): Record<string, Record<string, boolean>> {
  const kinds = new Set(strings(fields, PICK_FIELD.stream));
  return Object.fromEntries(sources.map(source => [source.id, Object.fromEntries(source.streams.map(stream => [stream.name, kinds.has(stream.id)]))]));
}

/**
 * The decision a submitted form stands for, or why it stands for none. `model` is the picker's own model
 * (`pickerSources` applied), so the kinds a form can name are the kinds the page showed.
 */
export function decisionFromFields(model: ConsentScreenModel, fields: PickFields): { ok: true; decision: ConsentDecision } | { ok: false; problem: PickProblem } {
  const selection = selectionFromFields(model.sources, fields);
  const sources = model.sources.flatMap(source => {
    const streams = source.streams.filter(stream => selection[source.id]?.[stream.name]);
    return streams.length ? [{ sourceId: source.id, streamIds: streams.map(stream => stream.id), streamNames: streams.map(stream => stream.name) }] : [];
  });
  if (sources.length === 0) return { ok: false, problem: "no-source" };
  if (fields.get(PICK_FIELD.confirm) !== "1") return { ok: false, problem: "unconfirmed" };

  // The length is one the page offered (or one-time access); a day picked by hand needs the page's scripts. The page
  // always posts one of these, so any other value is a form the page did not draw.
  const duration = fields.get(PICK_FIELD.duration);
  const offered = new Set(["once", ...model.grantExpiry.options.map(option => option.id)]);
  if (typeof duration !== "string" || !offered.has(duration)) return { ok: false, problem: "refused" };

  // The digest the page was drawn from. If the owner's connections changed since, it is not the model's digest now:
  // say so in the page's own words (the AS refuses such an approval in any case).
  const reviewDigest = fields.get(PICK_FIELD.reviewDigest);
  if (typeof reviewDigest !== "string" || reviewDigest === "" || reviewDigest !== model.reviewDigest) return { ok: false, problem: "stale" };

  const chosen = new Set(sources.flatMap(source => source.streamIds));
  const streamFields: Record<string, string[]> = {};
  for (const source of model.sources) {
    for (const stream of source.streams) {
      if (chosen.has(stream.id) && stream.fields.length > 0) streamFields[stream.id] = stream.fields.map(field => field.name);
    }
  }
  return {
    ok: true,
    decision: {
      accessMode: duration === "once" ? "single_use" : "continuous",
      confirmed: true,
      grantExpiry: duration === "once" ? "never" : duration,
      reviewDigest,
      sources,
      streamFields,
      streamRanges: {},
    },
  };
}
