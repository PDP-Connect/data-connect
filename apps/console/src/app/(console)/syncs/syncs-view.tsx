// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Syncs view — the Recordroom presentation of the Runs route.
 *
 * Composes the Ink Carbon kit (Band, Table, KV, Endorse, IcButton, Rhythm) over
 * the pure {@link SyncsViewModel}. No state color is spent outside Endorse and
 * Rhythm; the only warm element is the copper (`human`) owner-action button.
 * Self-handled `wait` cards show status copy and NO button, so a throttled
 * connection is never told to "log in again".
 */

import { countWords, formatCount } from "@pdpp/display/plain-words";
import { NEEDS_YOU } from "@pdpp/display/standing-words";
import { scheduleReasonSentence } from "./schedule-reason.ts";
import { SYNC_HISTORY_TECHNICAL_INTRO } from "./sync-history-words.ts";
import { navTrail } from "../components/navigation-trail.ts";
import { recentSyncsHref, type RecentSyncsFilterOption, RecentSyncsFilterPopover } from "./history-source-filter.tsx";
export { recentSyncsFilterHref } from "./history-source-filter.tsx";
import { TechnicalPage } from "../components/page-kinds.tsx";
import { Band, BandCell, Caption, type ConnectorIconLike, IcTimestamp, KV, KVRow, Rhythm, Table, TableCell, TableHeader, TableHeaderRow } from "@pdpp/brand-react";
import { formatCoverageAxis, humanizeFieldLabel } from "@pdpp/display";
import { dashboardRoutes } from "@pdpp/operator-ui/components/views/routes";
import type { ReactNode } from "react";
import Link from "next/link";
import { ConnectorMark } from "../components/connector-mark.tsx";
import { SourceStatusText } from "../components/source-status-text.tsx";
import { FINISHED_PARTIAL_SYNC, sourceStatusWords } from "../lib/source-status-words.ts";
import type { RefConnectorSummary } from "../lib/ref-client.ts";
import { SOURCE_WORK_GROUP_COPY } from "../lib/source-actionability.ts";
import type {
  DuplicateSyncGroup,
  FailureCard,
  PendingSetupCard,
  RecentSyncEntry,
  SyncGroup,
  SyncRhythmTick,
  SyncRow,
  SyncsViewModel,
} from "./syncs-model.ts";
import { Button, buttonClass } from "../components/button.tsx";


type ConnectorIconMap = Readonly<Record<string, ConnectorIconLike | null | undefined>>;

/**
 * Pagination + filter state for the recent-syncs list, computed server-side in
 * `page.tsx` from the real `_ref/runs` response (`has_more`/`next_cursor`) and
 * the current search params. Passed in rather than fetched here so this view
 * stays a pure server component (no client hydration for a GET form).
 */
export interface RecentSyncsPaging {
  /**
   * The connectors this owner actually has, projected from the SAME bounded
   * fleet page the rest of Syncs renders from — never a hardcoded roster and
   * never connector-specific knowledge held in the console. If the fleet page
   * is empty the picker is not rendered at all rather than offering a filter
   * that can only ever return nothing.
   */
  connectorOptions: readonly RecentSyncsFilterOption[];
  sourceFilterNote?: string | null;
  hasMore: boolean;
  isPaged: boolean;
  nextCursor: string | undefined;
  params: Readonly<Record<string, string | undefined>>;
  statusOptions: readonly RecentSyncsFilterOption[];
}

const RECENT_SYNCS_PAGER_OWNED_KEYS = new Set(["run_cursor"]);

const SYNC_COLS = "minmax(0,1.4fr) minmax(0,1.2fr)";

const RESET_NOTE = "Nothing already saved is ever lost — a held connection only pauses new arrivals.";

const FAILURE_SECTION_ORDER = ["needsOwner", "review", "systemIssue", "working", "notMeasured", "other"] as const;

type FailureSection = (typeof FAILURE_SECTION_ORDER)[number];

