// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { navTrail } from "../../../../components/navigation-trail.ts";
import { optionalServerData, readLinkedRecordPolicy, readServerData } from "../../../../lib/server-read.ts";
import type { FeedStream } from "@pdpp/connector-protocol";
import {
  buildRecordPreview,
  declaredAttachmentsFromMetadata,
  classifyRecordKind,
  deriveDeclaredFieldTypes,
  deriveFieldSchemaTypes,
  humanRecordTitle,
  humanizeFieldLabel,
  isContentlessRecord,
  formatRecordFieldValue,
  type StreamManifestEntry,
  streamSingularLabel,
  formattedRecordExcerpt,
  formattedRecordText,
  isPageCode,
  recordTextMediaType,
  recordWebUrl,
} from "@pdpp/display";
import { orderedRecordParts, partExpansionNames, presentRecordParts, readWithOptionalParts, RECORD_PART_PREVIEW_LIMIT } from "../../../../sources/[connector]/[stream]/[recordKey]/record-parts.ts";
import { RecordBodyText } from "../../../../components/record-body-text.tsx";
import { RecordRow } from "../../../../components/record-row.tsx";
import { RecordWebLink } from "../../../../components/record-web-link.tsx";
import { recordDateText, recordFieldEntries } from "../../../../sources/[connector]/[stream]/[recordKey]/record-fields.ts";
import { RecordDate } from "../../../../sources/[connector]/[stream]/[recordKey]/record-date.tsx";
import { readPersonLanguage, readPersonZone } from "../../../../history/server-day.ts";
import { Field } from "../../../../components/field.tsx";
import { Row, RowGroup } from "../../../../components/row.tsx";
import { ThingPage, TechnicalPage } from "../../../../components/page-kinds.tsx";
import { buildPeekFields, fieldPolicyOf, isFieldGranted, omitWithheldFields } from "@pdpp/operator-ui/components/views/explorer-utils";
import { declaredEventTimeField, pickSearchDisplayTimestamp, recordEventTime } from "@pdpp/operator-ui/lib/search-record-timestamps";
import { declaredRolesFromCapabilities } from "@pdpp/operator-ui/explore/explore-data-assembler";
import { exploreRecordCalendarDate } from "../../../../explore/explore-presentation.ts";
import { notFound, redirect, unstable_rethrow } from "next/navigation";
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
  OwnerRecordConnectionEndedError,
  OwnerRecordHandleUnavailableError,
  queryRecords,
  type StreamMetadata,
  type StreamRecord,
} from "../../../../lib/rs-client.ts";
import { connectorInstanceIdForConnection } from "../../../../sources/connection-id.ts";
import { resolveConnectionForRecordsRoute } from "../../../../sources/connection-route.ts";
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
} from "../../../../sources/lib/relationships.ts";
import { manifestFieldLabels } from "../../../../lib/record-field-words.ts";
import { midSentenceKind, sourceRecordLabel } from "../../../../lib/source-record-label.ts";
import { partLinksForRecord } from "../../../../explore/explore-peek-relationships.ts";
import { RecordPage } from "../../../../components/record-page.tsx";
import { ReadingView } from "../../../../components/reading-view.tsx";
import { type ReadingStream, decodeDeclaredText, readingAuthorLabel, readingParentOf, readingViewEdge } from "../../../../sources/lib/reading-view.ts";
import { declaredIdentifiers, fieldPlacement, yesNo, yesNoLabel } from "../../../../sources/lib/reading-details.ts";
import { readReadingPage } from "../../../../sources/lib/reading-view-read.ts";
import { recordDetailModel } from "../../../../sources/[connector]/[stream]/[recordKey]/record-title.ts";
import { recordReadingQuery, recordRetryHref, type RecordRetryQuery } from "./record-retry-link.ts";

export const dynamic = "force-dynamic";

type RecordSummary = Parameters<typeof streamSingularLabel>[2];

