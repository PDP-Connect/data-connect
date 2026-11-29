// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { IcTimestamp } from "@pdpp/brand-react";
import { humanizeFieldLabel } from "@pdpp/display";
import { Section } from "@pdpp/operator-ui/components/primitives";
import { CheckPage } from "../../../../components/page-kinds.tsx";
import { EmptyRows, Row, RowGroup } from "../../../../components/row.tsx";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Fragment } from "react";
import { RecordroomShellWithPalette } from "@/app/(console)/components/recordroom-shell-with-palette.tsx";
import { ConnectorMark } from "@/app/(console)/components/connector-mark.tsx";
import { ServerUnreachable } from "../../../../components/server-unreachable.tsx";
import { ReferenceServerUnreachableError, ResourceServerHttpError } from "../../../../lib/owner-token.ts";
import {
  type ConnectorManifest,
  type FieldHealth,
  type StreamHealth,
  listConnectorManifests,
  streamHealth,
} from "../../../../lib/rs-client.ts";
import {
  connectorInstanceIdForConnection,
  resolveConnectionForRecordsRoute,
} from "../../../connection-route.ts";
import { optionalServerData, readServerData } from "../../../../lib/server-read.ts";
import { connectionDisplayName } from "../../../../lib/connection-display-name.ts";
import { findManifestForConnectorId } from "../../../lib/relationships.ts";

export const dynamic = "force-dynamic";

const DEFAULT_SAMPLE = 2000;
const MAX_SAMPLE = 20_000;

