import { compareNames, countWords, formatCount } from "@pdpp/display/plain-words";
import { NEEDS_YOU } from "@pdpp/display/standing-words";
import { setupAttemptVisibility } from "../../lib/setup-attempt-visibility.ts";
import { sourceRecordCount } from "../../lib/source-record-count.ts";
import { isConnectorNotInstalled } from "../../lib/connector-implementation.ts";
import { isActiveSourceListRow, toSourceInstanceView } from "../../sources/sources-view-model.ts";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { countsAsConnectedSource, formatRelative, humanizeFieldLabel } from "@pdpp/display";
import { appConnectionIds, appNamesByClientId, appSourceName, groupGrantAccessByApp, pendingApprovalAppName } from "../../apps/app-access.ts";
import { appAccessEndingSoon, appAccessLines, appReadableSourceCount, pendingClientHeadlineName, pendingClientIdentity } from "../../apps/app-access-words.ts";
import { requestIdentityUnreadable } from "../../apps/request-identity.ts";
import { appReadsPhrase } from "../../apps/app-rows.tsx";
import { formatAppLastRead, type AppAccess as ProjectedApp } from "../../apps/app-access.ts";
import { DAMAGED_REQUEST_LINE } from "../../apps/damaged-request-words.ts";
import type {
  AppAccess,
  DatasetSummary,
  GrantSummary,
  OwnerIssuedClient,
  PendingApproval,
  RefConnectorSummary,
  TraceSummary,
} from "../../lib/ref-client.ts";
import { sourcePresentationLines } from "../../lib/connection-display-name.ts";
import { personDate, personDay, zoneOfClock, type PersonClock } from "../../history/day-cut.ts";
import type { PersonDateSettings } from "../../history/person-date-context.tsx";
import type { PersonZone } from "@pdpp/display/date-words";
import { TIME_NOT_AVAILABLE } from "@pdpp/display/date-words";
import { lastSuccessfulSync, sourceLastSyncAge } from "../../lib/schedule-words.ts";
import { type SourceStatusWords, sourceStatusWords } from "../../lib/source-status-words.ts";
import { joinHuman } from "../../lib/join-human.ts";
import { INSTALL_NEED_LINK, needGroupLine, needGroupNames, needKind, NEED_ORDER, sourceActionSurface, groupKnownStopped, type NeedKind as HomeNeedKind } from "../../lib/need-groups.ts";
import { HOME_REVIEW, homeAllApps, homeLastSyncedLine, homeMoreNeeds, homeOldestLine, homeSourcesSummary, homeWaitingLongLine } from "./home-copy.ts";
import { approvalNeedingSince, isRecentNeed, needingSince } from "./home-recent.ts";
import { CONNECTOR_SUMMARY_PAGE_SIZE } from "../connector-summary-page.tsx";
import { NO_DATA_SOURCES_YET } from "../source-empty-words.ts";


export interface HomeHrefs {
  addSource: string;
  /** The review page for one waiting request. */
  approval: (id: string) => string;
  connect: string;
  deployment: string;
  deploymentTokens: string;
  grant: (id: string) => string;
  grants: string;
  source: (id: string) => string;
  sources: string;
}

/** The reads only the Apps section needs; Home paints before they finish, so they travel on their own. */
export interface HomeAppsReads {
  projectedApps?: ProjectedApp[];
  appRegistrations?: AppAccess[];
  grantsFailed: boolean;
  grantsHaveMore: boolean;
  ownerClients: OwnerIssuedClient[];
  ownerClientsFailed: boolean;
  ownerClientsHaveMore: boolean;
  traces: TraceSummary[];
  tracesFailed: boolean;
  tracesHaveMore: boolean;
}

/**
 * Where the apps reads stand. "not-read" is not "read, and there are none": nothing may state anything about apps
 * from it, and the compiler refuses to read apps facts without first checking the tag.
 */
export type AppsRead = { status: "not-read" } | { status: "read"; reads: HomeAppsReads };

/** The apps reads have not finished (or not started). */
export const APPS_NOT_READ: AppsRead = { status: "not-read" };

/** What Home says in place of the records when the person's Today choices could not be read. */
export const TODAY_CHOICES_UNAVAILABLE = "Couldn’t load your Today choices.";

export type HomeSummaryRead =
  | { status: "not-read" }
  | { status: "failed" }
  | { status: "read"; value: DatasetSummary | null };

