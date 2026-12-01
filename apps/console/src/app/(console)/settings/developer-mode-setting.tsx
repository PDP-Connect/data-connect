"use client"

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { useSyncExternalStore } from "react"
import {
  getDeveloperModeServerSnapshot,
  getDeveloperModeSnapshot,
  setDeveloperMode,
  subscribeToDeveloperMode,
} from "../lib/source-setup-development.ts"
import { Row } from "../components/row.tsx"

export function DeveloperModeSetting() {
  const enabled = useSyncExternalStore(
    subscribeToDeveloperMode,
    getDeveloperModeSnapshot,
    getDeveloperModeServerSnapshot
  )

  return (
    <Row
      control={
        <button
          aria-checked={enabled}
          aria-label="Experimental data sources"
          className="rr-g-switch"
          id="developer-mode-switch"
          onClick={() => setDeveloperMode(!enabled)}
          role="switch"
          type="button"
        />
      }
      htmlFor="developer-mode-switch"
      id="developer-mode"
      name="Experimental data sources"
      second="This shows in-development data sources on Add a data source. It is stored in this browser and is off by default."
    />
  )
}
