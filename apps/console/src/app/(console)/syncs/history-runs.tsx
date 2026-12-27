// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { SourceName } from "../../../components/source-name.tsx";
import { countWords, formatCount } from "@pdpp/display/plain-words";
import { runCountPhrase } from "./[runId]/one-sync-model.ts";
import { personDayWindow } from "@pdpp/display/date-words"
import { Row, RowGroup } from "../components/row.tsx"
import { ConnectorMark } from "../components/connector-mark.tsx"
import { StateMark } from "../components/state-mark.tsx"
import { buttonClass } from "../components/button.tsx"
import Link from "next/link"
import {
  dayLabel,
  historyHref,
  personTime,
  type PersonZone,
} from "../history/day-cut.ts"
import { sourceName, type HistorySource } from "../history/source-names.ts"
import type { SyncEntry } from "../lib/ref-client.ts"
import { resolveSyncCause, retryPendingForRun } from "../lib/sync-cause.ts"
import { FinishedSyncsFold } from "./finished-syncs-fold.tsx"
import { pastSyncWords } from "./sync-history-words.ts"
import { FINISHED_PARTIAL_SYNC, nonRetriedHistoryGap } from "../lib/source-status-words.ts"
/** A day with more syncs than this that finished without a problem shows them as one row. */
const FINISHED_SYNCS_SHOWN = 5

type FoldedSyncs = {
  first: SyncEntry
  checked: number
  couldNotStart: number
}

/**
 * What an unfinished sync's row says. A cause with its own worded entry says it in one line, and for a retry that
 * depends on the schedule, whether it comes back by itself. Any other failure gives its cause sentence, and any
 * other outcome its plain label.
 */
function unfinishedRunLine(row: SyncEntry, source: HistorySource | undefined, name: string, label: string | null): string {
  const cause = resolveSyncCause(row.evidence ?? { error: row.cause }, source?.serviceName ?? name, { viewerIsRunOwner: source?.viewerIsRunOwner ?? false, credentialKind: source?.credentialKind })
  if (cause.stop) return pastSyncWords(cause.stop.list(retryPendingForRun(source, row.id, row.trigger, cause.stop)))
  return row.outcome === "failed" ? pastSyncWords(cause.sentence) : (label ?? "")
}

/** The history row opens the data source's page and does not do the step itself, so the button says that and names the data source. */
export function historyActionLabel(label: string, name: string): string {
  return `Open ${name} to ${label.charAt(0).toLowerCase()}${label.slice(1)}`
}

export function historyRunHasUncopiedRecords(row: SyncEntry, source?: HistorySource): boolean {
  const gapClasses = row.id && source?.lastRunId === row.id ? source.latestGapClasses ?? [] : [];
  return nonRetriedHistoryGap(row.missing, gapClasses);
}