// The four source-attention groups draw their label + note from the ONE shared
// map (`SOURCE_WORK_GROUP_COPY`) so Runs and the dashboard render identical
// category copy. Only "other" is local to this surface.
const FAILURE_SECTION_COPY: Record<FailureSection, { label: string; note: string }> = {
  needsOwner: SOURCE_WORK_GROUP_COPY.needsOwner,
  notMeasured: SOURCE_WORK_GROUP_COPY.notMeasured,
  other: {
    label: "Other source work",
    note: "Open when you have a moment.",
  },
  review: SOURCE_WORK_GROUP_COPY.review,
  systemIssue: SOURCE_WORK_GROUP_COPY.systemIssue,
  working: SOURCE_WORK_GROUP_COPY.working,
};

// ─── Health stat band ─────────────────────────────────────────────────────────

function HealthBandStrip({ band }: { band: SyncsViewModel["band"] }) {
  const reviewValue = band.needYourHand > 0 ? band.needYourHand : band.needsReview;
  let reviewLabel = "need attention";
  if (band.needYourHand > 0) {
    reviewLabel = "need your attention";
  } else if (band.needsReview > 0) {
    reviewLabel = "need review";
  }
  return (
    <div className="rr-sync-health">
      <Band>
        <BandCell k="streams on schedule" v={band.onSchedule} />
        <BandCell className={band.needsReview > 0 ? "is-warn" : undefined} k={reviewLabel} v={reviewValue} />
      </Band>
      <p className="rr-sync-health__note">
        {band.allClear
          ? `Nothing needs your attention right now. ${RESET_NOTE}`
          : `Review the cards below. ${RESET_NOTE}`}
      </p>
    </div>
  );
}

// ─── Failure card ─────────────────────────────────────────────────────────────

/**
 * One failure CARD (a panel, not a row). The CTA is bound to the pre-derived
 * `FailureSummary.cta`:
 *   - `connection_detail` / `reconnect` → copper owner-action button to the connection detail page
 *   - `view_runs` → neutral link to this connection's runs
 *   - `wait`      → NO button; the next-attempt time stands in for the action
 *
 * The prose is verbatim from the server-owned rendered verdict when available. A card whose work item names a step for the
 * person shows that item's reason and step instead, linked to the source.
 */
function FailureCardPanel({ card, connectorIcons }: { card: FailureCard; connectorIcons: ConnectorIconMap }) {
  const { summary, work } = card;
  // A stop that needs the person says why and what to do in the words of the source's own work item. The summary comes
  // from the coverage verdict, which can only say that something is missing.
  const step = work?.group === "needsOwner" && work.actionLabel ? { label: work.actionLabel, what: work.what } : null;
  const title = step && step.what !== summary.prose ? "What’s wrong?" : summary.triggerLabel;
  const ownerActionLabel = summary.actionLabel ?? (summary.cta === "reconnect" ? "Reconnect" : "Open source");
  // card.work is SourceWorkItem | null; tsc rejects removing this guard.
  const sourceWorkGroup = work?.group ?? "other";
  return (
    <section className="rr-fix" data-cta={summary.cta} data-source-work={sourceWorkGroup}>
      <div className="rr-fix__body">
        <h3 className="rr-fix__title">
          <ConnectorMark spacing="after" connectorId={card.connectorId} icon={connectorIcons[card.connectorId]} name={card.name} />
          {card.name} — {title}
        </h3>
        <p className="rr-fix__expl">{step?.what ?? summary.prose}</p>
        {!step && summary.cta === "wait" && summary.nextAttemptAt ? (
          <p className="rr-fix__meta">
            Tries again <IcTimestamp mode="relative" value={summary.nextAttemptAt} /> · <IcTimestamp mode="absolute" value={summary.nextAttemptAt} />
          </p>
        ) : null}
        {summary.lastSuccessAt ? (
          <p className="rr-fix__meta">
            Last successful sync <IcTimestamp mode="relative" value={summary.lastSuccessAt} />.
          </p>
        ) : null}
      </div>
      <div className="rr-fix__act">
        {step || summary.cta === "connection_detail" || summary.cta === "reconnect" ? (
          <Link href={dashboardRoutes.connector(card.connectionId)} prefetch={false}>
            <Button tone="filled">
              {step?.label ?? ownerActionLabel}
            </Button>
          </Link>
        ) : null}
        {!step && summary.cta === "view_runs" ? (
          <Link
            className="rr-link"
            href={`${dashboardRoutes.section.runs}?connector_id=${encodeURIComponent(card.connectorId)}`}
            prefetch={false}
          >
            View runs →
          </Link>
        ) : null}
        {!step && summary.cta === "wait" ? (
          <Caption className="rr-fix__waiting">{summary.actionLabel ?? "No action needed"}</Caption>
        ) : null}
      </div>
    </section>
  );
}

