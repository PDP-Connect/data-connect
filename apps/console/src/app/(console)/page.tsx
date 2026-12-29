import { productPageNames } from "@pdpp/display/product-words";
import { BoundedLoading } from "./components/bounded-loading.tsx";
import { NEEDS_YOU } from "@pdpp/display/standing-words";
import { Suspense, type CSSProperties } from "react";
import { RowGroup } from "./components/row.tsx";
import "./home-records.css";
import { cookies, headers } from "next/headers";
import { ConnectorMark } from "./components/connector-mark.tsx";
import { HomeSetup } from "./components/views/home-setup.tsx";
import { needsHomeSetup } from "./components/views/setup-state.ts";
import { HOME_RECORD_SAMPLE, homeTodayRecords, NewRecords } from "./components/views/new-records.tsx";
import { homeActivityLine } from "./components/views/home-activity.ts";
import { presentTimelineRecords } from "@pdpp/operator-ui/explore/explore-data-assembler";
import { loadHomeSourcePages } from "./lib/home-source-pages.ts";
import { historySourcesOf } from "./history/source-names.ts";
import { groupFullAccess, loadFullAccess } from "./apps/full-access.ts";
import { loadApps } from "./apps/load-apps.ts";
import type { AppAccess as ProjectedApp } from "./apps/app-access.ts";
import { DayCut } from "./history/day-cut-client.tsx";
import { readPersonDateSettings, readPersonLanguage } from "./history/server-day.ts";
import { DAY_COOKIE, TIME_ZONE_COOKIE, personOffsetAt, reportedPersonClock, type PersonZone } from "./history/day-cut.ts";
import type { PersonDateSettings } from "./history/person-date-context.tsx";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { dashboardRoutes } from "@pdpp/operator-ui/components/views/routes";
import { RecordroomShellWithPalette } from "@/app/(console)/components/recordroom-shell-with-palette.tsx";
import { dismissSignInHelpNoticeAction } from "./settings/sign-in-help/sign-in-help-actions.ts";
import { loadSignInHelp } from "./settings/sign-in-help/sign-in-help-data.ts";
import { SignInHelpNotice } from "./settings/sign-in-help/sign-in-help-notice.tsx";
import { noticeSentence } from "./settings/sign-in-help/sign-in-help-words.ts";
import { personDate } from "./history/day-cut.ts";
import { COULD_NOT_LOAD_PAGE, parseConnectorSummaryPageState } from "./components/connector-summary-pager.ts";
import { ListPage } from "./components/page-kinds.tsx";
import { AppsBlock, AppsPending, HomeSummaryFeedback, StandingOverview } from "./components/views/standing-overview.tsx";
import { getWebPushConfig, listWebPushSubscriptions } from "./lib/ref-client.ts";
import { WebPushSettings } from "./components/web-push-settings.tsx";
import { TryAgain } from "./components/try-again.tsx";
import {
  buildHomeViewModel,
  APPS_NOT_READ,
  TODAY_CHOICES_UNAVAILABLE,
  homeHasVisibleSource,
  homeActivityApps,
  homeSummaryFeedback,
  type HomeSummaryRead,
  type HomeAppsReads,
  type HomeHrefs,
  type HomeInputs,
  type HomeReads,
} from "./components/views/standing-view-model.ts";
import { rethrowControlFlow } from "./lib/control-flow.ts";
import { readIsInvitedPerson } from "./settings/admin-page-guard.ts";
import { StayOnNotice } from "./settings/stay-on-notice.tsx";
import { liveDashboardDataSource } from "./lib/data-source.ts";
import { readAddSourceCatalog } from "./sources/add/add-source-catalog-read.ts";
import { readUpdateReadyFor } from "./sources/update-ready-for.ts";
import { personMayChangeInstall } from "./settings/owner-sessions-data.ts";
import { withDistinctMarks } from "./lib/resolve-connector-icon.ts";
import { buildAddSourceList, offeredToEveryone } from "./sources/add/add-source-list-model.ts";
import { ReferenceServerUnreachableError } from "./lib/owner-token.ts";
import { readTodayKindChoices } from "./lib/show-on-today.ts";
import { extractReadinessInputs } from "./components/deployment-readiness-rows.ts";
import { observedServerAddress, serverReadinessHeadline } from "./deployment/plain-checks.ts";
import { todayHomeInputs, type HiddenTodayKind } from "./lib/today-choices.ts";
import {
  type DatasetSummary,
  type AppAccess,
  listAppAccess,
  type ListResponse,
  listOwnerIssuedClients,
  type OwnerIssuedClient,
  type PendingApproval,
  type RefConnectorSummary,
  type TraceSummary,
} from "./lib/ref-client.ts";

