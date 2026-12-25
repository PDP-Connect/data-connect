// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

"use client"

import { useState } from "react"
import { Row } from "../../../components/row.tsx"
import { Switch } from "../../../components/switch.tsx"
import { saveTodayKindVisibility } from "./today-preference-action.ts"

/** `initialShow` is null when the saved choice could not be read; the switch then stays off until the page reloads. */
export function ShowOnTodaySetting({ connectionId, streamName, initialShow }: {
  connectionId: string
  streamName: string
  initialShow: boolean | null
}) {
  const [show, setShow] = useState(initialShow ?? false)
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)
  const unknown = initialShow === null
  async function toggle(next: boolean) {
    if (saving || unknown) return
    setSaving(true)
    setFailed(false)
    const result = await saveTodayKindVisibility(connectionId, streamName, next)
    if (result.ok) setShow(next)
    else setFailed(true)
    setSaving(false)
  }
  const second = unknown
    ? "Couldn’t load your choices for Home."
    : failed
      ? "Could not save this choice. Try again."
      : "Apps can still read it if you allow them."
  return (
    <Row
      name="Show on Home"
      second={second}
      control={<Switch checked={show} disabled={saving || unknown} label="Show on Home" onChange={toggle} />}
    />
  )
}
