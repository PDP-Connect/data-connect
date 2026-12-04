// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { navTrail } from "../../../../components/navigation-trail.ts";
import { optionalServerData } from "../../../../lib/server-read.ts";
import type { FeedStream } from "@pdpp/connector-protocol";
import {
  buildRecordPreview,
  classifyRecordKind,
  deriveDeclaredFieldTypes,
  deriveFieldSchemaTypes,
  humanizeFieldLabel,
  formatRecordFieldValue,
} from "@pdpp/display";
import { partExpansionNames, presentRecordParts, readWithOptionalParts } from "./record-parts.ts";
import { RecordRow } from "../../../../components/record-row.tsx";
import { recordDateText, recordFieldEntries } from "./record-fields.ts";
import { RecordDate } from "./record-date.tsx";
import { readPersonOffset } from "../../../../history/server-day.ts";
import { Field } from "../../../../components/field.tsx";
import { Row, RowGroup } from "../../../../components/row.tsx";
import { ThingPage, TechnicalPage } from "../../../../components/page-kinds.tsx";
import { buildPeekFields, hasFieldCapabilities, isFieldGranted, omitWithheldFields } from "@pdpp/operator-ui/components/views/explorer-utils";
import { pickSearchDisplayTimestamp, recordEventTime } from "@pdpp/operator-ui/lib/search-record-timestamps";
import { declaredRolesFromCapabilities } from "@pdpp/operator-ui/explore/explore-data-assembler";
import { exploreRecordCalendarDate, exploreRecordSecond } from "../../../../explore/explore-presentation.ts";
import { notFound } from "next/navigation";
import { RecordInspector } from "@/app/(console)/components/record-inspector.tsx";
import { RecordroomShellWithPalette } from "@/app/(console)/components/recordroom-shell-with-palette.tsx";
import { ServerUnreachable } from "../../../../components/server-unreachable.tsx";
import { ReferenceServerUnreachableError, ResourceServerHttpError } from "../../../../lib/owner-token.ts";
import { pickSemanticTimestamp } from "../../../../lib/record-timestamps.ts";
import {
  type ExpandCapability,
  getRecord,
  getStreamMetadata,
  listConnectorManifests,
  type StreamMetadata,
  type StreamRecord,
} from "../../../../lib/rs-client.ts";
import {
  connectorInstanceIdForConnection,
  resolveConnectionForRecordsRoute,
} from "../../../connection-route.ts";
import { connectionDisplayName } from "../../../../lib/connection-display-name.ts";
import {
  buildRelatedLinks,
  candidateParentStreamsForChild,
  childHasOneBackLinksFromManifest,
  findManifestForConnectorId,
  findParentBackLink,
  mergeParentBackLinks,
  parentRelationsForChild,
  reverseChildListDedupKey,
  reverseChildListLinksFromManifest,
} from "../../../lib/relationships.ts";
import { manifestFieldLabels } from "../../../../lib/record-field-words.ts";
import { sourceRecordLabel } from "../../../../lib/source-record-label.ts";
import { partLinksForRecord } from "../../../../explore/explore-peek-relationships.ts";
import { recordTitlePreview } from "./record-title.ts";

export const dynamic = "force-dynamic";