export const dynamic = "force-dynamic";
export const metadata = { title: productPageNames.home };

const HREFS: HomeHrefs = {
  addSource: "/sources/add",
  approval: (id) => `/apps/approvals/${encodeURIComponent(id)}`,
  connect: "/connect",
  deployment: dashboardRoutes.section.deployment,
  deploymentTokens: dashboardRoutes.section.deploymentTokens,
  grant: (id) => dashboardRoutes.grant(id),
  grants: dashboardRoutes.section.grants,
  source: (id) => dashboardRoutes.connector(id),
  sources: dashboardRoutes.section.records,
};

interface SafeRead<T> {
  unreachable?: boolean;
  issue: string | null;
  value: T;
}

/** Run a read, re-throwing control flow and retaining a safe fallback on data errors. */
async function safeRead<T>(issue: string, fn: () => Promise<T>, fallback: T): Promise<SafeRead<T>> {
  try {
    return { issue: null, value: await fn() };
  } catch (err) {
    rethrowControlFlow(err);
    return { issue, unreachable: err instanceof ReferenceServerUnreachableError, value: fallback };
  }
}

function reloadHref(params: Record<string, string | string[] | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, raw] of Object.entries(params)) {
    const values = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw];
    for (const value of values) search.append(key, value);
  }
  const query = search.toString();
  return query ? `/?${query}` : "/";
}

function listFallback<T>(): ListResponse<T> {
  return { data: [], has_more: false, object: "list" };
}

async function WaitingSyncNotificationOffer() {
  // An optional offer can never keep Needs you from rendering.
  const [config, devices] = await Promise.all([
    getWebPushConfig().catch(() => null),
    listWebPushSubscriptions().catch(() => null),
  ]);
  return config?.enabled && devices ? <WebPushSettings config={config} subscriptions={devices.data} offerOnWait /> : null;
}

async function readHomeApps(
  ds: typeof liveDashboardDataSource,
  approvals: Promise<ListResponse<PendingApproval>>,
): Promise<HomeAppsReads> {
  // One read each: loadApps takes the access list and approvals this page already started.
  const appAccess = listAppAccess();
  const clientsRead = listOwnerIssuedClients();
  const [grants, traces, ownerClients, projectedApps, full] = await Promise.all([
    safeRead("grants", () => appAccess, listFallback<AppAccess>()),
    safeRead("traces", () => ds.listTraces({ limit: 6 }), listFallback<TraceSummary>()),
    safeRead("owner_clients", () => clientsRead, listFallback<OwnerIssuedClient>()),
    safeRead("apps", async () => (await loadApps(undefined, { appAccess, approvals })).apps, [] as ProjectedApp[]),
    loadFullAccess(undefined, clientsRead),
  ]);
  return {
    // The rows Apps lists under Full access, by the same rules; a check that did not finish gives no number.
    fullAccessCount: full.incomplete || projectedApps.issue !== null ? null : groupFullAccess(full.apps, projectedApps.value).rows.length,
    appRegistrations: grants.value.data,
    grantsFailed: grants.issue !== null || projectedApps.issue !== null,
    grantsHaveMore: grants.value.has_more,
    ownerClients: ownerClients.value.data,
    ownerClientsFailed: ownerClients.issue !== null,
    ownerClientsHaveMore: ownerClients.value.has_more,
    projectedApps: projectedApps.value,
    traces: traces.value.data,
    tracesFailed: traces.issue !== null,
    tracesHaveMore: traces.value.has_more,
  };
}

type DatasetRead = SafeRead<DatasetSummary | null>;
type HomeContext = {
  inputs: HomeInputs;
  notice?: string;
  apps: Promise<HomeAppsReads> | null;
  summaryRead?: Promise<DatasetRead>;
};

