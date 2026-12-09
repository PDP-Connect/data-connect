// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Traces — the Ink Carbon audit surface.
 *
 * Traces record who read what under which grant: provider-connect flows,
 * owner-device exchanges, and /v1 data reads all land here as protocol
 * artifacts. This is an honest audit log — every row is immutable record.
 *
 * Exemption: this page's own server-side data fetches (and every other
 * console page's) go through a separate, non-trace-logged /_ref owner-session
 * surface — browsing this console never appears in this log. Only /v1 reads
 * (an external client/agent reading data under a grant) and explicit
 * mutations (revoke, run, schedule change, connect, DCR) emit trace events.
 *
 * Layout: filter band → Table (status | subject | kinds | events | time)
 * with an optional Sheet peek panel on the right when ?peek= is set.
 *
 * Data path is unchanged: listTraces + getTraceTimeline via the owner-token
 * ref-client. All filter params and cursor pagination are preserved verbatim.
 */

import { navTrail } from "../components/navigation-trail.ts";
import { FilterLine } from "../components/filter-line.tsx";
import { TechnicalPage } from "../components/page-kinds.tsx";
import { Body, Caption, Endorse, Sheet, SheetBody, SheetHead, SheetTitle, Table, TableCell, TableHeader, TableHeaderRow, TableRow, Tag, TypedSm } from "@pdpp/brand-react";
import { relativeTime } from "@pdpp/display/relative-time";
import { TIME_NOT_AVAILABLE } from "@pdpp/display/date-words";
import { formatCount, joinList } from "@pdpp/display/plain-words";
import { readActivityClock, type ActivityClock } from "./activity-clock.ts";
import Link from "next/link";
import { unstable_rethrow } from "next/navigation";
import { RecordroomShellWithPalette } from "@/app/(console)/components/recordroom-shell-with-palette.tsx";
import { ServerUnreachable } from "../components/server-unreachable.tsx";
import { ReferenceServerUnreachableError } from "../lib/owner-token.ts";
import {
  getTraceTimeline,
  type ListResponse,
  listTraces,
  type TimelineEnvelope,
  type TraceSummary,
} from "../lib/ref-client.ts";
import { traceEndorseStatus } from "./trace-endorse-status.ts";
import { traceAppName, traceEntryReadFacts, traceEntryTitle } from "./trace-entry-title.ts";
import { traceKindLabel } from "./trace-kind-label.ts";
import { enumReading, enumText, OTHER_STATUS } from "../lib/enum-labels.ts";
import { UnknownValueCode } from "./enum-value.tsx";
import { buttonClass } from "../components/button.tsx";

export const dynamic = "force-dynamic";

interface Params {
  client_id?: string;
  cursor?: string;
  peek?: string;
  provider_id?: string;
  q?: string;
  status?: string;
}

function listHref(params: Params, overrides: Record<string, string | undefined> = {}): string {
  const merged: Record<string, string | undefined> = { ...params, ...overrides };
  const qs = Object.entries(merged)
    .flatMap(([k, v]) =>
      v === undefined || v === "" ? [] : [`${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`]
    )
    .join("&");
  return qs ? `/activity/technical?${qs}` : "/activity/technical";
}

function traceListFilters(params: Params) {
  return {
    client_id: params.client_id,
    cursor: params.cursor,
    limit: 50,
    provider_id: params.provider_id,
    q: params.q,
    status: params.status,
  };
}

function traceWhatRead(trace: TraceSummary): string {
  const kind = traceKindLabel(trace.kinds);
  if (kind === "Data read") {
    return "Read records";
  }
  if (RAW_EVENT_KIND_RE.test(kind)) {
    return "Activity";
  }
  return kind;
}

const RAW_EVENT_KIND_RE = /^[a-z][a-z0-9_.-]+$/;

function hasActiveFilters(params: Params): boolean {
  return Boolean(params.status || params.q || params.client_id || params.provider_id);
}

