// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { approvalHeadlineName, approvalIdentity, connectedAppIdentity } from "@pdpp/display";
import { countWords, formatCount, joinList, joinListWithoutSerialComma } from "@pdpp/display/plain-words";
import { dayAtTime, personDate, personDay, personOffsetAt, personTime, type PersonClock } from "../history/day-cut.ts";
import type { PendingApprovalClient } from "../lib/ref-client.ts";
import { sourceRecordLabel } from "../lib/source-record-label.ts";
import { limitSummary } from "../../../components/consent-screen/limit-summary.ts";
import type { AppAccess } from "./app-access.ts";
import { appActiveConnections, appSourceName } from "./app-access.ts";

export const FULL_ACCESS = "Full access";
export const FULL_ACCESS_UNKNOWN = "Couldn’t check all full-access apps.";
export const CAN_READ_EVERYTHING = "Can read everything";
export const SCRIPT_OR_TOOL = "Script or tool";
export const OWN_PAGES = "DataConnect’s own pages";
export const OWN_PAGES_EXPLAINED = "Part of DataConnect, so they can’t be removed here";
/** What a request to sign in a script or tool as the owner asks for. It names no data source, because it covers them all. */
export const OWNER_DEVICE_READS = "read and manage all your data";
/** Requests that wait behind the one a page shows. */
export const MORE_REQUESTS = { one: "more request", other: "more requests" };
export const RETURNS_TO_THIS_COMPUTER = "Returns to this computer";

export const NO_APP_CAN_READ_YET = "No app can read your data yet.";
/** The same empty state for an archived entry, with no "yet" (the design lead's ruling on the archived page). */
export const NO_APP_CAN_READ = "No app can read this.";

export const APPROVALS = { one: "approval", other: "approvals" };

/** When an approval was given: the day, with the time when another one beside it was given that day, numbered when both say the same time. */
export function approvedOn(at: string, beside: readonly string[], write: { date: (at: string) => string; time: (at: string) => string }): string {
  const known = (moment: string) => Number.isFinite(Date.parse(moment));
  if (!known(at)) return "on an unknown date";
  const day = write.date(at);
  const time = write.time(at);
  const sameDay = [...new Set([at, ...beside])].filter(known).filter((other) => write.date(other) === day);
  if (sameDay.length === 1) return day;
  const sameTime = sameDay.filter((other) => write.time(other) === time).sort((a, b) => Date.parse(a) - Date.parse(b));
  const when = dayAtTime(day, time);
  if (sameTime.length === 1) return when;
  return `${when} (${sameTime.indexOf(at) + 1} of ${sameTime.length})`;
}

/**
 * Every day approvals were given, oldest first: "Nov 1, Nov 12 and Dec 9". Several of one day are counted: "2 on Nov 12".
 * A question names them all, because it ends them all. `beside` are the moments `write` must tell a single one apart from.
 */
export function approvedDays(moments: readonly string[], write: (at: string, beside: readonly string[]) => string, beside = moments, language = "en-US"): string {
  const time = (at: string) => Date.parse(at) || 0;
  const days = new Map<string, string[]>();
  for (const at of [...moments].sort((a, b) => time(a) - time(b))) {
    const day = write(at, []);
    days.set(day, [...(days.get(day) ?? []), at]);
  }
  return joinListWithoutSerialComma([...days].map(([day, [first = "", ...more]]) => more.length
    // An unknown day is already "on an unknown date".
    ? `${formatCount(more.length + 1, language)} ${day.startsWith("on ") ? day : `on ${day}`}`
    : write(first, beside)), language);
}

/** The line that names every approval a question ends: "Allowed Nov 1, Nov 12 and Dec 9." A single approval is named by the question itself. */
export function allowedDaysLine(moments: readonly string[], write: (at: string, beside: readonly string[]) => string, language = "en-US"): string {
  if (moments.length < 2) return "";
  return `Allowed ${approvedDays(moments, write, moments, language)}.`;
}