export default async function RecordDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ connector: string; stream: string; recordKey: string }>;
  searchParams?: Promise<RecordRetryQuery>;
}) {
  const { connector, stream, recordKey } = await params;
  const query = recordReadingQuery(await searchParams);
  const technical = query?.technical === "1";
  const routeId = decodeURIComponent(connector);
  const streamName = decodeURIComponent(stream);
  const recordId = decodeURIComponent(recordKey);

  let record: StreamRecord;
  let connectionId = routeId;
  let connectorId = routeId;
  let readInstanceId: string;
  let serviceName: string;
  let sourceLabel = routeId;
  let recordMetadata: StreamMetadata | null = null;
  let summary: RecordSummary;
  let partMetadata: Record<string, StreamMetadata | null> = {};
  let expandCapabilities: ExpandCapability[];
  let orderedParts: ReturnType<typeof orderedRecordParts>;
  let parentRelations: Array<{ parentStream: string; capability: ExpandCapability }>;
  const parentStreamMetadata = new Map<string, StreamMetadata | null>();
  interface ManifestStream {
    name: string;
    display?: StreamManifestEntry["display"];
    query?: { expand?: Array<{ name: string }> };
    schema?: { properties?: Record<string, unknown> };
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
    readInstanceId = connectorInstanceId;
    // Fetch the record, this stream's metadata (for parent → child relations),
    // and the connector manifest together. Its presentation roles can fill omitted
    // live roles; child → parent link semantics still come from live capabilities.
    const [metadataResult, manifests] = await Promise.all([
      optionalServerData(getStreamMetadata(connection.connector_id, streamName, { connectionId, connectorInstanceId })),
      listConnectorManifests(),
    ]);
    recordMetadata = metadataResult;
    expandCapabilities = Array.isArray(metadataResult?.expand_capabilities) ? metadataResult.expand_capabilities : [];
    const connectorManifest = findManifestForConnectorId(manifests, connection.connector_id);
    serviceName = connectorManifest?.display_name ?? connection.connector_display_name ?? sourceLabel;
    summary = (connectorManifest as {mobile?: {pageshim?: {summary?: RecordSummary}}} | undefined)?.mobile?.pageshim?.summary;
    connectorStreams = (connectorManifest?.streams ?? []) as ManifestStream[];
    childManifestStream = connectorStreams.find((s) => s.name === streamName);
    const partNames = technical ? [] : partExpansionNames(connectorStreams as FeedStream[], expandCapabilities);
    const partCapabilities = expandCapabilities.filter(cap => partNames.includes(cap.name));
    const partStreams = new Set(partCapabilities.map(cap => cap.target_stream ?? cap.stream ?? ""));
    partMetadata = Object.fromEntries(await Promise.all([...partStreams].map(async target =>
      [target, await readLinkedRecordPolicy(() => getStreamMetadata(connection.connector_id, target, { connectionId, connectorInstanceId }))] as const
    )));
    orderedParts = orderedRecordParts(partCapabilities, partMetadata);
    record = await readWithOptionalParts(
      expand => getRecord(connection.connector_id, streamName, recordId, { connectionId, connectorInstanceId, expand }),
      partNames.filter(name => !orderedParts.has(name)),
    );

    const parentMetadata = await Promise.all(
      candidateParentStreamsForChild(connectorManifest?.streams, streamName).map(async (parentStream) => {
        const metadata = await readLinkedRecordPolicy(() => getStreamMetadata(connection.connector_id, parentStream, {
          connectionId,
          connectorInstanceId,
        }));
        parentStreamMetadata.set(parentStream, metadata);
        return {
          expandCapabilities: Array.isArray(metadata?.expand_capabilities) ? metadata.expand_capabilities : [],
          parentStream,
        };
      })
    );
    parentRelations = parentRelationsForChild(parentMetadata, streamName);
  } catch (err) {
    unstable_rethrow(err);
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
    // Any other failure goes to the segment's error boundary; only a missing address gets the plain retry page.
    if (!(err instanceof OwnerRecordHandleUnavailableError)) {
      throw err;
    }
    const retryPath = `/data-sources/${encodeURIComponent(routeId)}/${encodeURIComponent(streamName)}/${encodeURIComponent(recordId)}`;
    return (
      <RecordroomShellWithPalette>
        <ThingPage title="Can’t open this right now.">
          <a href={recordRetryHref(retryPath, query)}>Try again</a>
        </ThingPage>
      </RecordroomShellWithPalette>
    );
  }

  // Withheld fields never leave the server: every value below (dates, titles, links) and every prop sent to the
  // client inspector derive from the record with them removed.
  const visibleData = omitWithheldFields(record.data, fieldPolicyOf(recordMetadata));
  if (visibleData === null) {
    // Unknown field policy never falls back to the raw record: show the segment error page instead.
    throw new Error("Field permissions could not be read, so this record is not shown.");
  }
  record = { ...record, data: visibleData };

  // Where a manifest declares that this kind belongs to another that is read in order (a message in a
  // conversation), the record is read inside its parent, scrolled to. Only when the parent can be read.
  const readingStreams = connectorStreams as unknown as ReadingStream[];
  const singularLabelFor = (name: string) =>
    streamSingularLabel(name, connectorStreams.find((stream) => stream.name === name), summary);
  const singularKindInSentence = (name: string) =>
    midSentenceKind(singularLabelFor(name), { displayName: serviceName }) ?? "record";
  // A record the parent's reading cannot draw (a regenerated reply off the path read, one with nothing to read
  // or no time) stays on its own page, with a link to the conversation, rather than opening a conversation
  // that does not show it. `own=1` is how a conversation that could not place a message sends it here.
  let parentLink: { href: string; name: string } | null = null;
  let formattedChildBody: { field: string; text: string; title: string } | undefined;
  if (!technical) {
    const contentless = isContentlessRecord(childManifestStream, connectorStreams, record.data);
    const parent = readingParentOf(readingStreams, streamName, record.data);
    const parentRecord = parent ? await optionalServerData(getRecord(connectorId, parent.parentStream, parent.parentKey, {
      connectionId, connectorInstanceId: readInstanceId,
    })) : null;
    const parentKind = parent && parentRecord ? singularKindInSentence(parent.parentStream) : "record";
    const openParent = `Open the ${parentKind}`;
    if (contentless) {
      const connectorHref = `/data-sources/${encodeURIComponent(connectionId)}`;
      const ownHref = `${connectorHref}/${encodeURIComponent(streamName)}/${encodeURIComponent(record.id)}`;
      const parentHref = parent && parentRecord
        ? `${connectorHref}/${encodeURIComponent(parent.parentStream)}/${encodeURIComponent(parent.parentKey)}`
        : null;
      const parentSchema = parent && connectorStreams.find((item) => item.name === parent.parentStream)?.schema?.properties;
      const { language, now, zone } = await readRecordPageClock();
      // The title is a value of a different record: use that stream's own policy and fail closed.
      let title: string | null | undefined;
      if (parent && parentRecord) {
        const stream = parent.parentStream;
        const metadata = parentStreamMetadata.has(stream)
          ? parentStreamMetadata.get(stream)
          : await readLinkedRecordPolicy(() => getStreamMetadata(connectorId, stream, { connectionId, connectorInstanceId: readInstanceId }));
        const data = omitWithheldFields(parentRecord.data, fieldPolicyOf(metadata));
        if (data) {
          title = recordDetailModel(data, metadata?.field_capabilities, parentSchema || undefined, stream, singularLabelFor(stream), { language, now, sourceName: sourceLabel, zone }).preview.title;
        }
      }
      return (
        <RecordroomShellWithPalette>
          <ThingPage title={title ?? (parentHref ? "Conversation" : "Record")} trail={navTrail("/data-sources", { href: connectorHref, label: sourceLabel })} technical={`${ownHref}?technical=1`}>
            <RowGroup>
              <p>{parentHref ? `This is a behind-the-scenes step in this ${parentKind}. It has no text.` : "This record has no text."}</p>
              {parentHref ? <Row href={parentHref} name={openParent} /> : null}
            </RowGroup>
          </ThingPage>
        </RecordroomShellWithPalette>
      );
    }
    if (parent && parentRecord) {
      const parentHref = `/data-sources/${encodeURIComponent(connectionId)}/${encodeURIComponent(parent.parentStream)}/${encodeURIComponent(parent.parentKey)}`;
      // A page reached by a parent redirect carries `around`; it is never sent on again, so two records that name each other cannot loop.
      if (parent.readable && query?.own !== "1" && !query?.around) {
        redirect(`${parentHref}?around=${encodeURIComponent(record.id)}`);
      }
      parentLink = { href: parentHref, name: openParent };
      const edge = readingViewEdge(readingStreams, parent.parentStream);
      if (edge?.childStream === streamName) {
        const value = record.data[edge.bodyField];
        const text = typeof value === "string" ? decodeDeclaredText(value, edge.bodyEncoding) : "";
        if (text.trim() && formattedRecordText(text, edge.bodyMediaType) && !isPageCode(text, { contentMediaType: edge.bodyMediaType })) {
          formattedChildBody = { field: edge.bodyField, text, title: formattedRecordExcerpt(text, edge.bodyMediaType) };
        }
      }
    }
  }
  const readingEdge = technical ? null : readingViewEdge(readingStreams, streamName);
  const readingResult = readingEdge
    ? await readReadingPage({
      around: query?.around, before: query?.before, connectionId, connectorId, connectorInstanceId: readInstanceId,
      cursor: query?.cursor, edge: readingEdge, from: query?.from, parentKey: record.id, start: query?.start === "1",
    })
    : null;
  const reading = readingResult === "open_full_list" ? null : readingResult;
  if (reading?.unplaced && readingEdge && query?.around) {
    redirect(`/data-sources/${encodeURIComponent(connectionId)}/${encodeURIComponent(readingEdge.childStream)}/${encodeURIComponent(query.around)}?own=1`);
  }

  const connectorHref = `/data-sources/${encodeURIComponent(connectionId)}`;
  const streamHref = `${connectorHref}/${encodeURIComponent(streamName)}`;
  const recordReadUrl = `/v1/streams/${encodeURIComponent(streamName)}/records/${encodeURIComponent(record.id)}?${new URLSearchParams(
    {
      ...(record.instance_id ? { instance_id: record.instance_id } : {}),
      connector_id: connectorId,
    }
  ).toString()}`;
  // StreamMetadata uses [k: string]: unknown, so narrow consent_time_field /
  // cursor_field to the typed shape pickSemanticTimestamp expects. Drives both
  // the page header (below) and the inspector's authored-date row.
  const fieldProperties = childManifestStream?.schema?.properties;
  const tsMetadata = {
    event_time_field: declaredEventTimeField(fieldProperties, recordMetadata?.field_capabilities),
    consent_time_field: typeof recordMetadata?.consent_time_field === "string" ? recordMetadata.consent_time_field : null,
    cursor_field: typeof recordMetadata?.cursor_field === "string" ? recordMetadata.cursor_field : null,
  };
  const semanticTs = pickSemanticTimestamp(tsMetadata, record.data);
  const { language, now, zone } = await readRecordPageClock();
  const display = pickSearchDisplayTimestamp({ data: record.data, emittedAt: record.emitted_at, metadata: tsMetadata });
  const authoredDate = display.isSemantic && Boolean(exploreRecordCalendarDate(display.value, zone, language, now));
  const displayAt = authoredDate ? display.value : record.emitted_at;
  const declaredTypes = deriveDeclaredFieldTypes({ field_capabilities: recordMetadata?.field_capabilities });
  const identifiers = declaredIdentifiers(childManifestStream as Parameters<typeof declaredIdentifiers>[0]);
  const detail = recordDetailModel(
    record.data, recordMetadata?.field_capabilities, fieldProperties, streamName, streamSingularLabel(streamName, childManifestStream, summary),
    { displayAt, language, now, sourceName: sourceLabel, zone }, declaredTypes, identifiers,
  );
  const { declaredRoles, fieldCapabilities, preview: detailPreview } = detail;
  const sourceUpdatedAt = authoredDate ? recordEventTime(displayAt, record.data, declaredRoles) : displayAt;
  const copiedDate = exploreRecordCalendarDate(record.emitted_at, zone, language, now);
  const updatedAt = authoredDate ? <RecordDate language={language} zone={zone} now={now} value={sourceUpdatedAt} /> : copiedDate ? `Copied on ${copiedDate}` : "Copy date unavailable";
  const inspectorRecord = {
    bodyJson: JSON.stringify(record.data, null, 2),
    connectionDisplayName: sourceLabel,
    connectionId,
    connectorId,
    emittedAt: record.emitted_at,
    error: null,
    fields: buildPeekFields(record.data, fieldCapabilities.filter((field) => field.granted), connectionId),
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
  // Relation links can serialize a child field name in their query string. An expansion grant
  // alone does not prove that its child key is readable. Only check fields these links would expose.
  const childLinkStreams = new Set([
    ...relatedLinks.filter((link) => link.navigable && link.childParentKeyField).map((link) => link.targetStream),
    ...reverseChildListLinks.map((link) => link.childStream),
  ]);
  const otherChildLinkMetadata = await Promise.all([...childLinkStreams].filter((stream) => !Object.hasOwn(partMetadata, stream)).map(async (stream) =>
    [stream, await readLinkedRecordPolicy(() => getStreamMetadata(connectorId, stream, { connectionId, connectorInstanceId: readInstanceId }))] as const
  ));
  partMetadata = { ...partMetadata, ...Object.fromEntries(otherChildLinkMetadata) };
  const childKeyVisible = (stream: string, name: string) =>
    partMetadata[stream]?.field_capabilities?.[name]?.granted === true;
  const visibleRelatedLinks = relatedLinks.filter((link) =>
    !link.childParentKeyField || childKeyVisible(link.targetStream, link.childParentKeyField));
  const visibleReverseLinks = reverseChildListLinks.filter((link) => childKeyVisible(link.childStream, link.foreignKey));
  // Child → parent back-links from two sources:
  //   1. Parent streams' expand_capabilities (server metadata, covers parent-declared has_many/has_one)
  //   2. Child's own manifest has_one relationships (covers child-declared has_one like Chase transactions→account)
  const parentBackLinkFromMeta = findParentBackLink(streamName, record.data, parentRelations, { connectionId });
  const childHasOneLinks = childHasOneBackLinksFromManifest(childManifestStream, record.data, { connectionId });
  // Merge the two manifest sources, preferring the metadata-derived link, and
  // deduplicate by (parentStream, child parent-key field) — NOT parentStream
  // alone. Two declared has_one edges to the same parent stream via different
  // fields (e.g. a YNAB transaction's account_id and transfer_account_id, both →
  // accounts) point at different parent records, so both must render.
  const allParentBackLinks = mergeParentBackLinks(parentBackLinkFromMeta, childHasOneLinks);

  const permittedPartHrefs = new Set([
    ...visibleRelatedLinks.map(link => link.href),
    ...visibleReverseLinks.map(link => link.href),
  ]);
  const fullChildList = (stream: string) => ({
    href: `${connectorHref}/${encodeURIComponent(stream)}`,
    name: `Open the full list of ${humanizeFieldLabel(stream).toLowerCase()}`,
  });
  // An authorized expansion can still be shown when its relation key may not
  // be put in a browser URL. The plain list does not claim to show only these children.
  const partLinks = partLinksForRecord(connectorStreams as FeedStream[], { relatedLinks, reverseChildListLinks })
    // The reading view supplies its own links and order.
    .filter(link => !(readingResult && link.stream === readingEdge?.childStream))
    .map(link => {
      if (permittedPartHrefs.has(link.href)) {
        return link;
      }
      const full = fullChildList(link.stream);
      return { ...link, href: full.href, fullListLabel: full.name };
    });

  // A preview is optional even if finding its newest rows takes a long scan on the source.
  const previewDeadline = orderedParts.size ? readPreviewDeadline() : {};
  const newestParts = new Map((await Promise.all(partLinks.map(async ({ relation, stream }) => {
    const ordered = relation ? orderedParts.get(relation) : undefined;
    if (!(relation && ordered && ordered.stream === stream)) return [];
    const page = await readServerData(queryRecords(connectorId, stream, {
      browsePlacement: true,
      browseText: true,
      connectionId,
      connectorInstanceId: readInstanceId,
      count: "none",
      filter: { [ordered.foreignKey]: record.id },
      limit: RECORD_PART_PREVIEW_LIMIT,
      order: "desc",
      ...previewDeadline,
    }), () => true);
    return [[relation, page.available ? page.data : null] as const];
  }))).flat());
  const failedPreviews = [...newestParts].flatMap(([relation, page]) => page === null ? [relation] : []);
  const fallback = failedPreviews.length
    ? await readLinkedRecordPolicy(() => getRecord(connectorId, streamName, record.id, {
        connectionId, connectorInstanceId: readInstanceId, expand: failedPreviews,
      }))
    : null;
  const shownPartLinks = partLinks.map(link => link.relation && newestParts.get(link.relation) && permittedPartHrefs.has(link.href)
    ? { ...link, href: `${link.href}&order=desc` }
    : link);
  const parts = presentRecordParts(shownPartLinks, expandCapabilities, {
    ...record.expanded,
    ...fallback?.expanded,
    ...Object.fromEntries([...newestParts].filter(([, page]) => page !== null)),
  }, partMetadata, readingStreams);
  const textPartCount = parts.filter(part => part.texts.length).length;
  const fullListFallbacks = new Set([...childLinkStreams].filter(stream =>
    !fieldPolicyOf(partMetadata[stream]) && !parts.some(part => part.stream === stream)));
  if (readingEdge && (readingResult === "open_full_list" || reading?.continuationUnavailable)) fullListFallbacks.add(readingEdge.childStream);

  const fieldLabels = manifestFieldLabels(childManifestStream as Parameters<typeof manifestFieldLabels>[0]);
  // A client receives every prop, including keys of metadata maps. Pass only labels and types of displayed fields.
  const keepVisibleFields = <T,>(entries: Readonly<Record<string, T>>) =>
    Object.fromEntries(Object.entries(entries).filter(([name]) => Object.hasOwn(visibleData, name)));
  const renderField = ([name, value]: readonly [string, unknown]) => {
    // A true/false value reads Yes or No, under a label that does not start with "Is".
    if (typeof value === "boolean") {
      return <Field key={name} label={yesNoLabel(fieldLabels[name] ?? humanizeFieldLabel(name))}><p className="rr-g-record-text">{yesNo(value)}</p></Field>;
    }
    const url = recordWebUrl(value);
    if (url) {
      return <Field key={name} label={fieldLabels[name] ?? humanizeFieldLabel(name)}><p className="rr-g-record-text"><RecordWebLink href={url.href} host={url.host} /></p></Field>;
    }
    const date = recordDateText(value, recordMetadata?.field_capabilities?.[name]?.schema ?? fieldProperties?.[name], fieldCapabilities.find(field => field.name === name)?.role, now, zone, language);
    return (
      <Field key={name} label={fieldLabels[name] ?? humanizeFieldLabel(name)}>
        <p className="rr-g-record-text">{date && typeof value === "string" ? <RecordDate language={language} zone={zone} now={now} value={value} /> : formatRecordFieldValue(value, name, declaredTypes[name], deriveFieldSchemaTypes(recordMetadata)[name], record.data, language)?.text ?? (typeof value === "object" ? JSON.stringify(value, null, 2) : String(value))}</p>
      </Field>
    );
  };
  const fieldEntries = recordFieldEntries(detail.visible, fieldCapabilities, fieldProperties, detailPreview.title, semanticTs?.field, streamName === "threads");
  // One rule decides which fields a person reads here (reading-details.ts): identifiers and structured values are
  // left to the technical details page. Read as a conversation, so is a field with no plain label; the fields the
  // manifest names show in the open, and dates and yes/no values sit under one fold.
  const placed = ([name, value]: readonly [string, unknown]) => fieldPlacement({ identifiers, label: fieldLabels[name], leftoverIsTechnical: Boolean(reading), name, role: fieldCapabilities.find(field => field.name === name)?.role, schema: recordMetadata?.field_capabilities?.[name]?.schema ?? fieldProperties?.[name], value });
  // The author the manifest declares, of a record that has a body, is read above the body and not again below it.
  // The first declared actor field that is not an identifier (never content) and names someone is the one. Where
  // the manifest declares which values are the owner, the service or another, it reads as on a conversation.
  const authorOf = ([name, value]: readonly [string, unknown]): string | undefined => {
    if (typeof value !== "string" || !value.trim() || placed([name, value]) === "technical") return undefined;
    if (isPageCode(value, fieldCapabilities.find(field => field.name === name)?.schema) || recordWebUrl(value)) return undefined;
    const by = detail.actors.get(name)?.by;
    return by ? readingAuthorLabel(by, serviceName) : undefined;
  };
  const authors = textPartCount > 0 ? fieldCapabilities.filter(field => field.granted && field.role === "actor").map(field => ({ label: authorOf([field.name, detail.visible[field.name]]), name: field.name })) : [];
  const chosen = authors.find(candidate => candidate.label);
  const ownBody = !reading && textPartCount === 0 ? formattedChildBody?.text ?? detail.body : undefined;
  const senderValue = ownBody && detail.senderField ? authorOf([detail.senderField, detail.visible[detail.senderField]]) : undefined;
  const sender = senderValue && detail.sender ? senderValue : undefined;
  const author = chosen?.name === detail.titleSenderField ? undefined : chosen?.label;
  const promoted = new Set([chosen?.name, ownBody ? formattedChildBody?.field ?? detail.bodyField : undefined, sender ? detail.senderField : undefined, detail.titleSenderField]);
  const shown = fieldEntries.flatMap(([name, value]) => {
    const actor = detail.actors.get(name);
    if (promoted.has(name) || actor?.hide || placed([name, value]) === "technical") return [];
    const displayValue = actor?.undeclared && actor.by?.who === "other" ? actor.by.name : value;
    return [[name, displayValue] as const];
  });
  const namedRows = reading ? shown.filter(([name]) => fieldLabels[name]).map(renderField) : [];
  const fieldRows = (reading ? shown.filter(([name]) => !fieldLabels[name]) : shown).map(renderField);
  const recordPath = `${streamHref}/${encodeURIComponent(recordId)}`;
  const readingKind = readingEdge ? sourceRecordLabel(readingEdge.childStream, connectorStreams as never).replace(/^your\s+/i, "") : "";
  const readingNode = reading && readingEdge ? (
    <ReadingView
      items={reading.items}
      sourceName={serviceName}
      earlierHref={reading.earlierCursor
        ? `${recordPath}?before=${encodeURIComponent(reading.earlierCursor)}`
        : reading.earlierId ? `${recordPath}?around=${encodeURIComponent(reading.earlierId)}` : undefined}
      focusId={reading.focusId}
      kind={readingKind.charAt(0).toLowerCase() + readingKind.slice(1)}
      kindSingular={singularKindInSentence(readingEdge.childStream)}
      fromStartHref={reading.fromStart ? `${recordPath}?start=1` : undefined}
      parentKind={singularKindInSentence(streamName)}
      laterHref={reading.nextCursor ? `${recordPath}?${reading.bound ? `from=${encodeURIComponent(reading.bound)}&` : ""}cursor=${encodeURIComponent(reading.nextCursor)}` : undefined}
      language={language}
      now={now}
      zone={zone}
    />
  ) : null;

  const authoredHeading = humanRecordTitle(formattedChildBody?.title.split(/\r?\n/u, 1)[0]);
  return (
    <RecordroomShellWithPalette>
      {technical ? <TechnicalPage intro="Ids and raw values for whoever is helping you with a problem." title="Technical details for this record" trail={navTrail("/data-sources", { href: `${streamHref}/${encodeURIComponent(recordId)}`, label: detailPreview.title ?? "Record" }, { label: "Technical details" })}>

      <RecordInspector
        language={language}
        fieldLabels={keepVisibleFields(fieldLabels)}
        streamLabel={sourceRecordLabel(streamName, connectorStreams as never)}
        fieldSchemaTypes={keepVisibleFields(deriveFieldSchemaTypes(recordMetadata))}
        hiddenBodyFields={semanticTs ? [semanticTs.field] : undefined}
        record={inspectorRecord}
        relationships={{
          parentBackLinks: allParentBackLinks,
          relatedLinks: visibleRelatedLinks,
          reverseChildListLinks: visibleReverseLinks,
        }}
        streamRecordsHref={streamHref}
      />
      </TechnicalPage> : <RecordPage
        title={authoredHeading ?? detailPreview.title ?? "Record"}
        recordTitle={Boolean(authoredHeading) || detailPreview.recordTitle}
        origin={updatedAt}
        sender={detail.actors.get(detail.senderField ?? "")?.undeclared
          ? detail.senderField !== detail.titleSenderField ? sender : undefined
          : sender && detailPreview.title !== `From ${sender}` ? sender : undefined}
        body={ownBody}
        bodyMarkdown={ownBody ? Boolean(formattedChildBody) || formattedRecordText(ownBody, recordTextMediaType(fieldCapabilities.find(field => field.name === detail.bodyField)?.schema)) : undefined}
        trail={navTrail("/data-sources", { href: connectorHref, label: sourceLabel }, { href: streamHref, label: sourceRecordLabel(streamName, connectorStreams as never) })}
        technical={`${streamHref}/${encodeURIComponent(recordId)}?technical=1`}
        foldFields={Boolean(ownBody) || textPartCount > 0 || Boolean(reading)}
        author={author}
        named={namedRows.length ? namedRows : undefined}
        text={<>{readingNode}{parts.filter(part => part.texts.length).map(part => <RowGroup key={part.relation ?? part.stream} label={textPartCount > 1 ? humanizeFieldLabel(part.stream) : undefined}>{part.texts.map(body => <RecordBodyText key={body.text} {...body} />)}</RowGroup>)}</>}
        fields={fieldRows.length ? fieldRows : null}
        related={<>
          {parentLink ? <RowGroup><Row href={parentLink.href} name={parentLink.name} /></RowGroup> : null}
          {parts.filter(part => part.rows.length).map(part => <RowGroup key={part.relation ?? part.stream} label={humanizeFieldLabel(part.stream)}>
          {part.rows.map(child => {
            const metadata = partMetadata[part.stream];
            const roles = declaredRolesFromCapabilities(Object.entries(metadata?.field_capabilities ?? {}).map(([name, field]) => ({name, granted: isFieldGranted(field), role: typeof field.role === "string" ? field.role : undefined, type: field.type})));
            const fieldTypes = deriveDeclaredFieldTypes(metadata);
            const properties = {
              ...Object.fromEntries(Object.entries(metadata?.field_capabilities ?? {}).map(([name, field]) => [name, field.schema])),
              ...connectorStreams.find(item => item.name === part.stream)?.schema?.properties,
            };
            const kind = classifyRecordKind(part.stream, child.data, fieldTypes, undefined, roles).kind;
            const display = pickSearchDisplayTimestamp({
              data: child.data,
              emittedAt: child.emitted_at,
              metadata: {
                event_time_field: declaredEventTimeField(properties, metadata?.field_capabilities),
                consent_time_field: typeof metadata?.consent_time_field === "string" ? metadata.consent_time_field : null,
                cursor_field: typeof metadata?.cursor_field === "string" ? metadata.cursor_field : null,
              },
            });
            const childTime = exploreRecordCalendarDate(display.value, zone, language, now) ? display.value : child.emitted_at;
            const displayAt = recordEventTime(childTime, child.data, roles);
            return <RecordRow key={child.id} language={language} now={now} zone={zone} entry={{connectionId, connectorId, connectionDisplayName: sourceLabel, stream: part.stream, recordId: child.id, displayAt, emittedAt: child.emitted_at, displayIsSemantic: display.isSemantic, preview: buildRecordPreview(kind, child.data, fieldTypes, roles, declaredAttachmentsFromMetadata(metadata), language, properties) ?? undefined}} />;
          })}
          {part.allLabel ? <Row href={part.href} name={part.allLabel} /> : null}
        </RowGroup>)}
          {parts.some(part => part.fallback) || fullListFallbacks.size ? <RowGroup label="In this record">
            {parts.filter(part => part.fallback).map(part => <Row key={part.relation ?? part.stream} href={part.href} name={part.fullListLabel ?? humanizeFieldLabel(part.stream)} />)}
            {[...fullListFallbacks].map(stream => <Row key={stream} {...fullChildList(stream)} />)}
          </RowGroup> : null}
        </>}
      />}

    </RecordroomShellWithPalette>
  );
}

/** One second for the optional previews of a page, counted from now. */
function readPreviewDeadline() {
  return { deadlineAt: Date.now() + 1_000, signal: AbortSignal.timeout(1_000) };
}

/** Supply one request clock to all of the record's date labels and related rows. */
async function readRecordPageClock() {
  const [zone, language] = await Promise.all([readPersonZone(), readPersonLanguage()]);
  return { language, now: Date.now(), zone };
}

async function resolveRecordsConnection(routeId: string) {
  const connection = await resolveConnectionForRecordsRoute(routeId);
  if (!connection) {
    notFound();
  }
  return connection;
}

function notFoundIfRecordGone(err: unknown): void {
  if (
    err instanceof OwnerRecordConnectionEndedError ||
    (err instanceof ResourceServerHttpError && (err.status === 404 || err.status === 410))
  ) {
    notFound();
  }
}