export default async function TracesPage({ searchParams }: { searchParams: Promise<Params> }) {
  const params = await searchParams;
  const filters = traceListFilters(params);

  let result: ListResponse<TraceSummary>;
  let peekEnvelope: TimelineEnvelope | null = null;
  let peekFailed = false;
  try {
    result = await listTraces(filters);
  } catch (err) {
    if (err instanceof ReferenceServerUnreachableError) {
      return (
        <RecordroomShellWithPalette>
          <TechnicalPage intro="What apps read and when." title="Technical details for Activity" trail={navTrail("/activity", { label: "Technical details" })}>
            <ServerUnreachable />
          </TechnicalPage>
        </RecordroomShellWithPalette>
      );
    }
    throw err;
  }

  // The peek is optional: if only it fails, the list that loaded stays and the
  // page says so above the list. Redirect and notFound still escape
  // through unstable_rethrow.
  if (params.peek) {
    try {
      peekEnvelope = await getTraceTimeline(params.peek);
      peekFailed = peekEnvelope === null;
    } catch (err) {
      unstable_rethrow(err);
      peekFailed = true;
    }
  }

  const clock = await readActivityClock();
  const hasFilters = hasActiveFilters(params);
  const peekTraceId = params.peek && peekEnvelope ? params.peek : null;
  const isPeeking = Boolean(peekTraceId);

  return (
    <RecordroomShellWithPalette>
      <TechnicalPage intro="What apps read and when." title="Technical details for Activity" trail={navTrail("/activity", { label: "Technical details" })}>

      <TraceFilterBand params={params} />
      {hasFilters ? <ActiveFilterChips params={params} /> : null}
      {peekFailed ? (
        <p className="rr-g-text-small text-destructive" role="alert">
          That activity couldn’t be read. <a href={listHref(params)}>Try again</a> or <a href={listHref(params, { peek: undefined })}>close it</a>.
        </p>
      ) : null}

      <div
        className="rr-traces-split xl:grid xl:items-start xl:gap-6"
        style={{
          gridTemplateColumns: isPeeking ? "minmax(0, 1.4fr) minmax(0, 1fr)" : "1fr",
        }}
      >
        <div>
          <TracesResults clock={clock} hasFilters={hasFilters} params={params} traces={result.data} />
          <TracePagination params={params} result={result} />
        </div>

        <TracePeekSlot clock={clock} envelope={peekEnvelope} isPeeking={isPeeking} params={params} traceId={peekTraceId} />
      </div>
      </TechnicalPage>
    </RecordroomShellWithPalette>
  );
}

// ─── Sub-components ───────────────────────────────────────────────────────────


function ActiveFilterChips({ params }: { params: Params }) {
  return (
    <details className="mb-4 text-sm">
      <summary className="cursor-pointer">Filters applied</summary>
      <ul aria-label="Active filters" className="mt-2 grid gap-1">
      {params.status ? (
        <li>
          Status: {enumReading(params.status).text ? <Tag>{enumReading(params.status).text}</Tag> : null}<UnknownValueCode value={params.status} />
        </li>
      ) : null}
      {params.q ? (
        <li>
          Search: <code>{params.q}</code>
        </li>
      ) : null}
      {params.client_id ? (
        <li>
          App: <code>{params.client_id}</code>
        </li>
      ) : null}
      {params.provider_id ? (
        <li>
          Data source: <code>{params.provider_id}</code>
        </li>
      ) : null}
      </ul>
    </details>
  );
}

function TraceFilterBand({ params }: { params: Params }) {
  return (
    <FilterLine
      action="/activity/technical"
      clearHref="/activity/technical"
      fields={[
        { kind: "search", label: "Activity ID", name: "q", placeholder: "Activity ID", value: params.q },
        { kind: "select", label: "Status", name: "status", options: [{ label: "Succeeded", value: "succeeded" }, { label: "Failed", value: "failed" }, { label: "Rejected", value: "rejected" }, { label: "Started", value: "started" }], placeholder: "All statuses", value: params.status },
        { kind: "search", label: "App", name: "client_id", placeholder: "App id", value: params.client_id },
        { kind: "search", label: "Data source", name: "provider_id", placeholder: "Data source", value: params.provider_id },
      ]}
    />
  );
}

function TracesResults({
  clock,
  traces,
  params,
  hasFilters,
}: {
  clock: ActivityClock;
  traces: TraceSummary[];
  params: Params;
  hasFilters: boolean;
}) {
  if (traces.length === 0) {
    return <TracesEmptyState hasFilters={hasFilters} />;
  }

  return (
    <>
      <TracesDesktopTable clock={clock} params={params} traces={traces} />
      <TracesMobileCards clock={clock} traces={traces} />
    </>
  );
}