/** One removable row: a single approval, or several that only end together. `days` are theirs, oldest first. */
export function connectionName(days: readonly string[], language = "en-US"): string {
  if (!days.length) return "Approval";
  if (days.length === 1) return `Allowed ${days[0]}`;
  return `${countWords(days.length, APPROVALS, language)}, the latest on ${days.at(-1)}`;
}

/** The line of an app's only approval row. `days` are its approvals, oldest first. */
export function approvedThisApp(days: readonly string[], language = "en-US"): string {
  const last = days.at(-1);
  if (!last) return "Approval";
  const on = last.startsWith("on ") ? last : `on ${last}`;
  if (days.length === 1) return `You approved this app ${on}`;
  return `You approved this app ${countWords(days.length, { one: "time", other: "times" }, language)}, last ${on}`;
}

/** The question that asks before ending what one row holds, with the day it was given when that is known. */
export function removeConnectionQuestion(appName: string, days: readonly string[], language = "en-US"): string {
  if (!days.length) return "Remove this access?";
  if (days.length === 1) return `Remove the access you gave ${appName} on ${days[0]}?`;
  return `Remove the access you gave ${appName} in ${countWords(days.length, APPROVALS, language)}?`;
}

/** What that removal ends, source by source, and what the app keeps. Other access may cover the same sources, so it speaks of this one only. */
export function removeConnectionEffect(sources: readonly string[], keeps: string | null, language = "en-US"): string {
  return [sources.length ? `It can no longer read ${joinList(sources, language)} through this access.` : "", keeps ?? ""].filter(Boolean).join(" ");
}

/** The kinds of record one source row lets the app read, as the app's own page lists them. */
export function appAccessKinds(row: AppAccess["sourceAccess"][number]): string[] {
  return row.kindNames ?? row.kinds.map((kind) => sourceRecordLabel(kind));
}

/** The kinds a source allows, as a list of labels separated by " · " (not a sentence), shared by Home and Apps. */
export function appAccessKindLine(row: AppAccess["sourceAccess"][number], language = "en-US"): string {
  const kinds = appAccessKinds(row);
  return (kinds.length > 5 ? [...kinds.slice(0, 3), `${formatCount(kinds.length - 3, language)} more`] : kinds).join(" · ");
}

/**
 * The limits the person chose, one line for each limited kind, in the words of the approval page. Limits from several
 * approvals each let the app read their own part, so they are joined as "and also", never as one narrower limit.
 */
export function appAccessLimitLines(row: AppAccess["sourceAccess"][number], language = "en-US"): string[] {
  return [...new Set((row.limitedKinds ?? []).filter(({ limits }) => limits.length).map(({ name, limits }) =>
    `${name}: ${[...new Set(limits.map((limit) => limitSummary(limit, language)))].join(", and also ")}`))];
}

/** What a reading app can read, in the same words on the list and on its page: "Steam: Your owned games". */
export function appAccessLines(app: Pick<AppAccess, "sourceAccess">): string[] {
  return app.sourceAccess
    .filter((row) => row.in_force)
    .map((row) => {
      const name = row.name || appSourceName(row.source) || "Data source";
      const shown = appAccessKindLine(row);
      return shown ? `${name}: ${shown}` : name;
    });
}

export function knownAppPlace(place: string | null | undefined): string | null {
  return place && place !== "no address given" ? place : null;
}

export function appIdentityLine(app: Pick<AppAccess, "connections" | "place" | "verifiedHost">): string {
  return connectedAppIdentity(app.verifiedHost, knownAppPlace(app.place), appActiveConnections(app).length);
}

/** What this server vouches for about a pending request's app. The headline and the identity both read this. */
function pendingClientTrust(name: string | null, client: PendingApprovalClient | null | undefined, unreadable: boolean) {
  return {
    name,
    checked: !unreadable,
    verifiedHost: client?.verified_domain ?? null,
    setUpOnServer: client?.set_up_on_server === true,
  };
}