export function historyRunDayItems({
  rows,
  sources,
  offset,
  zone = offset,
  now = new Date().getTime(),
  language,
  demo,
  more = [],
}: {
  rows: SyncEntry[]
  sources: HistorySource[]
  offset: number
  zone?: PersonZone
  now?: number
  language: string
  demo?: string
  more?: { day: string; connection_id: string }[]
}) {
  const needs = (row: SyncEntry) =>
    row.outcome === "failed" &&
    sources.find(source => source.id === row.connection_id)?.currentAnswer
      ?.needsYou === true
  const latest = new Map<string, SyncEntry>()
  for (const row of rows)
    if (
      !latest.has(row.connection_id) ||
      row.at > latest.get(row.connection_id)!.at
    )
      latest.set(row.connection_id, row)
  const dated = rows.map(row => ({ row, day: personDayWindow(row.at, zone)?.day ?? "" }))
  const days = [...new Set(dated.map(item => item.day))]
    .sort()
    .reverse()
  const dayHref = (day: string, connection_id: string) =>
    historyHref("/sync-history/day", {}, {
      day,
      connection_id,
      ...(demo ? { demo: "history-day", fixture: demo } : {}),
    })
  /** The source's step belongs under its newest run, and only when that run failed: a run is listed once, in its day. */
  const newest = (row: SyncEntry, source: HistorySource | undefined) =>
    source?.lastRunId != null ? row.id === source.lastRunId : latest.get(row.connection_id) === row
  const render = (row: SyncEntry, day: string) => {
    const name = sourceName(sources, row.connection_id, row.connector_id)
    const source = sources.find(source => source.id === row.connection_id)
    const step = needs(row) && newest(row, source) ? source?.currentAnswer?.action : undefined
    const incomplete = historyRunHasUncopiedRecords(row, source)
    const outcome =
      row.outcome === "finished"
        ? `${incomplete ? FINISHED_PARTIAL_SYNC : "Finished"} · ${runCountPhrase("finished", row.records, language).replace(/^c/, "C")}`
        : row.outcome === "syncing"
          ? "Syncing now"
          : unfinishedRunLine(row, source, name, {
              failed: null,
              stopped: "Stopped",
              interrupted: "Interrupted",
              could_not_start: "Could not start",
            }[row.outcome])
    return (
      <Row
        key={`${row.connection_id}:${row.history_id}`}
        href={
          row.id
            ? historyHref(
                `/sync-history/${encodeURIComponent(row.id)}`,
                {},
                demo
                  ? {
                      demo: "history-sync",
                      fixture: demo,
                      day,
                      connection_id: row.connection_id,
                    }
                  : {}
              )
            : dayHref(day, row.connection_id)
        }
        mark={<ConnectorMark connectorId={row.connector_id} name={name} />}
        name={<SourceName value={name} />}
        second={step ? <StateMark tone="attention">{outcome}</StateMark> : outcome}
        time={personTime(row.at, zone, language)}
        label="sync"
      >
        {step ? (
          <div>
            <Link className={buttonClass({ tone: "outlined" })} href={`/data-sources/${encodeURIComponent(row.connection_id)}`}>
              {historyActionLabel(step.label, source?.serviceName ?? name)}
            </Link>
          </div>
        ) : null}
      </Row>
    )
  }
  // A list of one data source is already about that source's syncs; only a mixed list folds the finished ones away.
  const mixed = new Set(rows.map(row => row.connection_id)).size > 1
  const finishedWell = (row: SyncEntry) =>
    row.outcome === "finished" && !row.missing?.length && !historyRunHasUncopiedRecords(row, sources.find(source => source.id === row.connection_id))
  return days.map(day => {
        const folded = new Map<string, FoldedSyncs>()
        const visible = dated
          .filter(item => item.day === day)
          .map(item => item.row)
          .sort((a, b) => b.at.localeCompare(a.at))
          .filter(row => {
            const checked = finishedWell(row)
            const couldNotStart = row.outcome === "could_not_start"
            if (row.records !== 0 || !(checked || couldNotStart)) return true

            const summary = folded.get(row.connection_id) ??
              { first: row, checked: 0, couldNotStart: 0 }
            if (checked) summary.checked += 1
            if (couldNotStart) summary.couldNotStart += 1
            folded.set(row.connection_id, summary)
            return summary.first === row
          })
        const partial = new Set(more.filter(row => row.day === day).map(row => row.connection_id))
        // A quiet summary that also holds a sync that could not start stays a row of its own.
        const quiet = (row: SyncEntry) => {
          const summary = folded.get(row.connection_id)
          return summary?.first === row && !summary.couldNotStart ? summary : undefined
        }
        const clean = (row: SyncEntry) =>
          quiet(row) !== undefined || (folded.get(row.connection_id)?.first !== row && finishedWell(row))
        const finished = visible.filter(clean)
        const finishedCount = finished.reduce((sum, row) => sum + (quiet(row)?.checked ?? 1), 0)
        const fold = mixed && finishedCount > FINISHED_SYNCS_SHOWN
        const copied = finished.reduce((sum, row) => sum + (quiet(row) ? 0 : row.records ?? 0), 0)
        const draw = (row: SyncEntry) => {
          const summary = folded.get(row.connection_id)
          if (summary?.first !== row) return render(row, day)
          const name = sourceName(sources, row.connection_id, row.connector_id)
          let checked: string | null = null;
          if (summary.checked === 1) {
            checked = "Checked once · Nothing to copy";
          } else if (summary.checked > 1) {
            checked = `Checked ${countWords(summary.checked, { one: "time", other: "times" }, language)} · Nothing to copy`;
          }
          const second = [
            checked,
            summary.couldNotStart
              ? `${formatCount(summary.couldNotStart, language)} could not start`
              : null,
            partial.has(row.connection_id) ? "Latest syncs only" : null,
          ].filter(Boolean).join(" · ")
          return (
            <Row
              key={`summary:${row.connection_id}`}
              href={dayHref(day, row.connection_id)}
              mark={<ConnectorMark connectorId={row.connector_id} name={name} />}
              name={<SourceName value={name} />}
              second={second}
              time={personTime(row.at, zone, language)}
              label="sync-summary"
            />
          )
        }
        const count = countWords(finishedCount, { one: "sync", other: "syncs" }, language)
        return { key: day, order: day, content: (
          <RowGroup key={day} label={dayLabel(day, zone, language, now)}>
            {(fold ? visible.filter(row => !clean(row)) : visible).map(draw)}
            {[...partial].filter(connection => fold || !folded.has(connection)).map(connection => (
              <Row
                key={connection}
                mark={<span aria-hidden="true" />}
                name={`All ${sourceName(sources, connection)} syncs`}
                href={dayHref(day, connection)}
              />
            ))}
            {fold ? (
              <FinishedSyncsFold
                name={partial.size ? `Latest ${count} finished` : `${count} finished`}
                second={copied === 0 ? "Nothing new to copy" : `Copied ${countWords(copied, { one: "record", other: "records" }, language)}`}
              >
                {finished.map(draw)}
              </FinishedSyncsFold>
            ) : null}
          </RowGroup>
        ) }
      })
}

/** Day-keyed slices let an expanded page retain a day displaced by a moving head. */
export function HistoryRuns(props: Parameters<typeof historyRunDayItems>[0]) {
  return <>{historyRunDayItems(props).map(item => item.content)}</>;
}