function TracesDesktopTable({ clock, traces, params }: { clock: ActivityClock; traces: TraceSummary[]; params: Params }) {
  return (
    <div className="rr-traces-table-wrap hidden sm:block">
      <Table cols="minmax(0,1fr) minmax(0,1fr) 128px 90px">
        <TableHeaderRow>
          <TableHeader>App</TableHeader>
          <TableHeader>What it read</TableHeader>
          <TableHeader>When</TableHeader>
          <TableHeader>Event data</TableHeader>
        </TableHeaderRow>
        {traces.map((trace) => {
          const peeked = params.peek === trace.trace_id;
          const peekHref = listHref(params, { cursor: undefined, peek: peeked ? undefined : trace.trace_id });
          const label = traceAppName(trace);
          const kinds = joinList(trace.kinds.slice(0, 3), clock.language);
          return (
            <TableRow className={peeked ? "pdpp-table__row--active" : undefined} key={trace.trace_id}>
              <TableCell>
                <TraceSubjectLink href={`/activity/${encodeURIComponent(trace.trace_id)}`} label={label} />
              </TableCell>
              <TableCell>
                <TypedSm>{traceWhatRead(trace)}</TypedSm>
              </TableCell>
              <TableCell numeric>
                {relativeTime(trace.last_at, clock)}
              </TableCell>
              <TableCell>
                <details>
                  <summary className="cursor-pointer whitespace-nowrap">Technical event data</summary>
                  <TypedSm>{enumReading(trace.status).text}<UnknownValueCode value={trace.status} /> · {traceKindLabel(trace.kinds)} · {formatCount(trace.event_count, clock.language)} events</TypedSm>
                  {kinds ? <TypedSm>Code: {kinds}</TypedSm> : null}
                  <code>{trace.trace_id}</code>
                </details>
                <Link className="hidden whitespace-nowrap xl:inline-block" href={peekHref} scroll={false}>Peek</Link>
              </TableCell>
            </TableRow>
          );
        })}
      </Table>
    </div>
  );
}

function TraceSubjectLink({ href, label }: { href: string; label: string }) {
  return (
    <Link className="block no-underline" href={href} scroll={false}>
      <span className="rr-g-text-body block truncate text-foreground font-semibold">
        {label}
      </span>
    </Link>
  );
}

function TracesMobileCards({ clock, traces }: { clock: ActivityClock; traces: TraceSummary[] }) {
  return (
    <ul className="rr-traces-cards sm:hidden" style={{ listStyle: "none", margin: 0, padding: 0 }}>
      {traces.map((trace) => {
        const detailHref = `/activity/${encodeURIComponent(trace.trace_id)}`;
        const label = traceAppName(trace);
        const kinds = joinList(trace.kinds.slice(0, 3), clock.language);
        return (
          <TraceMobileCard clock={clock} detailHref={detailHref} key={trace.trace_id} kinds={kinds} label={label} trace={trace} />
        );
      })}
    </ul>
  );
}

function TraceMobileCard({
  clock,
  detailHref,
  kinds,
  label,
  trace,
}: {
  clock: ActivityClock;
  detailHref: string;
  kinds: string;
  label: string;
  trace: TraceSummary;
}) {
  return (
    <li className="border-border border-b" style={{ padding: "var(--scale-10) 0" }}>
      <Link className="block no-underline" href={detailHref}>
        <span className="rr-g-text-body block truncate text-foreground font-semibold">
          {label}
        </span>
        <TypedSm className="block truncate text-muted-foreground" style={{ marginTop: "var(--scale-1)" }}>
          {traceWhatRead(trace)}
        </TypedSm>
        <div className="flex flex-wrap items-center" style={{ gap: "5px var(--scale-10)", marginTop: "var(--scale-6)" }}>
          {relativeTime(trace.last_at, clock)}
        </div>
      </Link>
      <details className="pdpp-caption mt-1">
        <summary className="cursor-pointer">Technical event data</summary>
        <code>{trace.trace_id}</code> · <Endorse label={enumText(trace.status) ?? OTHER_STATUS} status={traceEndorseStatus(trace.status)} /><UnknownValueCode value={trace.status} /> · <Tag>{traceKindLabel(trace.kinds)}</Tag>
        {kinds ? <TypedSm>Code: {kinds}</TypedSm> : null}<TypedSm>{formatCount(trace.event_count, clock.language)} events</TypedSm>
      </details>
    </li>
  );
}

