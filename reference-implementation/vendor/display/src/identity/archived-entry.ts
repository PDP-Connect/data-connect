// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { countWords } from "../text/plain-words.ts";
import { dayOfReadTime, personDate, personDateWithYear, type PersonZone } from "../time/date-words.ts";
import { readStoredTime } from "../time/read-stored-time.ts";
import { ARCHIVED_SOURCE_SENTENCE } from "../source/source-status.ts";

/**
 * What survives of a removed data source, as the server reads it: how many records it saved and the first and last
 * time a record was saved. `null` where the server does not know. `name_detail` is set only when another archived entry
 * of the same service would otherwise read the same where the name stands alone (see {@link archivedNameDetails}).
 */
export interface ArchivedEntryFacts {
  readonly name_detail?: string | null;
  readonly record_count: number | null;
  readonly saved_from: string | null;
  readonly saved_until: string | null;
}

/** Whose words: the reader's language and zone, and the clock that decides when a year shows. */
export interface ArchivedEntryWords {
  readonly language: string;
  readonly now: number;
  readonly zone: PersonZone;
}

const RECORDS = { one: "record", other: "records" } as const;

/**
 * An archived entry's line under its name, wherever it is listed (Data sources' Archived group, both approval
 * choosers): "Saved from a data source that was removed. 1,204 records, saved Mar 3, 2025 to Jun 9, 2025." Without a
 * known count only the sentence is said.
 */
export function archivedEntryLine(facts: ArchivedEntryFacts | null | undefined, words: ArchivedEntryWords): string {
  if (facts?.record_count === null || facts?.record_count === undefined) return ARCHIVED_SOURCE_SENTENCE;
  const span = savedSpan(facts, words);
  return `${ARCHIVED_SOURCE_SENTENCE} ${countWords(facts.record_count, RECORDS, words.language)}${span ? `, ${span}` : ""}.`;
}

/** "saved Mar 3, 2025 to Jun 9, 2025", "saved Jun 9, 2025" for one day, or "" when the days are not known. */
function savedSpan(facts: ArchivedEntryFacts, words: ArchivedEntryWords): string {
  const from = dayOfReadTime(readStoredTime(facts.saved_from), words.zone);
  const until = dayOfReadTime(readStoredTime(facts.saved_until), words.zone);
  if (!from || !until) return "";
  if (from === until) return `saved ${personDate(until, words.zone, words.language, words.now)}`;
  const thisYear = dayOfReadTime(readStoredTime(words.now), words.zone)?.slice(0, 4);
  const withYear = from.slice(0, 4) !== thisYear || until.slice(0, 4) !== thisYear;
  return `saved ${personDateWithYear(from, words.language, withYear)} to ${personDateWithYear(until, words.language, withYear)}`;
}

export interface ArchivedNameEntry {
  readonly facts: ArchivedEntryFacts | null | undefined;
  readonly id: string;
  /** The entry's name before " (removed)": its service, then the account it had. */
  readonly name: string;
}

/**
 * The words that tell an archived entry apart where its name stands alone (Explore's filter, Activity, an app's page),
 * for entries that would otherwise read the same: first its last day ("saved until Jun 9, 2025"), then, for those still
 * alike, its count ("1,204 records"). Entries told apart by name get none. Nothing is made up: entries alike in every
 * fact stay alike.
 */
export function archivedNameDetails(entries: readonly ArchivedNameEntry[], words: ArchivedEntryWords): Map<string, string> {
  const until = (entry: ArchivedNameEntry) => {
    const day = facts(entry).saved_until;
    return day ? `saved until ${personDate(day, words.zone, words.language, words.now)}` : "";
  };
  const count = (entry: ArchivedNameEntry) => {
    const value = facts(entry).record_count;
    return value === null || value === undefined ? "" : countWords(value, RECORDS, words.language);
  };
  const details = new Map(entries.map((entry) => [entry.id, [] as string[]]));
  for (const step of [until, count]) {
    for (const group of alike(entries, (entry) => [entry.name, ...(details.get(entry.id) ?? [])])) {
      for (const entry of group) {
        const part = step(entry);
        if (part) details.get(entry.id)?.push(part);
      }
    }
  }
  return new Map([...details].flatMap(([id, parts]) => (parts.length ? [[id, parts.join(" · ")] as const] : [])));
}

function facts(entry: ArchivedNameEntry): ArchivedEntryFacts {
  return entry.facts ?? { record_count: null, saved_from: null, saved_until: null };
}

/** Groups of two or more entries that read the same by `key`. */
function alike(entries: readonly ArchivedNameEntry[], key: (entry: ArchivedNameEntry) => readonly string[]): ArchivedNameEntry[][] {
  const groups = new Map<string, ArchivedNameEntry[]>();
  for (const entry of entries) {
    const id = JSON.stringify(key(entry));
    groups.set(id, [...(groups.get(id) ?? []), entry]);
  }
  return [...groups.values()].filter((group) => group.length > 1);
}
