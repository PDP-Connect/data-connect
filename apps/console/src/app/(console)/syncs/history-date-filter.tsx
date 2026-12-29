// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
"use client"
import { Button } from "../components/button.tsx";
import { useState } from "react"
import { CalendarDateInput } from "../history/calendar-date-input.tsx"
import { personDate, type PersonZone } from "../history/day-cut.ts"
import { usePersonDate } from "../history/person-date-context.tsx"
const CALENDAR_DATE = /^\d{4}-\d{2}-\d{2}$/
/** The chosen calendar day in the person's language, or null when there is none to show. */
function chosenDateWords(date: string | undefined, language: string, zone: PersonZone): string | null {
  if (!(date && CALENDAR_DATE.test(date) && Number.isFinite(Date.parse(`${date}T12:00:00Z`)))) return null
  return personDate(date, zone, language)
}
export function HistoryDateFilter({ date }: { date?: string }) {
  const [open, setOpen] = useState(Boolean(date))
  const { language, zone } = usePersonDate()
  // Closed, the control still says which date the page shows; open, the native input shows it.
  const chosen = open ? null : chosenDateWords(date, language, zone)
  return (
    <>
      <Button
        aria-expanded={open}
        aria-label={chosen ? `Go to date, ${chosen}` : undefined}
        className="rr-g-history-date-trigger"
        tone="link"
        type="button"
        onClick={() => setOpen(!open)}
      >
        {chosen ?? "Go to date"}
      </Button>
      {open ? (
        <CalendarDateInput
          aria-label="Go to a date"
          className="rr-g-select"
          name="date"
          defaultValue={date}
        />
      ) : date ? (
        <input type="hidden" name="date" value={date} />
      ) : null}
    </>
  )
}