function TracePagination({ result, params }: { result: ListResponse<TraceSummary>; params: Params }) {
  if (!(result.has_more || params.cursor)) {
    return null;
  }

  return (
    <div
      style={{
        borderTop: "var(--scale-1) solid var(--border)",
        display: "flex",
        gap: "var(--scale-8)",
        justifyContent: "flex-end",
        marginTop: "var(--scale-16)",
        paddingTop: "var(--scale-12)",
      }}
    >
      {params.cursor ? (
        <a className={buttonClass({ tone: "outlined" })} href={listHref(params, { cursor: undefined })}>
          ← First page
        </a>
      ) : null}
      {result.has_more && result.next_cursor ? (
        <a
          className={buttonClass({ tone: "outlined" })}
          href={listHref(params, { cursor: result.next_cursor })}
        >
          Next →
        </a>
      ) : null}
    </div>
  );
}

function TracePeekSlot({
  clock,
  envelope,
  isPeeking,
  params,
  traceId,
}: {
  clock: ActivityClock;
  envelope: TimelineEnvelope | null;
  isPeeking: boolean;
  params: Params;
  traceId: string | null;
}) {
  if (!(isPeeking && envelope && traceId)) {
    return null;
  }

  return (
    <div className="hidden xl:block">
      <TracesPeekPanel
        clock={clock}
        envelope={envelope}
        listParams={params}
        traceId={traceId}
      />
    </div>
  );
}

function TracesEmptyState({ hasFilters }: { hasFilters: boolean }) {
  return (
    <div
      style={{
        borderBottom: "var(--scale-1) solid var(--border)",
        borderTop: "var(--scale-1) solid var(--border-strong)",
        padding: "var(--scale-40) 0",
        textAlign: "center",
      }}
    >
      <p
        className="rr-g-text-body text-foreground"
        style={{ margin: "0 0 var(--scale-6)" }}
      >
        {hasFilters ? "Nothing matches these filters" : "Nothing has happened yet"}
      </p>
      <p
        className="rr-g-text-body text-muted-foreground"
        style={{ margin: 0 }}
      >
        {hasFilters
          ? "Change a filter or clear them."
          : "App activity appears here after an app reads your data."}
      </p>
    </div>
  );
}

interface PeekPanelProps {
  clock: ActivityClock;
  envelope: TimelineEnvelope;
  listParams: Params;
  traceId: string;
}

function TracesPeekPanel({ clock, traceId, envelope, listParams }: PeekPanelProps) {
  const [firstEvent] = envelope.events;
  const closeHref = listHref(listParams, { peek: undefined });
  const detailHref = `/activity/${encodeURIComponent(traceId)}`;
  const { actor, kind } = traceEntryTitle(firstEvent ?? null);
  const what = kind === "Data read" ? traceEntryReadFacts(envelope.events, !envelope.truncated, clock.language) ?? "Data read" : kind;

  return (
    <Sheet>
      <SheetHead>
        <div className="flex items-start justify-between" style={{ gap: "var(--scale-8)" }}>
          <div className="min-w-0">
            <SheetTitle as="h2">Activity</SheetTitle>
          </div>
          <Link aria-label="Close" className={buttonClass({ tone: "outlined" })} href={closeHref} scroll={false}>
            ✕
          </Link>
        </div>
      </SheetHead>
      <SheetBody>
        <dl className="grid gap-3 text-sm">
          {actor ? <FactRow label="Who" value={actor} /> : null}
          <FactRow label="What" value={what} />
          <FactRow label="When" value={firstEvent ? relativeTime(firstEvent.occurred_at, clock) : TIME_NOT_AVAILABLE} />
        </dl>
        {envelope.truncated ? (
          <Caption className="text-muted-foreground">
            These facts come from the first page of a longer activity ({formatCount(envelope.events.length, clock.language)} of {formatCount(envelope.event_count, clock.language)} events).
          </Caption>
        ) : null}
        <div className="mt-4">
          <Link className={buttonClass({ tone: "filled" })} href={detailHref}>
            Full entry →
          </Link>
        </div>
      </SheetBody>
    </Sheet>
  );
}

function FactRow({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <Caption as="dt" className="text-muted-foreground">{label}</Caption>
      <Body as="dd" className="text-foreground">{value}</Body>
    </div>
  );
}
