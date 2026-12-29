// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { productPageNames } from "@pdpp/display/product-words";
import { RecordroomShellWithPalette } from "@/app/(console)/components/recordroom-shell-with-palette.tsx";
import {
  ConnectorSummaryPageError,
  ConnectorSummaryPager,
  loadConnectorSummaryPage,
} from "../components/connector-summary-page.tsx";
import { isPagedRequest, parseConnectorSummaryPageState } from "../components/connector-summary-pager.ts";
import { ReferenceServerUnreachableError } from "../lib/owner-token.ts";
import { listWebPushSubscriptions, listDeviceExporterSourceInstances, listConnectorSummaries } from "../lib/ref-client.ts";
import { connectionsThatAlwaysWait } from "./owner-waits.ts";
import { WaitRecommendation } from "./wait-recommendation.tsx";
import { listConnectorManifests } from "../lib/rs-client.ts";
import { SupportCopy } from "../components/support-copy.tsx";
import { ListPage } from "../components/page-kinds.tsx";
import { EmptyRows, RowGroup } from "../components/row.tsx";
import { NO_DATA_SOURCES_YET } from "../components/source-empty-words.ts";
import { ScheduleRow } from "./schedule-row.tsx";
import { mayAskForSignIn, buildSchedulePractice, scheduledSources, scheduleSummaryLine, syncingOnSchedule } from "./schedule-presentation.ts";
import { SchedulesPoller } from "./schedules-poller.tsx";
import { TryAgain } from "@/app/(console)/components/try-again.tsx";

const SCHEDULES_PATH = "/schedules";

export const dynamic = "force-dynamic";
export const metadata = { title: productPageNames.schedules };

function fetchSchedulesPage(pageState: ReturnType<typeof parseConnectorSummaryPageState>) {
  return loadConnectorSummaryPage(pageState, (opts) => listConnectorSummaries(opts));
}

export default async function SchedulesPage({ searchParams }: { searchParams?: Promise<{ page_cursor?: string; demo?: string }> }) {
  const params = searchParams ? await searchParams : {};
  const pageState = parseConnectorSummaryPageState(params);

  let page: Awaited<ReturnType<typeof fetchSchedulesPage>>;
  const practice = process.env.NODE_ENV !== "production" && params.demo ? buildSchedulePractice(params.demo) : null;
  const connectorManifests = practice ? [] : await listConnectorManifests();
  const connectorIcons = Object.fromEntries(
    connectorManifests.flatMap((manifest) => [
      [manifest.connector_id, manifest.icon] as const,
      ...(manifest.connector_key ? ([[manifest.connector_key, manifest.icon]] as const) : []),
    ])
  );
  try {
    page = practice ? { kind: "ok", runtime: undefined, items: practice, hasMore: false, nextCursor: undefined } : await fetchSchedulesPage(pageState);
  } catch (err) {
    if (err instanceof ReferenceServerUnreachableError) {
      return (
        <RecordroomShellWithPalette>
          <ListPage title="Schedules">
            <p>
              Couldn’t load schedules. <TryAgain />
            </p>
            <SupportCopy kind="load_failed" />
          </ListPage>
        </RecordroomShellWithPalette>
      );
    }
    throw err;
  }

  // "unreachable" is shown as "error" here: this page already showed that for any failed read.
  if (page.kind !== "ok") {
    return (
      <RecordroomShellWithPalette>
        <ListPage title="Schedules">
          {isPagedRequest(pageState) ? (
            <ConnectorSummaryPageError basePath={SCHEDULES_PATH} currentParams={params} subject="schedules" />
          ) : (
            <p>Couldn’t load schedules. <TryAgain /></p>
          )}
          <SupportCopy kind="load_failed" />
        </ListPage>
      </RecordroomShellWithPalette>
    );
  }

  const summaries = scheduledSources(page.items);
  // A failed device read says nothing about whether an owner gets messages.
  const [waits, noDevices] = await Promise.all([
    practice ? new Set<string>() : connectionsThatAlwaysWait(summaries.flatMap((summary) => summary.connection_id && summary.schedule?.enabled ? [summary.connection_id] : [])),
    !practice && summaries.some(mayAskForSignIn)
      ? listWebPushSubscriptions().then(({ data }) => !data.some(device => !device.revoked_at)).catch(() => false)
      : false,
  ]);
  const deviceSources = !practice && summaries.some((source) => source.source_kind === "local_device") ? await listDeviceExporterSourceInstances() : { data: [] };
  const deviceNames = new Map(deviceSources.data.map((source) => [source.connector_instance_id, source.device_display_name ?? undefined]));
  const hasActiveRun = summaries.some(
    (s) => typeof s.schedule?.active_run_id === "string" && s.schedule.active_run_id.length > 0
  );

  return (
    <RecordroomShellWithPalette>
      <SchedulesPoller enabled={hasActiveRun} />
      <ListPage summary={summaries.length > 0 ? scheduleSummaryLine(summaries.length, syncingOnSchedule(summaries), page.hasMore) : undefined} title="Schedules">
        {summaries.length > 0 ? (
          <ul className="rr-g-group__body">
            {summaries.map((summary) => (
              <ScheduleRow
                noDevices={noDevices}
                waitRecommendation={summary.connection_id && waits.has(summary.connection_id) ? <WaitRecommendation connectorId={summary.connector_id} connectionId={summary.connection_id} displayName={summary.display_name || summary.connector_id} /> : undefined}
                connectorIcon={connectorIcons[summary.connector_id]}
                key={summary.connection_id ?? summary.connector_instance_id ?? summary.connector_id}
                deviceName={practice ? "Work computer" : deviceNames.get(summary.connection_id)}
                presentation="plain"
                practice={practice !== null}
                runsHref="/sync-history"
                summary={summary}
              />
            ))}
          </ul>
        ) : (
          <RowGroup>
            <EmptyRows add={{ href: "/data-sources/add", label: "Add a data source" }} note={NO_DATA_SOURCES_YET} />
          </RowGroup>
        )}
        <ConnectorSummaryPager
          basePath={SCHEDULES_PATH}
          currentParams={params}
          hasMore={page.hasMore}
          isPaged={isPagedRequest(pageState)}
          nextCursor={page.nextCursor}
        />
      </ListPage>
    </RecordroomShellWithPalette>
  );
}

