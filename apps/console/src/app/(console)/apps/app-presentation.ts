// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { approvalDeletionReceiptWords, approvalEndingReason, approvalEndingWords, approvalSentenceName } from "@pdpp/display";
import { personDate, type PersonZone } from "../history/day-cut.ts";
import type { AppAccess } from "./app-access.ts";
import type { StatedLimit } from "./ending-disposition.ts";
import type { GrantSummary } from "../lib/ref-client.ts";

/** One ended permission of an app: when, on whose action, and whether the person already asked for the data to go. */
export interface AppEnding {
  readonly at: string | null;
  readonly cause: "owner" | "client" | "server" | "expired" | null;
  /** Why this server ended it, when it recorded that. */
  readonly serverReason?: NonNullable<GrantSummary["lifecycle"]>["ended_reason"];
  readonly deletionAsked: boolean;
  readonly disposition?: "keep" | "delete" | null;
}

/** Older persisted answers can outlive the evidence of when access ended. */
export function grantAppEnding(lifecycle: GrantSummary["lifecycle"]): AppEnding | null {
  if (!lifecycle) return null;
  const deletionAsked = Boolean(lifecycle.erasure) || lifecycle.disposition === "delete";
  if (!lifecycle.ended_at && !lifecycle.disposition && !deletionAsked) return null;
  return {
    at: lifecycle.ended_at ?? null,
    cause: lifecycle.read_state === "expired" ? "expired" : lifecycle.ended_by ?? null,
    serverReason: lifecycle.ended_reason ?? null,
    deletionAsked,
    disposition: lifecycle.disposition ?? null,
  };
}

export function unknownAppEndingLines(app: string, endings: readonly AppEnding[]): readonly string[] {
  const unknown = endings.filter(ending => ending.at === null);
  if (unknown.length === 0) return [];
  return [
    "The time this access ended is not known.",
    ...(unknown.some(ending => ending.disposition === "keep" && !ending.deletionAsked) ? [approvalEndingWords.kept(app)] : []),
    ...(unknown.some(ending => ending.deletionAsked) ? [`You asked ${app} to delete the data it already has.`] : []),
  ];
}

/** When and why the app's access ended, from its latest ending. "relative" is a phrase such as "3 days ago". */
export function appEndingLine(app: string, relative: string, endings: readonly AppEnding[]): string {
  const [latest] = endings.filter((ending): ending is AppEnding & { at: string } => ending.at !== null)
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  if (!latest) return `It ended ${relative}.`;
  if (latest.cause === null) return `It ended ${relative}. DataConnect did not record why.`;
  const words = approvalEndingReason(latest.cause, app, latest.serverReason);
  // A server ending says when before it says why.
  if (latest.cause === "server") return words.replace("ended this access", `ended this access ${relative}`);
  return `${words.slice(0, -1)} ${relative}.`;
}

/**
 * Why this server ended access, for each such ending the person has not answered yet. A later ending of another kind
 * does not hide one. `said` is what the page already says about the latest ending, so that is not said twice.
 */
export function unansweredServerEndingLines(app: string, relative: (at: string) => string, endings: readonly AppEnding[], said: string): readonly string[] {
  const lines = endings
    .filter((ending) => ending.cause === "server" && !ending.disposition && !ending.deletionAsked)
    .map((ending) => ending.at === null
      ? approvalEndingReason(ending.cause, app, ending.serverReason)
      : appEndingLine(app, relative(ending.at), [ending]));
  return [...new Set(lines)].filter((line) => line !== said);
}

/** The owner's durable request, separate from what the app has reported about it. */
export function grantDeletionReceiptLines(row: Pick<GrantSummary, "lifecycle">, formatTime: (iso: string) => string): readonly string[] {
  const receipt = row.lifecycle?.erasure;
  return receipt?.instruction_id ? approvalDeletionReceiptWords(approvalSentenceName(null), receipt, formatTime) : [];
}

/** Words for what the app has actually reported, not a promise of deletion. */
export function grantDeletionLine(row: Pick<GrantSummary, "lifecycle">, formatDate: (iso: string) => string): string | null {
  const evidence = row.lifecycle?.erasure;
  if (!evidence || (!evidence.requested_at && !evidence.instruction_id)) return null;
  const completed = evidence.completion_reported_at;
  const deleted = completed ? `The app says it deleted the data on ${formatDate(completed)}`
    : evidence.completion_recorded_at ? "The app says it deleted the data" : null;
  const exception = [...(evidence.exceptions ?? [])].sort((a, b) =>
    timestamp(b.received_at ?? b.reported_at ?? null) - timestamp(a.received_at ?? a.reported_at ?? null))[0];
  if (exception) {
    const retained = exception.retained_until;
    const end = retained && retained.kind !== "unknown"
      ? (retained.kind === "date" && /[Tt]/.test(retained.value) ? formatDate(retained.value) : retained.value)
      : null;
    return [
      `${deleted ? `${deleted}, except some data it keeps` : "The app says it keeps some data"}${end ? ` until ${end}` : ""}.`,
      retained?.kind === "unknown" ? "It does not know until when." : "",
      exception.retention_basis ? `Reason: ${exception.retention_basis}.` : "",
    ].filter(Boolean).join(" ");
  }
  if (deleted) return `${deleted}.`;
  if (evidence.receipt_reported_at || evidence.receipt_recorded_at) {
    return evidence.deletion_due_by ? `The app confirmed the request. It must delete by ${formatDate(evidence.deletion_due_by)}.` : "The app confirmed the request.";
  }
  if (evidence.sent_at) return "Your delete request was sent. The app has not confirmed that it got it.";
  return "Deletion requested. The app has not asked for it yet.";
}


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

