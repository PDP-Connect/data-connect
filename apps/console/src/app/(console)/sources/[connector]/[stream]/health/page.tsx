// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { navTrail } from "../../../../components/navigation-trail.ts";
import { humanizeFieldLabel } from "@pdpp/display";
import { CheckPage } from "../../../../components/page-kinds.tsx";
import { EmptyRows, Row, RowGroup } from "../../../../components/row.tsx";
import Link from "next/link";
import { notFound } from "next/navigation";
import { RecordroomShellWithPalette } from "@/app/(console)/components/recordroom-shell-with-palette.tsx";
import { ConnectorMark } from "@/app/(console)/components/connector-mark.tsx";
import { ServerUnreachable } from "../../../../components/server-unreachable.tsx";
import { ReferenceServerUnreachableError, ResourceServerHttpError } from "../../../../lib/owner-token.ts";
import {
  type ConnectorManifest,
  type StreamHealth,
  streamHealth,
} from "../../../../lib/rs-client.ts";
import {
  connectorInstanceIdForConnection,
  resolveConnectionForRecordsRoute,
} from "../../../connection-route.ts";
import { readHealthIconCatalog } from "./health-icon-read.ts";
import { connectionDisplayName } from "../../../../lib/connection-display-name.ts";
import { findManifestForConnectorId } from "../../../lib/relationships.ts";

export const dynamic = "force-dynamic";

const DEFAULT_SAMPLE = 2000;
const MAX_SAMPLE = 20_000;

export default async function StreamHealthPage({
  params,
  searchParams,
}: {
  params: Promise<{ connector: string; stream: string }>;
  searchParams: Promise<{ sample?: string }>;
}) {
  const { connector, stream } = await params;
  const { sample } = await searchParams;
  const routeId = decodeURIComponent(connector);
  const streamName = decodeURIComponent(stream);

  const parsedSample = Number.parseInt(sample ?? "", 10);
  const sampleSize =
    Number.isFinite(parsedSample) && parsedSample > 0 ? Math.min(parsedSample, MAX_SAMPLE) : DEFAULT_SAMPLE;

  let health: StreamHealth;
  let connectorId = routeId;
  let connectionId = routeId;
  let sourceLabel = routeId;
  let connectorIcon: ConnectorManifest["icon"] = null;
  try {
    const connection = await resolveConnectionForRecordsRoute(routeId);
    if (!connection) {
      notFound();
    }
    connectorId = connection.connector_id;
    connectionId = connection.connection_id;
    sourceLabel = connectionDisplayName(
      connection.display_name,
      connection.connector_display_name,
      connection.connector_id
    );
    const [manifests, streamHealthResult] = await Promise.all([
      readHealthIconCatalog(),
      streamHealth(connectorId, streamName, {
        connectorInstanceId: connectorInstanceIdForConnection(connection),
        sampleSize,
      }),
    ]);
    connectorIcon = manifests ? findManifestForConnectorId(manifests, connectorId)?.icon ?? null : null;
    health = streamHealthResult;
  } catch (err) {
    if (err instanceof ReferenceServerUnreachableError) {
      return (
        <RecordroomShellWithPalette>
          <CheckPage title="What arrived">
          <ServerUnreachable />
          </CheckPage>
        </RecordroomShellWithPalette>
      );
    }
    if (err instanceof ResourceServerHttpError && (err.status === 404 || err.status === 410)) {
      // The stream's records read returned 404/410 — the connector no longer
      // advertises this stream (renamed/retired in a newer manifest, or a stale
      // entry not yet reconciled). The sibling records list and record-detail
      // pages already handle this; the health view is reachable from the list
      // page's "Stream health →" link, so it must degrade the same calm way
      // instead of crashing to the records segment error boundary.
      return (
        <StreamHealthUnavailable
          connectionId={connectionId}
          connectorId={connectorId}
          connectorIcon={connectorIcon}
          sourceLabel={sourceLabel}
          streamName={streamName}
        />
      );
    }
    throw err;
  }

  return (
    <StreamHealthReport
      connectionId={connectionId}
      connectorId={connectorId}
      connectorIcon={connectorIcon}
      health={health}
      sourceLabel={sourceLabel}
      streamName={streamName}
    />
  );
}