/**
 * Card for a draft connection awaiting its first credential capture / ingest.
 * Rendered above the failure-card sections (same "needs you" tier, but a
 * distinct shape — no `FailureSummary`, since the connection has never had a
 * run to derive one from) so a freshly created connection is discoverable on
 * Syncs immediately, not only after it starts failing or succeeding.
 */
function PendingSetupCardPanel({ card, connectorIcons }: { card: PendingSetupCard; connectorIcons: ConnectorIconMap }) {
  return (
    <section className="rr-fix" data-source-work="needsOwner" data-testid="syncs-pending-setup-card">
      <div className="rr-fix__body">
        <h3 className="rr-fix__title">
          <ConnectorMark spacing="after" connectorId={card.connectorId} icon={connectorIcons[card.connectorId]} name={card.name} />
          {card.name} — {card.statusLabel}
        </h3>
        <p className="rr-fix__expl">{card.what}</p>
      </div>
      <div className="rr-fix__act">
        <Link href={card.continueHref} prefetch={false}>
          <Button tone="filled">
            {card.actionLabel}
          </Button>
        </Link>
      </div>
    </section>
  );
}

function failureSectionForCard(card: FailureCard): FailureSection {
  if (card.work?.group && card.work.group !== "unavailable") {
    return card.work.group;
  }
  return card.summary.ownerActionRequired ? "needsOwner" : "other";
}

interface AttentionSectionData {
  cards: FailureCard[];
  pendingSetupCards: PendingSetupCard[];
  section: FailureSection;
}

/**
 * Bucket every attention card into exactly ONE section per group id.
 *
 * Draft connections awaiting setup are a different card SHAPE
 * ({@link PendingSetupCard} — no rendered verdict to derive a
 * {@link FailureSummary} from), but they are the same KIND of work as a
 * verdict-derived needs-you card: the owner has to act before collection
 * continues. They therefore join the `needsOwner` section instead of rendering
 * a second section under an identical heading.
 */
function attentionSections(model: SyncsViewModel): AttentionSectionData[] {
  const bySection = new Map<FailureSection, FailureCard[]>();
  for (const card of model.failureCards) {
    const section = failureSectionForCard(card);
    const bucket = bySection.get(section);
    if (bucket) {
      bucket.push(card);
    } else {
      bySection.set(section, [card]);
    }
  }
  return FAILURE_SECTION_ORDER.flatMap((section) => {
    const sectionCards = bySection.get(section) ?? [];
    const pendingSetupCards = section === "needsOwner" ? [...model.pendingSetupCards] : [];
    if (sectionCards.length === 0 && pendingSetupCards.length === 0) {
      return [];
    }
    return [{ cards: sectionCards, pendingSetupCards, section }];
  });
}

