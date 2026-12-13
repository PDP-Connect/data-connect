import { navTrail } from "../../../components/navigation-trail.ts";
import { optionalServerData } from "../../../lib/server-read.ts";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { countWords, formatCount } from "@pdpp/display/plain-words";
import { sourceRecordLabel } from "../../../lib/source-record-label.ts";

import { buttonClass } from "../../../components/button.tsx";
import { FilterPill } from "../../../components/filter-pill.tsx";
import { EmptyRows } from "../../../components/row.tsx";
import { IcTimestamp } from "@pdpp/brand-react";
import {
  buildRecordPreview,
  declaredAttachmentsFromMetadata,
  type DeclaredAttachment,
  classifyRecordKind,
  type DeclaredFieldTypes,
  deriveDeclaredFieldTypes,
  deriveFieldSchemaTypes,
  formatRecordFieldValue,
  formatStructuredCell,
  hasOwnRecordContent,
  humanizeFieldLabel,
  parseTimestampValue,
} from "@pdpp/display";
import { formatStreamPageCount } from "../../../sources/[connector]/[stream]/stream-page-count.ts";
import { DataList, Pager, Section } from "@pdpp/operator-ui/components/primitives";
import { ThingPage } from "../../../components/page-kinds.tsx";
import { type ExplorerFieldCapability, isFieldGranted } from "@pdpp/operator-ui/components/views/explorer-utils";
import { declaredRolesFromCapabilities } from "@pdpp/operator-ui/explore/explore-data-assembler";
import Link from "next/link";
import { notFound, redirect, unstable_rethrow } from "next/navigation";
import { Fragment } from "react";
import { RecordroomShellWithPalette } from "@/app/(console)/components/recordroom-shell-with-palette.tsx";
import { ConnectorMark } from "@/app/(console)/components/connector-mark.tsx";
import { ServerUnreachable } from "../../../components/server-unreachable.tsx";
import { WarningsBanner } from "../../../components/warnings-banner.tsx";
import { readPersonLanguage, readPersonZone } from "../../../history/server-day.ts";
import { formatStreamCollectionFacts, type StreamCollectionFacts } from "../../../lib/collection-report.ts";
import { connectorRunSummaryId } from "../../../lib/connector-run-summary-status.ts";
import { ReferenceServerUnreachableError, ResourceServerHttpError } from "../../../lib/owner-token.ts";
import { pickSemanticTimestamp } from "../../../lib/record-timestamps.ts";
import type { RefCollectionReportEntry, RefConnectorRunSummary } from "../../../lib/ref-client.ts";
import {
  computeDefaultColumns,
  type ConnectorManifest,
  deriveAllColumns,
  getStreamMetadata,
  queryRecords,
  readConnectorManifests,
  type RecordsPage,
  resolveSelectedColumns,
  type StreamManifest,
  type StreamMetadata,
  type StreamRecord,
  stringifyCell,
  truncate,
} from "../../../lib/rs-client.ts";
import { connectorInstanceIdForConnection } from "../../../sources/connection-id.ts";
import { resolveConnectionForRecordsRoute } from "../../../sources/connection-route.ts";
import { findManifestForConnectorId } from "../../../sources/lib/relationships.ts";
import { ColumnsMenu } from "../../../sources/[connector]/[stream]/columns-menu.tsx";
import { emptyListNote, partialReadSentence, sourceDisplayName } from "../../../sources/[connector]/[stream]/record-list-presentation.ts";
import { isStaleExploreCursorError } from "../../../explore/explore-cursor-restart.ts";
import { recordLead } from "../../../explore/explore-presentation.ts";
import { StreamRecordRow } from "./record-row.tsx";
import { firstRecordPageParam, recordOrderHref } from "../../../sources/[connector]/[stream]/record-order-url.ts";
import { ShowOnTodaySetting } from "../../../sources/[connector]/[stream]/show-on-today-setting.tsx";
import { readTodayKindChoices } from "../../../lib/show-on-today.ts";

const RECORDS = { one: "record", other: "records" };

export const dynamic = "force-dynamic";

const PAGE_SIZE = 50;
const TH = "pdpp-eyebrow border-border/70 border-b px-3 py-2 text-left text-muted-foreground";
const TD = "pdpp-caption border-border/70 border-b px-3 py-2";

