import { unstable_rethrow } from "next/navigation";
import { productPageNames } from "@pdpp/display/product-words";
import { PendingButton } from "../components/pending-button.tsx";
import { readPersonLanguage, readPersonOffset, readPersonZone } from "../history/server-day.ts";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import type { ReactNode } from "react";
import { ListPage } from "../components/page-kinds.tsx";
import { StateMark } from "../components/state-mark.tsx";

/**
 * Sources — the paged data sources list.
 *
 * The page reads one bounded page of summaries and projects each data source
 * into a row. Row actions and folded groups keep the other list controls close
 * to the data source they affect. Records are never rendered here — Explore is
 * the one reader.
 *
 * Data path is REAL: the page fetches exactly ONE bounded page of connector
 * summaries (`listConnectorSummaries({ cursor, limit: 100 })` — never the
 * exhaustive fold) through the existing owner-token `liveDashboardDataSource`,
 * and projects it with the pure `toSourcesView` mapping. A list larger than
 * one page is reachable via the shared `ConnectorSummaryPager` (a bounded
 * `page_cursor` Next link + explicit Restart; Previous is the browser's own
 * back button, never URL-side history), not by prefetching every page
 * before first paint. The route id is unchanged
 * (`/sources`); redirects + tests pin it. The Sync and Revoke
 * mutations bind to the same server actions the prior surface used
 * (`runConnectorNowAction`, `revokeConnectionAction`, `reactivateConnectionAction`).
 *
 * A DEV-ONLY seeded demo (`?demo=mixed|healthy|attention`, blocked in
 * production) lets a reviewer screenshot every status flag and the revoke
 * ceremony without a live server. The live path never imports the fixtures
 * when `demo` is absent.
 */
import Link from "next/link";
import { RecordroomShellWithPalette } from "@/app/(console)/components/recordroom-shell-with-palette.tsx";
import {
  ConnectorSummaryPageError,
  ConnectorSummaryPager,
  loadConnectorSummaryPage,
} from "../components/connector-summary-page.tsx";
import { isPagedRequest, parseConnectorSummaryPageState } from "../components/connector-summary-pager.ts";
import { ServerUnreachable } from "../components/server-unreachable.tsx";
import { VIEW_SYNC_LABEL } from "../sources/sources-copy.ts";
import { buildConnectorIconMap } from "../lib/connector-icon-map.ts";
import { isActiveConnectorRunSummaryStatus } from "../lib/connector-run-summary-status.ts";
import { liveDashboardDataSource } from "../lib/data-source.ts";
import { getReferencePublicOrigin, ReferenceServerUnreachableError } from "../lib/owner-token.ts";
import * as rsClient from "../lib/rs-client.ts";
import {
  purgeBrowserProfileAction,
  reactivateConnectionAction,
  resumeConnectionAction,
  resumeConnectorScheduleAction,
  revokeConnectionAction,
} from "../sources/[connector]/actions.ts";
import { runConnectorNowAction } from "../sources/actions.ts";
import { UPDATES_READ_DEADLINE_MS, withinDeadline } from "../sources/connector-updates-read.ts";
import { personMayChangeInstall } from "../settings/owner-sessions-data.ts";
import { readAddSourceCatalog } from "../sources/add/add-source-catalog-read.ts";
import { RecordsPagePoller } from "../sources/records-page-poller.tsx";
import { actionEmphasis } from "../lib/action-emphasis.ts";
import { SourcesView } from "../sources/sources-view.tsx";
import { OpenNeedOnArrival } from "../components/needs-you.tsx";
import {
  buildSourcesRuntimeAdvisory,
  isActiveSourceListRow,
  type SourcesRuntimeAdvisory,
  toSourcesView,
} from "../sources/sources-view-model.ts";
import { readUpdateReadyFor } from "../sources/update-ready-for.ts";
import { buildUpdatesReadyDemo, isUpdatesReadyDemoScenario, readUpdatesReadySafely } from "../sources/updates-ready-model.ts";
import { buttonClass } from "../components/button.tsx";

/** The moment this request is served; the poller compares the next server read against it. */
const requestTime = (): number => Date.now();

const SOURCES_PATH = "/data-sources";
const REFERENCE_REVISION = process.env.PDPP_REFERENCE_REVISION?.trim() || undefined;

export const dynamic = "force-dynamic";

const SCHEME_RE = /^https?:\/\//;

function stripScheme(url: string): string {
  return url.replace(SCHEME_RE, "");
}

async function resolveHost(): Promise<string> {
  try {
    return stripScheme(await getReferencePublicOrigin());
  } catch (error) { unstable_rethrow(error);
    return "this server";
  }
}

