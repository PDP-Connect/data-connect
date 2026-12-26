// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { Caption } from "@pdpp/brand-react";
import { countWords, formatCount } from "@pdpp/display/plain-words";
import { readPersonLanguage } from "../../../../history/server-day.ts";
import { navTrail } from "../../../../components/navigation-trail.ts";
import { sourceRecordLabel } from "../../../../lib/source-record-label.ts";
import { TechnicalPage } from "../../../../components/page-kinds.tsx";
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
import { connectorInstanceIdForConnection } from "../../../../sources/connection-id.ts";
import { resolveConnectionForRecordsRoute } from "../../../../sources/connection-route.ts";
import { readHealthIconCatalog } from "../../../../sources/[connector]/[stream]/health/health-icon-read.ts";
import { connectionDisplayName } from "../../../../lib/connection-display-name.ts";
import { findManifestForConnectorId } from "../../../../sources/lib/relationships.ts";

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
  let kind = sourceRecordLabel(streamName);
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
    kind = sourceRecordLabel(streamName, manifests ? findManifestForConnectorId(manifests, connectorId)?.streams : undefined);
    health = streamHealthResult;
  } catch (err) {
    if (err instanceof ReferenceServerUnreachableError) {
      return (
        <RecordroomShellWithPalette>
          <TechnicalPage title="Technical details">
          <ServerUnreachable />
          </TechnicalPage>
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
          kind={kind}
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
      kind={kind}
      language={await readPersonLanguage()}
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
  kind,
  language,
  sourceLabel,
  streamName,
}: {
  connectionId: string;
  connectorId: string;
  connectorIcon: ConnectorManifest["icon"];
  health: StreamHealth;
  kind: string;
  language: string;
  sourceLabel: string;
  streamName: string;
}) {
  const { fields, invalidTimes, sampled, totalRecords, limited } = health;
  const streamPath = `/data-sources/${encodeURIComponent(connectionId)}/${encodeURIComponent(streamName)}`;
  const checkedCount = formatCount(sampled, language);
  const absent = fields.filter((field) => field.declared && !field.present).map((field) => field.name);
  const missing = fields.filter((field) => field.present && field.nullCount > 0);
  const present = fields.filter((field) => field.present && field.nullCount === 0).map((field) => field.name);

  return (
    <RecordroomShellWithPalette>
      <TechnicalPage
        intro={`${countWords(sampled, { one: "record", other: "records" }, language)} checked${limited ? ` out of ${formatCount(totalRecords, language)}` : ""} · nothing you need to do`}
        mark={<ConnectorMark connectorId={connectorId} icon={connectorIcon} name={sourceLabel} />}
        title={`Technical details for ${kind}`}
        trail={navTrail(
          "/data-sources",
          { href: `/data-sources/${encodeURIComponent(connectionId)}`, label: sourceLabel },
          { href: streamPath, label: kind },
          { label: "Technical details" },
        )}
      >
        {sampled === 0 || fields.length === 0 ? (
          <RowGroup><EmptyRows note={sampled === 0 ? "No records to check yet." : "No field information is available."} /></RowGroup>
        ) : (
          <>
            <RowGroup label="What arrived">
              <Row name={missing.length || absent.length ? "The data source did not send some optional details." : "Every record has all of its details."} second={missing.length || absent.length ? "That is normal." : "These are the field names the data source sends."} />
              {invalidTimes > 0 ? (
                <Row
                  name="Some records have a date that is not complete."
                  second={`An app you limited by date does not get them: ${formatCount(invalidTimes, language)} of ${checkedCount} checked`}
                />
              ) : null}
            </RowGroup>
            {missing.length > 0 ? (
              <RowGroup label="Missing from some records">
                <ul className="rr-g-group__body">
                  {missing.map((field) => (
                    <li key={field.name}>
                      <Row name={field.name} second={`Missing from ${formatCount(field.nullCount, language)} of ${checkedCount}`} />
                    </li>
                  ))}
                </ul>
              </RowGroup>
            ) : null}
            {absent.length > 0 ? <RowGroup label="Missing from every record"><Row name={absent.join(", ")} /></RowGroup> : null}
            {present.length > 0 ? <RowGroup label="In every record"><Row name={present.join(", ")} /></RowGroup> : null}
          </>
        )}
      </TechnicalPage>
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
  kind,
  sourceLabel,
  streamName,
}: {
  connectionId: string;
  connectorId: string;
  connectorIcon: ConnectorManifest["icon"];
  kind: string;
  sourceLabel: string;
  streamName: string;
}) {
  return (
    <RecordroomShellWithPalette>
      <TechnicalPage title={`Technical details for ${kind}`} trail={navTrail("/data-sources", { href: `/data-sources/${encodeURIComponent(connectionId)}`, label: sourceLabel }, { href: `/data-sources/${encodeURIComponent(connectionId)}/${encodeURIComponent(streamName)}`, label: kind }, { label: "Technical details" })} intro={
          <span className="inline-flex items-center gap-2">
            <ConnectorMark connectorId={connectorId} icon={connectorIcon} name={sourceLabel} />
            <span>{sourceLabel}</span>
          </span>
        }>
      <div className="border-border/70 border-y py-4">
        <Caption as="p" className="text-foreground">
          Couldn’t check what arrived for {kind}.
        </Caption>
        <Caption as="p" className="mt-2 text-muted-foreground">
          Open{" "}
          <Link className="underline underline-offset-2" href={`/data-sources/${encodeURIComponent(connectionId)}`}>
            this data source
          </Link>{" "}
          to see what it has now.
        </Caption>
      </div>
      </TechnicalPage>
    </RecordroomShellWithPalette>
  );
}