const FILTER_PARAM_RE = /^filter\[(.+)\]$/;
function isDateValue(value: unknown): value is string {
  return typeof value === "string" && parseTimestampValue(value) !== null;
}

function exactCountFromPage(page: RecordsPage): number | null {
  const count = page.meta?.count;
  return count?.kind === "exact" && typeof count.value === "number" && Number.isFinite(count.value)
    ? Math.max(0, Math.floor(count.value))
    : null;
}

function hasExactFilters(filters: Record<string, string>): boolean {
  return Object.keys(filters).length > 0;
}

function countModeForFilters(filtered: boolean): "exact" | "none" {
  return filtered ? "exact" : "none";
}

function filterParamForQuery(filtered: boolean, filters: Record<string, string>): Record<string, string> | undefined {
  return filtered ? filters : undefined;
}

function matchingCountForHeader(filtered: boolean, page: RecordsPage): number | null {
  return filtered ? exactCountFromPage(page) : null;
}

function readRecordOrder(value: string | string[] | undefined): "asc" | "desc" | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  return raw === "asc" || raw === "desc" ? raw : undefined;
}

function collectionFactsForStream(
  report: readonly RefCollectionReportEntry[] | null | undefined,
  streamName: string
): StreamCollectionFacts | null {
  const entry = (report ?? []).find((row) => row.stream === streamName) ?? null;
  return entry ? formatStreamCollectionFacts(entry) : null;
}

// Extract `filter[field]=value` pairs from the raw search params. Relationship
// navigation links a parent record to its children via
// `?filter[<child_parent_key_field>]=<parent key>`; this is the receiving end.
function readExactFilters(searchParams: Record<string, string | string[] | undefined>): Record<string, string> {
  const filters: Record<string, string> = {};
  for (const [key, value] of Object.entries(searchParams)) {
    const match = FILTER_PARAM_RE.exec(key);
    if (!match) {
      continue;
    }
    const [, field] = match;
    const raw = Array.isArray(value) ? value[0] : value;
    if (field && typeof raw === "string" && raw.length > 0) {
      filters[field] = raw;
    }
  }
  return filters;
}