function AttentionSection({ cards, connectorIcons, pendingSetupCards, section }: AttentionSectionData & { connectorIcons: ConnectorIconMap }) {
  const copy = FAILURE_SECTION_COPY[section];
  const count = cards.length + pendingSetupCards.length;
  return (
    <section className="rr-sync__fix-section" data-source-work={section}>
      <div className="rr-sync__fix-section-head">
        <h2 className="rr-sync__fix-section-title">
          {copy.label} <span className="rr-sync__fix-section-count">{count}</span>
        </h2>
        <Caption>{copy.note}</Caption>
      </div>
      <div className="rr-sync__fix-section-cards">
        {pendingSetupCards.map((card) => (
          <PendingSetupCardPanel card={card} connectorIcons={connectorIcons} key={`setup:${card.connectionId}`} />
        ))}
        {cards.map((card) => (
          <FailureCardPanel card={card} connectorIcons={connectorIcons} key={card.connectionId} />
        ))}
      </div>
    </section>
  );
}

function DuplicateSyncGroupPanel({ group, connectorIcons, language }: { group: DuplicateSyncGroup; connectorIcons: ConnectorIconMap; language: string }) {
  return (
    <aside className="rr-sync-duplicates" data-testid="syncs-duplicate-group">
      <span className="rr-sync-duplicates__eyebrow">Several sources need labels</span>
      <p className="rr-sync-duplicates__head">
        <ConnectorMark spacing="after" connectorId={group.connectorId} icon={connectorIcons[group.connectorId]} name={group.kind} />
        {formatCount(group.total, language)} unnamed {group.kind} sources are collapsed in this overview.
      </p>
      <p className="rr-sync-duplicates__note">
        They still represent {countWords(group.streamCount, { one: "stream", other: "streams" }, language)}.
        {group.ownerActionCount > 0
          ? ` ${countWords(group.ownerActionCount, { one: "source needs", other: "sources need" }, language)} your attention.`
          : ""}
        {group.advisoryCount > 0
          ? ` ${countWords(group.advisoryCount, { one: "source has", other: "sources have" }, language)} the same advisory.`
          : ""}{" "}
        Open Sources to label, try again or remove access for each source.
      </p>
      <Link
        className="rr-link rr-sync-duplicates__link"
        href={dashboardRoutes.connector(group.firstConnectionId)}
        prefetch={false}
      >
        Review duplicate source labels →
      </Link>
    </aside>
  );
}

// ─── Sync history (one run per row) ───────────────────────────────────────────

/**
 * One recent run. The whole row links to `/syncs/[runId]`, so the primary
 * gesture on this page is "open the sync I am looking at".
 */
export function recentSyncPhrase(entry: RecentSyncEntry, needsYou: boolean): string {
  if (needsYou) return NEEDS_YOU;
  if (entry.outcome === "ok") {
    return "Finished";
  }
  if (entry.outcome === "partial") {
    return FINISHED_PARTIAL_SYNC;
  }
  if (entry.outcome === "failed") return "Sync failed";
  if (entry.outcome === "running") return "Syncing now";
  return entry.status === "cancelled" ? "Cancelled" : "Status not available";
}

function RecentSyncRow({
  connectorIcons,
  entry,
  sourceStatus,
}: {
  connectorIcons: ConnectorIconMap;
  entry: RecentSyncEntry;
  sourceStatus: ReturnType<typeof sourceStatusWords> | null;
}) {
  const phrase = recentSyncPhrase(entry, sourceStatus?.needsYou ?? false);
  const visiblePhrase = sourceStatus?.needsYou ? <SourceStatusText status={sourceStatus} /> : phrase;
  return (
    <li
      className="border-border/70 border-b last:border-b-0"
      data-source-id={entry.connectionId ?? undefined}
      data-status-row={sourceStatus?.row}
    >
      <Link className="flex min-h-16 min-w-0 items-center gap-3 py-3" href={entry.href} prefetch={false}>
        <span aria-hidden="true" className="inline-flex size-8 shrink-0 items-center justify-center rounded-[26%] border border-border bg-muted">
          {entry.connectorId ? (
            <ConnectorMark connectorId={entry.connectorId} icon={connectorIcons[entry.connectorId]} name={entry.connectionName} />
          ) : null}
        </span>
        <span className="min-w-0 flex-1">
          <span className="rr-g-text-body block break-words text-foreground">{entry.connectionName}</span>
          <span className="rr-g-text-small block text-muted-foreground">
            {visiblePhrase}
          </span>
        </span>
        <span className="rr-g-text-small shrink-0 text-right text-muted-foreground tabular-nums">
          <IcTimestamp mode="relative" value={entry.at} />
        </span>
      </Link>
      <details className="rr-g-text-small pb-2 pl-11 text-muted-foreground">
        <summary className="min-h-11 cursor-pointer py-2">Sync information</summary>
        <p>Sync ID: <span className="font-mono">{entry.runId}</span></p>
        {entry.duration ? <p>Duration: {entry.duration}</p> : null}
        {sourceStatus ? <p>Sync status: {phrase}</p> : null}
      </details>
    </li>
  );
}

