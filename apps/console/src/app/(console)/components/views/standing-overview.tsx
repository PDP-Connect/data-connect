import { BoundedLoading } from "../bounded-loading.tsx";
import { formatCount } from "@pdpp/display/plain-words";
import { productPageNames } from "@pdpp/display/product-words";
import { NEEDS_YOU, needsYouOf } from "@pdpp/display/standing-words";
import { Suspense, type ComponentProps, type ReactNode } from "react";
import { SourceName } from "../../../../components/source-name.tsx";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { buttonClass } from "../button.tsx";
import { Text } from "@pdpp/brand-react";
import "@pdpp/brand-react/components.css";
import Link from "next/link";
import { ConnectorMark } from "../connector-mark.tsx";
import { NewRecords } from "./new-records.tsx";
import type { ExplorerFeedEntry } from "@pdpp/operator-ui/components/views/explorer-utils";
import { NeedActionLink, NeedListRow, NeedsYou, type NeedEntry } from "../needs-you.tsx";

import { Row, RowGroup } from "../row.tsx";
import { sourceRecordCountLabel } from "../../lib/source-record-count.ts";
import { ListPage } from "../page-kinds.tsx";
import { appHomeReadingLine, NO_APP_CAN_READ_YET } from "../../apps/app-access-words.ts";
import { SourceStatusText } from "../source-status-text.tsx";
import { activePendingCodeRunId } from "../../lib/source-status-words.ts";
import type { PendingRunCode } from "../../syncs/[runId]/pending-run-code.tsx";
import { FailureNotice } from "../failure-notice.tsx";
import { TryAgainLink } from "../try-again.tsx";
import { HOME_SUMMARY_NOT_LOADED, HOME_SUMMARY_NOT_UPDATED, homeFullAccessLine } from "./home-copy.ts";
import type { HistorySource } from "../../history/source-names.ts";
import { connectorInstanceIdForConnection } from "../../sources/connection-id.ts";
import { HomeNeedSync } from "./home-need-sync.tsx";
import { HOME_APP_LIMIT, TODAY_CHOICES_UNAVAILABLE, type HomeData, type HomeNeedItem, type HomeNeedRow, type HomeSourceRow } from "./standing-view-model.ts";
import { CHECKING_DATACONNECT, EVERYTHING_WORKING } from "../../deployment/plain-checks.ts";

const SECOND_LINE = "rr-g-text-small text-muted-foreground";

function LogoTile({ iconId, name, size = "small" }: { iconId: string; name: string; size?: "large" | "small" }) {
  return <ConnectorMark connectorId={iconId} name={name} tileSize={size === "large" ? "subject" : "list"} />;
}


function PageWarning({ href }: { href: string }) {
  return (
    <Text as="p" className="rr-g-text-small mb-5 text-muted-foreground">
      DataConnect could not check the record totals, so they may be out of date.{" "}
      <Link
        className="text-primary underline-offset-4 hover:underline"
        href={href}
      >
        Check server status
      </Link>
      .
    </Text>
  );
}

function ReadFailure({ href, message }: { href: string; message: string }) {
  return <FailureNotice retry={<TryAgainLink href={href} />}>{message}</FailureNotice>;
}

// Loaded only when a source is waiting for a code: the code step reads the run on the server, and the
// tests that render Home outside Next never show one.
async function HomePendingRunCode(props: ComponentProps<typeof PendingRunCode>) {
  const { PendingRunCode: CodeStep } = await import("../../syncs/[runId]/pending-run-code.tsx");
  return <CodeStep {...props} inNeedsRow />;
}

export function HomeSummaryFeedback({ data }: { data: Pick<HomeData, "warning" | "summaryError" | "summaryShown" | "deploymentHref" | "reloadHref"> }) {
  return <>
    {/* A failed summary read says so once, in its own notice; the totals warning is only for a summary that did load. */}
    {data.warning && !data.summaryError ? <PageWarning href={data.deploymentHref} /> : null}
    {data.summaryError && data.summaryShown ? <p className="rr-g-second">{HOME_SUMMARY_NOT_UPDATED} <Link className="text-primary underline-offset-4 hover:underline" href={data.reloadHref}>Try again</Link></p> : data.summaryError ? <ReadFailure href={data.reloadHref} message={HOME_SUMMARY_NOT_LOADED} /> : null}
  </>;
}

