// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { approvalIdentity, connectedAppIdentity } from "@pdpp/display";
import { countWords, formatCount, joinList } from "@pdpp/display/plain-words";
import { clockLabel, personDate, personDay, personOffsetAt, type PersonClock } from "../history/day-cut.ts";
import type { PendingApproval, PendingApprovalClient } from "../lib/ref-client.ts";
import { sourceRecordLabel } from "../lib/source-record-label.ts";
import type { AppAccess } from "./app-access.ts";
import { appActiveConnections, appSourceName } from "./app-access.ts";

/** The empty state when no app can read a source, on the Apps list and on a source page. */
export const NO_APP_CAN_READ_YET = "No app can read this yet.";

/**
 * The question that asks before ending one connection. The connection's name ("Connected Dec 9") joins the
 * sentence with only its first word lowered; a date or a name inside it keeps its capital.
 */
export function removeConnectionQuestion(appName: string, connectionName: string): string {
  return `Remove ${appName}’s ${connectionName.charAt(0).toLowerCase()}${connectionName.slice(1)}?`;
}

export function appServiceLabel(name: string, accountCount: number): string {
  if (accountCount > 1) return `${name} (${formatCount(accountCount, "en-US")} accounts)`;
  return name;
}

/** The kinds of record one source row lets the app read, as the app's own page lists them. */
export function appAccessKinds(row: AppAccess["sourceAccess"][number]): string[] {
  return row.kindNames ?? row.kinds.map((kind) => sourceRecordLabel(kind));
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

export function knownAppPlace(place: string | null | undefined): string | null {
  return place && place !== "no address given" ? place : null;
}

export function appIdentityLine(app: Pick<AppAccess, "connections" | "place" | "verifiedHost">): string {
  return connectedAppIdentity(app.verifiedHost, knownAppPlace(app.place), appActiveConnections(app).length);
}

/**
 * A consent request that names an app but has no facts about it could not be read just now, so nothing is said about
 * it. A request that names no app is an app that gave no name; an owner-device request carries no app facts by design.
 */
export function requestIdentityUnreadable(approval: Pick<PendingApproval, "client" | "client_id" | "kind">): boolean {
  return approval.kind === "consent" && Boolean(approval.client_id) && !approval.client;
}

export function pendingClientIdentity(name: string | null, client: PendingApprovalClient | null | undefined, unreadable = false) {
  return approvalIdentity({
    name,
    checked: !unreadable,
    verifiedHost: client?.verified_domain ?? null,
    setUpOnServer: client?.set_up_on_server === true,
    returnHost: client?.return_host ?? null,
  });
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