/**
 * Result + data source filters for recent syncs. Each popover lists its options
 * as plain links, so choosing one applies it at once and the filter state stays
 * in the URL without page hydration. (The popup is portaled to the document
 * body and unmounted while closed, so form fields inside it would never be
 * submitted by a surrounding form.)
 *
 * Both controls are honest about what `_ref/runs` can actually apply. Every
 * result option is a real run status (see `RUN_STATUS_FILTER_OPTIONS` in
 * `page.tsx`), and every source option is a data source the owner really has,
 * projected from the fleet page this route already fetches — so neither offers
 * a filter the server can't honour. The two compose: each option link keeps
 * the other filter's current value, and `_ref/runs` takes `status` and
 * `connector_id` together.
 *
 * `run_cursor` is deliberately NOT carried by an option link. A cursor is a
 * position inside ONE filtered feed; re-filtering makes it meaningless, so
 * applying a filter restarts at the newest page. Paging preserves both filters
 * instead — see `RecentSyncsPager`, which merges the current params.
 *
 * There is no sort control, because `_ref/runs` has no sort parameter. Faking
 * one client-side would only reorder the current page and read as a whole-feed
 * sort, so the list stays newest-first — the one order the feed guarantees.
 */

function RecentSyncsFilters({ paging }: { paging: RecentSyncsPaging }) {
  const status = paging.params.status ?? "";
  const connectorId = paging.params.connector_id ?? "";
  const hasFilter = status !== "" || connectorId !== "";
  return (
    <div className="flex flex-wrap items-center gap-2">
      {paging.connectorOptions.length > 0 ? (
        <RecentSyncsFilterPopover
          currentValue={connectorId}
          label="Data source"
          name="connector_id"
          options={paging.connectorOptions}
          params={paging.params}
        />
      ) : null}
      <RecentSyncsFilterPopover
        currentValue={status}
        label="Result"
        name="status"
        options={paging.statusOptions}
        params={paging.params}
      />
      {hasFilter ? (
        <a
          className={buttonClass({ tone: "outlined" })}
          href={recentSyncsHref(paging.params, { connector_id: undefined, run_cursor: undefined, status: undefined })}
        >
          Clear filters
        </a>
      ) : null}
      {paging.sourceFilterNote ? (
        <p className="rr-g-text-small basis-full text-muted-foreground">{paging.sourceFilterNote}</p>
      ) : null}
    </div>
  );
}


function RecentSyncsPager({ paging }: { paging: RecentSyncsPaging }) {
  if (!(paging.hasMore || paging.isPaged)) {
    return null;
  }
  const restOfParams = Object.fromEntries(
    Object.entries(paging.params).filter(([key]) => !RECENT_SYNCS_PAGER_OWNED_KEYS.has(key))
  );
  return (
    <nav aria-label="Sync history pagination" className="mt-4 flex flex-wrap gap-2">
      {paging.isPaged ? (
        <a
          className={buttonClass({ tone: "outlined" })}
          href={recentSyncsHref(restOfParams, { run_cursor: undefined })}
        >
          Restart from newest
        </a>
      ) : null}
      {paging.hasMore && paging.nextCursor ? (
        <a
          className={buttonClass({ tone: "outlined" })}
          href={recentSyncsHref(paging.params, { run_cursor: paging.nextCursor })}
        >
          Show more
        </a>
      ) : null}
    </nav>
  );
}

