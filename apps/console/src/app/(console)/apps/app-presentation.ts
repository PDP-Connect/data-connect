// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { personDate, type PersonZone } from "../history/day-cut.ts";
import type { AppAccess } from "./app-access.ts";

export interface AppPresentationInput {
  readonly hrefId: string;
  readonly lastRead: string | null;
  readonly lastLooked?: string | null;
  readonly sources: readonly string[];
  readonly state: "reading" | "stopped" | "waiting";
  readonly presentationIdentity?: string;
  /** The name and place the app list searches by. A group's search covers every member, not only the primary. */
  readonly name?: string;
  readonly place?: string;
}

/** Deliberately cannot be passed to grant or registration mutation helpers. */
export interface AppPresentationRow {
  readonly hrefId: string;
  readonly lastRead: string | null;
  /** The newest time any registration of the group asked what the app can read; null when none did. */
  readonly lastLooked: string | null;
  readonly sources: readonly string[];
  /**
   * The text the app list matches for this row: every member's name and place, the same fields the search uses for
   * a single registration. Grouping is a presentation step, so the search must match what the group represents,
   * all its registrations; otherwise grouping hides apps from search.
   */
  readonly searchText: string;
  readonly earlier: readonly { readonly hrefId: string; readonly lastRead: string | null }[];
}

export function verifiedPresentationIdentity(origin: string | null, name: string, returnsHere: boolean): string | undefined {
  if (!origin || !name.trim() || returnsHere) return undefined;
  const parsed = URL.parse(origin);
  if (parsed?.protocol !== "https:" || parsed.origin !== origin) return undefined;
  return JSON.stringify([origin, name.trim()]);
}

function timestamp(value: string | null): number {
  const time = Date.parse(value ?? "");
  return Number.isFinite(time) ? time : Number.NEGATIVE_INFINITY;
}

export function presentAppRegistrations(entries: readonly AppPresentationInput[]): AppPresentationRow[] {
  const groups = new Map<string, AppPresentationInput[]>();
  for (const entry of entries) {
    const key = entry.presentationIdentity ? `verified:${entry.presentationIdentity}` : `registration:${entry.hrefId}`;
    const previous = groups.get(key);
    if (previous) previous.push(entry);
    else groups.set(key, [entry]);
  }
  return [...groups.values()].flatMap((entries) => {
    const ordered = [...entries].sort((a, b) =>
      Number(b.state === "reading") - Number(a.state === "reading") ||
      (timestamp(b.lastRead) - timestamp(a.lastRead)) ||
      a.hrefId.localeCompare(b.hrefId, "en")
    );
    const [primary, ...earlier] = ordered;
    if (!primary) return [];
    const used = ordered.filter(({ lastRead }) => Number.isFinite(timestamp(lastRead))).sort((a, b) => timestamp(b.lastRead) - timestamp(a.lastRead));
    const looked = ordered.filter(({ lastLooked }) => Number.isFinite(timestamp(lastLooked ?? null))).sort((a, b) => timestamp(b.lastLooked ?? null) - timestamp(a.lastLooked ?? null));
    return [{
      hrefId: primary.hrefId,
      lastRead: used[0]?.lastRead ?? null,
      lastLooked: looked[0]?.lastLooked ?? null,
      searchText: ordered.map(({ name, place }) => `${name ?? ""} ${place ?? ""}`).join(" ").trim(),
      sources: [...new Set(ordered.filter(({ state }) => state === "reading").flatMap(({ sources }) => sources))],
      earlier: earlier.map(({ hrefId, lastRead }) => ({ hrefId, lastRead })),
    }];
  });
}

export function earlierConnectionHref(hrefId: string, demo?: string): string {
  return `/apps/${encodeURIComponent(hrefId)}${demo ? `?demo=${encodeURIComponent(demo)}` : ""}`;
}

export function earlierRemovalClientId(registration: {
  readonly clientIds: readonly string[];
  readonly connections?: readonly { readonly clientId: string; readonly inForce: boolean }[];
}): string | null {
  const connection = registration.connections?.length === 1 ? registration.connections[0] : undefined;
  return registration.clientIds.length === 1 && connection?.inForce && registration.clientIds[0] === connection.clientId
    ? connection.clientId : null;
}