export function pendingClientIdentity(name: string | null, client: PendingApprovalClient | null | undefined, unreadable = false) {
  return approvalIdentity({ ...pendingClientTrust(name, client, unreadable), returnHost: client?.return_host ?? null });
}

/** The name a headline may use for a pending request: none unless DataConnect vouches for the app. */
export function pendingClientHeadlineName(name: string | null, client: PendingApprovalClient | null | undefined, unreadable = false): string | null {
  return approvalHeadlineName(pendingClientTrust(name, client, unreadable));
}

export function appReadableSourceCount(count: number): string {
  if (!count) {
    return "Data source count unavailable";
  }
  return countWords(count, { one: "data source", other: "data sources" }, "en-US");
}

/**
 * What an app row and the Home line say about an app that asked what it can read and has read no records. "Read" keeps
 * meaning records, so this is its own sentence, and the app is not called one that never read.
 */
export function appLookedPhrase(when: string, startsLine = true): string {
  return afterDot(`Looked at what it can read ${when} · no records read yet`, startsLine);
}

/** A phrase that starts a row starts with a capital; one that follows a middle dot continues the line, so it does not. */
export function afterDot(phrase: string, startsLine: boolean): string {
  return startsLine ? phrase : `${phrase.charAt(0).toLowerCase()}${phrase.slice(1)}`;
}

export function appHomeReadingLine(scope: string, lastRead: string | null, lastLooked: string | null = null): string {
  return `${scope} · ${lastRead ? `read ${lastRead}` : lastLooked ? appLookedPhrase(lastLooked, false) : afterDot("Has not read anything yet", false)}`;
}

/**
 * When a stored end falls, in the person's own day and clock: "Ends Dec 10 at 8:59 AM" for an end saved as
 * 2026-12-09T23:59:59.999Z, read in Tokyo in English (US). The day and the time are both the person's.
 */
export function appAccessEndLine(expiresAt: string | null, clock: PersonClock, language: string, now = Date.now()): string {
  if (expiresAt === null) return "No scheduled end date";
  if (!Number.isFinite(Date.parse(expiresAt))) return "";
  const endOffset = personOffsetAt(expiresAt, clock);
  const nowOffset = personOffsetAt(now, clock);
  const date = personDay(expiresAt, endOffset) === personDay(now, nowOffset) ? "today" : personDate(expiresAt, endOffset, language, now);
  return `Ends ${dayAtTime(date, personTime(expiresAt, clock.timeZone ?? endOffset, language))}`;
}

/** First live data-source permission that will stop, however far away: the Apps list says it on every reading app. */
export function appAccessNextEnd(app: Pick<AppAccess, "state" | "sourceAccess">, clock: PersonClock | null | undefined, now: number, language: string): string {
  return appAccessEndWithin(app, clock, now, language, Number.POSITIVE_INFINITY);
}

/** First live data-source permission that will stop within the coming week (Home calls it out). */
export function appAccessEndingSoon(app: Pick<AppAccess, "state" | "sourceAccess">, clock: PersonClock | null | undefined, now: number, language: string): string {
  return appAccessEndWithin(app, clock, now, language, 7 * 86_400_000);
}

function appAccessEndWithin(app: Pick<AppAccess, "state" | "sourceAccess">, clock: PersonClock | null | undefined, now: number, language: string, withinMs: number): string {
  if (!clock || app.state !== "reading") return "";
  const cutoff = now + withinMs;
  let nearest: string | null = null;
  let nearestTime = Infinity;
  for (const source of app.sourceAccess) {
    if (!source.in_force || !source.expires_at) continue;
    const end = Date.parse(source.expires_at);
    if (end > now && end <= cutoff && end < nearestTime) {
      nearest = source.expires_at;
      nearestTime = end;
    }
  }
  return nearest ? appAccessEndLine(nearest, clock, language, now) : "";
}