function RecentSyncsSection({
  connectorIcons,
  entries,
  paging,
  sourceSummaries,
}: {
  connectorIcons: ConnectorIconMap;
  entries: readonly RecentSyncEntry[];
  paging?: RecentSyncsPaging;
  sourceSummaries: readonly RefConnectorSummary[];
}) {
  const hasFilter = Boolean(paging?.params.status) || Boolean(paging?.params.connector_id);
  const statuses = new Map<string, ReturnType<typeof sourceStatusWords>>();
  const now = new Date();
  for (const summary of sourceSummaries) {
    const status = sourceStatusWords(summary, { now });
    if (summary.connection_id) statuses.set(summary.connection_id, status);
    if (summary.connector_instance_id) statuses.set(summary.connector_instance_id, status);
  }
  return (
    <section aria-label="Sync history" className="mt-6" data-testid="syncs-recent-list">
      {paging ? <RecentSyncsFilters paging={paging} /> : null}
      {entries.length > 0 ? (
        <>
          <ul className="mt-3 border-t border-border/70">
            {entries.map((entry) => (
              <RecentSyncRow
                connectorIcons={connectorIcons}
                entry={entry}
                key={entry.runId}
                sourceStatus={entry.connectionId ? statuses.get(entry.connectionId) ?? null : null}
              />
            ))}
          </ul>
          {paging ? <RecentSyncsPager paging={paging} /> : null}
        </>
      ) : (
        <div className="rr-g-text-body border-border/70 border-y py-5 text-muted-foreground">
          {hasFilter ? "No syncs match these filters." : "Syncs appear here when a data source finishes."}
        </div>
      )}
    </section>
  );
}

/** Seeded-demo rendering: no filter form or pager, since the demo has no live runs feed to page against. */
// ─── Sync row (one stream) ────────────────────────────────────────────────────

/**
 * Format the per-stream collected count for display.
 * Returns null when collection_report is absent (honest empty state).
 */
function formatCollectedThisRun(row: SyncRow, language: string): string | null {
  if (row.streamSkipped) {
    return "Skipped";
  }
  if (row.collectedThisRun === null) {
    return row.failed ? "Sync failed" : null;
  }
  // A real per-stream collected count is per-stream truth and wins over the
  // connection-level failure flag: a stream that collected rows did not fail,
  // even if the run as a whole did.
  if (row.collectedThisRun > 0) {
    return `+${formatCount(row.collectedThisRun, language)} collected`;
  }
  if (row.failed) {
    return "Sync failed";
  }
  return "No change";
}

/**
 * The coverage condition is shown only when it adds information: `complete` is
 * the expected baseline and `unknown` (rendered "not measured") is noise, so
 * both are suppressed. The comparison is against the raw AXIS KEY, not the
 * owner-facing label, so renaming the label leaves this correct.
 * Otherwise this renders the SAME owner-facing wording as the source detail
 * page and connection diagnostics (`formatCoverageAxis`'s humanized `value`,
 * e.g. "won't backfill" / "retryable gap") — never the raw internal axis key
 * (e.g. "terminal_gap"), and never a second, competing translation of it.
 */
function coverageSuffix(condition: string | null): string {
  if (!condition || condition === "complete" || condition === "unknown") {
    return "";
  }
  return ` · ${formatCoverageAxis(condition).value}`;
}

