// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { Timestamp } from "@pdpp/operator-ui/ui/timestamp"
import { Row, RowGroup } from "../components/row.tsx"
import { ConnectorMark } from "../components/connector-mark.tsx"
import { StateMark } from "../components/state-mark.tsx"
import {
  dayLabel,
  historyHref,
  personDay,
} from "../history/day-cut.ts"
import { sourceName, type HistorySource } from "../history/source-names.ts"
import type { SyncEntry } from "../lib/ref-client.ts"
import { copiedRecords, resolveSyncCause } from "../lib/sync-cause.ts"
export function HistoryRuns({
  rows,
  sources,
  offset,
  demo,
  more = [],
}: {
  rows: SyncEntry[]
  sources: HistorySource[]
  offset: number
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
  const attention = [...latest.values()].filter(needs)
  const days = [...new Set(rows.map(row => personDay(row.at, offset)))]
    .sort()
    .reverse()
  const render = (row: SyncEntry, urgent = false) => {
    const name = sourceName(sources, row.connection_id, row.connector_id)
    const source = sources.find(source => source.id === row.connection_id)
    const outcome =
      row.outcome === "finished"
        ? copiedRecords(row.records).replace(/^c/, "C")
        : row.outcome === "failed"
          ? resolveSyncCause(
              row.evidence ?? { reason: row.cause },
              source?.serviceName ?? name
            ).sentence
          : {
              stopped: "Stopped",
              interrupted: "Interrupted",
              could_not_start: "Could not start",
              syncing: "Syncing now",
            }[row.outcome]
    return (
      <Row
        key={`${row.connection_id}:${row.history_id}`}
        href={
          urgent
            ? `/sources/${encodeURIComponent(row.connection_id)}`
            : row.id
              ? historyHref(
                  `/syncs/${encodeURIComponent(row.id)}`,
                  {},
                  demo
                    ? {
                        demo: "history-sync",
                        fixture: demo,
                        day: personDay(row.at, offset),
                        connection_id: row.connection_id,
                      }
                    : {}
                )
              : historyHref(
                  "/syncs/day",
                  {},
                  {
                    day: personDay(row.at, offset),
                    connection_id: row.connection_id,
                  }
                )
        }
        mark={<ConnectorMark connectorId={row.connector_id} name={name} />}
        name={name}
        second={
          urgent ? (
            <StateMark tone="attention">
              {outcome} {source?.currentAnswer?.action?.label}
            </StateMark>
          ) : (
            outcome
          )
        }
        time={<Timestamp value={row.at} mode="absolute" precision="time" />}
        label="sync"
      />
    )
  }
  return (
    <>
      {attention.length ? (
        <RowGroup label="Needs you">
          {attention.map(row => render(row, true))}
        </RowGroup>
      ) : null}
      {days.map(day => (
        <RowGroup key={day} label={dayLabel(day, offset)}>
          {rows
            .filter(row => personDay(row.at, offset) === day)
            .sort((a, b) => b.at.localeCompare(a.at))
            .map(row => render(row))}
          {more
            .filter(row => row.day === day)
            .map(row => (
              <Row
                key={row.connection_id}
                name={`All ${sourceName(sources, row.connection_id)} syncs`}
                href={historyHref("/syncs/day", {}, row)}
              />
            ))}
        </RowGroup>
      ))}
    </>
  )
}
