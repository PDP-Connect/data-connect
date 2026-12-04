// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Trace detail — Ink Carbon redesign.
 *
 * Surface: trace identity sheet (KV: trace id, actor, event count, status),
 * a Band stat strip, related-artifact pivot links, and an in-page timeline
 * Table. All data fetching is verbatim; only the presentation layer changed.
 *
 * Temperature discipline:
 *   - ProtocolSurface wraps machine-authored sections (timeline, CLI reference).
 *   - No HumanSurface here — traces have no owner-action surface.
 *   - Endorse is the sole home of state color (status badge).
 *   - No hardcoded hex/rgb; all color via CSS custom properties / data-surface.
 */

import { navTrail } from "../../components/navigation-trail.ts";
import { TechnicalPage } from "../../components/page-kinds.tsx";
import {
  Band,
  BandCell,
  Caption,
  CopyMono,
  Endorse,
  Eyebrow,
  KV,
  KVRow,
  ProtocolSurface,
  Sheet,
  SheetBody,
  SheetHead,
  SheetSerial,
  SheetTitle,
  Table,
  TableCell,
  TableHeader,
  TableHeaderRow,
  TableRow,
  Typed,
  TypedSm,
} from "@pdpp/brand-react";
import { unstable_rethrow, notFound } from "next/navigation";
import { OpenExternalLink } from "@/app/(console)/components/open-external-link.tsx";
import { RecordroomShellWithPalette } from "@/app/(console)/components/recordroom-shell-with-palette.tsx";
import { formatRelative } from "@pdpp/display";
import { getAsInternalUrl, ReferenceServerUnreachableError } from "../../lib/owner-token.ts";
import { isManagedDesktopHost } from "../../settings/settings-host.ts";
import { ServerUnreachableView } from "../../components/server-unreachable-view.tsx";
import { getProductIdentity } from "../../lib/product-identity.ts";
import { getTraceTimeline, refSearch, type SpineEvent, type TimelineEnvelope, type TraceSummary } from "../../lib/ref-client.ts";
import { eventEndorseStatus, traceOverall } from "../trace-timeline-status.ts";
import { enumReading } from "../../lib/enum-labels.ts";
import { UnknownValueCode } from "../enum-value.tsx";
import { traceKindLabel } from "../trace-kind-label.ts";
import { traceAppName, traceEntryReadFacts, traceEntryTitle } from "../trace-entry-title.ts";

export const dynamic = "force-dynamic";

type TimelineSearchParams = Promise<{ cursor?: string | string[] }>;

function getCursor(searchParams: { cursor?: string | string[] }): string | null {
  return typeof searchParams.cursor === "string" && searchParams.cursor.length > 0 ? searchParams.cursor : null;
}

function traceTimelineHref(traceId: string, cursor: string): string {
  return `/activity/${encodeURIComponent(traceId)}?${new URLSearchParams({ cursor }).toString()}`;
}

async function findTraceSummary(traceId: string): Promise<TraceSummary | null> {
  try {
    const search = await refSearch(traceId);
    return search.traces.find((trace) => trace.trace_id === traceId) ?? null;
  } catch (error) { unstable_rethrow(error);
    return null;
  }
}

// ─── Event status → Endorse variant ──────────────────────────────────────────
//
// Both projections live in `../trace-timeline-status.ts`, which builds on the
// shared `traceEndorseStatus` mapper. This page used to carry its own copy
// whose local `EndorseStatus` type omitted `unknown`, so an unreadable status
// had nowhere honest to land and fell through to a definite tone.

// ─── Secret redaction (mirrors TimelineView) ─────────────────────────────────

const SECRET_KEYS = new Set([
  "interaction_response",
  "INTERACTION_RESPONSE",
  "access_token",
  "refresh_token",
  "device_code",
  "user_code",
]);

function redactSecrets(data: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) {
    if (SECRET_KEYS.has(k)) {
      out[k] = "<redacted>";
    } else if (v && typeof v === "object" && !Array.isArray(v)) {
      out[k] = redactSecrets(v as Record<string, unknown>);
    } else {
      out[k] = v;
    }
  }
  return out;
}

// ─── Pivot helpers ────────────────────────────────────────────────────────────

function collectPivotIds(envelope: TimelineEnvelope, key: "grant_id" | "run_id"): string[] {
  return Array.from(new Set(envelope.events.flatMap((e) => (e[key] ? [e[key] as string] : []))));
}

