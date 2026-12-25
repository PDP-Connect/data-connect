// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Records Explorer — query-driven, connection-aware records browser.
 *
 * Reads through the existing typed wrappers only:
 *   - listConnectorSummaries (_ref/connectors) for the connection facets and
 *     the empty-query recency fan-out.
 *   - listConnectorManifests for the timestamp-field metadata that
 *     pickSearchDisplayTimestamp needs.
 *   - searchRecordsHybrid / searchRecordsLexical for query mode.
 *   - queryRecords for the empty-query fan-out.
 *   - getRecord for the peek panel.
 *
 * No new endpoints.
 *
 * Connection identity rules:
 *   - Empty-query fan-out KNOWS the connection per row. Row key, peek
 *     param, attribution, and full-record link all carry the concrete
 *     `connection_id`.
 *   - Search hits carry `connection_id` whenever the snapshot recorded the
 *     binding (canonical read contract, task 3.2). When present we resolve
 *     directly. Pre-identity snapshots may still omit the field; we fall
 *     back to the visible-set deduction only when exactly one connection of
 *     that connector type is visible ("deduction, not guessing"). Otherwise
 *     the row is connector-scoped and the UI says so.
 *   - Selected-connection chips also fall back to a connector-type post-
 *     filter in search mode because the public surface does not yet narrow
 *     storage fan-in by `connection_id` (canonical read contract, task 3.3
 *     follow-up). The chip label and the spec both call this out instead of
 *     pretending to filter by connection.
 *
 * Data assembly (feed loading, peek building, timestamp metadata) lives in
 * explore-data-assembler.ts so the inline loaders are not duplicated if a
 * second surface ever needs them.
 */

import { productPageNames } from "@pdpp/display/product-words";
import { redirect } from "next/navigation";
import type { ComponentProps, ReactElement } from "react";
import { readKindTotal } from "./explore-kind-total.ts";
import { declaredKindLabels } from "./explore-presentation.ts";
import { connectorInstanceIdForConnection } from "../sources/connection-id.ts";
import { resolveConnectionForRecordsRoute } from "../sources/connection-route.ts";
import { DayCut } from "../history/day-cut-client.tsx";
import { personDate } from "../history/day-cut.ts";
import { readPersonDateSettings, readPersonOffset } from "../history/server-day.ts";
import { dashboardRoutes } from "@pdpp/operator-ui/components/views/routes";
import { assembleExplorerData } from "@pdpp/operator-ui/explore/explore-data-assembler";
import { RecordroomShellWithPalette } from "@/app/(console)/components/recordroom-shell-with-palette.tsx";
import { ListPage } from "../components/page-kinds.tsx";
import { ServerUnreachable } from "../components/server-unreachable.tsx";
import { buildConnectorIconMap } from "../lib/connector-icon-map.ts";
import { liveDashboardDataSource } from "../lib/data-source.ts";
import { getAsInternalUrl, getRsInternalUrl, referenceFetch, ReferenceServerUnreachableError, withOwnerSessionCookie } from "../lib/owner-token.ts";
import { getStreamMetadata, listConnectorManifests } from "../lib/rs-client.ts";
import { optionalServerData } from "../lib/server-read.ts";
import { verifyDashboardSession } from "../lib/verify-session.ts";
import { findManifestForConnectorId } from "../sources/lib/relationships.ts";
import { ExploreCanvas } from "./explore-canvas.tsx";
import { EXPLORE_RESTARTED_PARAM, exploreRestartHref, hasFeedPosition, isStaleExploreCursorError } from "./explore-cursor-restart.ts";
import { EXPLORE_RESTARTED_MESSAGE } from "./explore-presentation.ts";
import { ExploreClock } from "./explore-clock.tsx";
import { buildPeekRelationships, type PeekRelationships } from "./explore-peek-relationships.ts";
import { SAVED_VIEW_SCOPE_PARAM, savedViewPreferencesScope } from "./explore-saved-views.ts";

async function canOpenRememberedView(scope: string | string[]): Promise<boolean> {
  if (typeof scope !== "string") return false;
  try {
    const response = await referenceFetch(`${getAsInternalUrl()}/owner/sessions?view=account`, await withOwnerSessionCookie({
      cache: "no-store",
      headers: { Accept: "application/json" },
      redirect: "manual",
    }));
    if (!response.ok) return false;
    const account = await response.json() as { object?: unknown; preferencesScope?: unknown; csrfToken?: unknown };
    return account?.object === "owner_account"
      && typeof account.preferencesScope === "string"
      && (account.csrfToken === null || typeof account.csrfToken === "string")
      && savedViewPreferencesScope(account.preferencesScope, account.csrfToken === null) === scope;
  } catch {
    return false;
  }
}