export type HomeReads = {
  apps: AppsRead;
  approvals: PendingApproval[];
  approvalsFailed: boolean;
  approvalsHaveMore: boolean;
  /** Services this install's catalog offers, A to Z; the first-run logo row shows the first five. */
  offeredSources?: { connectorKey: string; displayName: string }[];
  sourcePage: {
    error?: string;
    hasMore: boolean;
    kind: "error" | "ok";
    sources: RefConnectorSummary[];
  };
  serverUnreachable?: boolean;
  /**
   * The Server checks headline for this server, read by the page when Home's
   * empty state would otherwise say nothing needs the person. Null or absent
   * is unknown: it is never read as ready.
   */
  serverChecksHeadline?: string | null;
} & (
  | { summaryState: "not-read"; summary?: never; summaryFailed?: never }
  | { summaryState?: never; summary: DatasetSummary | null; summaryFailed: boolean }
);

export interface HomeSourceRow {
  href: string;
  id: string;
  name: string;
  source: RefConnectorSummary;
  status: SourceStatusWords;
}

export interface HomeNeedItem {
  actionHref: string;
  actionLabel: string | null;
  detail: string | null;
  href: string;
  id: string;
  iconId: string;
  /** The row's own heading when it must not name the app, because who is asking could not be checked. */
  heading?: string;
  /** How this app identified itself, as sentences, separate from its name and the Review label. */
  identity?: ReturnType<typeof pendingClientIdentity> | null;
  kind: "waiting_sync" | "approval" | "source";
  name: string;
  /** The Review link's name when it must not name the app. */
  reviewLabel?: string;
  source?: RefConnectorSummary;
  status?: SourceStatusWords;
  /** The age of the oldest source when it exceeds a week. */
  syncNote: string | null;
}

interface HomeNeedGroup {
  id: string;
  kind: "group";
  needKind: HomeNeedKind;
  name: string;
  detail: string;
  syncNote: string | null;
  items: HomeNeedItem[];
}

export type HomeNeedRow = HomeNeedItem | HomeNeedGroup;

export interface HomeAppRow {
  href: string;
  id: string;
  lastRead: string | null;
  /** When the app last asked what it can read, in the person's words; set only by the projected app list. */
  lastLooked?: string | null;
  endSoon?: string;
  name: string;
  reads: string;
}

/**
 * What an empty Data sources list says. Sources that need the person are listed above, not in the list,
 * so "No active data sources." would contradict the count and the Needs you row.
 */
export function sourcesEmptyLine(input: { needingSources: readonly { name: string }[]; total: number | null; language?: string }): string {
  const needing = input.needingSources.length;
  if (needing === 0) return "No active data sources.";
  if (input.total !== null && needing >= input.total) {
    if (needing === 1) return `${input.needingSources[0]?.name} is listed above under ${NEEDS_YOU}.`;
    return `All ${formatCount(needing, input.language ?? "en-US")} are listed above under ${NEEDS_YOU}.`;
  }
  return "The rest are not active.";
}

/** `incomplete`: the reads worked but did not finish and listed no app, so Home can say neither "some" nor "none". */
export type HomeAppsState = "not-read" | "failed" | "empty" | "incomplete" | "some";

