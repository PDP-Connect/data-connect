// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
"use client"
import { Button } from "../components/button.tsx";
import { useState } from "react"
import { CalendarDateInput } from "../history/calendar-date-input.tsx"
export function HistoryDateFilter({ date }: { date?: string }) {
  const [open, setOpen] = useState(Boolean(date))
  return (
    <>
      <Button
        aria-expanded={open}
        className="rr-g-history-date-trigger"
        tone="link"
        type="button"
        onClick={() => setOpen(!open)}
      >
        Go to date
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
