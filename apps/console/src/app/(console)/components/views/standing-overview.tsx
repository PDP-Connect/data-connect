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
import { sourceRecordCount } from "../../lib/source-record-count.ts";
import { ListPage } from "../page-kinds.tsx";
import { SourceStatusText } from "../source-status-text.tsx";
import { actionEmphasis } from "../../lib/action-emphasis.ts";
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
        className="text-primary underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        href={href}
      >
        Check server status
      </Link>
      .
    </Text>
  );
}

function ReadFailure({ href }: { href: string }) {
  return (
    <Text as="p" className={SECOND_LINE}>
      This could not be loaded.{" "}
      <Link
        className="text-primary underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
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
            <ReadFailure href={data.reloadHref} />
          </div>
        ) : null}
        {data.needsMore ? (
          <div className={data.needs.length > 0 ? "border-border/70 border-t px-3 py-3" : "px-3 py-3"}>
            <Link
              className="text-[13px] text-primary underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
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
  const count = sourceRecordCount(source.source).count;
  return <Row href={source.href} name={source.name} mark={<LogoTile iconId={source.source.connector_id} name={source.name} />}
    second={<span data-source-id={source.source.connection_id} data-status-row={source.status.row}><SourceStatusText status={source.status} /></span>}
    time={count === null ? "Unknown" : count.toLocaleString("en-US")} />;
}

function DataSourcesBlock({ data }: { data: HomeData }) {
  return (
    <RowGroup label="Data sources" action={<Link href={data.addSourceHref}>Add a data source</Link>}>

      {data.dataSourceError ? <ReadFailure href={data.reloadHref} /> : null}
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
            className="text-[13px] text-primary tabular-nums underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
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
            className="text-[13px] text-primary underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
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
    <section aria-labelledby="home-apps-heading">
      <div className="mb-1 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-2">
        <Text as="h2" className={SECTION_LABEL} id="home-apps-heading">
          Apps that can read your data
        </Text>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          {data.allAppsLink ? (
            <Link
              className="text-[13px] text-primary underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              href={data.allAppsHref}
            >
              All apps
            </Link>
          ) : null}
          {data.allTokensLink ? (
            <Link
              className="text-[13px] text-primary underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              href={data.tokensHref}
            >
              All access tokens
            </Link>
          ) : null}
          <Link className={buttonClass({ tone: actionEmphasis(data.needsVisible).optional === "quiet" ? "outlined" : "filled" })} href={data.appsHref}>
            Connect an app
          </Link>
        </div>
      </div>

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
          className={`${SECOND_LINE} block py-3 tabular-nums underline underline-offset-4 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring`}
          href={data.tokensHref}
        >
          {data.activeTokenCount.toLocaleString("en-US")}{" "}
          {data.activeTokenCount === 1 ? "sign-in key can" : "sign-in keys can"} read everything
        </Link>
      ) : null}
      {data.appsEmpty ? (
        <Text as="p" className={`${SECOND_LINE} py-3`}>
          No app can read your data yet. ChatGPT, Claude and other assistants read only what you allow.
        </Text>
      ) : null}
      {data.appError ? <ReadFailure href={data.reloadHref} /> : null}
    </section>
  );
}

export function StandingOverview({ data, notice, records = [], recordsFailed = false }: { data: HomeData; notice?: string; records?: ExplorerFeedEntry[]; recordsFailed?: boolean }) {


  return (
    <ListPage
      action={data.noSources ? <Link className={buttonClass({ tone: "filled" })} href={data.addSourceHref}>Add a data source</Link> : undefined}
      summary={[data.title, data.subtitle].filter(Boolean).join(" · ")}
      title="Today"
    >
      {notice ? <p className="rr-g-second">{notice}</p> : null}
      {data.warning ? <PageWarning href={data.deploymentHref} /> : null}
      {data.summaryError ? <ReadFailure href={data.reloadHref} /> : null}
      <div className="rr-g-split">
        <div className="min-w-0">
          <NeedsBlock data={data} />
          <NewRecords entries={records} failed={recordsFailed} />
          <DataSourcesBlock data={data} />
        </div>
        <div className="min-w-0">
          <AppsBlock data={data} />
        </div>
      </div>
    </ListPage>
  );
}
