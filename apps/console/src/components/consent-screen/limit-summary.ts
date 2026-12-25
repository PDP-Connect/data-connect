// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { approvalBound } from "@pdpp/display";
import { personDateWithYear, personInstant, TIME_NOT_AVAILABLE } from "@pdpp/display/date-words";
import { countWords, formatCount } from "@pdpp/display/plain-words";
import type { AppAccessKindLimit } from "pdpp-reference-implementation/app-access";

/** The limits on one kind of data, as the approval page counts them. An absent part is not limited. */
export interface KindLimits {
  selectedFields: number;
  /** 0 when the source declares no fields, or its declaration could not be read. */
  totalFields: number;
  /** The first day included. */
  since?: string;
  /** The last day included. */
  until?: string;
  /** A start or an end inside a day, which only an app's own request can state: the exact moment. */
  sinceInstant?: string;
  untilInstant?: string;
  /** How many specific records are allowed. */
  records?: number;
}

/** One human format ("Dec 1, 2026") for every day the approval page writes as text. */
export function humanDate(iso: string, language: string): string {
  return personInstant(iso) === null ? TIME_NOT_AVAILABLE : personDateWithYear(iso, language, true);
}

/** The one summary of what a person limited: the approval page shows it while they choose, the app's page afterwards. */
export function limitSummary(limits: KindLimits, language: string): string {
  const parts: string[] = [];
  if (limits.totalFields && limits.selectedFields < limits.totalFields) {
    parts.push(`${formatCount(limits.selectedFields, language)} of ${formatCount(limits.totalFields, language)} fields`);
  } else if (!limits.totalFields && limits.selectedFields) {
    parts.push(countWords(limits.selectedFields, { one: "field", other: "fields" }, language));
  }
  if (limits.records) parts.push(`only ${countWords(limits.records, { one: "specific record", other: "specific records" }, language)}`);
  if (limits.since) parts.push(`from ${humanDate(limits.since, language)}`);
  if (limits.sinceInstant) parts.push(`from ${approvalBound(limits.sinceInstant)}`);
  if (limits.until) parts.push(`through ${humanDate(limits.until, language)}`);
  if (limits.untilInstant) parts.push(`up to ${approvalBound(limits.untilInstant)}`);
  return parts.join(" \u00b7 ");
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** The UTC day a stored bound starts, or null when it is a moment inside a day. The picker stores a picked day so. */
function boundDay(bound: string): number | null {
  const at = Date.parse(bound);
  return Number.isFinite(at) && at % DAY_MS === 0 ? at : null;
}

const day = (at: number) => new Date(at).toISOString().slice(0, 10);

/**
 * What the grants behind one kind limit, for `limitSummary`. Empty when any of them allows the whole kind: a grant for
 * every field lists them all, and only the source's declaration says how many that is. A grant's end is the first
 * moment left out, so the last day included is the day before.
 */
export function grantedKindLimits(
  granted: readonly AppAccessKindLimit[] | undefined,
  declaration: { readonly name?: string; readonly schema?: unknown; readonly [part: string]: unknown } | undefined,
): KindLimits[] {
  const properties = (declaration?.schema as { properties?: Record<string, unknown> } | undefined)?.properties ?? {};
  const declared = Object.keys(properties);
  const limits = (granted ?? []).map(({ fields, records, since, until }): KindLimits => {
    const from = since ? boundDay(since) : null;
    const to = until ? boundDay(until) : null;
    return {
      selectedFields: fields ? declared.length ? declared.filter((field) => fields.includes(field)).length : fields.length : declared.length,
      totalFields: declared.length,
      ...(records ? { records } : {}),
      ...(since ? from === null ? { sinceInstant: since } : { since: day(from) } : {}),
      ...(until ? to === null ? { untilInstant: until } : { until: day(to - DAY_MS) } : {}),
    };
  });
  return limits.every((limit) => limitSummary(limit, "en-US")) ? limits : [];
}