// ─── Timeline Table ───────────────────────────────────────────────────────────
//
// Adapts the operator-ui TimelineView into a hairline Table. The PROGRESS
// grouping threshold and logic are identical so the behaviour is unchanged.

const PROGRESS_GROUP_THRESHOLD = 5;

type TimelineNode =
  | { kind: "event"; event: SpineEvent; index: number }
  | { kind: "progress-group"; events: SpineEvent[]; start: number };

function groupTimeline(events: SpineEvent[]): TimelineNode[] {
  const nodes: TimelineNode[] = [];
  let i = 0;
  while (i < events.length) {
    const current = events[i];
    if (!current) {
      i += 1;
      continue;
    }
    if (current.event_type === "run.progress_reported") {
      let j = i;
      while (j < events.length && events[j]?.event_type === "run.progress_reported") {
        j += 1;
      }
      const runLen = j - i;
      if (runLen >= PROGRESS_GROUP_THRESHOLD) {
        nodes.push({ events: events.slice(i, j), kind: "progress-group", start: i });
        i = j;
        continue;
      }
    }
    nodes.push({ event: current, index: i, kind: "event" });
    i += 1;
  }
  return nodes;
}

function padIndex(n: number): string {
  return String(n + 1).padStart(3, "0");
}

function relativeTime(value: string | null | undefined): string {
  if (!value) {
    return "Time not available";
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "Time not available" : formatRelative(date, Date.now());
}

function EventTableRow({ event, index }: { event: SpineEvent; index: number }) {
  const endorseStatus = eventEndorseStatus(event.status);
  return (
    <TableRow>
      <TableCell>
        <TypedSm className="text-muted-foreground">{padIndex(index)}</TypedSm>
      </TableCell>
      <TableCell>
        {traceKindLabel([event.event_type])} · Code:{" "}
        <Typed as="code" id={event.event_id}>
          {event.event_type}
        </Typed>
        <br />
        <TypedSm className="text-muted-foreground">
          {enumReading(event.actor_type).text}<UnknownValueCode value={event.actor_type} /> · {event.actor_id}
          {event.stream_id ? ` · ${event.stream_id}` : ""}
        </TypedSm>
      </TableCell>
      <TableCell>
        <Endorse label={enumReading(event.status).text} status={endorseStatus} />
        <UnknownValueCode value={event.status} />
      </TableCell>
      <TableCell>
        <TypedSm className="text-muted-foreground">
          {relativeTime(event.occurred_at)}
        </TypedSm>
      </TableCell>
      <TableCell>
        <details>
          <summary className="pdpp-caption cursor-pointer text-muted-foreground">
            Raw report
          </summary>
          {/* Capped to the screen so a long payload scrolls inside its own box at 390px. */}
          <pre
            className="pdpp-caption mt-1 max-w-[calc(100vw-3rem)] overflow-x-auto font-mono"
            style={{
              background: "var(--color-card)",
              border: "var(--scale-1) solid var(--color-border)",
              padding: "var(--scale-8)",
            }}
          >
            {JSON.stringify(redactSecrets(event.data), null, 2)}
          </pre>
        </details>
      </TableCell>
    </TableRow>
  );
}

function ProgressGroupTableRow({ events, startIndex }: { events: SpineEvent[]; startIndex: number }) {
  const [first] = events;
  const last = events.at(-1);
  if (!(first && last)) {
    return null;
  }
  return (
    <TableRow>
      <TableCell>
        <TypedSm className="text-muted-foreground">
          {padIndex(startIndex)}–{padIndex(startIndex + events.length - 1)}
        </TypedSm>
      </TableCell>
      <TableCell>
        Progress reports · Code: <Typed as="code">run.progress_reported</Typed>
        <br />
        <TypedSm className="text-muted-foreground">
          {events.length.toLocaleString()} reports · {typeof last.data?.message === "string" ? last.data.message : "—"}
        </TypedSm>
      </TableCell>
      <TableCell>
        <Endorse label="progress" status="continuous" />
      </TableCell>
      <TableCell>
        <TypedSm className="text-muted-foreground">
          {relativeTime(first.occurred_at)} → {relativeTime(last.occurred_at)}
        </TypedSm>
      </TableCell>
      <TableCell>
        <details>
          <summary className="pdpp-caption cursor-pointer text-muted-foreground">
            {events.length.toLocaleString()} individual reports
          </summary>
          <ol className="mt-2" style={{ listStyle: "none", padding: 0 }}>
            {events.map((ev, offset) => (
              <EventTableRow event={ev} index={startIndex + offset} key={ev.event_id} />
            ))}
          </ol>
        </details>
      </TableCell>
    </TableRow>
  );
}

// ─── Page ─────────────────────────────────────────────────────────────────────

export default async function TraceDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ traceId: string }>;
  searchParams: TimelineSearchParams;
}) {
  const { traceId: raw } = await params;
  const traceId = decodeURIComponent(raw);
  const cursor = getCursor(await searchParams);
  const rsUrl = `${getAsInternalUrl()}/_ref/traces/${encodeURIComponent(traceId)}`;

  let envelope: TimelineEnvelope | null;
  let matchedTrace: TraceSummary | null = null;
  try {
    const [timeline, traceSummary] = await Promise.all([getTraceTimeline(traceId, { cursor }), findTraceSummary(traceId)]);
    envelope = timeline;
    matchedTrace = traceSummary;
  } catch (err) {
    if (err instanceof ReferenceServerUnreachableError) {
      const desktop = isManagedDesktopHost(null);
      return (
        <RecordroomShellWithPalette>
          <ServerUnreachableView
            appVersion={getProductIdentity().version}
            desktop={desktop}
            launchId={process.env.PDPP_DESKTOP_LAUNCH_ID ?? ""}
            restartViaNavigation={process.env.PDPP_DESKTOP_RESTART_VIA_NAVIGATION === "1"}
            url={desktop ? "" : getAsInternalUrl()}
          />
        </RecordroomShellWithPalette>
      );
    }
    throw err;
  }

  if (!envelope) {
    notFound();
  }

  const { events } = envelope;
  const first = events[0] ?? null;
  const actorReading = first ? enumReading(first.actor_type) : null;
  const actorLabel = first && actorReading ? `${actorReading.text}${actorReading.code ? ` Code: ${actorReading.code}` : ""} · ${first.actor_id}` : null;

  // Unique grant and run pivots from the event set
  const grantIds = collectPivotIds(envelope, "grant_id");
  const runIds = collectPivotIds(envelope, "run_id");

  const overall = traceOverall(events);
  const readFacts = traceEntryReadFacts(events, !(cursor || envelope.truncated));
  const { actor: appWord, kind: firstKind, title } = traceEntryTitle(
    first,
    readFacts,
    traceAppName(matchedTrace)
  );
  const what = firstKind === "Data read" ? readFacts ?? "Data read" : firstKind;

  // Load-more
  const loadMoreHref =
    envelope.truncated && envelope.next_cursor ? traceTimelineHref(traceId, envelope.next_cursor) : null;

  // Timeline nodes
  const nodes = groupTimeline(events);

  // CLI command
  const cliCommand = `pdpp ref trace show ${traceId}`;

  return (
    <RecordroomShellWithPalette>
      <TechnicalPage intro={title} title="Technical details for this activity" trail={navTrail("/activity", { label: "Technical details" })}>
      <Sheet className="mb-6">
        <SheetBody>
          <KV>
            {appWord ? <KVRow k="App">{appWord}</KVRow> : null}
            <KVRow k="What">{what}</KVRow>
            <KVRow k="When">{first ? relativeTime(first.occurred_at) : "Time not available"}</KVRow>
          </KV>
        </SheetBody>
      </Sheet>
      <details className="mb-6">
        <summary className="cursor-pointer text-sm">Technical details</summary>
        <div className="pt-4">
      {/* ─── Identity sheet ─── */}
      <Sheet className="mb-6">
        <SheetHead>
          <SheetTitle as="h2">Trace information</SheetTitle>
          <SheetSerial>
            <CopyMono text={traceId} />
          </SheetSerial>
        </SheetHead>
        <SheetBody>
          <KV>
            <KVRow k="trace id">
              <Typed as="code">{traceId}</Typed>
            </KVRow>
            {actorLabel ? (
              <KVRow k="actor">
                <Typed as="code">{actorLabel}</Typed>
              </KVRow>
            ) : null}
            <KVRow k="status">
              <Endorse label={overall.label} status={overall.status} />
            </KVRow>
            {first?.grant_id ? (
              <KVRow k="App access">
                <a
                  className="pdpp-typed text-foreground"
                  href={`/apps/${encodeURIComponent(first.grant_id)}`}
                >
                  View app access →
                </a>
              </KVRow>
            ) : null}
            {first?.run_id ? (
              <KVRow k="run">
                <a
                  className="pdpp-typed text-foreground"
                  href={`/sync-history/${encodeURIComponent(first.run_id)}`}
                >
                  {first.run_id} →
                </a>
              </KVRow>
            ) : null}
          </KV>
        </SheetBody>
      </Sheet>

      {/* ─── Stat strip ─── */}
      <Band className="mb-6">
        <BandCell k="events" v={String(envelope.event_count)} />
        <BandCell k="page" v={String(events.length)} />
        {grantIds.length > 0 ? <BandCell k="grants" v={String(grantIds.length)} /> : null}
        {runIds.length > 0 ? <BandCell k="runs" v={String(runIds.length)} /> : null}
        {envelope.truncated ? <BandCell k="truncated" v="yes" /> : null}
      </Band>

      {/* ─── Pivot links ─── */}
      {grantIds.length > 0 || runIds.length > 0 ? (
        <div className="mb-6" style={{ display: "flex", flexWrap: "wrap", gap: "var(--scale-8)" }}>
          {grantIds.map((id) => (
            <a
              className="pdpp-caption border border-border text-foreground"
              href={`/apps/${encodeURIComponent(id)}`}
              key={`grant:${id}`}
              style={{
                alignItems: "center",
                display: "inline-flex",
                padding: "var(--scale-4) var(--scale-10)",
              }}
            >
              App access{" "}
              <Typed as="code" className="ml-1">
                {id}
              </Typed>{" "}
              →
            </a>
          ))}
          {runIds.map((id) => (
            <a
              className="pdpp-caption border border-border text-foreground"
              href={`/sync-history/${encodeURIComponent(id)}`}
              key={`run:${id}`}
              style={{
                alignItems: "center",
                display: "inline-flex",
                padding: "var(--scale-4) var(--scale-10)",
              }}
            >
              run{" "}
              <Typed as="code" className="ml-1">
                {id}
              </Typed>{" "}
              →
            </a>
          ))}
        </div>
      ) : null}

      {/* ─── Timeline ─── */}
      <ProtocolSurface className="mb-6">
        <header className="mb-3 flex items-baseline justify-between gap-4">
          <Eyebrow as="h2">Timeline</Eyebrow>
          <Caption className="text-muted-foreground">
            {envelope.truncated ? `page · ${events.length} of ${envelope.event_count}` : `${events.length} events`}
          </Caption>
        </header>

        {events.length === 0 ? (
          <Caption className="text-muted-foreground">No events on this page.</Caption>
        ) : (
          <Table cols="3rem 1fr 8rem 13rem 6rem">
            <TableHeaderRow>
              <TableHeader>#</TableHeader>
              <TableHeader>event · actor</TableHeader>
              <TableHeader>status</TableHeader>
              <TableHeader>occurred at</TableHeader>
              <TableHeader>data</TableHeader>
            </TableHeaderRow>
            {nodes.map((node) => {
              if (node.kind === "progress-group") {
                return <ProgressGroupTableRow events={node.events} key={`pg-${node.start}`} startIndex={node.start} />;
              }
              return <EventTableRow event={node.event} index={node.index} key={node.event.event_id} />;
            })}
          </Table>
        )}

        {loadMoreHref ? (
          <div className="pdpp-caption mt-4" style={{ display: "flex", justifyContent: "flex-end" }}>
            <a
              href={loadMoreHref}
              className="text-muted-foreground underline underline-offset-2"
            >
              load more timeline events →
            </a>
          </div>
        ) : null}
      </ProtocolSurface>

      {/* ─── CLI reference ─── */}
      <ProtocolSurface className="mb-6">
        <Eyebrow as="h2" className="mb-3">
          Command line
        </Eyebrow>
        <Sheet>
          <SheetBody>
            <pre className="pdpp-caption overflow-x-auto font-mono">
              {cliCommand}
            </pre>
          </SheetBody>
        </Sheet>
        <Caption className="mt-2 text-muted-foreground">
          Needs{" "}
          <OpenExternalLink
            href="https://www.npmjs.com/package/@pdpp/cli"
            className="underline underline-offset-2"
          >
            @pdpp/cli
          </OpenExternalLink>{" "}
          installed. If sign-in is on, set <Typed as="code">PDPP_OWNER_SESSION_COOKIE</Typed>.
        </Caption>
        <Caption className="mt-1 break-all text-muted-foreground">
          raw: <Typed as="code">{rsUrl}</Typed>
        </Caption>
      </ProtocolSurface>
        </div>
      </details>
      </TechnicalPage>
    </RecordroomShellWithPalette>
  );
}