export interface HomeData {
  addSourceHref: string;
  /** Full-access sign-ins in use. Null while the apps are unread or the read was short: not zero, not known. */
  activeTokenCount: number | null;
  allAppsHref: string;
  allAppsLink: string | null;
  allTokensLink: boolean;
  apps: HomeAppRow[];
  appsHref: string;
  /** What the apps reads say: not read yet, failed, read and empty, or read and something to show. */
  appsState: HomeAppsState;
  dataSourceCount: string | null;
  dataSourceError: boolean;
  partialSourceCount: number | null;
  dataSources: HomeSourceRow[];
  deploymentHref: string;
  firstRun: boolean;
  needs: HomeNeedRow[];
  needsError: boolean;
  needsMore: boolean;
  moreSourceNeeds: string | null;
  needingSources: HomeSourceRow[];
  setupSourceCount: number;
  needsVisible: boolean;
  /**
   * True when what Home says about first run, setup or an empty install depends on the apps reads: the source read
   * succeeded and shows no data source. Otherwise those statements cannot depend on apps (a failed source read rules
   * setup out by itself), and the Apps section may arrive after the first paint.
   */
  needsApps: boolean;
  noSources: boolean;
  now: number;
  /** "34 data sources · 22 synced today": the one line that replaces the sources list while something needs the person. Counts only what was read in full. */
  sourcesSummary: string | null;
  /** The one sentence for an empty Data sources list; null when the list is shown or the section needs none. */
  sourcesEmptyLine: string | null;
  /** Logos for the first-run row: only services this install's catalog offers. */
  offeredSources: { iconId: string; name: string }[];
  recordCount: string | null;
  /** Pending rows sized from existing count hints; eight when none is available. */
  recordPlaceholderRows: number;
  summaryError: boolean;
  serverUnreachable?: boolean;
  /** See `HomeReads.serverChecksHeadline`: null is unknown, never ready. Always null for a member. */
  serverChecksHeadline?: string | null;
  /** Whether the person reading is the admin the server checks are for; false hides the headline and its link. */
  viewerCanSeeServerChecks?: boolean;
  reloadHref: string;
  sourcesHref: string;
  showMoreSources: boolean;
  shownSourceCount: number;
  /** "All N data sources" when a complete read has more rows than Home shows; null on a paged read. */
  sourceTotalLink: string | null;
  subtitle: string | null;
  /** Needs that began more than a week ago: one quiet line under the records, linking to the list that still shows them. */
  /** One quiet line per kind of older need, each linking to the page that shows that kind; null when none. */
  olderNeeds: { href: string; line: string }[] | null;
  tokensHref: string;
  warning: boolean;
}

export type HomeInputs = HomeReads & {
  hrefs: HomeHrefs;
  now: Date;
  reloadHref: string;
  offset?: number | null;
  clock?: PersonClock | null;
  /** Whether an update is ready for a connector; read only when a source's stop needs one. */
  updateReadyFor?: (connectorId: string) => boolean | undefined;
  /** Whether the person reading may update connectors for everyone; absent means no (see `SourceStatusOptions`). */
  viewerCanUpdateConnectors?: boolean;
  /** Whether the person reading is the admin the server checks are for; absent means no, like `viewerCanUpdateConnectors`. */
  viewerCanSeeServerChecks?: boolean;
  /** The person's own zone from the request (named zone, else offset), for every time Home words. Left out: the clock's zone, else the offset. */
  zone?: PersonZone;
};

interface PreparedSource extends HomeSourceRow {
  actionSurface: string | null;
  sortAt: string | null;
}

/** Name the data source attached to an app's access. */
export function grantReads(grant: GrantSummary): string {
  const source =
    appSourceName(grant.source) ??
    (grant.connector_id ? appSourceName({ id: grant.connector_id, kind: "connector" }) : null);
  if (source) return `reads only ${source}`;
  return "reads a scoped slice of your data";
}

function approvalReads(approval: PendingApproval): string {
  const streams = (approval.grant_preview?.streams ?? [])
    .map((stream) => (typeof stream === "string" ? stream : (stream.name ?? "")))
    .filter(Boolean);
  const phrases = Array.from(new Set(streams.map(humanizeFieldLabel)));
  return phrases.length > 0 ? joinHuman(phrases) : "parts of your data";
}

function relativeWhen(value: string | null | undefined, now: Date, person: PersonDateSettings): string | null {
  if (!value) return null;
  const words = formatRelative(value, now.getTime(), person);
  return words === TIME_NOT_AVAILABLE ? null : words;
}

function oldestFirst<T>(items: T[], at: (item: T) => string | null): T[] {
  return [...items].sort((left, right) => {
    const leftAt = at(left) ? Date.parse(at(left) as string) : Number.POSITIVE_INFINITY;
    const rightAt = at(right) ? Date.parse(at(right) as string) : Number.POSITIVE_INFINITY;
    if (leftAt === rightAt) return 0;
    return leftAt < rightAt ? -1 : 1;
  });
}

function sourceSortTime(source: RefConnectorSummary): string | null {
  return source.owner_state?.evidence_as_of ?? source.last_run?.started_at ?? null;
}

function visibleInHome(source: RefConnectorSummary, observedAt: number): boolean {
  return setupAttemptVisibility(source, observedAt) !== "hide";
}

export function homeHasVisibleSource(sources: readonly RefConnectorSummary[], observedAt: number): boolean {
  return sources.some((source) => visibleInHome(source, observedAt));
}