/** Parse the peek body JSON the assembler attached, for child → parent links. */
function parsePeekData(bodyJson: string | null): Record<string, unknown> {
  if (!bodyJson) {
    return {};
  }
  try {
    const parsed = JSON.parse(bodyJson) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export const dynamic = "force-dynamic";
export const metadata = { title: productPageNames.explore };

type ExploreCanvasProps = ComponentProps<typeof ExploreCanvas>;

/** The moment this request is served, read once and sent down as the page's one clock (see `ExploreClock`). */
const requestTime = (): number => Date.now();

/** The live page's markup. It is built here, outside the outage handling, so a render error is not caught as one. */
function renderExplore({
  now,
  ...canvas
}: Pick<
  ExploreCanvasProps,
  "connectorIcons" | "data" | "dayOffset" | "dayZone" | "kindTotal" | "order" | "peekRelationships" | "rememberedViewScope"
> & { now: number }): ReactElement {
  return (
    <RecordroomShellWithPalette host="this server">
      <ListPage title="Explore" wide>
        <DayCut />
        <ExploreClock now={now}>
          <ExploreCanvas
            {...canvas}
            explorePath={dashboardRoutes.section.explore}
            recordsBasePath={dashboardRoutes.section.records}
          />
        </ExploreClock>
      </ListPage>
    </RecordroomShellWithPalette>
  );
}

export default async function RecordsExplorerPage({
  searchParams,
}: {
  searchParams: Promise<{
    [SAVED_VIEW_SCOPE_PARAM]?: string | string[];
    demo?: string;
    state?: string;
    // Demo only: "date" or "data-sources" opens that control on first paint for pictures.
    open?: string;
    q?: string;
    connection?: string | string[];
    // Opaque continuation for the connector-summary FACET page (Sources
    // rail), distinct from `cursor`/`cursors` which page the record feed
    // itself. Empty/absent = facet page 1.
    connections_page_cursor?: string;
    // EXCLUDED connections/streams (the facet "is not" toggle / `-con:` operator).
    // Bounded: one repeatable param per excluded id, mirroring connection/stream.
    xconnection?: string | string[];
    stream?: string | string[];
    xstream?: string | string[];
    peek?: string;
    since?: string;
    until?: string;
    // Feed sort direction. "newest" (default) pages the merged timeline
    // newest-first; "oldest" RE-PAGES the server keyset ASCENDING from the
    // earliest record (direction=asc) — a real feed-defining server re-page that
    // reaches the true earliest record, not a client reverse of the loaded window.
    order?: string;
    // P2: search sort toggle ("relevance"|"recent") and single-page search cursor.
    search_sort?: string;
    cursor?: string;
    // Recent merged-timeline lens: accumulating cursor TRAIL (`cursors=c1,c2,…`).
    // "Load more" appends the next_cursor so prior pages stay visible (the recent
    // lens accumulates instead of replacing). Empty/absent = first page.
    cursors?: string | string[];
    // Upcoming (future) accumulating cursor TRAIL (`ucursors=u1,u2,…`). "Load more
    // upcoming" appends the upcoming_next_cursor so revealed future records stay
    // visible (count==reachability: all N upcoming reachable). Empty/absent = head only.
    ucursors?: string | string[];
    // P3: snapshot anchor for point-in-time stability. Forwarded unchanged across pages.
    anchor?: string;
    // Set by the restart redirect (explore-cursor-restart.ts): this page is at the top because its old position no longer applied.
    restarted?: string;
  }>;
}) {
  const params = await searchParams;
  const savedViewScope = params[SAVED_VIEW_SCOPE_PARAM];
  if (savedViewScope !== undefined && !(await canOpenRememberedView(savedViewScope))) {
    redirect(dashboardRoutes.section.explore);
  }
  if (process.env.NODE_ENV !== "production" && params.demo === "atlas") {
    const demo = await import("./explore-demo-data.ts");
    const demoState = ["empty", "failed", "many-sources", "untitled"].includes(params.state ?? "")
      ? (params.state as "empty" | "failed" | "many-sources" | "untitled")
      : "results";
    return (
      <RecordroomShellWithPalette host="this server">
        <ListPage title="Explore" wide>
          <ExploreCanvas
            data={demo.buildExploreDemoData(demoState)}
            demoOpen={params.open === "date" || params.open === "data-sources" ? params.open : undefined}
            demoState={demoState}
            explorePath={dashboardRoutes.section.explore}
            order="newest"
            peekRelationships={null}
            recordsBasePath={dashboardRoutes.section.records}
          />
        </ListPage>
      </RecordroomShellWithPalette>
    );
  }
  // The default first paint uses only owner-session-gated `/_ref` reads. The
  // bearer is minted by the RS data-source methods that actually need it
  // (search, time-range, peek, and the deferred chart action), so default
  // Explore avoids an unrelated three-request device flow before rendering.

  const requestedOrder = params.order === "oldest" ? "oldest" : "newest";

  // The reads sit in a function of their own so that the JSX below is built outside the try.
  const loadView = async () => {
    // Empty-query loads still need the DAL gate; verifying once up front keeps
    // the empty shell consistent with the search route. It asks the owner
    // sign-in service, so it sits inside the outage handling below.
    await verifyDashboardSession();
    const [{ language, zone: dayZone }, dayOffset] = await Promise.all([readPersonDateSettings(), readPersonOffset()]);
    const now = requestTime();
    const assembled = await assembleExplorerData(params, liveDashboardDataSource, getRsInternalUrl(), date =>
      personDate(date, dayZone, language, now));
    const manifests = await listConnectorManifests();
    // Each account carries the manifest's own words for its kinds, so every surface names a kind the same way.
    const data = {
      ...assembled,
      connections: assembled.connections.map((connection) => ({
        ...connection,
        streamLabels: declaredKindLabels(findManifestForConnectorId(manifests, connection.connectorId)?.streams),
      })),
    };
    const connectorIcons = await buildConnectorIconMap(manifests, []);
    // One kind of one data source, nothing else narrowing: say how many records that kind holds.
    // The count is the stream's own (the read the kind's page uses); anything else has no true total here.
    const onlyConnection = data.selectedConnectionIds.length === 1 ? data.connections.find((c) => c.connectionId === data.selectedConnectionIds[0]) : undefined;
    const onlyStream = data.selectedStreams.length === 1 ? data.selectedStreams[0] : undefined;
    const narrowed = Boolean(data.query.trim() || data.since || data.until || data.excludeConnectionIds.length || data.excludeStreams.length);
    // The same two reads the kind's own page makes. They run apart from the feed and are not awaited:
    // the count may arrive late or not at all, the rows never wait for it.
    const kindTotal =
      onlyConnection && onlyStream && !narrowed
        ? readKindTotal({
            metadata: (connection) =>
              optionalServerData(
                getStreamMetadata(connection.connector_id, onlyStream, {
                  connectionId: connection.connection_id,
                  connectorInstanceId: connectorInstanceIdForConnection(connection),
                })
              ),
            resolve: () => optionalServerData(resolveConnectionForRecordsRoute(onlyConnection.connectionId)),
            summaryTotal: (connection) => connection.stream_records?.find((row) => row.stream === onlyStream)?.record_count,
          })
        : null;
    const order = data.supportsTimelineDirection && requestedOrder === "oldest" ? ("oldest" as const) : ("newest" as const);
    // Relationships for the inspected record come from declared metadata via the
    // SAME `records/lib/relationships.ts` helpers the records detail page uses —
    // resolved server-side here (links are plain serializable data) and passed
    // to the client inspector. Only resolved when a readable record is open.
    let peekRelationships: PeekRelationships | null = null;
    if (data.peek && !data.peek.error && data.peek.connectionId) {
      peekRelationships = await buildPeekRelationships(
        {
          connectionId: data.peek.connectionId,
          connectorId: data.peek.connectorId,
          data: parsePeekData(data.peek.bodyJson),
          recordId: data.peek.recordId,
          stream: data.peek.stream,
        },
        liveDashboardDataSource
      );
    }
    return { connectorIcons, data, dayOffset, dayZone, kindTotal, now, order, peekRelationships };
  };
  let view: Awaited<ReturnType<typeof loadView>>;
  try {
    view = await loadView();
  } catch (err) {
    if (err instanceof ReferenceServerUnreachableError) {
      return (
        <RecordroomShellWithPalette host="this server">
          <ServerUnreachable />
        </RecordroomShellWithPalette>
      );
    }
    // The server refused the page position (expired, unknown, or cut before its date index was ready): start the
    // same view again from the top. Only a URL that holds a position can have caused it, so a restart cannot loop.
    if (isStaleExploreCursorError(err) && hasFeedPosition(params)) {
      redirect(exploreRestartHref(dashboardRoutes.section.explore, params));
    }
    throw err;
  }
  const restarted = params[EXPLORE_RESTARTED_PARAM] === "1";
  return renderExplore({
    ...view,
    ...(restarted
      ? { data: { ...view.data, warnings: [...view.data.warnings, { code: "explore_restarted", message: EXPLORE_RESTARTED_MESSAGE }] } }
      : {}),
    ...(typeof savedViewScope === "string" ? { rememberedViewScope: savedViewScope } : {}),
  });
}