function fetchSourcesPage(pageState: ReturnType<typeof parseConnectorSummaryPageState>) {
  // `sourcesVisibility: true` asks the reference to exclude a pure recovered
  // historical fragment BEFORE its own LIMIT, so `hasMore`/the next cursor
  // stay correct for the rows this page actually renders — never a
  // post-LIMIT filter. Explore and every other surface omit this flag.
  return loadConnectorSummaryPage(pageState, (opts) =>
    liveDashboardDataSource.listConnectorSummaries({ ...opts, sourcesVisibility: true })
  );
}

export default async function RecordsIndexPage({
  searchParams,
}: {
  searchParams?: Promise<{
    source_connector?: string | string[];
    need?: string | string[];
    need_arrival?: string | string[];
    demo?: string;
    error?: string;
    message?: string;
    page_cursor?: string;
    purge_retry?: string;
  }>;
}) {
  const params = searchParams ? await searchParams : {};
  const connectorKeys = Array.isArray(params.source_connector) ? params.source_connector : params.source_connector ? [params.source_connector] : [];
  const afterAccountFilter = (instances: ReturnType<typeof toSourcesView>) => connectorKeys.length === 0 ? instances :
    instances.filter((instance) => connectorKeys.includes(instance.connectorId) && !instance.revoked && !instance.archived && !instance.setupUnfinished);
  const openNeed = params.need === "install" ? "install" : null;
  const needArrival = typeof params.need_arrival === "string" ? params.need_arrival : undefined;
  const host = await resolveHost();
  const pageState = parseConnectorSummaryPageState(params);

  // DEV-ONLY seeded demo. Gated by NODE_ENV so production never reads fixtures.
  const demoParam = typeof params.demo === "string" ? params.demo : undefined;
  if (process.env.NODE_ENV !== "production" && demoParam) {
    const { buildSourcesDemoSummaries, isSourcesDemoScenario } = await import(
      "../sources/sources-demo-data.ts"
    );
    const scenario = isSourcesDemoScenario(demoParam) ? demoParam : "mixed";
    const instances = toSourcesView(buildSourcesDemoSummaries(scenario), { inventoryComplete: true });
    const updatesReadyDemo = isUpdatesReadyDemoScenario(demoParam) ? buildUpdatesReadyDemo(demoParam) : undefined;
    const visible = afterAccountFilter(instances);
    return (
      <RecordroomShellWithPalette host={host}>
        <SourcesPage addAction={addSourceAction(visible)} notice={`Seeded demo · ${scenario} · fictional data`}>
          {/* The demo never reaches a live server, so its Sync and Revoke controls are read-only. */}
          <OpenNeedOnArrival kind={openNeed} arrival={needArrival}>
            <SourcesView
              instances={visible}
              interactive={false}
              reactivateAction={reactivateConnectionAction}
              resumeAction={resumeConnectionAction}
              resumeScheduleAction={resumeConnectorScheduleAction}
              revokeAction={revokeConnectionAction}
              runNowAction={runConnectorNowAction}
              updatesReadyDemo={updatesReadyDemo}
            />
          </OpenNeedOnArrival>
        </SourcesPage>
      </RecordroomShellWithPalette>
    );
  }

  let manifests: Awaited<ReturnType<typeof rsClient.listConnectorManifests>>;
  let connectorIcons: Awaited<ReturnType<typeof buildConnectorIconMap>>;
  let page: Awaited<ReturnType<typeof fetchSourcesPage>>;
  try {
    const [pageResult, connectorManifests] = await Promise.all([
      fetchSourcesPage(pageState),
      rsClient.listConnectorManifests(),
    ]);
    page = pageResult;
    manifests = connectorManifests;
    connectorIcons = await buildConnectorIconMap(manifests, []);
  } catch (err) {
    if (err instanceof ReferenceServerUnreachableError) {
      return (
        <RecordroomShellWithPalette host={host}>
          <SourcesPage addAction={addSourceAction([], true)}>
          <ServerUnreachable />
          </SourcesPage>
        </RecordroomShellWithPalette>
      );
    }
    throw err;
  }

  // "unreachable" is shown as "error" here: this page already showed that for any failed read.
  if (page.kind !== "ok") {
    return (
      <RecordroomShellWithPalette host={host}>
        <SourcesPage addAction={addSourceAction([], true)} error={params.error} message={params.message} purgeRetryId={params.purge_retry}>
        <ConnectorSummaryPageError basePath={SOURCES_PATH} currentParams={params} subject="data sources" />
        </SourcesPage>
      </RecordroomShellWithPalette>
    );
  }

  const summaries = [...page.items];
  const runtimeAdvisory: SourcesRuntimeAdvisory | null = buildSourcesRuntimeAdvisory(page.runtime);
  // Updating a data source changes it for everyone on the install: only a person who may do that is offered it, here and in each row.
  const viewerCanUpdateConnectors = await personMayChangeInstall();
  const updateReadyFor = await readUpdateReadyFor(summaries, () => readAddSourceCatalog({ withAccounts: false, withAutoUpdate: true }));
  const instances = toSourcesView(summaries, { connectorIcons, manifests, inventoryComplete: !isPagedRequest(pageState) && !page.hasMore,language:await readPersonLanguage(),offset:await readPersonOffset(), zone: await readPersonZone(), updateReadyFor, viewerCanUpdateConnectors });
  const updatesReady = !viewerCanUpdateConnectors ? undefined : readUpdatesReadySafely(() => withinDeadline(readAddSourceCatalog({ withAccounts: false, withAutoUpdate: true }), UPDATES_READ_DEADLINE_MS));
  // The poller is mounted unconditionally; `running` (derived from any active
  // run) only selects the fast vs. idle cadence. Named `runningCount` to match
  // the records-poller mount invariant.
  const runningCount = summaries.filter(
    (s) => s.last_run !== null && isActiveConnectorRunSummaryStatus(s.last_run.status)
  ).length;
  const visible = afterAccountFilter(instances);

  return (
    <RecordroomShellWithPalette host={host}>
      <SourcesPage addAction={addSourceAction(visible)} error={params.error} message={params.message} purgeRetryId={params.purge_retry}>
        <RecordsPagePoller readAt={requestTime()} running={runningCount > 0}>
          {connectorKeys.length > 0 ? <p>Showing connected accounts for this data source. <Link href={SOURCES_PATH}>Show all data sources</Link></p> : null}
          <OpenNeedOnArrival kind={openNeed} arrival={needArrival}>
            <SourcesView
              instances={visible}
              interactive={true}
              pagingInPlay={isPagedRequest(pageState) || page.hasMore}
              reactivateAction={reactivateConnectionAction}
              resumeAction={resumeConnectionAction}
              resumeScheduleAction={resumeConnectorScheduleAction}
              revokeAction={revokeConnectionAction}
              runNowAction={runConnectorNowAction}
              runtimeAdvisory={runtimeAdvisory}
              updatesReady={updatesReady}
            />
          </OpenNeedOnArrival>
          <ConnectorSummaryPager
            basePath={SOURCES_PATH}
            currentParams={params}
            hasMore={page.hasMore}
            isPaged={isPagedRequest(pageState)}
            nextCursor={page.nextCursor}
          />
        </RecordsPagePoller>
      </SourcesPage>
    </RecordroomShellWithPalette>
  );
}