function SyncTableRow({ row, language }: { row: SyncRow; language: string }) {
  const collectedText = formatCollectedThisRun(row, language);
  const isQuiet = !row.failed && row.collectedThisRun !== null && row.collectedThisRun <= 0 && !row.streamSkipped;
  const deltaClass = ["rr-sync-row__delta", isQuiet ? "is-quiet" : undefined, row.failed ? "is-failed" : undefined]
    .filter(Boolean)
    .join(" ");
  return (
    <details className="rr-sync-row-shell">
      <summary
        className={["pdpp-table__row", "rr-sync-row", row.failed ? "is-failed" : null].filter(Boolean).join(" ")}
      >
        <TableCell className="rr-sync-row__stream">
          <span title={row.stream}>{humanizeFieldLabel(row.stream)}</span>
        </TableCell>
        <TableCell className={deltaClass}>
          {collectedText === null ? <span className="rr-sync-row__empty">—</span> : <span>{collectedText}</span>}
          {coverageSuffix(row.coverageCondition) ? (
            <span className="rr-sync-row__coverage">{coverageSuffix(row.coverageCondition)}</span>
          ) : null}
        </TableCell>
      </summary>
      <div className="rr-sync-detail">
        <KV>
          <KVRow k="collected (last run)">
            {collectedText ?? "—"}
            {coverageSuffix(row.coverageCondition)}
          </KVRow>
        </KV>
        <Link className="rr-link rr-sync-detail__browse" href={row.browseHref} prefetch={false}>
          browse this stream →
        </Link>
      </div>
    </details>
  );
}

// ─── Sync group (one connection) ──────────────────────────────────────────────

function SyncGroupLastRun({
  outcome,
  duration,
  lastRunAt,
  rhythm,
}: {
  outcome: string | null;
  duration: string | null;
  lastRunAt: string | null;
  rhythm: SyncRhythmTick[];
}) {
  return (
    <div className="rr-sync-group__last-run">
      {rhythm.length > 0 ? <Rhythm ticks={rhythm} /> : null}
      {outcome === null ? null : <span className="rr-sync-group__delta">{outcome}</span>}
      {duration === null ? null : <span className="rr-sync-group__duration">{duration}</span>}
      {lastRunAt === null ? null : (
        <span className="rr-sync-group__when">
          <IcTimestamp mode="relative" value={lastRunAt} />
        </span>
      )}
    </div>
  );
}

/**
 * The connection's schedule — cadence and next-due. One pair per connection
 * (every stream shares the same schedule), so it renders once here instead of
 * repeating on every stream row below.
 */
function SyncGroupSchedule({
  cadence,
  next,
  nextAt,
  scheduleReason,
}: {
  cadence: string;
  next: string;
  nextAt: string | null;
  scheduleReason: string | null;
}) {
  return (
    <div className="rr-sync-group__schedule">
      <span className="rr-sync-group__cadence">{cadence}</span>
      <span className="rr-sync-group__next">next {nextAt ? <IcTimestamp mode="relative" value={nextAt} /> : next}</span>
      {scheduleReason ? <span className="rr-sync-group__next">{scheduleReasonSentence(scheduleReason)} Code: <code>{scheduleReason}</code></span> : null}
    </div>
  );
}

function SyncGroupBlock({ connectorIcons, group, language }: { connectorIcons: ConnectorIconMap; group: SyncGroup; language: string }) {
  const healthy = group.health === "ok";
  const activeRunHref = group.activeRunId ? `/sync-history/${encodeURIComponent(group.activeRunId)}` : null;
  // Reserve an accurate placeholder height for content-visibility so off-screen
  // groups do not shift the page when scrolled into view. ~52px per stream row
  // plus the group header/last-run block.
  const intrinsicHeight = group.streams.length * 52 + 96;
  return (
    <section
      className="rr-sync-group"
      data-connection-id={group.connectionId}
      style={{ "--sync-group-intrinsic": `${intrinsicHeight}px` } as Record<string, string>}
    >
      <div className="rr-sync-group__head">
        <span aria-hidden className={["rr-sync-group__dot", healthy ? "is-ok" : "is-fail"].join(" ")} />
        <span className="rr-sync-group__name">
          <ConnectorMark spacing="after" connectorId={group.connectorId} icon={connectorIcons[group.connectorId]} name={group.name} />
          {group.name}
        </span>
        <span className="rr-sync-group__count">
          {countWords(group.streams.length, { one: "type of data", other: "types of data" }, language)}
        </span>
        <SyncGroupLastRun
          outcome={group.lastRunOutcome}
          duration={group.lastRunDuration}
          lastRunAt={group.lastRunAt}
          rhythm={group.lastRunRhythm}
        />
        <SyncGroupSchedule
          cadence={group.cadence}
          next={group.next}
          nextAt={group.nextAt}
          scheduleReason={group.scheduleReason}
        />
        {activeRunHref ? (
          <Link className="rr-link rr-sync-group__active" href={activeRunHref} prefetch={false}>
            Active sync →
          </Link>
        ) : null}
      </div>
      <Table cols={SYNC_COLS}>
        <TableHeaderRow>
          <TableHeader>stream</TableHeader>
          <TableHeader>collected (last run)</TableHeader>
        </TableHeaderRow>
        {group.streams.map((row) => {
          const key = `${group.connectionId}:${row.stream}`;
          return <SyncTableRow key={key} language={language} row={row} />;
        })}
      </Table>
    </section>
  );
}

