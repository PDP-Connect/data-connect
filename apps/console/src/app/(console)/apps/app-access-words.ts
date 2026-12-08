// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { countWords, formatCount, joinList } from "@pdpp/display/plain-words";
import { formatRelative } from "@pdpp/display";
import { clockLabel, personDate, personDay, personOffsetAt, type PersonClock } from "../history/day-cut.ts";
import type { PendingApprovalClient } from "../lib/ref-client.ts";
import { isOwnerRecordKind } from "../lib/source-record-label.ts";
import { sourceRecordLabel } from "../lib/source-record-label.ts";
import type { AppAccess } from "./app-access.ts";
import { appSourceName, UNKNOWN_APP_NAME } from "./app-access.ts";

/** The empty state when no app can read a source, on the Apps list and on a source page. */
export const NO_APP_CAN_READ_YET = "No app can read this yet.";

export function appServiceLabel(name: string, accountCount: number): string {
  if (accountCount > 1) return `${name} (${formatCount(accountCount, "en-US")} accounts)`;
  return name;
}

/** The kinds of record one source row lets the app read, as the app's own page lists them. */
export function appAccessKinds(row: AppAccess["sourceAccess"][number]): string[] {
  return row.kindNames ?? row.kinds.filter((kind) => isOwnerRecordKind(kind, row.source.connector_id ?? "")).map((kind) => sourceRecordLabel(kind));
}

/** A short description of the kinds a source allows, shared by Home and Apps. */
export function appAccessKindLine(row: AppAccess["sourceAccess"][number], language = "en-US"): string {
  const kinds = appAccessKinds(row);
  return joinList(kinds.length > 5 ? [...kinds.slice(0, 3), `${formatCount(kinds.length - 3, language)} more`] : kinds, language);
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

/** What DataConnect can say about who runs an app it checked: the address it fetched and validated. No badge, no "verified". */
export function appOriginLine(app: Pick<AppAccess, "verifiedHost">): string {
  return app.verifiedHost ? `Connected through ${app.verifiedHost}` : "";
}

/** Said only on a row or page whose app has nothing verifiable, never over a list. */
export const APP_UNCONFIRMED = "DataConnect couldn’t confirm who runs this app.";

/** A row that joins several registrations of one app says how many. */
export function appConnectionsLine(count: number, language = "en-US"): string {
  return `${formatCount(count, language)} connections`;
}

/** What is known about an app nobody confirmed: where it says it returns to, and that this was not confirmed. */
export function appOriginUnconfirmedLine(app: Pick<AppAccess, "place">): string {
  return app.place && app.place !== "no address given" ? `Returns to ${app.place} · not confirmed` : "Origin not confirmed";
}

/** Said under an app nobody confirmed that gives a verified app's name but returns somewhere else. */
export function appNameSharedLine(name: string): string {
  return `Another app also calls itself ${name}.`;
}

/** A waiting request as it describes itself: its name, and the address this server verified or "not verified". */
export function waitingRequestLine(app: Pick<AppAccess, "name" | "place" | "verified">): string {
  if (app.verified) {
    return `${app.name} · verified at ${app.place}`;
  }
  return app.name === UNKNOWN_APP_NAME ? `${app.name} · not verified` : `says it is ${app.name} · not verified`;
}

/**
 * Who a waiting request comes from, for an app that gave no name: the domain
 * DataConnect verified, else where the app sends you back to with "not verified",
 * then when it registered. The home notice and the approval page both say this.
 */
export function pendingClientLine(client: PendingApprovalClient | null | undefined, now = Date.now()): string {
  const who = client?.verified_domain
    ? `${client.verified_domain} · verified domain`
    : client?.return_host
      ? `Sends you back to ${client.return_host} · not verified`
      : "not verified";
  const registered = client?.registered_at ? new Date(client.registered_at) : null;
  const when = registered && !Number.isNaN(registered.getTime()) ? `registered ${formatRelative(registered, now)}` : "";
  return [who, when].filter(Boolean).join(" · ");
}

export function appReadableSourceCount(count: number): string {
  if (!count) {
    return "Data source count unavailable";
  }
  return countWords(count, { one: "data source", other: "data sources" }, "en-US");
}

export function appHomeReadingLine(scope: string, lastRead: string | null): string {
  return `${scope} · ${lastRead ? `read ${lastRead}` : "Has not read anything yet"}`;
}

export function appAccessEndLine(expiresAt: string | null, clock: PersonClock, language: string, now = Date.now()): string {
  if (expiresAt === null) return "No scheduled end date";
  if (!Number.isFinite(Date.parse(expiresAt))) return "";
  const endOffset = personOffsetAt(expiresAt, clock);
  const nowOffset = personOffsetAt(now, clock);
  const date = personDay(expiresAt, endOffset) === personDay(now, nowOffset) ? "today" : personDate(expiresAt, endOffset, language, now);
  return `Ends ${date} at ${clockLabel(expiresAt, endOffset)}`;
}

/** First live data-source permission that will stop within the coming week. */
export function appAccessEndingSoon(app: Pick<AppAccess, "state" | "sourceAccess">, clock: PersonClock | null | undefined, now: number, language: string): string {
  if (!clock || app.state !== "reading") return "";
  const cutoff = now + 7 * 86_400_000;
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