function HomeNeedItemRow({ need, notificationOffer }: { need: HomeNeedItem; notificationOffer?: ReactNode }) {
  const second = need.status && need.source ? (
    <span data-source-id={need.source.connection_id} data-status-row={need.status.row}>
      <SourceStatusText status={need.status} />
    </span>
  ) : need.detail;
  const codeRunId = need.source ? activePendingCodeRunId(need.source) : null;
  const action = need.status?.action;
  const actionLink = need.actionLabel ? <NeedActionLink href={need.actionHref} label={need.actionLabel === "Review" ? need.reviewLabel ?? `Review ${need.name}` : undefined}>{need.actionLabel}</NeedActionLink> : null;
  const { identity } = need;
  return (
    <NeedListRow>
      <Row
        mark={<LogoTile iconId={need.iconId} name={need.name} />}
        name={need.heading ?? (need.kind === "approval" ? `${need.name} is asking to read your data` : <SourceName value={need.name} />)}
        second={<>{second}
          {identity?.summary ? <span className="rr-g-need-note"><bdi>{identity.summary}</bdi></span> : null}
          {identity?.warning ? <span className="rr-g-need-note">{identity.warning}</span> : null}
          {need.syncNote ? <span className="rr-g-need-note">{need.syncNote}</span> : null}</>}
      />
      {codeRunId && need.source ? <div className="rr-g-need-action"><Suspense fallback={actionLink}>
        <HomePendingRunCode connectionId={connectorInstanceIdForConnection(need.source)} fallback={actionLink} runId={codeRunId} />
      </Suspense></div> : need.source && action?.kind === "sync_now" ? (
        <HomeNeedSync
          connectionId={connectorInstanceIdForConnection(need.source)}
          connectorId={need.source.connector_id}
          displayName={need.name}
          label={action.label}
          retryOlderItems={action.retryOlderItems}
        />
      ) : actionLink}
      {notificationOffer}
    </NeedListRow>
  );
}

/** A group can be opened; a single item needs a real visible action. */
function hasHomeNeedAction(need: HomeNeedRow): boolean {
  return need.kind === "group" || Boolean(need.actionLabel || (need.source && activePendingCodeRunId(need.source)));
}

function homeNeedEntry(need: HomeNeedRow, offerId: string | undefined, offer: ReactNode): NeedEntry {
  if (need.kind !== "group") {
    return { id: need.id, hasAction: hasHomeNeedAction(need), row: <HomeNeedItemRow need={need} notificationOffer={need.id === offerId ? offer : null} /> };
  }
  return {
    id: need.id,
    kind: need.needKind,
    name: need.name,
    names: need.detail,
    links: need.items.map((item) => ({ name: item.name, href: item.href })),
    nameLimit: 2,
    note: need.syncNote,
    items: need.items.map((item) => ({ id: item.id, row: <HomeNeedItemRow need={item} notificationOffer={item.id === offerId ? offer : null} /> })),
  };
}

export function NeedsBlock({ data, notificationOffer, allowPrimary }: { data: HomeData; notificationOffer?: ReactNode; allowPrimary?: boolean }) {
  if (!data.needsVisible) return null;
  const firstWaiting = data.needs.flatMap((need) => need.kind === "group" ? need.items : [need])
    .find((item) => item.kind === "waiting_sync");

  return (
    <NeedsYou allowPrimary={allowPrimary ?? true} entries={data.needs.map((need) => homeNeedEntry(need, firstWaiting?.id, notificationOffer))} id="home-needs-heading" label={NEEDS_YOU}>
      {data.needsError ? <ReadFailure href={data.reloadHref} message="Couldn’t check what needs your attention." /> : null}
      {data.moreSourceNeeds ? (
        <Link className="rr-g-second" href={data.sourcesHref}>{data.moreSourceNeeds}</Link>
      ) : null}
      {data.needsMore ? (
        <Link className="rr-g-second" href={data.allAppsHref}>All apps</Link>
      ) : null}
    </NeedsYou>
  );
}

function DataSourceRow({ source }: { source: HomeSourceRow }) {
  return <Row href={source.href} name={<SourceName value={source.name} />} mark={<LogoTile iconId={source.source.connector_id} name={source.name} />}
    second={<span data-source-id={source.source.connection_id} data-status-row={source.status.row}><SourceStatusText status={source.status} /></span>}
    time={sourceRecordCountLabel(source.source)} />;
}

function DataSourcesBlock({ data, language }: { data: HomeData; language: string }) {
  return (
    <RowGroup label="Data sources" action={data.firstRun || data.noSources ? undefined : <Link href={data.addSourceHref}>Add a data source</Link>}>

      {data.dataSourceError ? <ReadFailure href={data.reloadHref} message="Couldn’t load data sources." /> : null}
      {!data.dataSourceError && data.dataSources.length > 0 ? (
        <div>
          {data.dataSources.map((source) => (
            <DataSourceRow key={source.id} source={source} />
          ))}
        </div>
      ) : null}
      {data.sourcesEmptyLine ? (
        <Text as="p" className={SECOND_LINE}>
          {data.sourcesEmptyLine}
        </Text>
      ) : null}
      {data.sourceTotalLink ? (
        <div className="border-border/70 border-t py-3">
          <Link
            className="rr-g-text-body text-primary tabular-nums underline-offset-4 hover:underline"
            href={data.sourcesHref}
          >
            {data.sourceTotalLink}
          </Link>
        </div>
      ) : data.showMoreSources ? (
        <div className="flex flex-wrap items-center justify-between gap-2 border-border/70 border-t py-3">
          <Text as="p" className={`${SECOND_LINE} tabular-nums`}>
            Showing {formatCount(data.shownSourceCount, language)} of your data sources.
          </Text>
          <Link
            className="rr-g-text-body text-primary underline-offset-4 hover:underline"
            href={data.sourcesHref}
          >
            All data sources
          </Link>
        </div>
      ) : null}
    </RowGroup>
  );
}