function prepareSources(sources: readonly RefConnectorSummary[], now: Date, hrefs: HomeHrefs, person: PersonDateSettings, offset?:number, updateReadyFor?: HomeInputs["updateReadyFor"], viewerCanUpdateConnectors?: boolean): PreparedSource[] {
  const observedAt = now.getTime();
  const visible = sources.filter((source) => visibleInHome(source, observedAt));
  const lines = sourcePresentationLines(sources, date => personDate(date, person.zone, person.language, observedAt));
  return visible.map((source) => ({
    actionSurface: sourceActionSurface(source),
    href: hrefs.source(source.connection_id),
    id: source.connection_id,
    name: lines.get(source.connection_id) ?? "Data source",
    sortAt: sourceSortTime(source),
    source,
    status: sourceStatusWords(source, { language: person.language, now, offset, zone: person.zone, updateReady: updateReadyFor?.(source.connector_id), viewerCanUpdateConnectors }),
  }));
}

function approvalRow(
  approval: PendingApproval,
  now: Date,
  hrefs: HomeHrefs,
  knownNames: ReadonlyMap<string, string>,
  person: PersonDateSettings,
): HomeNeedItem {
  const name = pendingApprovalAppName(approval.client ? approval.client.display_name : knownNames.get(approval.client_id ?? ""));
  const when = relativeWhen(approval.created_at, now, person);
  const asksFor = approvalReads(approval);
  const review = hrefs.approval(approval.approval_id);
  const damaged = approval.kind === "consent" && approval.damaged === true;
  const unreadable = requestIdentityUnreadable(approval);
  const identity = pendingClientIdentity(name, approval.client, unreadable);
  // A name the app gave about itself is a heading only when DataConnect vouches for the app (the same rule the approval pages use).
  const unnamed = approval.kind === "consent" && pendingClientHeadlineName(name, approval.client, unreadable) === null;
  return {
    actionHref: review,
    actionLabel: "Review",
    detail: damaged
      ? `${DAMAGED_REQUEST_LINE}${when ? ` · ${when}` : ""}`
      : `Asks to read ${asksFor}${when ? ` · ${when}` : ""}`,
    ...(unnamed ? { heading: UNCHECKED_ASKING_HEADING, reviewLabel: UNCHECKED_REVIEW_LABEL } : {}),
    href: review,
    iconId: approval.client_id || name,
    id: `approval:${approval.approval_id}`,
    identity: damaged ? null : identity,
    kind: "approval",
    name,
    syncNote: null,
  };
}

/** Where DataConnect does not vouch for the app (the name is only what it said, or could not be checked), these words name no app. */
const UNCHECKED_ASKING_HEADING = "An app is asking to read your data";
const UNCHECKED_REVIEW_LABEL = "Review this request";

const HOME_NEEDS_LIMIT = 4;
const HOME_SOURCE_LIMIT = 5;
export const HOME_APP_LIMIT = 3;

function whenOlderThanAWeek(at: string | null, now: Date, person: PersonDateSettings): string | null {
  return at && now.getTime() - Date.parse(at) > 7 * 86_400_000 ? relativeWhen(at, now, person) : null;
}

// The one "last synced" fact (schedule-words): the same derivation the Data sources row reads, so the two surfaces cannot name different dates for one account.
function sourceNeedRow(kind: HomeNeedKind, row: PreparedSource, now: Date, person: PersonDateSettings): HomeNeedItem {
  const when = whenOlderThanAWeek(lastSuccessfulSync(row.source, now.getTime()), now, person);
  return {
    actionHref: row.href, actionLabel: row.status.action?.label ?? HOME_REVIEW, detail: null,
    href: row.href, iconId: row.source.connector_id, id: row.id,
    kind: kind === "waiting" ? "waiting_sync" : "source",
    name: row.name, source: row.source, status: row.status,
    syncNote: when ? homeLastSyncedLine(when) : null,
  };
}