/** The technical page of an earlier registration, so its failure link never opens the primary's page. */
export function earlierConnectionTechnicalHref(hrefId: string, demo?: string): string {
  return `/apps/${encodeURIComponent(hrefId)}/technical${demo ? `?demo=${encodeURIComponent(demo)}` : ""}`;
}

/**
 * "Connected earlier" is said only when both registration dates are known and this one is strictly before the
 * primary's. Otherwise the line names no order. An approval that has ended (expired or removed) says so in
 * the app page's own words for ended access, "no longer has access", so the row never reads as if the
 * earlier connection could still read.
 */
export function earlierConnectionWords(
  input: { readonly connectedAt: string | null; readonly lastRead: string | null; readonly primaryConnectedAt?: string | null; readonly ended?: boolean },
  zone: PersonZone,
  language: string,
  now: number,
): string {
  const knownDate = (value: string | null) => value && Number.isFinite(Date.parse(value)) ? personDate(value, zone, language, now) : null;
  const connected = knownDate(input.connectedAt);
  const used = knownDate(input.lastRead);
  const isEarlier = connected !== null && Number.isFinite(Date.parse(input.primaryConnectedAt ?? "")) &&
    Date.parse(input.connectedAt ?? "") < Date.parse(input.primaryConnectedAt ?? "");
  const head = isEarlier ? `Connected earlier, on ${connected}` : connected ? `Connected on ${connected}` : "Connection";
  return `${head} · ${used ? `last used ${used}` : "never used"}${input.ended ? " · no longer has access" : ""}`;
}

export interface AppConnectionRow {
  readonly clientId: string | null;
  readonly earlier: boolean;
  readonly href: string;
  readonly technicalHref: string;
  readonly words: string;
  readonly activeGrantIds: readonly string[] | null;
}

/** Preserve the presentation order while making any registration available to an in-progress removal. */
export function projectAppConnections(
  app: AppAccess,
  apps: readonly AppAccess[],
  { demo, zone, language, now }: { demo?: string; zone: PersonZone; language: string; now: number },
): AppConnectionRow[] {
  const related = app.presentationIdentity ? apps.filter((item) => item.presentationIdentity === app.presentationIdentity) : [];
  const [group] = presentAppRegistrations(related);
  const earlier = new Set(group?.hrefId === app.hrefId ? group.earlier.map(({ hrefId }) => hrefId) : []);
  const registrations = new Map(apps.map((item) => [item.hrefId, item]));
  const orderedIds = new Set([
    ...(group ? [group.hrefId, ...group.earlier.map(({ hrefId }) => hrefId)] : []),
    ...registrations.keys(),
  ]);
  const primarySinces = (app.connections ?? []).map((connection) => connection.since)
    .filter((since): since is string => Number.isFinite(Date.parse(since ?? "")));
  const primaryConnectedAt = primarySinces.sort((a, b) => Date.parse(a) - Date.parse(b))[0] ?? null;
  return [...orderedIds].flatMap((hrefId) => {
    const registration = registrations.get(hrefId);
    if (!registration) return [];
    const isEarlier = earlier.has(hrefId);
    const single = registration.connections?.length === 1 ? registration.connections[0] : undefined;
    const connections = isEarlier ? [single] : (registration.connections ?? []);
    const removableEarlierClient = isEarlier ? earlierRemovalClientId(registration) : null;
    return connections.map((connection) => ({
      clientId: connection?.clientId ?? null,
      earlier: isEarlier,
      href: earlierConnectionHref(hrefId, demo),
      technicalHref: earlierConnectionTechnicalHref(hrefId, demo),
      words: earlierConnectionWords({
        connectedAt: connection?.since ?? null,
        lastRead: single ? registration.lastRead : (connection?.lastRead ?? registration.lastRead),
        primaryConnectedAt,
        // Ended is the connection's real state, not the row's age: an earlier approval still in force
        // keeps its removal action, and one out of force (activeGrantIds null below) reads as ended.
        ended: connection ? !connection.inForce : registration.state === "stopped",
      }, zone, language, now),
      activeGrantIds: connection?.inForce && (!isEarlier || connection.clientId === removableEarlierClient)
        ? connection.grantIds : null,
    }));
  });
}