/** Adding is primary on a usable list without a visible need; a read failure makes it secondary. */
function addSourceAction(instances: ReturnType<typeof toSourcesView>, readFailed = false) {
  const hasNeed = instances.some(instance => isActiveSourceListRow(instance) && instance.statusWords.needsYou);
  // Inactive and filtered-out rows do not compete with this action.
  const quiet = readFailed || actionEmphasis(hasNeed).optional === "quiet";
  return <Link className={buttonClass({ tone: quiet ? "outlined" : "filled" })} href={`${SOURCES_PATH}/add`}>{productPageNames.addDataSource}</Link>;
}

function SourcesPage({
  addAction,
  error,
  message,
  notice,
  purgeRetryId,
  children,
}: {
  addAction: ReactNode;
  error?: string;
  message?: string;
  notice?: string;
  purgeRetryId?: string;
  children?: ReactNode;
}) {
  // GRAMMAR.md 1: a ListPage; its one head button is the add. Notices are the body's first lines.
  return (
    <div className="rr-g-contents" data-pdpp-reference-revision={REFERENCE_REVISION}>
      <ListPage
        action={addAction}
        intro={notice}
        title={productPageNames.dataSources}
      >
        {error ? (
          <p role="status"><StateMark tone="attention">{error}</StateMark></p>
        ) : null}
        {error && purgeRetryId ? (
          // The connection is already revoked or deleted; only its saved browser
          // session is left. The retry runs the same purge again.
          <form action={purgeBrowserProfileAction} data-testid="sources-purge-retry">
            <input name="connection_id" type="hidden" value={purgeRetryId} />
            <PendingButton tone="danger" type="submit" pendingLabel="Removing…">
              Remove saved browser session
            </PendingButton>
          </form>
        ) : null}
        {message && !error ? (
          <p className="rr-s-sync-started" role="status">
            <SyncStartedNotice message={message} />
          </p>
        ) : null}
        {children}
      </ListPage>
    </div>
  );
}

function SyncStartedNotice({ message }: { message: string }) {
  const match = /^Run started(?: \(([^)]+)\))?$/.exec(message);
  if (!match) return message;
  return <>Sync started.{match[1] ? <> <Link href={`/sync-history/${encodeURIComponent(match[1])}`}>{VIEW_SYNC_LABEL}</Link></> : null}</>;
}