// Success render for the health view. Extracted from the page loader so the
// loader stays a thin data-fetch + error-handler; all the per-field/summary
// render branches live here, in a presentational component.
function StreamHealthReport({
  connectionId,
  connectorId,
  connectorIcon,
  health,
  sourceLabel,
  streamName,
}: {
  connectionId: string;
  connectorId: string;
  connectorIcon: ConnectorManifest["icon"];
  health: StreamHealth;
  sourceLabel: string;
  streamName: string;
}) {
  const { fields, sampled, totalRecords, limited } = health;
  const streamPath = `/sources/${encodeURIComponent(connectionId)}/${encodeURIComponent(streamName)}`;
  const checkedCount = sampled.toLocaleString();
  const absent = fields.filter((field) => field.declared && !field.present).map((field) => humanizeFieldLabel(field.name));
  const missing = fields.filter((field) => field.present && field.nullCount > 0);
  const present = fields.filter((field) => field.present && field.nullCount === 0).map((field) => humanizeFieldLabel(field.name));

  return (
    <RecordroomShellWithPalette>
      <CheckPage
        verdict={`${checkedCount} record${sampled === 1 ? "" : "s"} checked${limited ? ` out of ${totalRecords.toLocaleString()}` : ""}`}
        title={`${humanizeFieldLabel(streamName)}: what arrived`}
        trail={navTrail(
          "/sources",
          { href: `/sources/${encodeURIComponent(connectionId)}`, label: sourceLabel },
          { href: streamPath, label: humanizeFieldLabel(streamName) },
          { label: "What arrived" },
        )}
        intro={
          <span className="inline-flex items-center gap-2">
            <ConnectorMark connectorId={connectorId} icon={connectorIcon} name={sourceLabel} />
            <span>{sourceLabel}</span>
          </span>
        }
      >
        {sampled === 0 || fields.length === 0 ? (
          <RowGroup><EmptyRows note={sampled === 0 ? "No records to check yet." : "No field information is available."} /></RowGroup>
        ) : (
          <>
            <p>{missing.length || absent.length ? "Some details are missing from these records." : "Every record has all of its details."}</p>
            {missing.length > 0 ? (
              <RowGroup label="Missing from some records">
                <ul className="rr-g-group__body">
                  {missing.map((field) => (
                    <li key={field.name}>
                      <Row name={`${humanizeFieldLabel(field.name)} · missing from ${field.nullCount.toLocaleString()} of ${checkedCount}`} />
                    </li>
                  ))}
                </ul>
              </RowGroup>
            ) : null}
            {absent.length > 0 ? <p>Missing from every record: {absent.join(", ")}</p> : null}
            {present.length > 0 ? <p>In every record: {present.join(", ")}</p> : null}
          </>
        )}
      </CheckPage>
    </RecordroomShellWithPalette>
  );
}

// Bounded "this stream is gone" state for the health view. Mirrors the
// stream-list page's `not available` surface so a retired/renamed stream
// reached via the "Stream health →" link degrades calmly instead of crashing
// to the records segment error boundary.
function StreamHealthUnavailable({
  connectionId,
  connectorId,
  connectorIcon,
  sourceLabel,
  streamName,
}: {
  connectionId: string;
  connectorId: string;
  connectorIcon: ConnectorManifest["icon"];
  sourceLabel: string;
  streamName: string;
}) {
  return (
    <RecordroomShellWithPalette>
      <CheckPage title={`${humanizeFieldLabel(streamName)}: what arrived`} trail={navTrail("/sources", { href: `/sources/${encodeURIComponent(connectionId)}`, label: sourceLabel }, { label: humanizeFieldLabel(streamName) }, { label: "What arrived" })} intro={
          <span className="inline-flex items-center gap-2">
            <ConnectorMark connectorId={connectorId} icon={connectorIcon} name={sourceLabel} />
            <span>{sourceLabel}</span>
          </span>
        }>
      <div className="border-border/70 border-y py-4">
        <p className="pdpp-caption text-foreground">
          What arrived is not available for {sourceLabel}.
        </p>
        <p className="pdpp-caption mt-2 text-muted-foreground">
          Open{" "}
          <Link className="underline underline-offset-2" href={`/sources/${encodeURIComponent(connectionId)}`}>
            this data source
          </Link>{" "}
          to see what it has now.
        </p>
        <p className="pdpp-caption mt-2 text-muted-foreground">
          The data source's current manifest no longer lists {streamName}. It may have been renamed or retired, or
          this address may be out of date.
        </p>
      </div>
      </CheckPage>
    </RecordroomShellWithPalette>
  );
}