/** While something needs the person, the sources list would show a second, different problem list; one line points to it. */
function SourcesSummary({ data, language }: { data: HomeData; language: string }) {
  // One row stands in for the list only when the list is complete: a partial check keeps its "Checked N" row.
  const only = data.partialSourceCount === null && data.shownSourceCount === 1 ? [...data.dataSources, ...data.needingSources][0] : undefined;
  return (
    <RowGroup label="Data sources">
      {data.dataSourceError ? (
        <ReadFailure href={data.reloadHref} message="Couldn’t check your data sources." />
      ) : only ? (
        <Row href={only.href} mark={<LogoTile iconId={only.source.connector_id} name={only.name} />} name={<SourceName value={only.name} />} />
      ) : (
        <Row href={data.sourcesHref} name={data.partialSourceCount === null
          ? data.sourcesSummary ?? "All data sources"
          : `Checked ${formatCount(data.partialSourceCount, language)} of your data sources.`} />
      )}
    </RowGroup>
  );
}

function AppRow({ app }: { app: HomeData["apps"][number] }) {
  return <Row href={app.href} name={app.name} second={[appHomeReadingLine(app.reads, app.lastRead, app.lastLooked ?? null), app.endSoon].filter(Boolean).join(" · ")} />;
}

/** With data sources and no app, nothing else on Today is the page's main action, so this section's own call is. */
function leadsWithAssistant(data: HomeData): boolean {
  return data.appsState === "empty" && !data.firstRun && !data.noSources && data.shownSourceCount > 0 && !(data.needsVisible && data.needs.some(hasHomeNeedAction));
}

export function AppsBlock({ data }: { data: HomeData }) {
  // Unread apps are not "no apps": until the reads arrive the section says nothing about them.
  if (data.appsState === "not-read") return <AppsPending />;
  const lead = leadsWithAssistant(data);
  return (
    <RowGroup label="Apps that can read your data" action={
      <span className="rr-g-buttons">
        {data.allTokensLink ? <Link href={data.tokensHref}>Manage full access</Link> : null}
        {lead || data.appsState === "empty" ? null : <Link href={data.appsHref}>Connect an app</Link>}
      </span>
    }>
      {lead ? (
        // The sentence takes the place of AppsPending's line; the primary call goes under it.
        <div className="rr-g-stack">
          <p className="rr-g-second">{NO_APP_CAN_READ_YET}</p>
          <Link className={buttonClass({ tone: "filled" })} href={data.appsHref}>Connect an app</Link>
        </div>
      ) : null}
      {data.apps.slice(0, HOME_APP_LIMIT).map((app) => (
        <AppRow app={app} key={app.id} />
      ))}
      {data.allAppsLink ? (
        <Link className={`${SECOND_LINE} block py-3`} href={data.allAppsHref}>
          {data.allAppsLink}
        </Link>
      ) : null}
      {data.activeTokenCount !== null && data.activeTokenCount > 0 ? (
        // Lead decision (home-pictures 7): a quiet line under the apps, not set like an app name.
        <Link
          className={`${SECOND_LINE} block py-3 tabular-nums underline underline-offset-4 hover:text-foreground   `}
          href={data.allAppsHref}
        >
          {homeFullAccessLine(data.activeTokenCount)}
        </Link>
      ) : null}
      {data.appsState === "empty" && !lead ? (
        <div className="rr-g-stack">
          <p className="rr-g-second">{NO_APP_CAN_READ_YET}</p>
          {/* Not the page's lead step (that is Add a data source), so outlined: one filled button per page. */}
          <Link className={buttonClass({ tone: "outlined" })} href={data.appsHref}>Connect an app</Link>
        </div>
      ) : null}
      {data.appsState === "incomplete" ? (
        <Text as="p" className={SECOND_LINE}>
          Some apps may not be listed here.{" "}
          <Link className="text-primary underline-offset-4 hover:underline" href={data.allAppsHref}>
            See all apps.
          </Link>
        </Text>
      ) : null}
      {data.appsState === "failed" ? <ReadFailure href={data.reloadHref} message="Couldn’t check app access." /> : null}
    </RowGroup>
  );
}

