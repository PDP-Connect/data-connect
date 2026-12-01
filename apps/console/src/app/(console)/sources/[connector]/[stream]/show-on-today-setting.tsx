"use client"

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { useState } from "react"
import { saveTodayKindVisibility } from "./today-preference-action.ts"

export function ShowOnTodaySetting({ connectionId, stream, initialShow }: {
  connectionId: string
  stream: string
  initialShow: boolean
}) {
  const [show, setShow] = useState(initialShow)
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)
  async function toggle() {
    if (saving) return
    const next = !show
    setSaving(true)
    setFailed(false)
    const result = await saveTodayKindVisibility(connectionId, stream, next)
    if (result.ok) setShow(next)
    else setFailed(true)
    setSaving(false)
  }
  return (
    <div className="border-border/70 border-y py-3">
      <div className="flex items-center justify-between gap-4">
        <span className="pdpp-caption font-medium text-foreground">Show on Today</span>
        <button
          aria-checked={show}
          aria-label="Show on Today"
          className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 disabled:opacity-60 ${show ? "border-primary bg-primary" : "border-border bg-muted"}`}
          disabled={saving}
          onClick={toggle}
          role="switch"
          type="button"
        >
          <span aria-hidden="true" className={`size-4 rounded-full bg-background shadow transition-transform ${show ? "translate-x-5" : "translate-x-1"}`} />
        </button>
      </div>
      <p className="pdpp-caption mt-1 text-muted-foreground">Apps can still read it if you allow them.</p>
      {failed ? <p className="pdpp-caption mt-1 text-destructive" role="status">Could not save this choice. Try again.</p> : null}
    </div>
  )
}