export default async function StreamPage({
  params,
  searchParams,
}: {
  params: Promise<{ connector: string; stream: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { connector, stream } = await params;
  const zone = await readPersonZone();
  const language = await readPersonLanguage();
  const resolvedSearchParams = await searchParams;
  const columnsParam = firstRecordPageParam(resolvedSearchParams.columns);
  const cursorsParam = firstRecordPageParam(resolvedSearchParams.cursors);
  const viewParam = firstRecordPageParam(resolvedSearchParams.view);
  const tableView = viewParam === "table";
  const exactFilters = readExactFilters(resolvedSearchParams);
  const filtered = hasExactFilters(exactFilters);
  const order = readRecordOrder(resolvedSearchParams.order);
  const routeId = connector;
  const streamName = stream;

  const trail = cursorsParam ? cursorsParam.split(",").filter(Boolean) : [];
  let connectorId = routeId;
  let connectionId = routeId;
  let sourceLabel = routeId;
  let streamLabel = sourceRecordLabel(streamName);
  let connectorInstanceId: string | null;

  let page: RecordsPage;
  let streamManifest: StreamManifest | null = null;
  let manifestUnavailable: boolean;
  let streamRecordTotal: number | null;
  let latestSourceRun: RefConnectorRunSummary | null;
  let streamCollectionFacts: StreamCollectionFacts | null;
  let declaredFieldTypes: DeclaredFieldTypes = {};
  let fieldSchemas: Record<string, unknown> = {};
  let attachments: readonly DeclaredAttachment[] = [];
  let fieldSchemaTypes: Readonly<Record<string, string>> = {};
  // Declared field roles drive the row's honest title and money preview.
  let fieldCapabilities: ExplorerFieldCapability[];
  let listStreamMetadata: ListStreamMetadata = null;
  let connectorIcon: ConnectorManifest["icon"];
  try {
    const connection = await resolveConnectionForRecordsRoute(routeId);
    if (!connection) {
      notFound();
    }
    connectorId = connection.connector_id;
    connectionId = connection.connection_id;
    sourceLabel = sourceDisplayName(connection);
    connectorInstanceId = connectorInstanceIdForConnection(connection);
    latestSourceRun = connection.last_run;
    streamCollectionFacts = collectionFactsForStream(connection.collection_report, streamName);
    const sourceStreamRecordTotal =
      connection.stream_records?.find((row) => row.stream === streamName)?.record_count ?? null;
    const [pageResult, manifestRead, streamMetadata] = await Promise.all([
      queryRecords(connectorId, streamName, {
        browsePlacement: true,
        browseText: true,
        connectionId,
        connectorInstanceId,
        count: countModeForFilters(filtered),
        cursor: trail.at(-1),
        filter: filterParamForQuery(filtered, exactFilters),
        limit: PAGE_SIZE,
        order,
      }),
      readConnectorManifests().catch((error: unknown) => {
        unstable_rethrow(error);
        return null;
      }),
      // Declared presentation types for THIS stream's fields, so currency
      // minor-unit cells render as money (chase `amount` → `$30.00`). Soft:
      // a metadata read failure leaves cells on plain stringification.
      optionalServerData(getStreamMetadata(connectorId, streamName, { connectionId, connectorInstanceId })),
    ]);
    page = pageResult;
    declaredFieldTypes = deriveDeclaredFieldTypes(streamMetadata);
    attachments = declaredAttachmentsFromMetadata(streamMetadata);
    fieldSchemaTypes = deriveFieldSchemaTypes(streamMetadata);
    fieldCapabilities = Object.entries(streamMetadata?.field_capabilities ?? {}).map(([name, capability]) => ({
      granted: isFieldGranted(capability),
      name,
      role: typeof capability.role === "string" ? capability.role : undefined,
      type: typeof capability.type === "string" ? capability.type : undefined,
    }));
    listStreamMetadata = listStreamMetadataFrom(streamMetadata);
    manifestUnavailable = manifestRead === null || manifestRead.unreadableConnectorIds.includes(connectorId);
    const connectorManifest = manifestRead && findManifestForConnectorId(manifestRead.manifests, connectorId);
    connectorIcon = connectorManifest?.icon ?? null;
    streamLabel = sourceRecordLabel(streamName, connectorManifest?.streams);
    const maybeStream = connectorManifest?.streams?.find((s) => s.name === streamName);
    streamManifest = (maybeStream ?? null) as StreamManifest | null;
    fieldSchemas = {
      ...Object.fromEntries(Object.entries(streamMetadata?.field_capabilities ?? {}).map(([name, field]) => [name, field.schema])),
      ...(streamManifest?.schema as { properties?: Record<string, unknown> } | undefined)?.properties,
    };
    streamRecordTotal =
      typeof streamMetadata?.record_count === "number" && Number.isFinite(streamMetadata.record_count)
        ? Math.max(0, Math.floor(streamMetadata.record_count))
        : sourceStreamRecordTotal;
  } catch (err) {
    if (trail.length && isStaleExploreCursorError(err)) {
      redirect(hrefFor(`/data-sources/${encodeURIComponent(connectionId)}/${encodeURIComponent(streamName)}`, [], {
        columnsParam, exactFilters, order, view: tableView ? "table" : undefined,
      }));
    }
    if (err instanceof ReferenceServerUnreachableError) {
      return (
        <RecordroomShellWithPalette>
          <ThingPage title="Data sources">
          <ServerUnreachable />
          </ThingPage>
        </RecordroomShellWithPalette>
      );
    }
    if (err instanceof ResourceServerHttpError && (err.status === 404 || err.status === 410)) {
      // Stream is not (or no longer) advertised by this connector's manifest.
      // Owner-mode stream visibility is manifest-derived; once a stream is
      // dropped from the manifest, records-read returns 404. Render a bounded
      // honest state instead of crashing to the segment error boundary.
      return (
        <RecordroomShellWithPalette>
          <ThingPage title={streamLabel} trail={navTrail("/data-sources", { href: `/data-sources/${encodeURIComponent(connectionId)}`, label: sourceLabel }, { label: streamLabel })}>
          <div className="border-border/70 border-y py-4">
            <p className="pdpp-caption text-foreground">
              This type of data is not available for {sourceLabel}.
            </p>
            <p className="pdpp-caption mt-2 text-muted-foreground">
              The data source no longer provides {humanizeFieldLabel(streamName)}. Open{" "}
              <Link className="underline underline-offset-2" href={`/data-sources/${encodeURIComponent(connectionId)}`}>
                the data source
              </Link>{" "}
              to see what it has now.
            </p>
          </div>
          </ThingPage>
        </RecordroomShellWithPalette>
      );
    }
    throw err;
  }

  const todayChoices = await readTodayKindChoices();
  const showOnToday = todayChoices.state === "ready"
    ? !todayChoices.hidden.some(choice => choice.connectionId === connectionId && choice.stream === streamName)
    : null;

  const allColumns = deriveAllColumns(page.data);
  const defaultColumns = computeDefaultColumns(page.data, streamManifest).filter((column) => column !== "id");
  const { columns, mode } = resolveSelectedColumns(columnsParam, allColumns, defaultColumns);
  const streamPath = `/data-sources/${encodeURIComponent(connectionId)}/${encodeURIComponent(streamName)}`;
  const hrefState = { columnsParam, exactFilters, order, view: tableView ? "table" as const : undefined };
  const prevHref = trail.length ? hrefFor(streamPath, trail.slice(0, -1), hrefState) : null;
  const currentSearch = new URLSearchParams(
    Object.entries(resolvedSearchParams).flatMap(([key, value]): [string, string][] =>
      typeof value === "string" ? [[key, value]] : (value ?? []).map((item): [string, string] => [key, item])
    )
  ).toString();
  const nextHref = page.next_cursor ? hrefFor(streamPath, [...trail, page.next_cursor], hrefState) : null;
  const recordHref = (id: string) => `${streamPath}/${encodeURIComponent(id)}`;
  const pageCount = formatStreamPageCount({
    filtered,
    hasMore: page.has_more,
    matchingCount: matchingCountForHeader(filtered, page),
    pageNumber: trail.length + 1,
    shown: page.data.length,
    totalHeld: streamRecordTotal,
  });

  // Format a non-linked cell: declared-currency formatting (chase `amount` ->
  // `$30.00`) first, then a readable array/object rendering (a `cc` array of
  // `{name,email}` reads as names, not raw JSON) before falling back to plain
  // stringification. Returns "" for absent values, matching `stringifyCell` so
  // the existing empty-cell handling holds.
  const cellText = (record: StreamRecord, column: string): string => {
    const value = record.data?.[column];
    const formatted = formatRecordFieldValue(value, column, declaredFieldTypes[column], fieldSchemaTypes[column], record.data, language);
    if (formatted) {
      return formatted.text;
    }
    const structured = formatStructuredCell(value);
    return structured ? structured.text : stringifyCell(value);
  };

  // Declared roles keep title and amount previews tied to the stream's metadata.
  const declaredRoles = declaredRolesFromCapabilities(fieldCapabilities);
  const recordPreviewFor = (record: StreamRecord) => {
    const data = record.data ?? {};
    const { kind } = classifyRecordKind(streamName, data, declaredFieldTypes, undefined, declaredRoles);
    return buildRecordPreview(kind, data, declaredFieldTypes, declaredRoles, attachments, language, fieldSchemas);
  };

  // A shown record with no text of its own reads "No text". A stream that declares no content fields is never judged.
  const leadOf = (record: StreamRecord) => recordLead({ hasOwnContent: hasOwnRecordContent(streamManifest, record.data ?? {}) });

  const partialReadMessage = partialReadSentence(page.warnings);

  // GRAMMAR.md 7: how the records were collected is for checking, not acting: it folds at the foot.
  const evidence = (
    <>
      <WarningsBanner warnings={page.warnings} />
      <StreamEvidenceSection
        filtered={filtered}
        filters={exactFilters}
        hasMore={page.has_more}
        language={language}
        latestSourceRun={latestSourceRun}
        pageNumber={trail.length + 1}
        healthHref={`${streamPath}/health`}
        shown={page.data.length}
        streamCollectionFacts={streamCollectionFacts}
        syncsHref={`/sync-history?connection_id=${encodeURIComponent(connectionId)}`}
        totalHeld={streamRecordTotal}
      />
    </>
  );

  return (
    <RecordroomShellWithPalette>
      <ThingPage title={streamLabel} trail={navTrail("/data-sources", { href: `/data-sources/${encodeURIComponent(connectionId)}`, label: sourceLabel }, { label: streamLabel })} intro={
          <span className="inline-flex items-center gap-2">
            <ConnectorMark connectorId={connectorId} icon={connectorIcon} name={sourceLabel} />
            <span>
              {streamRecordTotal === null
                ? "Record count unavailable"
                : countWords(streamRecordTotal, RECORDS, language)}{" "}
              · <span className="text-foreground">{sourceLabel}</span>
            </span>
          </span>
        } technicalFold={evidence}>

      <ShowOnTodaySetting connectionId={connectionId} streamName={streamName} initialShow={showOnToday} />

      <div className="rr-g-filters">
        {pageCount ? <p className="rr-g-second">{pageCount}</p> : null}
        <div className="rr-g-buttons">
          <FilterPill
            label="Sort"
            options={(["desc", "asc"] as const).map((direction) => ({
              href: recordOrderHref(streamPath, currentSearch, direction),
              label: direction === "desc" ? "Newest first" : "Oldest first",
              selected: (order ?? "desc") === direction,
            }))}
          />
          {tableView ? (
            <Link
              className={buttonClass({ tone: "quiet" })}
              href={hrefFor(streamPath, trail, { columnsParam, exactFilters, order })}
            >
              Show as rows
            </Link>
          ) : (
            <Link
              className={buttonClass({ tone: "quiet" })}
              href={hrefFor(streamPath, trail, { columnsParam, exactFilters, order, view: "table" })}
            >
              Show as table
            </Link>
          )}
          {tableView && allColumns.length > 0 && (
            <ColumnsMenu
              allColumns={allColumns}
              defaultColumns={defaultColumns}
              mode={mode}
              selectedColumns={columns}
            />
          )}
        </div>
      </div>

      {partialReadMessage && page.data.length > 0 ? <p className="rr-g-second">{partialReadMessage}</p> : null}
      {manifestUnavailable ? (
        <p className="rr-g-second">
          Record display details are unavailable.{" "}
          <a className="underline underline-offset-2" href={hrefFor(streamPath, trail, hrefState)}>Try again</a>
        </p>
      ) : null}
      {page.data.length === 0 ? (
        <EmptyRows note={emptyListNote(page.warnings)} />
      ) : (
        (() => {
          const listed = page.data.map((record) => {
            const preview = recordPreviewFor(record);
            const sourceTime = pickSemanticTimestamp(listStreamMetadata, record.data);
            const displayAt = record.placement === undefined ? sourceTime?.value ?? record.emitted_at : record.placement?.at ?? "";
            return { connectionDisplayName: sourceLabel, connectionId, connectorId, displayAt, displayIsSemantic: sourceTime !== null, lead: leadOf(record), preview: preview ?? undefined, record, recordId: record.id, stream: streamName };
          });
          // This page already chooses one source and kind. Keep every record
          // directly visible in both views, even when their titles repeat.
          const renderRecord = ({ displayAt, displayIsSemantic, lead, record: r, preview }: (typeof listed)[number]) => {
            return (
              <li className="py-2" key={r.id}>
                <StreamRecordRow
                  connectionDisplayName={sourceLabel}
                  displayAt={displayAt}
                  displayIsSemantic={displayIsSemantic}
                  href={recordHref(r.id)}
                  language={language}
                  lead={lead}
                  now={Date.now()}
                  placement={r.placement}
                  preview={preview ?? undefined}
                  stream={streamName}
                  zone={zone}
                />

                {tableView ? (
                  <div className="px-3 pb-2 pt-3">
                    <div className="sm:hidden">
                      <RecordCard
                        columns={columns}
                        declaredFieldTypes={declaredFieldTypes}
                        fieldSchemaTypes={fieldSchemaTypes}
                        language={language}
                        record={r}
                      />
                    </div>

                    <div className="hidden overflow-x-auto sm:block">
                      <table className="min-w-full">
                        <thead className="bg-muted/40">
                          <tr>
                            {columns.map((c) => (
                              <th className={TH} key={c}>
                                {c === "id" ? "Record id" : humanizeFieldLabel(c)}
                              </th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          <tr className="hover:bg-muted/30">
                            {columns.map((c) => {
                              const display = cellText(r, c);
                              const rawValue = r.data?.[c];
                              const dateValue = isDateValue(rawValue) ? rawValue : null;
                              return (
                                <td className={`${TD} align-top`} key={c}>
                                  <Link
                                    aria-label={display ? undefined : `Open record, ${humanizeFieldLabel(c)} not set`}
                                    className="block"
                                    href={recordHref(r.id)}
                                  >
                                    <span className="block max-w-[24rem] truncate">
                                      {dateValue ? <IcTimestamp value={dateValue} /> : display}
                                    </span>
                                  </Link>
                                </td>
                              );
                            })}
                          </tr>
                        </tbody>
                      </table>
                    </div>
                  </div>
                ) : null}
              </li>
            );
          };
          return (
            <ul className="divide-y divide-border/70 border-border/70 border-y">
              {listed.map(renderRecord)}
            </ul>
          );
        })()
      )}

      <Pager next={nextHref} prev={prevHref} />
      </ThingPage>
    </RecordroomShellWithPalette>
  );
}

function StreamEvidenceSection({
  filtered,
  filters,
  hasMore,
  healthHref,
  language,
  latestSourceRun,
  pageNumber,
  shown,
  streamCollectionFacts,
  syncsHref,
  totalHeld,
}: {
  filtered: boolean;
  filters: Record<string, string>;
  hasMore: boolean;
  healthHref: string;
  language: string;
  latestSourceRun: RefConnectorRunSummary | null;
  pageNumber: number;
  shown: number;
  streamCollectionFacts: StreamCollectionFacts | null;
  syncsHref: string;
  totalHeld: number | null;
}) {
  const latestStreamRun = latestStreamRunEvidence(streamCollectionFacts, latestSourceRun);
  return (
    <Section
      description="The page and collection information used to show these records."
      title="Record details"
    >
      <DataList ariaLabel="Record details">
        <StreamEvidenceRow
          detail={streamTotalEvidenceLabel(totalHeld)}
          label="Record total"
          value={totalHeld === null ? "not counted yet" : `${formatCount(totalHeld, language)} saved`}
        />
        <StreamEvidenceRow
          detail={`${countWords(shown, RECORDS, language)} shown on page ${formatCount(pageNumber, language)}${hasMore ? " · more pages available" : ""}`}
          label="Current page"
          value={`page ${formatCount(pageNumber, language)}`}
        />
        <StreamEvidenceRow
          detail={latestStreamRun.detail}
          href={latestStreamRun.href}
          label="Latest collection"
          value={latestStreamRun.value}
        />
        <StreamEvidenceRow
          detail={filtered ? exactFilterEvidenceLabel(filters) : "Showing every record in this stream."}
          label="Filters"
          value={filtered ? `${formatCount(Object.keys(filters).length, language)} exact` : "none"}
        />
        <StreamEvidenceRow
          detail="A technical check of which details each record carried and which were missing."
          href={healthHref}
          label="What arrived"
          value="Open the check"
        />
        <StreamEvidenceRow
          detail="Scoped to this exact source, not every source of the same connector type."
          href={syncsHref}
          label="Sync history"
          value="Open sync history"
        />
      </DataList>
    </Section>
  );
}

function latestStreamRunEvidence(
  facts: StreamCollectionFacts | null,
  latestRun: RefConnectorRunSummary | null
): { detail: string; href: string | null; value: string } {
  const runId = connectorRunSummaryId(latestRun?.run_id);
  const href = runId ? `/sync-history/${encodeURIComponent(runId)}` : null;
  if (!facts) {
    return {
      detail: latestRun
        ? "The latest source run reported facts for other streams only."
        : "This dashboard is still waiting on its first attributed source run.",
      href,
      value: latestRun ? "stream report unavailable" : "not seen yet",
    };
  }
  const detailParts = [
    runId ? `run ${runId}` : null,
    `coverage ${facts.coverage.value}`,
    facts.disposition ? `next run: ${facts.disposition.label}` : null,
    facts.pendingDetailGapsLabel,
    facts.skipLabel,
  ].filter((part): part is string => part !== null);
  return {
    detail: detailParts.join(" · "),
    href,
    value: facts.countsLabel ?? facts.coverage.label,
  };
}

function StreamEvidenceRow({
  detail,
  href,
  label,
  value,
}: {
  detail: string;
  href?: string | null;
  label: string;
  value: string;
}) {
  return (
    <li className="flex flex-col gap-1 px-3 py-3 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
      <div className="min-w-0">
        <p className="pdpp-caption text-muted-foreground">{label}</p>
        {href ? (
          <Link
            className="pdpp-body font-medium text-foreground underline underline-offset-2 hover:no-underline"
            href={href}
          >
            {value}
          </Link>
        ) : (
          <p className="pdpp-body font-medium text-foreground">{value}</p>
        )}
      </div>
      <p className="pdpp-caption max-w-xl break-words text-muted-foreground sm:text-right">{detail}</p>
    </li>
  );
}

function streamTotalEvidenceLabel(totalHeld: number | null): string {
  if (totalHeld === null) {
    return "The retained total is still unknown; the records below are what this page received.";
  }
  return "The records DataConnect holds for this data.";
}

function exactFilterEvidenceLabel(filters: Record<string, string>): string {
  return Object.entries(filters)
    .map(([key, value]) => `${key}=${truncate(value, 48)}`)
    .join(" · ");
}

type ListStreamMetadata = { consent_time_field?: string | null; cursor_field?: string | null } | null;

/**
 * StreamMetadata has `[k: string]: unknown`, so narrow the manifest-declared
 * consent_time_field / cursor_field to `string | null` for the timestamp helper.
 */
function listStreamMetadataFrom(metadata: StreamMetadata | null | undefined): ListStreamMetadata {
  if (!metadata) {
    return null;
  }
  return {
    consent_time_field: typeof metadata.consent_time_field === "string" ? metadata.consent_time_field : null,
    cursor_field: typeof metadata.cursor_field === "string" ? metadata.cursor_field : null,
  };
}

function RecordCard({
  record,
  columns,
  declaredFieldTypes,
  fieldSchemaTypes,
  language,
}: {
  record: StreamRecord;
  columns: string[];
  declaredFieldTypes: DeclaredFieldTypes;
  fieldSchemaTypes: Readonly<Record<string, string>>;
  language: string;
}) {
  return (
    <div>
      <dl className="pdpp-caption rr-g-auto-grid grid gap-x-3 gap-y-1">
        {columns.map((c) => {
          const raw = record.data?.[c];
          const formatted = formatRecordFieldValue(raw, c, declaredFieldTypes[c], fieldSchemaTypes[c], record.data, language);
          const structured = formatted ? null : formatStructuredCell(raw);
          const dateValue = isDateValue(raw) ? raw : null;
          let v: string;
          if (formatted) {
            v = formatted.text;
          } else if (structured) {
            v = structured.text;
          } else {
            v = stringifyCell(raw);
          }
          if (!v) {
            return null;
          }
          return (
            <Fragment key={c}>
              <dt className="truncate text-muted-foreground">{c === "id" ? "Record id" : humanizeFieldLabel(c)}</dt>
              <dd className="break-words" title={structured?.detail}>
                {dateValue ? <IcTimestamp value={dateValue} /> : truncate(v, 120)}
              </dd>
            </Fragment>
          );
        })}
      </dl>
    </div>
  );
}

function hrefFor(
  base: string,
  trail: string[],
  state: {
    columnsParam?: string;
    exactFilters?: Record<string, string>;
    order?: "asc" | "desc";
    view?: "table";
  } = {}
): string {
  const parts: string[] = [];
  if (trail.length) {
    parts.push(`cursors=${trail.join(",")}`);
  }
  if (state.columnsParam) {
    parts.push(`columns=${encodeURIComponent(state.columnsParam)}`);
  }
  for (const [field, value] of Object.entries(state.exactFilters ?? {})) {
    parts.push(`filter[${encodeURIComponent(field)}]=${encodeURIComponent(value)}`);
  }
  if (state.order) {
    parts.push(`order=${state.order}`);
  }
  if (state.view === "table") {
    parts.push("view=table");
  }
  return parts.length ? `${base}?${parts.join("&")}` : base;
}