async function loadHomeInputs(params: Record<string, string | string[] | undefined>): Promise<HomeContext> {
  const ds = liveDashboardDataSource;
  const pageState = parseConnectorSummaryPageState(params);
  const approvalsRead = ds.listPendingApprovals();
  // Started with the reads below, awaited only where a statement needs it.
  const apps = readHomeApps(ds, approvalsRead);
  void apps.catch(() => {});
  const summaryRead = safeRead<DatasetSummary | null>("dataset_summary", () => ds.getDatasetSummary(), null);
  // Observe errors while waiting on other reads, but leave the original rejection
  // for the server boundary that eventually awaits it (including Next control flow).
  void summaryRead.catch(() => {});
  const [approvals, sourcePage] = await Promise.all([
    safeRead("approvals", () => approvalsRead, listFallback<PendingApproval>()),
    safeRead(
      "source_page",
      () =>
        loadHomeSourcePages(pageState, (opts) =>
          ds.listConnectorSummaries({ ...opts, includeFleetHealth: false, sourcesVisibility: true }),
        ),
      { kind: "error" as const, message: COULD_NOT_LOAD_PAGE },
    ),
  ]);

  const sourceResult = sourcePage.value;
  const sourceRead: HomeReads["sourcePage"] =
    sourcePage.issue !== null || sourceResult.kind !== "ok"
      ? {
          error: sourceResult.kind !== "ok" ? sourceResult.message : undefined,
          hasMore: false,
          kind: "error",
          sources: [],
        }
      : {
          // A page reached through an old Home cursor is still only part of the inventory.
          hasMore: sourceResult.hasMore || Boolean(pageState.cursor),
          kind: "ok",
          sources: [...sourceResult.items] as RefConnectorSummary[],
        };

  const common = {
    apps: APPS_NOT_READ,
    approvals: approvals.value.data,
    approvalsFailed: approvals.issue !== null,
    approvalsHaveMore: approvals.value.has_more,
    sourcePage: sourceRead,
  };
  const now = new Date();
  const deferSummary = approvals.issue === null && sourceRead.kind === "ok" && homeHasVisibleSource(sourceRead.sources, now.getTime());
  const reads: HomeReads = deferSummary ? { ...common, summaryState: "not-read" } : await summaryRead.then((summary) => ({
    ...common,
    summary: summary.value,
    summaryFailed: summary.issue !== null,
    // The source read reports "unreachable" as a result, not a throw: the loader catches the failed read.
    serverUnreachable: summary.unreachable === true && approvals.unreachable === true && (sourcePage.unreachable === true || sourceResult.kind === "unreachable"),
  }));

  // One admin read: updating connectors for everyone and acting on the
  // server checks are both the admin's, so both gates take its answer.
  const isAdmin = await personMayChangeInstall();
  return {
    apps,
    ...(deferSummary ? { summaryRead } : {}),
    inputs: {
      ...reads,
      hrefs: HREFS,
      now,
      reloadHref: reloadHref(params),
      updateReadyFor: await readUpdateReadyFor(sourceRead.sources, () => readAddSourceCatalog({ withAccounts: false, withAutoUpdate: true })),
      viewerCanUpdateConnectors: isAdmin,
      viewerCanSeeServerChecks: isAdmin,
    },
  };
}

type HomeTimeline = { kind: "data"; read: SafeRead<Awaited<ReturnType<typeof liveDashboardDataSource.listExploreTimeline>> | null> } | { kind: "error"; error: unknown };

/** What the newest-records read settled to; the records section and the subtitle both read it, so the page asks once. */
type HomeRecordsRead =
  | { kind: "choices-unavailable" }
  | { kind: "ready"; entries: Awaited<ReturnType<typeof presentTimelineRecords>>; failed: boolean; hasMore: boolean; hiddenKinds: readonly HiddenTodayKind[] };

async function readHomeRecords(timeline: Promise<HomeTimeline>, sources: HomeInputs["sourcePage"]["sources"], formatSourceDate: (date: string) => string): Promise<HomeRecordsRead> {
  const [choices, settled] = await Promise.all([readTodayKindChoices(), timeline]);
  const today = todayHomeInputs(choices);
  if (today.todayChoicesUnavailable) return { kind: "choices-unavailable" };
  if (settled.kind === "error") throw settled.error;
  const page = settled.read.value;
  const recent = page === null ? { value: [], issue: settled.read.issue }
    : await safeRead("recent_records", () => presentTimelineRecords(page.data, sources, liveDashboardDataSource, formatSourceDate), []);
  return { kind: "ready", entries: recent.value, failed: recent.issue !== null, hasMore: page?.has_more ?? false, hiddenKinds: today.hiddenTodayKinds };
}