export function sourceNeedGroup(kind: HomeNeedKind, sources: PreparedSource[], now: Date, person: PersonDateSettings): HomeNeedRow[] {
  // Only waiting/collector put a never-synced source first (it supplies no date, so the group
  // shows none); sign-in/install/stopped keep it last. Order and date come from the last
  // successful sync only: ties break by name, then id, never by a failed or asking run's time.
  // Each row's date is read once: lastSuccessfulSync already guarantees a parseable
  // date or null, so the cached ms needs no second finite check.
  const neverFirst = kind === "waiting" || kind === "collector";
  const datedRows = sources.map((row) => {
    const at = lastSuccessfulSync(row.source, now.getTime());
    const ms = at ? Date.parse(at) : neverFirst ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY;
    return { at, ms, row };
  });
  datedRows.sort((left, right) => {
    if (left.ms !== right.ms) return left.ms < right.ms ? -1 : 1;
    return compareNames(left.row.name, right.row.name) || (left.row.id < right.row.id ? -1 : left.row.id > right.row.id ? 1 : 0);
  });
  const sorted = datedRows.map(({ row }) => row);
  const [first] = sorted;
  if (!first) return [];
  if (sorted.length === 1) return [sourceNeedRow(kind, first, now, person)];

  const dated = neverFirst ? datedRows[0] : datedRows.find(({ at }) => at) ?? datedRows[0];
  const when = whenOlderThanAWeek(dated?.at ?? null, now, person);
  return [{
    detail: needGroupNames(sorted.map(({ name }) => name), 2),
    id: `group:${kind}`,
    kind: "group",
    needKind: kind,
    items: sorted.map((row) => sourceNeedRow(kind, row, now, person)),
    name: needGroupLine(kind, sources.length, groupKnownStopped(sources.map(({ source }) => source))),
    syncNote: when ? homeOldestLine(when) : null,
  }];
}

function sourceListRank(source: PreparedSource): number {
  if (source.status.row === 11) {
    return 0;
  }
  if (source.status.row === 12) {
    return 1;
  }
  return 2;
}

function lastSyncTime({ source }: PreparedSource, now: number): number {
  const at = lastSuccessfulSync(source, now);
  return at ? Date.parse(at) || 0 : 0;
}

export function homeSummaryFeedback(summary: HomeSummaryRead): { warning: boolean; summaryError: boolean } {
  const projection = summary.status === "read" ? summary.value?.projection : undefined;
  return {
    warning: projection?.state === "failed" || (projection?.state === "stale" && Boolean(projection.last_error)),
    summaryError: summary.status === "failed",
  };
}

/** The apps the reads describe, grouped as the Apps section and the subtitle both show them. */
export function homeAppGroups(reads: HomeAppsReads, now: number): ProjectedApp[] {
  return reads.projectedApps ?? groupGrantAccessByApp(reads.appRegistrations ?? [], now);
}

/**
 * The apps the subtitle may name. The newest read is only known when every grant and trace was read: with a
 * failed read, or more grants or traces than the page holds, a newer read could be missing, so Home says nothing
 * about apps.
 */
export function homeActivityApps(reads: HomeAppsReads, now: number): ProjectedApp[] | null {
  return reads.grantsFailed || reads.grantsHaveMore || reads.tracesFailed || reads.tracesHaveMore ? null : homeAppGroups(reads, now);
}

