// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Records from connections the person removed.
 *
 * Explore lists live connections only. These records outlived their connection,
 * so the Data sources page offers "Look at them", which opens this page: the
 * same record rows as Explore, read through the same timeline endpoint with the
 * "removed" scope, and every row says where the record came from — "From an
 * Amazon connection you removed" — never the name of a live data source. A
 * record here has no page of its own (its connection is gone), so rows are not
 * links.
 */

import { presentTimelineRecords } from "@pdpp/operator-ui/explore/explore-data-assembler";
import Link from "next/link";
import { notFound } from "next/navigation";
import { RecordroomShellWithPalette } from "@/app/(console)/components/recordroom-shell-with-palette.tsx";
import { buttonClass } from "../../components/button.tsx";
import { navTrail } from "../../components/navigation-trail.ts";
import { ListPage } from "../../components/page-kinds.tsx";
import { RecordRow } from "../../components/record-row.tsx";
import { EmptyRows, RowGroup } from "../../components/row.tsx";
import { ServerUnreachable } from "../../components/server-unreachable.tsx";
import { liveDashboardDataSource } from "../../lib/data-source.ts";
import { ReferenceServerUnreachableError } from "../../lib/owner-token.ts";
import { listRemovedConnectionRecords } from "../../lib/removed-connection-records.ts";
import { removedRecordLabel, removedRecordsLine } from "../../lib/removed-connection-records-model.ts";
import { verifyDashboardSession } from "../../lib/verify-session.ts";

export const dynamic = "force-dynamic";

const PAGE_SIZE = 50;
const REMOVED_PATH = "/explore/removed";

export default async function RemovedRecordsPage({
  searchParams,
}: {
  searchParams: Promise<{ cursor?: string; service?: string }>;
}) {
  const params = await searchParams;
  const connectorId = typeof params.service === "string" ? params.service : "";
  if (!connectorId) notFound();
  try {
    await verifyDashboardSession();
    const removed = await listRemovedConnectionRecords();
    const service = removed.services.find((candidate) => candidate.connectorId === connectorId);
    const title = "Records from connections you removed";
    const trail = navTrail("/sources", { label: title });
    if (!service) {
      return (
        <RecordroomShellWithPalette host="this server">
          <ListPage title={title} trail={trail}>
            <EmptyRows note="No records from removed connections are stored for this service." />
          </ListPage>
        </RecordroomShellWithPalette>
      );
    }
    const cursor = typeof params.cursor === "string" && params.cursor ? params.cursor : null;
    const page = await liveDashboardDataSource.listExploreTimeline({
      connectionIds: service.connectionIds,
      cursor,
      limit: PAGE_SIZE,
      removedConnections: true,
    });
    // No sources are passed: a record is never matched to a live connection of the same service.
    const entries = await presentTimelineRecords(page.data, [], liveDashboardDataSource);
    const label = removedRecordLabel(service);
    const now = Date.now();
    const nextHref =
      page.has_more && page.next_cursor
        ? `${REMOVED_PATH}?service=${encodeURIComponent(connectorId)}&cursor=${encodeURIComponent(page.next_cursor)}`
        : null;
    return (
      <RecordroomShellWithPalette host="this server">
        <ListPage intro={removedRecordsLine(service)} title={title} trail={trail}>
          <RowGroup>
            <div data-testid="removed-records-feed">
              {entries.map((entry) => (
                <RecordRow
                  account={label}
                  entry={entry}
                  key={`${entry.connectionId}:${entry.stream}:${entry.recordId}`}
                  linkless
                  now={now}
                />
              ))}
            </div>
          </RowGroup>
          {nextHref ? (
            <p>
              <Link className={buttonClass({ tone: "outlined" })} href={nextHref}>Show more</Link>
            </p>
          ) : null}
          {cursor ? (
            <p>
              <Link href={`${REMOVED_PATH}?service=${encodeURIComponent(connectorId)}`}>Back to the newest</Link>
            </p>
          ) : null}
        </ListPage>
      </RecordroomShellWithPalette>
    );
  } catch (err) {
    if (err instanceof ReferenceServerUnreachableError) {
      return (
        <RecordroomShellWithPalette host="this server">
          <ServerUnreachable />
        </RecordroomShellWithPalette>
      );
    }
    throw err;
  }
}
