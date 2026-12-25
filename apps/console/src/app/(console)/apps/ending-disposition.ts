// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { approvalEndingTerms, approvalRetention } from "@pdpp/display";
import { joinList } from "@pdpp/display/plain-words";
import type { AppAccessSource, EndingDisposition } from "../lib/ref-client.ts";

export const ENDING_CHOICE_NEEDED = "Choose what happens to the data it already has.";

/** The person's answer in a removal form, or null when they gave none. Nothing is chosen for them. */
export function endingDisposition(formData: FormData): EndingDisposition | null {
  const value = formData.get("pdpp_disposition");
  return value === "keep" || value === "delete" ? value : null;
}

type SourceApprovals = Pick<AppAccessSource, "active_approvals" | "first_issued_at">;

/** What one approval says about how long the app keeps the data of one source. Null: it states no limit. */
export interface StatedLimit {
  source: string;
  /** The approval it belongs to. One approval of several sources is written source by source, each at its own moment. */
  approvalId: string;
  issuedAt: string;
  limit: Parameters<typeof approvalRetention>[1];
}

export function statedLimits(source: string, row: SourceApprovals): StatedLimit[] {
  const approvals: NonNullable<SourceApprovals["active_approvals"]> = row.active_approvals?.length
    ? row.active_approvals : [{ id: row.first_issued_at, issued_at: row.first_issued_at }];
  return approvals.flatMap(({ id, issued_at, retention_limits }) =>
    (retention_limits ?? [null]).map((limit) => ({ source, approvalId: id, issuedAt: issued_at, limit })));
}

/** When each approval behind these limits was given: its earliest moment, by approval id. */
export function approvalMoments(limits: readonly StatedLimit[]): Map<string, string> {
  const moments = new Map<string, string>();
  for (const { approvalId, issuedAt } of limits) {
    const known = moments.get(approvalId);
    if (known === undefined || Date.parse(issuedAt) < Date.parse(known)) moments.set(approvalId, issuedAt);
  }
  return moments;
}

/** What this app said about how long it keeps data, for the access in these sources that is still active. */
export function endingRetention(app: string, sources: readonly (SourceApprovals & Pick<AppAccessSource, "in_force">)[]): string[] {
  const limits = sources.filter((source) => source.in_force).flatMap((source) => statedLimits("", source).map(({ limit }) => limit));
  return [...new Set((limits.length ? limits : [null]).map((limit) => approvalRetention(app, limit)))];
}

export type EndingTerms = Record<EndingDisposition, readonly string[]>;

/** The terms of one permission, and the names that can say whose they are, from the shortest to the most exact. */
export interface NamedTerms {
  names: readonly string[];
  terms: EndingTerms;
  /** The same terms in words that fit every app in the question, for the sentences that are the same for all. */
  shared?: EndingTerms;
}

/**
 * The terms of several permissions as one list. A sentence that is the same for all is there once. Where they differ,
 * such as in how long the app may keep the data, each sentence starts with whose it is.
 */
export function joinEndingTerms(named: readonly NamedTerms[]): EndingTerms {
  return { keep: joinSentences(named, "keep"), delete: joinSentences(named, "delete") };
}

function joinSentences(named: readonly NamedTerms[], answer: EndingDisposition): string[] {
  const count = Math.max(0, ...named.map(({ terms, shared = terms }) => shared[answer].length));
  return Array.from({ length: count }, (_, index) => {
    const rows = named.map(({ names, terms, shared = terms }) => {
      const common = shared[answer][index] ?? "";
      return { names, common, sentence: terms[answer][index] ?? common };
    });
    const [first] = rows;
    if (rows.every(({ common }) => common === first?.common)) return first ? [first.common] : [];
    return [...new Set(rows.map(({ sentence }) => sentence))].filter(Boolean).map((sentence) => {
      const taken = new Set(rows.filter((row) => row.sentence !== sentence).flatMap(({ names }) => names));
      const whose = rows.filter((row) => row.sentence === sentence)
        .map(({ names }) => names.find((name) => !taken.has(name)) ?? names.at(-1) ?? "");
      return `${joinList([...new Set(whose)], "en-US")}: ${sentence}`;
    });
  }).flat();
}

/** The terms of the access one question ends. `allowed` says when an approval was given: "allowed Nov 1". */
export function statedEndingTerms(app: string, limits: readonly StatedLimit[], allowed: (issuedAt: string) => string): EndingTerms {
  if (!limits.length) return approvalEndingTerms(app, []);
  const moments = approvalMoments(limits);
  return joinEndingTerms(limits.map(({ source, approvalId, issuedAt, limit }) => ({
    names: [source, `${source} · ${allowed(moments.get(approvalId) ?? issuedAt)}`],
    terms: approvalEndingTerms(app, [approvalRetention(app, limit)], limit ?? null),
  })));
}