export default async function RecordDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ connector: string; stream: string; recordKey: string }>;
  searchParams?: Promise<{ technical?: string }>;
}) {
  const { connector, stream, recordKey } = await params;
  const technical = (await searchParams)?.technical === "1";
  const routeId = decodeURIComponent(connector);
  const streamName = decodeURIComponent(stream);
  const recordId = decodeURIComponent(recordKey);

  let record: StreamRecord;
  let connectionId = routeId;
  let connectorId = routeId;
  let sourceLabel = routeId;
  let recordMetadata: StreamMetadata | null = null;
  let recordLabel: string | undefined;
  let partMetadata: Record<string, StreamMetadata | null> = {};
  let expandCapabilities: ExpandCapability[] = [];
  let parentRelations: Array<{ parentStream: string; capability: ExpandCapability }> = [];
  interface ManifestStream {
    name: string;
    query?: { expand?: Array<{ name: string }> };
    relationships?: Array<{ name: string; stream?: string; foreign_key?: string; cardinality?: string }>;
  }
  let childManifestStream: ManifestStream | undefined;
  // All streams in this connector's manifest — used to enumerate child streams
  // whose declared `has_one` points back at the displayed (parent) stream, for
  // reverse parent → filtered-child-list links.
  let connectorStreams: ManifestStream[] = [];
  try {
    const connection = await resolveRecordsConnection(routeId);
    connectionId = connection.connection_id;
    connectorId = connection.connector_id;
    sourceLabel = connectionDisplayName(
      connection.display_name,
      connection.connector_display_name,
      connection.connector_id
    );
    const connectorInstanceId = connectorInstanceIdForConnection(connection);
    // Fetch the record, this stream's metadata (for parent → child relations),
    // and the connector manifest together. The manifest is used only to prune
    // parent metadata reads; child → parent link semantics come from live
    // `expand_capabilities`, not fabricated manifest fields.
    const [metadataResult, manifests] = await Promise.all([
      optionalServerData(getStreamMetadata(connection.connector_id, streamName, { connectionId, connectorInstanceId })),
      listConnectorManifests(),
    ]);
    recordMetadata = metadataResult;
    expandCapabilities = Array.isArray(metadataResult?.expand_capabilities) ? metadataResult.expand_capabilities : [];
    const connectorManifest = findManifestForConnectorId(manifests, connection.connector_id);
    const summary = (connectorManifest as {mobile?: {pageshim?: {summary?: {stream?: string; singular?: string}}}} | undefined)?.mobile?.pageshim?.summary;
    if (summary?.stream === streamName && summary.singular?.trim()) recordLabel = humanizeFieldLabel(summary.singular);
    connectorStreams = (connectorManifest?.streams ?? []) as ManifestStream[];
    childManifestStream = connectorStreams.find((s) => s.name === streamName);
    const partNames = technical ? [] : partExpansionNames(connectorStreams as FeedStream[], expandCapabilities);
    record = await readWithOptionalParts(
      expand => getRecord(connection.connector_id, streamName, recordId, { connectionId, connectorInstanceId, expand }),
      partNames,
    );
    partMetadata = Object.fromEntries(await Promise.all(expandCapabilities.filter(cap => partNames.includes(cap.name)).map(async cap => {
      const target = cap.target_stream ?? cap.stream ?? "";
      return [target, await optionalServerData(getStreamMetadata(connection.connector_id, target, {connectionId, connectorInstanceId}))];
    })));

    const parentMetadata = await Promise.all(
      candidateParentStreamsForChild(connectorManifest?.streams, streamName).map(async (parentStream) => {
        const metadata = await optionalServerData(getStreamMetadata(connection.connector_id, parentStream, {
          connectionId,
          connectorInstanceId,
        }));
        return {
          expandCapabilities: Array.isArray(metadata?.expand_capabilities) ? metadata.expand_capabilities : [],
          parentStream,
        };
      })
    );
    parentRelations = parentRelationsForChild(parentMetadata, streamName);
  } catch (err) {
    if (err instanceof ReferenceServerUnreachableError) {
      return (
        <RecordroomShellWithPalette>
          <ThingPage title="Data sources">
          <ServerUnreachable />
          </ThingPage>
        </RecordroomShellWithPalette>
      );
    }
    // A 404/410 from the resource server is an expected end-state for a record
    // route: the record was deleted, or its stream was retired/renamed in a
    // newer manifest and `getRecord` can no longer resolve it (owner-mode
    // visibility is manifest-derived). The reference returns "Record not found"
    // for both, so this surfaces as the standard not-found page. Branch on the
    // typed `ResourceServerHttpError.status` — authoritative and 410-aware —
    // rather than substring-matching the wrapped message.
    notFoundIfRecordGone(err);
    throw err;
  }

  const connectorHref = `/sources/${encodeURIComponent(connectionId)}`;
  const streamHref = `${connectorHref}/${encodeURIComponent(streamName)}`;
  const recordReadUrl = `/v1/streams/${encodeURIComponent(streamName)}/records/${encodeURIComponent(record.id)}?${new URLSearchParams(
    {
      connection_id: connectionId,
      connector_id: connectorId,
    }
  ).toString()}`;
  const fieldCapabilities = Object.entries(recordMetadata?.field_capabilities ?? {}).map(([name, capability]) => ({
    granted: isFieldGranted(capability),
    name,
    // Carry the declared presentation ROLE too (not just the type) so the detail
    // page can derive the same honest display title the feed row uses — otherwise
    // the H1 falls back to the raw record key (the live "snake_case/uuid as H1" defect).
    role: typeof capability.role === "string" ? capability.role : undefined,
    type: typeof capability.type === "string" ? capability.type : undefined,
  }));
  // StreamMetadata uses [k: string]: unknown, so narrow consent_time_field /
  // cursor_field to the typed shape pickSemanticTimestamp expects. Drives both
  // the page header (below) and the inspector's authored-date row.
  const tsMetadata = recordMetadata
    ? {
        consent_time_field:
          typeof recordMetadata.consent_time_field === "string" ? recordMetadata.consent_time_field : null,
        cursor_field: typeof recordMetadata.cursor_field === "string" ? recordMetadata.cursor_field : null,
      }
    : null;
  // Withheld fields never leave the server: every value below, and the props sent to the client inspector, derive from this.
  const filteredRecordData = omitWithheldFields(record.data, hasFieldCapabilities(recordMetadata) ? fieldCapabilities : null);
  if (filteredRecordData === null) {
    // Unknown field policy never falls back to the raw body: show the segment error page instead.
    throw new Error("Field permissions could not be read, so this record is not shown.");
  }
  const recordData = filteredRecordData;
  const semanticTs = pickSemanticTimestamp(tsMetadata, recordData);
  const initialOffset = await readPersonOffset();
  const now = Date.now();
  const declaredRoles = declaredRolesFromCapabilities(fieldCapabilities);
  const display = pickSearchDisplayTimestamp({ data: recordData, emittedAt: record.emitted_at, metadata: tsMetadata });
  const displayAt = exploreRecordCalendarDate(display.value) ? display.value : record.emitted_at;
  const sourceUpdatedAt = recordEventTime(displayAt, recordData, declaredRoles);
  const updatedAt = <RecordDate initialOffset={initialOffset} value={sourceUpdatedAt} />;
  const inspectorRecord = {
    bodyJson: JSON.stringify(recordData, null, 2),
    connectionDisplayName: sourceLabel,
    connectionId,
    connectorId,
    emittedAt: record.emitted_at,
    error: null,
    fields: buildPeekFields(recordData, fieldCapabilities),
    readUrl: recordReadUrl,
    recordId: record.id,
    recordSizeBytes: typeof record.record_json_bytes === "number" ? record.record_json_bytes : null,
    // Honest: the authored date is shown only when a semantic field is declared;
    // the inspector keeps its raw value under Details.
    semanticTimestamp: semanticTs
      ? { field: semanticTs.field, label: semanticTs.field, value: semanticTs.value }
      : null,
    stream: streamName,
  };

  // Honest display TITLE for the H1 — built from the SAME canonical RecordPreview the
  // feed/peek/stream-table use, then rendered through the ONE shared RecordIdentity cell
  // below (NOT a second inline copy of the view logic). The cell leads with the declared
  // title when present, else the first honest generic field, else the record key rendered
  // quiet/derived — never a raw uuid styled as an authored title.
  const declaredTypes = deriveDeclaredFieldTypes({ field_capabilities: recordMetadata?.field_capabilities });
  const detailKind = classifyRecordKind(streamName, recordData, declaredTypes, undefined, declaredRoles).kind;
  const detailPreview = recordTitlePreview(
    buildRecordPreview(detailKind, recordData, declaredTypes, declaredRoles),
    detailKind,
    streamName,
    recordLabel
  );
  const detailRecordLabel = recordLabel ?? sourceRecordLabel(streamName, connectorStreams as never);
  // The reliable, server-declared image signal (declared blob field with a usable
  // fetch_url) — the SAME signal the inspector resolves; passed to the cell so the H1
  // shows the image mark from a reliable signal, never a preview sniff.

  // Parent → child relations declared on THIS (parent) stream.
  const relatedLinks = buildRelatedLinks(expandCapabilities, { connectionId, parentRecordKey: record.id });
  // Reverse parent → filtered-child-list links: for each child stream that
  // declares a `has_one` back to THIS (parent) stream, link to that child's
  // list filtered by the parent key. Deduplicated against any forward
  // `has_many` link that already resolves to the same `(child stream, filter
  // field)` filtered list (D6 in the OpenSpec design).
  const forwardChildListKeys = new Set(
    relatedLinks
      .filter((link) => link.navigable && link.cardinality === "has_many" && link.childParentKeyField)
      .map((link) => reverseChildListDedupKey(link.targetStream, link.childParentKeyField as string))
  );
  const reverseChildListLinks = reverseChildListLinksFromManifest(
    connectorStreams,
    { connectionId, parentRecordKey: record.id, parentStream: streamName },
    forwardChildListKeys
  );
  // Child → parent back-links from two sources:
  //   1. Parent streams' expand_capabilities (server metadata, covers parent-declared has_many/has_one)
  //   2. Child's own manifest has_one relationships (covers child-declared has_one like Chase transactions→account)
  const parentBackLinkFromMeta = findParentBackLink(streamName, recordData, parentRelations, { connectionId });
  const childHasOneLinks = childHasOneBackLinksFromManifest(childManifestStream, recordData, { connectionId });
  // Merge the two manifest sources, preferring the metadata-derived link, and
  // deduplicate by (parentStream, child parent-key field) — NOT parentStream
  // alone. Two declared has_one edges to the same parent stream via different
  // fields (e.g. a YNAB transaction's account_id and transfer_account_id, both →
  // accounts) point at different parent records, so both must render.
  const allParentBackLinks = mergeParentBackLinks(parentBackLinkFromMeta, childHasOneLinks);

  const partLinks = partLinksForRecord(connectorStreams as FeedStream[], {relatedLinks, reverseChildListLinks});

  const parts = presentRecordParts(partLinks, expandCapabilities, record.expanded, partMetadata);
  const textPartCount = parts.filter(part => part.texts.length).length;

  return (
    <RecordroomShellWithPalette>
      {technical ? <TechnicalPage intro="Ids and raw values for whoever is helping you with a problem." title="Technical details for this record" trail={navTrail("/sources", { href: `${streamHref}/${encodeURIComponent(recordId)}`, label: detailPreview.title ?? "Record" }, { label: "Technical details" })}>

      <RecordInspector
        fieldLabels={manifestFieldLabels(childManifestStream as Parameters<typeof manifestFieldLabels>[0])}
        streamLabel={sourceRecordLabel(streamName, connectorStreams as never)}
        fieldSchemaTypes={deriveFieldSchemaTypes(recordMetadata)}
        hiddenBodyFields={semanticTs ? [semanticTs.field] : undefined}
        record={inspectorRecord}
        relationships={{
          parentBackLinks: allParentBackLinks,
          relatedLinks,
          reverseChildListLinks,
        }}
        streamRecordsHref={streamHref}
      />
      </TechnicalPage> : <ThingPage
        title={detailPreview.title}
        intro={textPartCount ? undefined : <>{exploreRecordSecond({stream: streamName, preview: detailPreview, recordLabel: detailRecordLabel, connectionDisplayName: sourceLabel}, {account: sourceLabel})} · {updatedAt}</>}
        trail={navTrail("/sources", { href: connectorHref, label: sourceLabel }, { href: streamHref, label: sourceRecordLabel(streamName, connectorStreams as never) })}
        technical={`${streamHref}/${encodeURIComponent(recordId)}?technical=1`}
      >
        {parts.filter(part => part.texts.length).map(part => <RowGroup key={part.relation ?? part.stream} label={textPartCount > 1 ? humanizeFieldLabel(part.stream) : undefined}>{part.texts.map(text => <p key={text} className="rr-g-record-text">{text}</p>)}</RowGroup>)}
        {textPartCount ? <p className="rr-g-page__intro">{exploreRecordSecond({stream: streamName, preview: detailPreview, recordLabel: detailRecordLabel, connectionDisplayName: sourceLabel}, {account: sourceLabel})} · {updatedAt}</p> : null}
        <RowGroup>
          {recordFieldEntries(recordData, fieldCapabilities, (childManifestStream as { schema?: { properties?: Record<string, unknown> } } | undefined)?.schema?.properties, detailPreview.title, semanticTs?.field, streamName === "threads").map(([name, value]) => {
            const date = recordDateText(value, recordMetadata?.field_capabilities?.[name]?.schema ?? (childManifestStream as {schema?: {properties?: Record<string, unknown>}} | undefined)?.schema?.properties?.[name], fieldCapabilities.find(field => field.name === name)?.role, now, initialOffset);
            return (
              <Field key={name} label={manifestFieldLabels(childManifestStream as Parameters<typeof manifestFieldLabels>[0])[name] ?? humanizeFieldLabel(name)}>
                <p className="rr-g-record-text">{date && typeof value === "string" ? <RecordDate initialOffset={initialOffset} now={now} value={value} /> : formatRecordFieldValue(value, name, declaredTypes[name], deriveFieldSchemaTypes(recordMetadata)[name], recordData)?.text ?? (typeof value === "object" ? JSON.stringify(value, null, 2) : String(value))}</p>
              </Field>
            );
          })}
        </RowGroup>
        {parts.filter(part => part.rows.length).map(part => <RowGroup key={part.relation ?? part.stream} label={humanizeFieldLabel(part.stream)}>
          {part.rows.map(child => {
            const metadata = partMetadata[part.stream];
            const roles = declaredRolesFromCapabilities(Object.entries(metadata?.field_capabilities ?? {}).map(([name, field]) => ({name, granted: isFieldGranted(field), role: typeof field.role === "string" ? field.role : undefined, type: field.type})));
            return <RecordRow key={child.id} now={Date.now()} entry={{connectionId, connectorId, connectionDisplayName: sourceLabel, stream: part.stream, recordId: child.id, displayAt: child.emitted_at, emittedAt: child.emitted_at, displayIsSemantic: false, preview: buildRecordPreview("generic", child.data, deriveDeclaredFieldTypes(metadata), roles) ?? undefined}} />;
          })}
          {part.allLabel ? <Row href={part.href} name={part.allLabel} /> : null}
        </RowGroup>)}
        {parts.some(part => part.fallback) ? <RowGroup label="In this record">{parts.filter(part => part.fallback).map(part => <Row key={part.relation ?? part.stream} href={part.href} name={humanizeFieldLabel(part.stream)} />)}</RowGroup> : null}
      </ThingPage>}

    </RecordroomShellWithPalette>
  );
}

async function resolveRecordsConnection(routeId: string) {
  const connection = await resolveConnectionForRecordsRoute(routeId);
  if (!connection) {
    notFound();
  }
  return connection;
}

function notFoundIfRecordGone(err: unknown): void {
  if (err instanceof ResourceServerHttpError && (err.status === 404 || err.status === 410)) {
    notFound();
  }
}