/** What the newest-read answer needs from one registration of an app. */
export interface RegistrationReads {
  readonly hrefId: string;
  readonly lastLooked?: string | null | undefined;
  readonly lastRead: string | null;
  readonly presentationIdentity?: string | null | undefined;
}

const groupKey = (entry: RegistrationReads) => entry.presentationIdentity ? `verified:${entry.presentationIdentity}` : `registration:${entry.hrefId}`;

/**
 * When an app last read, and last looked: the newest over every registration of it that is given. Every place that
 * says or judges "Last read" asks here, with the registrations that place may see.
 */
export function newestRegistrationReads(
  app: RegistrationReads,
  everyRegistration: readonly RegistrationReads[],
): { lastLooked: string | null; lastRead: string | null } {
  const members = [app, ...everyRegistration.filter((entry) => groupKey(entry) === groupKey(app))];
  const newest = (values: readonly (string | null)[]) => values.filter((value) => Number.isFinite(timestamp(value))).sort((a, b) => timestamp(b) - timestamp(a))[0] ?? null;
  return {
    lastRead: newest(members.map((entry) => entry.lastRead)),
    lastLooked: newest(members.map((entry) => entry.lastLooked ?? null)),
  };
}

/**
 * `everyRegistration` is what the row's times are read from. A list that draws only the registrations in one state
 * still says when the app last read through any of them, so the list and the app's page agree.
 */
export function presentAppRegistrations(entries: readonly AppPresentationInput[], everyRegistration: readonly AppPresentationInput[] = entries): AppPresentationRow[] {
  const groups = new Map<string, AppPresentationInput[]>();
  for (const entry of entries) {
    const key = groupKey(entry);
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
    return [{
      hrefId: primary.hrefId,
      ...newestRegistrationReads(primary, everyRegistration),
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
 * primary's. Otherwise the line names no order.
 */
export function earlierConnectionWords(
  input: { readonly connectedAt: string | null; readonly lastRead: string | null; readonly primaryConnectedAt?: string | null },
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
  return `${head} · ${used ? `last used ${used}` : "never used"}`;
}

export interface AppConnectionRow {
  readonly clientId: string | null;
  readonly earlier: boolean;
  /** Another registration of the app this page is about, and it can read now. Ending this page's access does not end it. */
  readonly otherReading?: boolean;
  readonly href: string;
  readonly technicalHref: string;
  readonly words: string;
  readonly activeGrantIds: readonly string[] | null;
  /** Every permission of this registration the page knows, so a removal can tell when a new one has arrived. */
  readonly shownGrantIds: readonly string[];
  readonly deletionLines?: readonly string[];
  /** The names of the data sources it can read, for the question before it is removed. */
  readonly sources: readonly string[];
  /** What each of its approvals says about how long it keeps data. */
  readonly limits: readonly StatedLimit[];
}

/** Preserve the presentation order while making any registration available to an in-progress removal. */
export function projectAppConnections(
  app: AppAccess,
  apps: readonly AppAccess[],
  { demo, zone, language, now, deletionByGrant }: { demo?: string; zone: PersonZone; language: string; now: number; deletionByGrant?: ReadonlyMap<string, string | readonly string[]> },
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
    const otherReading = hrefId !== app.hrefId && related.includes(registration) && registration.state === "reading";
    const removableEarlierClient = isEarlier ? earlierRemovalClientId(registration) : null;
    return connections.map((connection) => ({
      clientId: connection?.clientId ?? null,
      earlier: isEarlier,
      otherReading: otherReading && connection?.inForce !== false,
      href: earlierConnectionHref(hrefId, demo),
      technicalHref: earlierConnectionTechnicalHref(hrefId, demo),
      words: earlierConnectionWords({
        connectedAt: connection?.since ?? null,
        lastRead: single ? registration.lastRead : (connection?.lastRead ?? registration.lastRead),
        primaryConnectedAt,
      }, zone, language, now),
      ...(deletionByGrant ? {
        deletionLines: [...new Set((connection?.allGrantIds ?? (single ? registration.grantIds : connection?.grantIds ?? [])).flatMap(id => deletionByGrant.get(id) ?? []))],
      } : {}),
      activeGrantIds: connection?.inForce && (!isEarlier || connection.clientId === removableEarlierClient)
        ? connection.grantIds : null,
      shownGrantIds: connection?.allGrantIds ?? [],
      sources: connection?.sources ?? [],
      limits: connection?.limits ?? [],
    }));
  });
}