/** `language` is the person's own, for the counts and dates Home writes. */
export function buildHomeViewModel(input: HomeInputs & { language: string }): HomeData {
  const { language } = input;
  // The zone every time on Home is worded in: the request's own, else the reported clock's, else its offset.
  const person: PersonDateSettings = { language, zone: input.zone ?? (input.clock ? zoneOfClock(input.clock) : input.offset ?? 0) };
  const sourceReadFailed = input.sourcePage.kind === "error";
  const preparedSources = sourceReadFailed ? [] : prepareSources(input.sourcePage.sources, input.now, input.hrefs, person, input.offset ?? undefined, input.updateReadyFor, input.viewerCanUpdateConnectors);
  const reads = input.apps.status === "read" ? input.apps.reads : null;
  const appGroups = reads === null ? [] : homeAppGroups(reads, input.now.getTime());
  const ownerClients = reads === null || reads.ownerClientsFailed ? [] : reads.ownerClients;
  const knownNames = appNamesByClientId([], ownerClients);
  for (const app of appGroups) {
    // Only a name an app really gave: a stand-in made from its address is never carried to a request.
    if (app.nameGiven === false) continue;
    for (const id of app.clientIds) {
      knownNames.set(id, app.name);
    }
  }
  // Rows 1–3 are archived, disconnected or never set up. The direction keeps
  // those states on the data-sources page rather than treating them as active.
  const activeSources = preparedSources.filter(
    (source) => source.status.row !== 1 && source.status.row !== 3,
  );
  const needingSources = preparedSources.filter((source) => source.status.needsYou);
  // "N data sources" counts connected data sources. An archived entry keeps records from a removed data source: its
  // records still count, the entry does not.
  const connectedSources = preparedSources.filter(({ source }) => countsAsConnectedSource(source));
  // Only what began needing the person in the last week leads Home; older needs are counted in one quiet line.
  const nowMs = input.now.getTime();
  const sourcesByAge = Map.groupBy(needingSources, (row) => isRecentNeed(needingSince(row.source, needKind(row)), nowMs));
  const recentSources = sourcesByAge.get(true) ?? [];
  const olderSources = sourcesByAge.get(false) ?? [];
  const recentApprovals = input.approvals.filter((approval) => isRecentNeed(approvalNeedingSince(approval), nowMs));
  const olderApprovalCount = input.approvals.length - recentApprovals.length;
  const sourceGroups = Map.groupBy(recentSources, needKind);
  const needsFor = (kind: HomeNeedKind) =>
    sourceNeedGroup(kind, sourceGroups.get(kind) ?? [], input.now, person);
  const approvals = oldestFirst(recentApprovals, (approval) => approval.created_at).map((approval) =>
    approvalRow(approval, input.now, input.hrefs, knownNames, person),
  );
  const needsInOrder = [
    ...needsFor("waiting"),
    ...approvals,
    ...NEED_ORDER.slice(1).flatMap(needsFor),
  ];
  const needs = needsInOrder.slice(0, HOME_NEEDS_LIMIT);
  const remainingNeeds = needsInOrder.slice(HOME_NEEDS_LIMIT);
  const remainingSources = remainingNeeds.reduce((sum, row) =>
    sum + (row.kind === "approval" ? 0 : row.kind === "group" ? row.items.length : 1), 0);

  const sortedDataSources = activeSources
    .filter((source) => !source.status.needsYou)
    .sort((left, right) =>
      sourceListRank(left) - sourceListRank(right) ||
      lastSyncTime(right, input.now.getTime()) - lastSyncTime(left, input.now.getTime()) ||
      compareNames(left.name, right.name)
    );
  const dataSources = sortedDataSources.slice(0, HOME_SOURCE_LIMIT).map((row) => {
    // Only reword an age: leave action, waiting and problem copy as-is.
    // Row words carry no full stop, and some dates have periods ("15. Nov. 2026").
    const hasCompoundAge = row.status.row === 19 && row.status.words.startsWith("Up to date · synced ");
    if (!hasCompoundAge && !/^(?:Synced|Last synced) [^·]+$/u.test(row.status.words)) return row;
    const age = sourceLastSyncAge(lastSuccessfulSync(row.source, input.now.getTime()), input.now.getTime(), person);
    if (!age) return row;
    return { ...row, status: {
      ...row.status,
      words: hasCompoundAge ? `Up to date · synced ${age.age}` : age.text,
    } };
  });
  const sourceReadComplete = input.sourcePage.kind === "ok" && !input.sourcePage.hasMore;
  // Use the destination's active rows so unfinished setup cannot change its count or leave it without a group.
  const canLinkInstallGroup = sourceReadComplete && input.sourcePage.sources.length <= CONNECTOR_SUMMARY_PAGE_SIZE &&
    olderSources.some((row) => needKind(row) === "install");
  const installGroupIds = new Set(canLinkInstallGroup
    ? input.sourcePage.sources.filter(isConnectorNotInstalled).filter((source) => {
        const row = toSourceInstanceView(source, { now: input.now });
        return isActiveSourceListRow(row) && row.statusWords.needsYou && row.needKind === "install";
      }).map((source) => source.connection_id)
    : []);
  const olderInstalls = olderSources.filter(({ id }) => installGroupIds.has(id)).length;
  const showInstallGroup = olderInstalls > 0 && installGroupIds.size > 1;
  const olderSourceCount = olderSources.length - (showInstallGroup ? olderInstalls : 0);
  const apps = reads === null || reads.grantsFailed ? [] : appGroups
    .filter((app) => app.state === "reading").map((app) => {
      const access = appAccessLines(app);
      const endSoon = appAccessEndingSoon(app, input.clock, input.now.getTime(), input.language);
      return {
        href: input.hrefs.grant(app.hrefId),
        id: app.hrefId,
        name: app.name,
        reads: reads?.projectedApps ? appReadsPhrase(app) : access.length === 1 ? access[0]! : appReadableSourceCount(appConnectionIds(app).size),
        lastRead: reads?.projectedApps && app.lastRead ? formatAppLastRead(app.lastRead, input.now.getTime(), person) : relativeWhen(app.lastRead, input.now, person),
        lastLooked: reads?.projectedApps && app.lastLooked ? formatAppLastRead(app.lastLooked, input.now.getTime(), person) : null,
        ...(endSoon ? { endSoon } : {}),
      };
    });
  const activeTokenCount = (reads?.ownerClients ?? []).reduce((sum, client) => sum + Math.max(0, client.active_token_count), 0);
  // More owner-made clients than one page is not a failure: show what was read
  // and link to the full list instead of a count that may be short.
  const tokenReadIncomplete = reads !== null && (reads.ownerClientsFailed || reads.ownerClientsHaveMore);
  const appError = reads !== null && (reads.grantsFailed || reads.tracesFailed || reads.ownerClientsFailed);
  // More Activity rows do not make the app-access list incomplete.
  const appsEmpty =
    reads !== null &&
    apps.length === 0 &&
    activeTokenCount === 0 &&
    !reads.grantsFailed &&
    !reads.grantsHaveMore &&
    !reads.tracesFailed &&
    !tokenReadIncomplete;
  const appsIncomplete = reads !== null && apps.length === 0 && (reads.grantsHaveMore || tokenReadIncomplete);
  const appsState: HomeAppsState = reads === null ? "not-read" : appError ? "failed" : appsEmpty ? "empty" : appsIncomplete ? "incomplete" : "some";
  const needsReadFailed = input.approvalsFailed;
  const needsReadIncomplete = needsReadFailed || input.approvalsHaveMore;
  // Older needs are folded out of `needs`, but they are still needs: Home is neither first run nor empty with one waiting.
  const anyNeed = needingSources.length + input.approvals.length > 0;
  const firstRun =
    sourceReadComplete &&
    preparedSources.length === 0 &&
    !anyNeed &&
    !needsReadIncomplete &&
    reads !== null &&
    apps.length === 0 &&
    activeTokenCount === 0 &&
    !appError &&
    !reads.grantsHaveMore &&
    !reads.tracesHaveMore;
  // A confirmed empty source list gets the add action on Today unless something needs attention.
  const noSources =
    !firstRun && sourceReadComplete && connectedSources.length === 0 && !anyNeed && !needsReadIncomplete;

  // A refreshing summary still carries the last known total; rebuilding,
  // stale, failed or unknown states do not.
  // The server counts connections in the same projection as records, so a
  // stale summary can say 0 while the full source list shows three. Without a
  // current summary, count the source list when it was read in full.
  const dataSourceTotal = sourceReadComplete ? connectedSources.length : null;
  const offset = input.offset ?? 0;
  const today = input.offset === null ? null : personDay(input.now.getTime(), offset);
  const syncedTodayCount = today === null ? null : connectedSources.filter((source) => {
    const at = lastSuccessfulSync(source.source, input.now.getTime());
    // A stamp inside the skew allowance counts as now, matching the "just now" age on Home.
    return at !== null && Number.isFinite(Date.parse(at)) && personDay(Math.min(Date.parse(at), input.now.getTime()), offset) === today;
  }).length;
  const dataSourceCount = dataSourceTotal === null ? null : formatCount(dataSourceTotal, language);
  const sourceCounts = preparedSources.map(({ source }) => sourceRecordCount(source).count);
  const recordTotal = sourceReadComplete && sourceCounts.every((count) => count !== null) ? sourceCounts.reduce<number>((sum, count) => sum + (count ?? 0), 0) : null;
  // Sizing hint only: stale counts are useful here; never reuse this for display.
  const summaryHint = input.summary?.record_count;
  const sourceHint = preparedSources.reduce((sum, { source }) => sum + (Number.isFinite(source.total_records) ? Math.max(0, source.total_records) : 0), 0);
  const placeholderTotal = typeof summaryHint === "number" && Number.isFinite(summaryHint) && (summaryHint > 0 || (summaryHint === 0 && input.summary?.projection?.state === "fresh"))
    ? summaryHint
    : sourceHint > 0 ? sourceHint : recordTotal;
  const subtitle = dataSourceTotal !== null && dataSourceTotal > 1
    ? [
        countWords(dataSourceTotal, { one: "data source", other: "data sources" }, language),
        recordTotal === null ? null : countWords(recordTotal, { one: "record", other: "records" }, language),
      ].filter(Boolean).join(" · ")
    : null;
  // A stale total with no error is the ordinary state after a sync: nothing
  // failed, and Home counts the source list itself. Only a failed rebuild, or a
  // stale total that carries an error, means the totals could not be checked.
  const summaryRead: HomeSummaryRead = input.summaryState === "not-read"
    ? { status: "not-read" }
    : input.summaryFailed
      ? { status: "failed" }
      : { status: "read", value: input.summary };
  const { warning, summaryError } = homeSummaryFeedback(summaryRead);

  const showMoreSources = !sourceReadFailed && (input.sourcePage.hasMore || sortedDataSources.length > HOME_SOURCE_LIMIT);
  const sourceTotalLink =
    sourceReadComplete && sortedDataSources.length > HOME_SOURCE_LIMIT
      ? `All ${countWords(connectedSources.length, { one: "data source", other: "data sources" }, language)}`
      : null;
  return {
    activeTokenCount: reads === null || tokenReadIncomplete ? null : activeTokenCount,
    allAppsHref: input.hrefs.grants,
    allAppsLink: reads !== null && !reads.grantsFailed && (reads.grantsHaveMore || apps.length > HOME_APP_LIMIT)
      ? homeAllApps(reads.grantsHaveMore ? null : apps.length) : null,
    allTokensLink: reads !== null && !reads.ownerClientsFailed && reads.ownerClientsHaveMore,
    apps,
    appsState,
    appsHref: input.hrefs.connect,
    dataSourceCount,
    dataSourceError: sourceReadFailed,
    partialSourceCount: input.sourcePage.kind === "ok" && input.sourcePage.hasMore ? input.sourcePage.sources.length : null,
    dataSources,
    deploymentHref: input.hrefs.deployment,
    firstRun,
    needs,
    needsError: needsReadFailed,
    needsMore: (!needsReadFailed && input.approvalsHaveMore) || remainingNeeds.some(row => row.kind === "approval"),
    moreSourceNeeds: remainingSources ? homeMoreNeeds(remainingSources, language) : null,
    needingSources,
    setupSourceCount: sortedDataSources.length + needingSources.length,
    needsVisible: needs.length > 0 || needsReadIncomplete,
    needsApps: !sourceReadFailed && preparedSources.length === 0,
    noSources,
    now: input.now.getTime(),
    sourcesSummary: sourceReadComplete
      ? homeSourcesSummary(connectedSources.length, syncedTodayCount, language)
      : null,
    sourcesEmptyLine: dataSources.length === 0 && !sourceReadFailed
      ? (firstRun || noSources ? NO_DATA_SOURCES_YET : sourcesEmptyLine({ needingSources, total: dataSourceTotal, language }))
      : null,
    offeredSources: (input.offeredSources ?? []).slice(0, 5).map((entry) => ({ iconId: entry.connectorKey, name: entry.displayName })),
    recordCount: recordTotal === null ? null : formatCount(recordTotal, language),
    recordPlaceholderRows: placeholderTotal === null ? 8 : Math.min(8, placeholderTotal),
    reloadHref: input.reloadHref,
    addSourceHref: input.hrefs.addSource,
    sourcesHref: input.hrefs.sources,
    showMoreSources,
    shownSourceCount: dataSources.length + needingSources.length,
    sourceTotalLink,
    subtitle,
    summaryError,
    serverUnreachable: input.serverUnreachable,
    // The server checks are the admin's to act on: a member's model carries
    // neither the headline nor the permission that would draw its link.
    serverChecksHeadline: input.viewerCanSeeServerChecks ? input.serverChecksHeadline ?? null : null,
    viewerCanSeeServerChecks: input.viewerCanSeeServerChecks === true,
    olderNeeds: showInstallGroup || olderSourceCount + olderApprovalCount > 0
      ? [
          ...(showInstallGroup ? [{ href: `${input.hrefs.sources}${INSTALL_NEED_LINK}`, line: needGroupLine("install", installGroupIds.size, false) }] : []),
          ...(olderSourceCount > 0 ? [{ href: `${input.hrefs.sources}#older-source-needs`, line: homeWaitingLongLine(olderSourceCount, 0, language) }] : []),
          ...(olderApprovalCount > 0 ? [{ href: input.hrefs.grants, line: homeWaitingLongLine(0, olderApprovalCount, language) }] : []),
        ]
      : null,
    tokensHref: input.hrefs.deploymentTokens,
    warning,
  };
}
