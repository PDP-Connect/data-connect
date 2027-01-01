"use client"

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { useState, useSyncExternalStore } from "react"
import { Button } from "../components/button.tsx"
import { useLiveMutation, useLiveQuery } from "../components/live-provider.tsx"
import { loadAutostartAction, setAutostartAction } from "./desktop-settings-actions.ts"
import { LaunchAtLoginSwitch } from "./desktop-settings-setting.tsx"
import { REPORTED_FAILURE_WORDS } from "./desktop-settings-words.ts"

/** Set once the person has used the switch or closed the question. It is about this computer, so signing out keeps it. */
export const LAUNCH_AT_LOGIN_ANSWERED_KEY = "pdpp-answered-launch-at-login"

const subscribeNever = () => () => {}
function readAnswered(): boolean {
  try {
    return window.localStorage.getItem(LAUNCH_AT_LOGIN_ANSWERED_KEY) !== null
  } catch {
    // An answer that cannot be remembered would be asked for again each time, so nothing is asked.
    return true
  }
}
function rememberAnswered() {
  try {
    window.localStorage.setItem(LAUNCH_AT_LOGIN_ANSWERED_KEY, "1")
  } catch {
    // Storage refused the write; the question may show again on a later visit.
  }
}

interface SettingActions {
  loadAutostart?: typeof loadAutostartAction
  setAutostart?: typeof setAutostartAction
}

/**
 * Asked once, where a page promises the next sync: start DataConnect with the computer? It shows only while the desktop
 * app says the setting is off. Once the switch is used it stays for the visit, so its result can be seen.
 */
export function LaunchAtLoginOffer(actions: SettingActions) {
  const answered = useSyncExternalStore(subscribeNever, readAnswered, () => true)
  const [used, setUsed] = useState(false)
  const [closed, setClosed] = useState(false)
  // An answered question reads nothing.
  if (closed || (answered && !used)) return null
  return (
    <Question
      {...actions}
      onClose={() => {
        rememberAnswered()
        setClosed(true)
      }}
      onUse={() => setUsed(true)}
      used={used}
    />
  )
}

function Question({
  loadAutostart = loadAutostartAction,
  setAutostart = setAutostartAction,
  onClose,
  onUse,
  used,
}: SettingActions & { onClose: () => void; onUse: () => void; used: boolean }) {
  const [error, setError] = useState<string | null>(null)
  const autostart = useLiveQuery("desktop.autostart", loadAutostart)
  const change = useLiveMutation("desktop.autostart", setAutostart)
  const state = autostart.data
  if (!state || state.known === false) return null
  if (!used && (state.enabled || state.pending)) return null

  const choose = (next: boolean) => {
    onUse()
    setError(null)
    change.mutate(next, {
      onError: () => setError(REPORTED_FAILURE_WORDS),
      onSuccess: result => {
        if (result.ok) rememberAnswered()
        else setError(result.message)
      },
    })
  }

  return (
    <section aria-label="Launch at login" className="rr-g-stack">
      {state.enabled ? null : <p>Do you want to turn it on now?</p>}
      <LaunchAtLoginSwitch
        applying={change.isPending || state.pending === true}
        disabled={change.isPending}
        enabled={state.enabled}
        known
        onChange={choose}
      />
      {error ? <p role="alert">{error}</p> : null}
      {state.enabled ? null : (
        <div className="rr-g-buttons">
          <Button disabled={change.isPending} onClick={onClose} tone="link" type="button">No thanks</Button>
        </div>
      )}
    </section>
  )
}