const TH = "pdpp-eyebrow border-border/70 border-b px-3 py-2 text-left text-muted-foreground";
const TD = "pdpp-caption border-border/70 border-b px-3 py-2 align-top";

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
    const [manifestRead, streamHealthResult] = await Promise.all([
      readServerData(optionalServerData(listConnectorManifests())),
      streamHealth(connectorId, streamName, {
        connectorInstanceId: connectorInstanceIdForConnection(connection),
        sampleSize,
      }),
    ]);
    const manifests = manifestRead.available ? manifestRead.data : null;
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
  const { fields, summary, emittedAt, cursorField, cursorRange } = health;
  const streamPath = `/sources/${encodeURIComponent(connectionId)}/${encodeURIComponent(streamName)}`;

  // GRAMMAR.md 7: how the records were checked folds at the foot, under Technical details.
  const technical = (
    <>
        <p className="pdpp-caption pt-3 text-muted-foreground">Here is how we checked these records.</p>
        <p className="pdpp-caption pt-3 text-muted-foreground">
          These checks use {health.sampled.toLocaleString()} of {health.totalRecords.toLocaleString()} records
          {health.limited ? `; the sample limit is ${health.sampleLimit.toLocaleString()}` : ""}.
          {" "}You can change the sample size with ?sample=N, up to {MAX_SAMPLE.toLocaleString()}.
        </p>

      <Section title="Summary">
        <p className="pdpp-body break-words">
          <Stat label="declared" n={summary.declared} />
          <Stat label="present" n={summary.present} />
          <Stat label="entirely null" n={summary.entirelyNull} warn={summary.entirelyNull > 0} />
          <Stat label="const-valued" n={summary.constValued} />
          {summary.declaredButAbsent > 0 && <Stat label="declared-but-absent" n={summary.declaredButAbsent} warn />}
          {summary.undeclaredPresent > 0 && <Stat label="undeclared-but-present" n={summary.undeclaredPresent} warn />}
        </p>
        {health.limited && (
          <p className="pdpp-caption mt-2 text-muted-foreground">
            Measured from a {health.sampleLimit.toLocaleString()}-record sample of this{" "}
            {health.totalRecords.toLocaleString()}-record stream. Raise it with{" "}
            <code className="rounded bg-muted px-1 font-mono">?sample=N</code> (max {MAX_SAMPLE.toLocaleString()}).
          </p>
        )}
      </Section>

      <Section title="Freshness">
        <div className="overflow-x-auto rounded-md border border-border/70">
          <table className="min-w-full">
            <thead className="bg-muted/40">
              <tr>
                <th className={TH}>field</th>
                <th className={TH}>min</th>
                <th className={TH}>max</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td className={`${TD} font-mono`}>emitted_at</td>
                <td className={`${TD} whitespace-nowrap tabular-nums`}>
                  {emittedAt.min ? <IcTimestamp value={emittedAt.min} /> : <Dash />}
                </td>
                <td className={`${TD} whitespace-nowrap tabular-nums`}>
                  {emittedAt.max ? <IcTimestamp value={emittedAt.max} /> : <Dash />}
                </td>
              </tr>
              {cursorField && (
                <tr>
                  <td className={`${TD} font-mono`}>
                    {cursorField} <span className="text-muted-foreground">(cursor)</span>
                  </td>
                  <td className={`${TD} whitespace-nowrap tabular-nums`}>{cursorRange?.min ?? <Dash />}</td>
                  <td className={`${TD} whitespace-nowrap tabular-nums`}>{cursorRange?.max ?? <Dash />}</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        {!cursorField && (
          <p className="pdpp-caption mt-2 text-muted-foreground italic">
            This stream tracks freshness by ingestion time only; its manifest declares no cursor field.
          </p>
        )}
      </Section>

      <Section title={`Fields (${fields.length})`}>
        {fields.length === 0 ? (
          <p className="pdpp-caption text-muted-foreground italic">No fields in manifest or sample.</p>
        ) : (
          <>
            {/* Mobile */}
            <ul className="divide-y divide-border/70 border-border/70 border-y sm:hidden">
              {fields.map((f) => (
                <li className={`px-3 py-3 ${rowBg(f)}`} key={f.name}>
                  <FieldCard field={f} sampled={health.sampled} />
                </li>
              ))}
            </ul>

            {/* Desktop */}
            <div className="hidden overflow-x-auto rounded-md border border-border/70 sm:block">
              <table className="min-w-full">
                <thead className="bg-muted/40">
                  <tr>
                    <th className={TH}>field</th>
                    <th className={TH}>declared</th>
                    <th className={TH}>present</th>
                    <th className={TH}>null %</th>
                    <th className={TH}>distinct</th>
                    <th className={TH}>example</th>
                  </tr>
                </thead>
                <tbody>
                  {fields.map((f) => (
                    <tr className={rowBg(f)} key={f.name}>
                      <td className={`${TD} whitespace-nowrap font-mono`}>
                        <span className="break-all font-medium">{f.name}</span>
                        {flagLabels(f).map((lbl) => (
                          <Fragment key={lbl}>
                            {" "}
                            <span className="text-[color:var(--warning)]">{lbl}</span>
                          </Fragment>
                        ))}
                      </td>
                      <td className={TD}>{f.declared ? "yes" : <span className="text-muted-foreground">no</span>}</td>
                      <td className={TD}>{f.present ? "yes" : <span className="text-muted-foreground">no</span>}</td>
                      <td className={`${TD} whitespace-nowrap tabular-nums`}>{nullPct(f, health.sampled)}</td>
                      <td className={`${TD} whitespace-nowrap tabular-nums`}>
                        {f.distinctValues}
                        {f.distinctCapped ? "+" : ""}
                      </td>
                      <td className={`${TD} text-muted-foreground`}>
                        <span className="block max-w-[24rem] truncate" title={f.sampleValue ?? ""}>
                          {f.sampleValue ?? ""}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </Section>
    </>
  );

  return (
    <RecordroomShellWithPalette>
      <CheckPage technicalFold={technical} verdict={`${health.sampled.toLocaleString()} record${health.sampled === 1 ? "" : "s"} checked`} title={`${humanizeFieldLabel(streamName)}: what arrived`} trail={[
          { href: "/sources", label: "Data sources" },
          { href: `/sources/${encodeURIComponent(connectionId)}`, label: sourceLabel },
          { href: streamPath, label: humanizeFieldLabel(streamName) },
          { label: "What arrived" },
        ]} intro={
          <span className="inline-flex items-center gap-2">
            <ConnectorMark connectorId={connectorId} icon={connectorIcon} name={sourceLabel} />
            <span>{sourceLabel}</span>
          </span>
        }>

      <RowGroup label="What the records show">
        {health.sampled === 0 ? <EmptyRows note="No records to check yet." /> : null}
        {health.sampled > 0 && fields.length === 0 ? <EmptyRows note="No field information is available." /> : null}
        {health.sampled > 0 && fields.length > 0
          ? fields.map((field) => (
              <Row
                key={field.name}
                label="check"
                name={humanizeFieldLabel(field.name)}
                second={field.nullCount > 0
                  ? `${field.nullCount.toLocaleString()} checked record${field.nullCount === 1 ? " is" : "s are"} missing ${humanizeFieldLabel(field.name)}.`
                  : `Every checked record has ${humanizeFieldLabel(field.name)}.`}
              />
            ))
          : null}
      </RowGroup>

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
      <CheckPage title={`${humanizeFieldLabel(streamName)}: what arrived`} trail={[
          { href: "/sources", label: "Data sources" },
          { href: `/sources/${encodeURIComponent(connectionId)}`, label: sourceLabel },
          { label: humanizeFieldLabel(streamName) },
          { label: "What arrived" },
        ]} intro={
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
        <details className="mt-3 border-border/70 border-t pt-3">
          <summary className="pdpp-caption cursor-pointer font-medium text-foreground">Details</summary>
          <p className="pdpp-caption pt-3 text-muted-foreground">
            The data source's current manifest no longer lists {streamName}. It may have been renamed or retired, or
            this address may be out of date.
          </p>
        </details>
      </div>
      </CheckPage>
    </RecordroomShellWithPalette>
  );
}

function Stat({ n, label, warn = false }: { n: number; label: string; warn?: boolean }) {
  return (
    <>
      <span className={`font-medium tabular-nums ${warn && n > 0 ? "text-[color:var(--warning)]" : ""}`}>{n}</span>{" "}
      <span className="text-muted-foreground">{label}</span>
      {" · "}
    </>
  );
}

function Dash() {
  return <span className="text-muted-foreground">—</span>;
}

function nullPct(f: FieldHealth, sampled: number): string {
  if (sampled === 0) {
    return "—";
  }
  const total = f.nullCount + f.nonNullCount;
  if (total === 0) {
    return "—";
  }
  const pct = (f.nullCount / total) * 100;
  return `${pct.toFixed(pct === 100 || pct === 0 ? 0 : 1)}%`;
}

function flagLabels(f: FieldHealth): string[] {
  const flags: string[] = [];
  if (f.declared && !f.present) {
    flags.push("[absent]");
  }
  if (!f.declared && f.present) {
    flags.push("[undeclared]");
  }
  if (f.present && f.nonNullCount === 0) {
    flags.push("[all-null]");
  }
  if (f.nonNullCount > 0 && f.distinctValues === 1) {
    flags.push("[const]");
  }
  return flags;
}

function rowBg(f: FieldHealth): string {
  const flagged =
    (f.declared && !f.present) ||
    (!f.declared && f.present) ||
    (f.present && f.nonNullCount === 0) ||
    (f.nonNullCount > 0 && f.distinctValues === 1);
  return flagged ? "bg-[color:var(--warning-wash)]" : "";
}

function FieldCard({ field: f, sampled }: { field: FieldHealth; sampled: number }) {
  return (
    <dl className="pdpp-caption grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
      <dt className="text-muted-foreground">field</dt>
      <dd className="break-all font-mono">
        <span className="font-medium">{f.name}</span>
        {flagLabels(f).map((lbl) => (
          <Fragment key={lbl}>
            {" "}
            <span className="text-[color:var(--warning)]">{lbl}</span>
          </Fragment>
        ))}
      </dd>
      <dt className="text-muted-foreground">declared</dt>
      <dd>{f.declared ? "yes" : "no"}</dd>
      <dt className="text-muted-foreground">present</dt>
      <dd>{f.present ? "yes" : "no"}</dd>
      <dt className="text-muted-foreground">null %</dt>
      <dd className="tabular-nums">{nullPct(f, sampled)}</dd>
      <dt className="text-muted-foreground">distinct</dt>
      <dd className="tabular-nums">
        {f.distinctValues}
        {f.distinctCapped ? "+" : ""}
      </dd>
      {f.sampleValue && (
        <>
          <dt className="text-muted-foreground">example</dt>
          <dd className="break-words text-muted-foreground">{f.sampleValue}</dd>
        </>
      )}
    </dl>
  );
}
