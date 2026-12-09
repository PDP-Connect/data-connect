// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { approvalReturnTo, approvalSaysName, approvalVerifiedLine, unverifiedAppWarning } from "@pdpp/display";
import { clockLabel, personDate, personDay, personOffsetAt, type PersonClock } from "../history/day-cut.ts";
import type { PendingApprovalClient } from "../lib/ref-client.ts";
import { isOwnerRecordKind } from "../lib/source-record-label.ts";
import { sourceRecordLabel } from "../lib/source-record-label.ts";
import type { AppAccess } from "./app-access.ts";
import { appActiveConnections, appSourceName, UNKNOWN_APP_NAME } from "./app-access.ts";

/** The empty state when no app can read a source, on the Apps list and on a source page. */
export const NO_APP_CAN_READ_YET = "No app can read this yet.";

export function appServiceLabel(name: string, accountCount: number): string {
  return accountCount > 1 ? `${name} (${accountCount} accounts)` : name;
}

/** The kinds of record one source row lets the app read, as the app's own page lists them. */
export function appAccessKinds(row: AppAccess["sourceAccess"][number]): string[] {
  return row.kindNames ?? row.kinds.filter((kind) => isOwnerRecordKind(kind, row.source.connector_id ?? "")).map((kind) => sourceRecordLabel(kind));
}

/** A short description of the kinds a source allows, shared by Home and Apps. */
export function appAccessKindLine(row: AppAccess["sourceAccess"][number]): string {
  const kinds = appAccessKinds(row);
  return kinds.length > 5 ? `${kinds.slice(0, 3).join(", ")} and ${kinds.length - 3} more` : kinds.join(", ");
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

/**
 * The address part of an app's row, first match: "Connected through <host> · verified" for an app DataConnect checked;
 * "Connected through <host>" for one that gave a public address (with "· <n> connections" when several registrations
 * are live); "<n> connections" alone for an app on this computer; "No address given" when it gave none.
 */
export function appOriginLine(app: Pick<AppAccess, "connections" | "place" | "state" | "verifiedHost">): string {
  if (app.verifiedHost) return `Connected through ${app.verifiedHost} · verified`;
  if (app.state !== "reading") return "";
  const joined = appActiveConnections(app).length;
  const address =
    app.place === "this computer" ? "" : !app.place || app.place === "no address given" ? "No address given" : `Connected through ${app.place}`;
  return [address, joined > 1 ? appConnectionsLine(joined) : ""].filter(Boolean).join(" · ");
}

/** A row that joins several registrations of one app says how many. */
export function appConnectionsLine(count: number): string {
  return `${count.toLocaleString("en-US")} connections`;
}

/**
 * The one sentence under an app's title: what was checked, or what the app said about itself and which address the
 * browser returns to after approval. It never says who runs the app or where its data goes: neither is known.
 */
export function appIdentitySentence(
  app: Pick<AppAccess, "localSignIns" | "nameGiven" | "place" | "returnsToVerifiedOrigin" | "verified" | "verifiedHost">
): string {
  if (app.verified && app.verifiedHost) return `DataConnect checked this app’s details at ${app.verifiedHost}.`;
  if (app.returnsToVerifiedOrigin) return `After you approve, the browser returns to ${app.place}.`;
  const named = app.nameGiven !== false;
  const care = app.place === "this computer" && app.localSignIns
    ? "If you don’t recognize a connection, remove it below."
    : "If you don’t recognize it, remove its access.";
  if (!app.place || app.place === "no address given") {
    return `${named ? "This app gave its own name and no address." : "This app gave no name and no address."} ${care}`;
  }
  const returns = app.place === "this computer" ? "this computer" : app.place;
  return `${named ? "This app gave its own name." : "This app gave no name."} After you approve, the browser returns to ${returns}. ${care}`;
}

/** Said under an app nobody confirmed that gives a verified app's name but returns somewhere else. */
export function appNameSharedLine(name: string): string {
  return `Another app also calls itself ${name}.`;
}

/** Where a waiting request sends you after approval, in the approval page's words. */
function waitingReturnSentence(place: string): string {
  if (place === "this computer") return approvalReturnTo("localhost");
  return !place || place === "no address given" ? "" : approvalReturnTo(place);
}

/** A waiting request as it describes itself: verified, or what the app says and where approval leads. */
export function waitingRequestLine(app: Pick<AppAccess, "name" | "place" | "verified">): string {
  if (app.verified) {
    return `${app.name} · verified at ${app.place}`;
  }
  const says = approvalSaysName(app.name, app.name !== UNKNOWN_APP_NAME);
  return [says, waitingReturnSentence(app.place), unverifiedAppWarning].filter(Boolean).join(" ");
}

/**
 * Who a waiting request comes from, for an app that gave no name: the domain
 * DataConnect verified, else where approval sends you, then the one line that asks for care.
 * The home notice says this. When the app registered is in the approval's technical details.
 */
export function pendingClientLine(client: PendingApprovalClient | null | undefined): string {
  if (client?.verified_domain) return approvalVerifiedLine(client.verified_domain);
  return [client?.return_host ? approvalReturnTo(client.return_host) : "", unverifiedAppWarning].filter(Boolean).join(" ");
}

export function appReadableSourceCount(count: number): string {
  if (!count) {
    return "Data source count unavailable";
  }
  return `${count.toLocaleString("en-US")} data source${count === 1 ? "" : "s"}`;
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