function HomeRecentRecords({ read, sources, language, now, timezoneOffset, timeZone }: { read: Extract<HomeRecordsRead, { kind: "ready" }>; sources: ReturnType<typeof historySourcesOf>; language: string; now: number; timezoneOffset: number | null; timeZone?: string }) {
  return <NewRecords entries={read.entries} failed={read.failed} hiddenKinds={read.hiddenKinds} language={language} now={now} sources={sources} timezoneOffset={timezoneOffset} timeZone={timeZone} />;
}

/** The Apps section, rendered once its reads finish. Home's first paint does not wait for it. */
async function HomeApps({ apps, inputs, language, zone, offset, clock }: { apps: Promise<HomeAppsReads>; inputs: HomeInputs; language: string; zone: PersonZone; offset: number | null; clock: ReturnType<typeof reportedPersonClock> }) {
  return <AppsBlock data={buildHomeViewModel({ ...inputs, apps: { status: "read", reads: await apps }, language, zone, offset, clock })} />;
}

async function HomeOfferedSources() {
  const offered = await safeRead(
    "offered_sources",
    async () => withDistinctMarks(offeredToEveryone(buildAddSourceList(await readAddSourceCatalog({ withAccounts: false }))), 5),
    [],
  );
  if (offered.value.length === 0) { return null; }
  return <div className="rr-g-buttons">{offered.value.map((source) => <ConnectorMark key={source.connectorKey} connectorId={source.connectorKey} name={source.displayName} />)}</div>;
}

async function HomeSummaryRegion({ read, deploymentHref, reloadHref }: {
  read: Promise<DatasetRead>;
  deploymentHref: string;
  reloadHref: string;
}) {
  const result = await read;
  const summary: HomeSummaryRead = result.issue === null
    ? { status: "read", value: result.value }
    : { status: "failed" };
  return <HomeSummaryFeedback data={{ ...homeSummaryFeedback(summary), deploymentHref, reloadHref }} />;
}

function HomePending() {
  return <ListPage id="home-pending" title={productPageNames.home}>
    <BoundedLoading>
      <p className="rr-g-second" role="status">Checking today’s overview…</p>
      <div className="rr-g-split">
        <div className="rr-g-split__lead">
          <RowGroup label={NEEDS_YOU}><p aria-busy="true" className="rr-g-group__note">Checking what needs your attention…</p></RowGroup>
          <RowGroup label="New in your data"><p aria-busy="true" className="rr-g-group__note">Checking recent records…</p></RowGroup>
        </div>
        <div className="rr-g-split__aside">
          <RowGroup label="Apps that can read your data"><p aria-busy="true" className="rr-g-group__note">Checking app access…</p></RowGroup>
        </div>
        <div className="rr-g-split__rest">
          <RowGroup label="Data sources"><p aria-busy="true" className="rr-g-group__note">Checking data sources…</p></RowGroup>
        </div>
      </div>
    </BoundedLoading>
  </ListPage>;
}

function RecordsPending({ rows }: { rows: number }) {
  return <BoundedLoading><div aria-busy="true" className={rows > 0 ? "rr-home-records__pending" : undefined} style={{ "--home-record-rows": rows } as CSSProperties}>
    <RowGroup label="New in your data" action={<a href="/explore">Explore</a>}>
      {rows === 0 ? <p className="rr-g-second" role="status">Loading recent records…</p> : null}
    </RowGroup>
  </div></BoundedLoading>;
}

async function HomeRecordsRegion({ records, sources, now, timezoneOffset, timeZone }: {
  records: Promise<HomeRecordsRead>;
  sources: ReturnType<typeof historySourcesOf>;
  now: number;
  timezoneOffset: number | null;
  timeZone?: string;
}) {
  const [read, language] = await Promise.all([records, readPersonLanguage()]);
  if (read.kind === "choices-unavailable") {
    return <RowGroup><p className="rr-g-group__note">{TODAY_CHOICES_UNAVAILABLE}</p><TryAgain /></RowGroup>;
  }
  return <HomeRecentRecords read={read} sources={sources} language={language} now={now} timezoneOffset={timezoneOffset} timeZone={timeZone} />;
}

/**
 * Home's subtitle, in its own boundary: it needs the apps and the newest records, both slower than the first
 * heading, so it streams in after them and never holds the first paint. Until then the counts stand in, and any
 * read that failed leaves them.
 */
