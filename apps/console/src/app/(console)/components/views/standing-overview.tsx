// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { buttonClass } from "../button.tsx";
import { Text } from "@pdpp/brand-react";
import "@pdpp/brand-react/components.css";
import { cn } from "@pdpp/operator-ui/ui/utils";
import Link from "next/link";
import { ConnectorMark } from "../connector-mark.tsx";
import { NewRecords } from "./new-records.tsx";
import type { ExplorerFeedEntry } from "@pdpp/operator-ui/components/views/explorer-utils";
import { Row, RowGroup } from "../row.tsx";
import { sourceRecordCountLabel } from "../../lib/source-record-count.ts";
import { ListPage } from "../page-kinds.tsx";
import { SourceStatusText } from "../source-status-text.tsx";
import type { HomeData, HomeNeedRow, HomeSourceRow } from "./standing-view-model.ts";

const SECTION_LABEL = "text-[13px] font-medium text-muted-foreground";
const SECOND_LINE = "text-[13px] leading-5 text-muted-foreground";
const FAINT_TEXT = "text-[color:var(--foreground-faint)]";

function LogoTile({ iconId, name, size = "small" }: { iconId: string; name: string; size?: "large" | "small" }) {
  const dimensions = size === "large" ? "size-10" : "size-8";

  return (
    <span
      aria-hidden="true"
      className={`${dimensions} inline-flex shrink-0 items-center justify-center rounded-[26%] border border-border bg-muted`}
    >
      <ConnectorMark connectorId={iconId} name={name} />
    </span>
  );
}


function PageWarning({ href }: { href: string }) {
  return (
    <Text as="p" className="mb-5 text-[13px] text-muted-foreground">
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
  return (
    <Text as="p" className={SECOND_LINE}>
      {message}{" "}
      <Link
        className="text-primary underline-offset-4 hover:underline"
        href={href}
      >
        Try again
      </Link>
    </Text>
  );
}

function NeedLines({ need }: { need: HomeNeedRow }) {
  if (need.kind === "approval") {
    return (
      <>
        <Text as="p" className="text-[15px] text-foreground leading-5">
          <strong className="font-medium">{need.name}</strong> is asking to read your data
        </Text>
        {need.detail ? (
          <Text as="p" className={`${SECOND_LINE} mt-0.5 tabular-nums`}>
            {need.detail}
          </Text>
        ) : null}
        {need.who ? (
          <Text as="p" className={SECOND_LINE}>
            {need.who}
          </Text>
        ) : null}
      </>
    );
  }

  // Lead decision (home-pictures 1): two lines, the name, then the status words
  // and, only when there is one, the sync time in faint text.
  return (
    <>
      <Text as="p" className="truncate font-medium text-[15px] text-foreground leading-5">
        {need.name}
      </Text>
      {need.status && need.source ? (
        <Text as="p" className="mt-0.5 text-[13px] leading-5">
          <span data-source-id={need.source.connection_id} data-status-row={need.status.row}>
            <SourceStatusText status={need.status} />
          </span>
          {need.syncNote ? (
            <span className={`${FAINT_TEXT} tabular-nums`}>
              <span className="hidden min-[560px]:inline"> · </span>
              <span className="block whitespace-nowrap min-[560px]:inline">{need.syncNote}</span>
            </span>
          ) : null}
        </Text>
      ) : null}
      {need.nextStep ? (
        <Text as="p" className={`${SECOND_LINE} mt-0.5`}>
          {need.nextStep}
        </Text>
      ) : null}
    </>
  );
}

function NeedRow({ need }: { need: HomeNeedRow }) {
  // Lead decision (home-pictures 4): under 560px the button sits beneath the
  // text, aligned with it, instead of squeezing the text into a narrow column.
  return (
    <div className="grid grid-cols-[2rem_minmax(0,1fr)] items-center gap-x-3 gap-y-2.5 px-3 py-3 min-[560px]:grid-cols-[2rem_minmax(0,1fr)_auto]">
      <LogoTile iconId={need.iconId} name={need.name} />
      <div className="min-w-0">
        <NeedLines need={need} />
      </div>
      {need.actionLabel ? (
        <Link
          className={`${buttonClass({ tone: "filled" })} col-start-2 justify-self-start min-[560px]:col-start-3 min-[560px]:justify-self-end`}
          href={need.actionHref}
        >
          {need.actionLabel}
        </Link>
      ) : null}
    </div>
  );
}

function NeedsBlock({ data }: { data: HomeData }) {
  if (!data.needsVisible) {
    return null;
  }

  return (
    <section aria-labelledby="home-needs-heading" className="mb-8">
      <Text as="h2" className={`${SECTION_LABEL} mb-2`} id="home-needs-heading">
        Needs you
      </Text>
      <div className="overflow-hidden rounded-md border border-border-strong">
        {data.needs.length > 0 ? (
          <div className="divide-y divide-border/70">
            {data.needs.map((need) => (
              <NeedRow key={need.id} need={need} />
            ))}
          </div>
        ) : null}
        {data.needsError ? (
          <div className={data.needs.length > 0 ? "border-border/70 border-t px-3 py-3" : "px-3 py-3"}>
            <ReadFailure href={data.reloadHref} message="Couldn’t check what needs your attention." />
          </div>
        ) : null}
        {data.needsMore ? (
          <div className={data.needs.length > 0 ? "border-border/70 border-t px-3 py-3" : "px-3 py-3"}>
            <Link
              className="text-[13px] text-primary underline-offset-4 hover:underline"
              href={data.allAppsHref}
            >
              All apps
            </Link>
          </div>
        ) : null}
      </div>
    </section>
  );
}

function DataSourceRow({ source }: { source: HomeSourceRow }) {
  return <Row href={source.href} name={source.name} mark={<LogoTile iconId={source.source.connector_id} name={source.name} />}
    second={<span data-source-id={source.source.connection_id} data-status-row={source.status.row}><SourceStatusText status={source.status} /></span>}
    time={sourceRecordCountLabel(source.source)} />;
}

function DataSourcesBlock({ data }: { data: HomeData }) {
  return (
    <RowGroup label="Data sources" action={<Link href={data.addSourceHref}>Add a data source</Link>}>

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
            className="text-[13px] text-primary tabular-nums underline-offset-4 hover:underline"
            href={data.sourcesHref}
          >
            {data.sourceTotalLink}
          </Link>
        </div>
      ) : data.showMoreSources ? (
        <div className="flex flex-wrap items-center justify-between gap-2 border-border/70 border-t py-3">
          <Text as="p" className={`${SECOND_LINE} tabular-nums`}>
            Showing {data.shownSourceCount.toLocaleString("en-US")} of your data sources.
          </Text>
          <Link
            className="text-[13px] text-primary underline-offset-4 hover:underline"
            href={data.sourcesHref}
          >
            All data sources
          </Link>
        </div>
      ) : null}
    </RowGroup>
  );
}