/** The Apps section's place while its reads run: same heading, final height, no statement about apps. */
export function AppsPending() {
  return (
    <div className="rr-home-apps__pending">
      <RowGroup label="Apps that can read your data">
        <div className="rr-g-stack"><BoundedLoading><p aria-busy="true" className="rr-g-second">Checking app access…</p></BoundedLoading></div>
      </RowGroup>
    </div>
  );
}

/** Needs that began more than a week ago, one quiet line per kind under the records, each linking to where that kind is listed. */
function OlderNeedsLine({ data }: { data: HomeData }) {
  if (data.olderNeeds === null) return null;
  return (
    <>
      {data.olderNeeds.map((older) => (
        <Link key={older.href} className="rr-g-second underline underline-offset-4 hover:text-foreground" href={older.href}>
          {older.line}
        </Link>
      ))}
    </>
  );
}

export function StandingOverview({ data, notificationOffer, notice, records = [], recordsSlot, appsSlot, summarySlot, activitySlot, recordsFailed = false, hiddenTodayKinds = [], todayChoicesUnavailable = false, now = data.now, sources = [], timeZone, timezoneOffset = null, language }: { data: HomeData; notificationOffer?: ReactNode; language: string; notice?: string; records?: ExplorerFeedEntry[]; recordsSlot?: ReactNode; appsSlot?: ReactNode; summarySlot?: ReactNode; activitySlot?: ReactNode; recordsFailed?: boolean; hiddenTodayKinds?: readonly { connectionId: string; stream: string }[]; todayChoicesUnavailable?: boolean; now?: number; sources?: HistorySource[]; timeZone?: string; timezoneOffset?: number | null }) {
  if (data.serverUnreachable) {
    return <ListPage title={productPageNames.today}>
      <ReadFailure href={data.reloadHref} message="Home couldn’t load because DataConnect couldn’t reach your server." />
    </ListPage>;
  }
  // Today leads with the next setup action and what it does. Once setup is complete,
  // show what needs attention, recent records, data sources, then app access.
  const addSourceFirst = data.firstRun || data.noSources;
  // Apps may arrive after the first paint, so the page's head never leads with them: the Apps section's own call does.
  const nextStep = addSourceFirst ? { href: data.addSourceHref, label: "Add a data source" } : undefined;
  const addSourceTone = data.needsVisible && data.needs.some(hasHomeNeedAction) ? "outlined" : "filled";
  // The empty state's all-clear is a readiness claim, so it stands only when
  // the server checks say everything is working. A check that needs attention,
  // a blocked check, or a headline Home could not read uses the Server checks
  // words for that state instead; adding a source is still offered either way.
  // A member cannot act on the server checks, so their empty state makes no
  // readiness claim at all: just the plain no-sources line, with no gap.
  const emptySummary = data.needsVisible || !data.viewerCanSeeServerChecks
    ? "No data sources yet"
    : data.serverChecksHeadline === EVERYTHING_WORKING
      ? `${needsYouOf("Nothing")} · No data sources yet`
      : <>{data.serverChecksHeadline ?? CHECKING_DATACONNECT}{" "}<Link className="text-primary underline-offset-4 hover:underline" href={data.deploymentHref}>Check server status</Link></>;

  return (
    <ListPage
      action={nextStep ? (
        <Link className={buttonClass({ tone: addSourceTone })} href={nextStep.href}>{nextStep.label}</Link>
      ) : undefined}
      summary={addSourceFirst ? emptySummary : activitySlot ?? data.subtitle}
      title={productPageNames.today}
    >
      {notice ? <p className="rr-g-second">{notice}</p> : null}
      {summarySlot ?? <HomeSummaryFeedback data={data} />}
      {/* One column on a phone, in this order: what needs you, new records, apps, the quiet line, data sources. */}
      <div className="rr-g-split">
        <div className="rr-g-split__lead">
          <NeedsBlock data={data} notificationOffer={notificationOffer} />
          {todayChoicesUnavailable ? <RowGroup><p className="rr-g-group__note">{TODAY_CHOICES_UNAVAILABLE}</p></RowGroup> : null}
          {todayChoicesUnavailable || addSourceFirst ? null : recordsSlot ?? <NewRecords entries={records} failed={recordsFailed} hiddenKinds={hiddenTodayKinds} language={language} now={now} sources={sources} timezoneOffset={timezoneOffset} timeZone={timeZone} />}
        </div>
        <div className="rr-g-split__aside">
          {appsSlot ?? <AppsBlock data={data} />}
        </div>
        <div className="rr-g-split__rest">
          <OlderNeedsLine data={data} />
          {data.needsVisible || data.olderNeeds ? <SourcesSummary data={data} language={language} /> : <DataSourcesBlock data={data} language={language} />}
        </div>
      </div>
    </ListPage>
  );
}