async function HomeActivityLine({ apps, records, counts, now, offset, clock, person }: {
  apps: Promise<HomeAppsReads> | null;
  records: Promise<HomeRecordsRead> | null;
  counts: string | null;
  now: number;
  offset: number | null;
  clock: ReturnType<typeof reportedPersonClock>;
  person: PersonDateSettings;
}) {
  const [appsRead, recordsRead] = await Promise.all([apps?.catch(() => null) ?? null, records?.catch(() => null) ?? null]);
  const appGroups = appsRead === null ? null : homeActivityApps(appsRead, now);
  const today = recordsRead?.kind === "ready" && !recordsRead.failed
    ? homeTodayRecords(recordsRead.entries, { offset, timeZone: clock?.timeZone, hiddenKinds: recordsRead.hiddenKinds, hasMore: recordsRead.hasMore, now })
    : null;
  return <>{homeActivityLine({ apps: appGroups, records: today, counts, now, offset, clock, person })}</>;
}

/** "The sign-in help link Sam made was used…": shown after a help link was used, until dismissed. Home does not wait for it. */
async function HomeSignInHelpNotice() {
  const [signInHelp, dateSettings] = await Promise.all([loadSignInHelp(), readPersonDateSettings()]);
  if (!signInHelp?.notice) return null;
  const date = personDate(signInHelp.notice.usedAt * 1000, dateSettings.zone, dateSettings.language);
  return <SignInHelpNotice dismiss={dismissSignInHelpNoticeAction} sentence={noticeSentence(signInHelp.notice.helperName, date)} />;
}

/**
 * The Troubleshooting headline, read only when Home's empty state would say
 * nothing needs the person. A failed diagnostics read is unknown, not ready:
 * the caller leaves the headline null and Home uses the checking words.
 */
async function readServerChecksHeadline(language: string): Promise<string | null> {
  const result = await safeRead("server_checks", () => liveDashboardDataSource.getDeploymentDiagnostics(), null);
  if (result.issue !== null || result.value === null) return null;
  const requestHeaders = await headers();
  const host = requestHeaders.get("x-forwarded-host") ?? requestHeaders.get("host");
  const address = observedServerAddress(requestHeaders.get("x-forwarded-proto"), host);
  return serverReadinessHeadline(extractReadinessInputs(result.value), address, language);
}