function AppRow({ app }: { app: HomeData["apps"][number] }) {
  return <Row href={app.href} name={app.name} second={`${app.reads} · ${app.lastRead ? `Last read ${app.lastRead}` : "Has not read anything yet"}`} />;
}

function AppsBlock({ data }: { data: HomeData }) {
  return (
    <RowGroup label="Apps that can read your data" action={
      <>
        {data.allAppsLink ? <Link href={data.allAppsHref}>All apps</Link> : null}{" "}
        {data.allTokensLink ? <Link href={data.tokensHref}>Manage full access</Link> : null}{" "}
        <Link href={data.appsHref}>Connect an app</Link>
      </>
    }>
      {data.apps.slice(0, 3).map((app) => (
        <AppRow app={app} key={app.id} />
      ))}
      {data.apps.length > 3 ? (
        <Link className={`${SECOND_LINE} block py-3`} href={data.allAppsHref}>
          and {data.apps.length - 3} more
        </Link>
      ) : null}
      {data.activeTokenCount > 0 ? (
        // Lead decision (home-pictures 7): a quiet line under the apps, not set like an app name.
        <Link
          className={`${SECOND_LINE} block py-3 tabular-nums underline underline-offset-4 hover:text-foreground   `}
          href={data.tokensHref}
        >
          {data.activeTokenCount.toLocaleString("en-US")}{" "}
          {data.activeTokenCount === 1 ? "sign-in has" : "sign-ins have"} full access
        </Link>
      ) : null}
      {data.appsEmpty ? (
        <Text as="p" className={`${SECOND_LINE} py-3`}>
          No app can read your data yet.
        </Text>
      ) : null}
      {data.appError ? <ReadFailure href={data.reloadHref} message="Couldn’t check app access." /> : null}
    </RowGroup>
  );
}

export function StandingOverview({ data, notice, records = [], recordsFailed = false, now = Date.now(), timezoneOffset = new Date().getTimezoneOffset() }: { data: HomeData; notice?: string; records?: ExplorerFeedEntry[]; recordsFailed?: boolean; now?: number; timezoneOffset?: number }) {
  // Today leads with the next setup action and what it does. Once setup is complete,
  // show what needs attention, recent records, data sources, then app access.
  const addSourceFirst = data.firstRun || data.noSources;
  const connectAppFirst = data.appsEmpty && data.shownSourceCount > 0 && !data.needsVisible;
  let nextStep: { href: string; label: string } | undefined;
  if (addSourceFirst) {
    nextStep = { href: data.addSourceHref, label: "Add a data source" };
  } else if (connectAppFirst) {
    nextStep = { href: data.appsHref, label: "Connect an app" };
  }

  return (
    <ListPage
      action={nextStep ? (
        <Link className={buttonClass({ tone: "filled" })} href={nextStep.href}>{nextStep.label}</Link>
      ) : undefined}
      summary={[data.title, data.subtitle].filter(Boolean).join(" · ")}
      title="Today"
    >
      {notice ? <p className="rr-g-second">{notice}</p> : null}
      {data.warning ? <PageWarning href={data.deploymentHref} /> : null}
      {data.summaryError ? <ReadFailure href={data.reloadHref} message="Couldn’t load the Home summary." /> : null}
      {addSourceFirst && data.appsEmpty ? (
        <RowGroup>
          <Row href={data.appsHref} name="Connect an app" second="Choose which apps and assistants may read your data." />
        </RowGroup>
      ) : null}
      <div className={addSourceFirst ? undefined : "rr-g-split"}>
        <div className="min-w-0">
          <NeedsBlock data={data} />
          {!addSourceFirst || recordsFailed || records.length > 0 ? (
            <NewRecords entries={records} failed={recordsFailed} now={now} timezoneOffset={timezoneOffset} />
          ) : null}
          {addSourceFirst ? null : <DataSourcesBlock data={data} />}
        </div>
        <div className="min-w-0">
          {connectAppFirst || (addSourceFirst && data.appsEmpty) ? null : <AppsBlock data={data} />}
        </div>
      </div>
    </ListPage>
  );
}