// ─── The view ─────────────────────────────────────────────────────────────────

export function SyncsView({
  title = "Technical details for sync history",
  connectorIcons = {},
  model,
  language = "en-US",
  recentSyncsPaging,
  sourceSummaries = [],
  sourcePager,
  seeded = false,
}: {
  title?: string;
  connectorIcons?: ConnectorIconMap;
  model: SyncsViewModel;
  language?: string;
  sourceSummaries?: readonly RefConnectorSummary[];
  sourcePager?: ReactNode;
  /** Absent only for the seeded `?demo=` render, which has no live runs feed to page. */
  recentSyncsPaging?: RecentSyncsPaging;
  seeded?: boolean;
}) {
  return (
    <TechnicalPage intro={seeded ? `Sample data. ${SYNC_HISTORY_TECHNICAL_INTRO}` : SYNC_HISTORY_TECHNICAL_INTRO} title={title} trail={navTrail("/sync-history", { label: "Technical details" })}>

      <RecentSyncsSection
        connectorIcons={connectorIcons}
        entries={model.recentSyncs}
        paging={recentSyncsPaging}
        sourceSummaries={sourceSummaries}
      />

      <details className="mt-6 border-t border-border/70">
        <summary className="rr-g-text-small min-h-11 cursor-pointer py-3 text-muted-foreground">Data source health and setup</summary>
        <div className="grid gap-6 pb-4">
          <HealthBandStrip band={model.band} />
          {model.pendingSetupCards.length > 0 || model.failureCards.length > 0 ? (
            <div className="rr-sync__fixes">
              {attentionSections(model).map(({ cards, pendingSetupCards, section }) => (
                <AttentionSection
                  cards={cards}
                  connectorIcons={connectorIcons}
                  key={section}
                  pendingSetupCards={pendingSetupCards}
                  section={section}
                />
              ))}
            </div>
          ) : null}
          {model.duplicateGroups.length > 0 ? (
            <div className="rr-sync__duplicates">
              {model.duplicateGroups.map((group) => (
                <DuplicateSyncGroupPanel connectorIcons={connectorIcons} group={group} key={group.connectorId} language={language} />
              ))}
            </div>
          ) : null}
          <section className="rr-sync__streams">
            <div className="rr-sync__section-head">
              <h2 className="rr-sync__section-title">Streams by source</h2>
              <Caption>Each source’s schedule and what every stream collected last time.</Caption>
            </div>
            {model.groups.length > 0 ? (
              <div className="rr-sync__groups">
                {model.groups.map((group) => (
                  <SyncGroupBlock connectorIcons={connectorIcons} group={group} key={group.connectionId} language={language} />
                ))}
              </div>
            ) : (
              <div className="rr-sync__empty">
                <Caption>Connect a source and its streams appear here.</Caption>
              </div>
            )}
          </section>
          {sourcePager}
        </div>
      </details>
    </TechnicalPage>
  );
}