async function HomeBody({ contextRead, timeline, day, timeZone, skipped }: {
  contextRead: Promise<HomeContext>;
  timeline: Promise<HomeTimeline>;
  day?: string;
  timeZone?: string;
  skipped: boolean;
}) {
  const { inputs: standingInputs, notice, apps: appsRead, summaryRead } = await contextRead;
  const { language, zone } = await readPersonDateSettings();
  const clock = reportedPersonClock(day, timeZone);
  const offset = clock ? personOffsetAt(standingInputs.now.getTime(), clock) : null;
  const timezoneOffset = offset === null ? null : -offset;
  let inputs = standingInputs;
  let data = buildHomeViewModel({ ...inputs, language, zone, offset, clock });
  // Apps arrive after the first paint unless what Home says about first run or setup depends on them.
  const appsAfterPaint = appsRead !== null && !data.needsApps;
  if (appsRead !== null && !appsAfterPaint) {
    inputs = { ...inputs, apps: { status: "read", reads: await appsRead } };
    data = buildHomeViewModel({ ...inputs, language, zone, offset, clock });
  }
  // Decided from what is known at first paint: with a data source Home is the page below, whether or not apps have been read.
  const setup = !skipped && needsHomeSetup({
    noSources: data.firstRun || data.noSources,
    known: !data.dataSourceError && data.appsState !== "failed" && !data.summaryError,
  });
  // Setup words the first step for someone invited to a server another person runs. A failed role read is the
  // error page: it never words Home for an invited person or for an administrator by guess.
  const invited = setup && await readIsInvitedPerson("/");
  // The empty state says nothing needs the person only when the server checks
  // pass, so read that headline before drawing it. Other Home states make no
  // readiness claim and do not pay for the diagnostics read. A member cannot
  // act on the server checks, so Home neither reads nor shows them the headline.
  if (!setup && (data.firstRun || data.noSources) && !data.needsVisible && inputs.viewerCanSeeServerChecks) {
    inputs = { ...inputs, serverChecksHeadline: await readServerChecksHeadline(language) };
    data = buildHomeViewModel({ ...inputs, language, zone, offset, clock });
  }
  const showsRecords = !notice && !data.firstRun && !data.noSources;
  // Started once the source list is known (record labels need it); the records section and the subtitle share it.
  const formatSourceDate = (date: string) => personDate(date, zone, language, inputs.now.getTime());
  const recordsRead = showsRecords ? readHomeRecords(timeline, inputs.sourcePage.sources, formatSourceDate) : null;
  void recordsRead?.catch(() => {});
  const recordsSlot = recordsRead === null ? undefined : (
    <div className="rr-g-group rr-home-records">
      <Suspense fallback={<RecordsPending rows={data.recordPlaceholderRows} />}>
        <HomeRecordsRegion records={recordsRead} sources={historySourcesOf(inputs.sourcePage.sources, formatSourceDate)} now={inputs.now.getTime()} timezoneOffset={timezoneOffset} timeZone={clock?.timeZone} />
      </Suspense>
    </div>
  );
  const activitySlot = setup || notice ? undefined : (
    <Suspense fallback={data.subtitle ?? <BoundedLoading inline><span aria-busy="true">Checking recent activity…</span></BoundedLoading>}>
      <HomeActivityLine apps={appsRead} records={recordsRead} counts={data.subtitle} now={inputs.now.getTime()} offset={offset} clock={clock} person={{ language, zone }} />
    </Suspense>
  );
  return <>
    <DayCut />
    <StayOnNotice />
    {notice ? null : <Suspense fallback={null}><HomeSignInHelpNotice /></Suspense>}
    {setup ? <HomeSetup data={data} invited={invited} offeredSourcesSlot={notice ? undefined : <Suspense fallback={null}><HomeOfferedSources /></Suspense>} /> : <StandingOverview data={data} notificationOffer={<Suspense fallback={null}><WaitingSyncNotificationOffer /></Suspense>} language={language} notice={notice} recordsSlot={recordsSlot} activitySlot={activitySlot} summarySlot={summaryRead ? <Suspense fallback={null}><HomeSummaryRegion read={summaryRead} deploymentHref={data.deploymentHref} reloadHref={data.reloadHref} /></Suspense> : undefined} appsSlot={appsAfterPaint ? <Suspense fallback={<AppsPending />}><HomeApps apps={appsRead!} inputs={inputs} language={language} zone={zone} offset={offset} clock={clock} /></Suspense> : undefined} now={inputs.now.getTime()} timezoneOffset={timezoneOffset} timeZone={clock?.timeZone} />}
  </>;
}

export default async function DashboardPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const demoValue = typeof params.demo === "string" ? params.demo : undefined;
  const development = process.env.NODE_ENV !== "production";
  const demoInputs = development ? demoValue : undefined;
  const timeline: Promise<HomeTimeline> = demoInputs ? Promise.resolve({ kind: "data", read: { value: null, issue: null } })
    : safeRead<Awaited<ReturnType<typeof liveDashboardDataSource.listExploreTimeline>> | null>("recent_records", () => liveDashboardDataSource.listExploreTimeline({ limit: HOME_RECORD_SAMPLE + 1 }), null)
      .then(read => ({ kind: "data" as const, read }), error => ({ kind: "error" as const, error }));
  const contextRead = (async () => {
    if (demoInputs) {
      const { buildDemoInputs, isDemoScenario } = await import("./components/views/standing-demo-data.ts");
      const scenario = isDemoScenario(demoInputs) ? demoInputs : "calm";
      return { inputs: buildDemoInputs(scenario, HREFS), notice: `Seeded demo · ${scenario} state · fictional data`, apps: null };
    }
    return { ...(await loadHomeInputs(params)), notice: undefined };
  })() as Promise<HomeContext>;
  const cookieStore = await cookies();
  return <RecordroomShellWithPalette>
    <Suspense fallback={<HomePending />}>
      <HomeBody
        contextRead={contextRead}
        day={cookieStore.get(DAY_COOKIE)?.value}
        timeZone={cookieStore.get(TIME_ZONE_COOKIE)?.value}
        skipped={cookieStore.get("dc-setup-skipped")?.value === "1"}
        timeline={timeline}
      />
    </Suspense>
  </RecordroomShellWithPalette>;
}
