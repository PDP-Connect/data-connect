"use client"

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { Caption } from "@pdpp/brand-react"
import { useState } from "react"
import { cn } from "@/lib/utils.ts"
import { Button } from "../components/button.tsx"
import { Row } from "../components/row.tsx"
import { BoundedLoading } from "../components/bounded-loading.tsx"
import { LiveReadAt, useLiveMutation, useLiveQuery } from "../components/live-provider.tsx"
import type { AppConfig } from "../lib/app-config-client.ts"
import { REPORTED_FAILURE_WORDS } from "./desktop-settings-words.ts"
import type { AutostartState } from "../lib/autostart-client.ts"
import {
  loadAppConfigAction,
  loadAutostartAction,
  saveAppConfigFieldAction,
  setAutostartAction,
} from "./desktop-settings-actions.ts"

/**
 * Both the generic app-config blob (start-minimized/close-to-tray) and
 * autostart now run over owner-authenticated HTTP routes on the reference
 * server (see `desktop-settings-actions.ts`), in both the desktop app and a
 * plain browser -- the same shape `remote-access-setting.tsx` established
 * for the `user_supplied_origin` remote-access provider. Unlike remote
 * access's ngrok path, this component makes no Tauri IPC calls at all:
 * neither surface here needs the OS keychain or Rust-side process
 * supervision from the console's perspective (autostart's OS side effect is
 * applied asynchronously by `unified.rs::spawn_autostart_watcher`, not by
 * this window).
 *
 * Both values are live topics (`components/live-provider.tsx`): a change in
 * another tab or on another device shows here within about a second. A
 * launch-at-login request shows "Applying…" until the desktop app records
 * the OS result, in this tab and in every other one.
 */
interface DesktopSettingsProps {
  loadAppConfig?: typeof loadAppConfigAction
  saveAppConfigField?: typeof saveAppConfigFieldAction
  loadAutostart?: typeof loadAutostartAction
  setAutostart?: typeof setAutostartAction
}

function asStartMinimized(value: unknown): boolean {
  if (!value || typeof value !== "object") return false
  const candidate = value as Partial<AppConfig>
  return candidate.startMinimized === true
}

// AppConfig::default() on the Rust side defaults closeToTray to true, and
// this must read the same way here: an unset/unrecognized value should not
// display as "off" while the backend actually treats it as "on". Unlike
// asStartMinimized (whose real default is false), the absence of a value
// -- an unread state, not a confirmed false -- must not paint as false, so
// this only returns false for an explicit `false`, not for undefined/missing.
function asCloseToTray(value: unknown): boolean {
  if (!value || typeof value !== "object") return true
  const candidate = value as Partial<AppConfig>
  return candidate.closeToTray !== false
}

function asAutostartEnabled(value: unknown): boolean {
  if (!value || typeof value !== "object") return false
  const candidate = value as Partial<AutostartState>
  return candidate.enabled === true
}

function asAutostartPending(value: unknown): boolean {
  if (!value || typeof value !== "object") return false
  return (value as Partial<AutostartState>).pending === true
}

type LoadState = "loading" | "loaded" | "failed"

// A failed refetch keeps the last read on screen; only a read that never
// succeeded counts as failed.
function loadStateOf(...queries: Array<{ data: unknown; isError: boolean }>): LoadState {
  if (queries.every(query => query.data !== undefined)) return "loaded"
  return queries.some(query => query.isError) ? "failed" : "loading"
}

/** The one "Launch at login" switch: Settings shows it, and so does the question after a first sync. */
export function LaunchAtLoginSwitch({ applying, disabled, enabled, known, onChange }: {
  applying: boolean
  disabled: boolean
  enabled: boolean
  /** False while the desktop app has not said how it is set: then the switch claims nothing. */
  known: boolean
  onChange: (next: boolean) => void
}) {
  return (
    <label className="flex min-h-11 items-start gap-3" htmlFor="autostart-enabled">
      <input
        checked={known && enabled}
        disabled={disabled}
        id="autostart-enabled"
        onChange={event => onChange(event.currentTarget.checked)}
        type="checkbox"
      />
      <span className="grid gap-1">
        <Caption className="font-medium text-foreground">
          Launch at login
          {known && applying ? (
            <span
              className="ml-2 font-normal text-muted-foreground"
              data-testid="autostart-applying"
            >
              Applying…
            </span>
          ) : null}
        </Caption>
        <Caption className="text-muted-foreground">
          Start DataConnect automatically when you sign in to this computer.
          {known ? " Off by default." : null}
        </Caption>
      </span>
    </label>
  )
}

export function DesktopSettingsSetting({
  loadAppConfig: suppliedLoadAppConfig,
  saveAppConfigField: suppliedSaveAppConfigField,
  loadAutostart: suppliedLoadAutostart,
  setAutostart: suppliedSetAutostart,
}: DesktopSettingsProps) {
  const loadAppConfig = suppliedLoadAppConfig ?? loadAppConfigAction
  const saveAppConfigField = suppliedSaveAppConfigField ?? saveAppConfigFieldAction
  const loadAutostart = suppliedLoadAutostart ?? loadAutostartAction
  const changeAutostart = suppliedSetAutostart ?? setAutostartAction

  // Nothing below is real state until both reads succeed. Until then we
  // must not paint a guessed value as the current setting — the same
  // discipline remote-access-setting.tsx applies, because rendering an
  // unverified "off" reads as a real answer to a user deciding whether to
  // trust their machine to a launch-at-login toggle.
  const autostart = useLiveQuery("desktop.autostart", loadAutostart)
  const appConfig = useLiveQuery("desktop.app-config", loadAppConfig)
  const loadState = loadStateOf(autostart, appConfig)
  const [error, setError] = useState<string | null>(null)

  const autostartMutation = useLiveMutation("desktop.autostart", changeAutostart)
  const startMinimizedMutation = useLiveMutation("desktop.app-config", (next: boolean) =>
    saveAppConfigField({ field: "startMinimized", value: next })
  )
  const closeToTrayMutation = useLiveMutation("desktop.app-config", (next: boolean) =>
    saveAppConfigField({ field: "closeToTray", value: next })
  )

  const stateIsKnown = loadState === "loaded"
  const desktopUnavailable = !stateIsKnown
  const autostartStateKnown = stateIsKnown && autostart.data?.known !== false
  const autostartEnabled = asAutostartEnabled(autostart.data)
  const startMinimized = asStartMinimized(appConfig.data)
  const closeToTray = asCloseToTray(appConfig.data)
  // Applying: this tab's request is in flight, or the server reports a
  // request (from any tab or device) the desktop app has not applied yet.
  // Only this tab's own request disables the toggle: if the desktop app is
  // not running, a request can stay pending, and the owner must be able to
  // retry.
  const autostartApplying = autostartMutation.isPending || asAutostartPending(autostart.data)
  const busyStartMinimized = startMinimizedMutation.isPending
  const busyCloseToTray = closeToTrayMutation.isPending

  // One way forward from a read that did not work: read the failed ones again.
  const readAgain = () => {
    if (autostart.data === undefined || autostart.data.known === false) void autostart.refetch()
    if (appConfig.data === undefined) void appConfig.refetch()
  }
  const autostartNotReported = stateIsKnown && !autostartStateKnown

  const reportResult = {
    // A thrown error carries framework text, not words for the person.
    onError: () => setError(REPORTED_FAILURE_WORDS),
    onSuccess: (result: { ok: true } | { ok: false; message: string }) => {
      if (!result.ok) setError(result.message)
    },
  }

  const toggleAutostart = (next: boolean) => {
    setError(null)
    autostartMutation.mutate(next, reportResult)
  }

  const toggleStartMinimized = (next: boolean) => {
    setError(null)
    startMinimizedMutation.mutate(next, reportResult)
  }

  const toggleCloseToTray = (next: boolean) => {
    setError(null)
    closeToTrayMutation.mutate(next, reportResult)
  }

  return (
    <div className="grid gap-3">
      {loadState === "loading" ? (
        <BoundedLoading>
          <Caption as="p" className="text-muted-foreground" data-testid="desktop-settings-checking" role="status">
            Checking…
          </Caption>
        </BoundedLoading>
      ) : null}
      {loadState === "failed" ? (
        <div className="rr-g-buttons">
          <p className="rr-g-text-small text-muted-foreground">DataConnect couldn’t read these settings.</p>
          <Button onClick={readAgain} tone="outlined" type="button">Try again</Button>
        </div>
      ) : null}
      <LiveReadAt updatedAt={Math.min(autostart.dataUpdatedAt, appConfig.dataUpdatedAt)} />

      <div
        className={cn(
          "grid border-b border-border/70 py-3",
          desktopUnavailable && "opacity-60"
        )}
      >
        <LaunchAtLoginSwitch
          applying={autostartApplying}
          disabled={autostartMutation.isPending || !autostartStateKnown}
          enabled={autostartEnabled}
          known={autostartStateKnown}
          onChange={toggleAutostart}
        />
        {autostartNotReported ? (
          <div className="rr-g-buttons" data-testid="autostart-unknown">
            <p className="rr-g-text-small text-muted-foreground">DataConnect couldn’t read this setting.</p>
            <Button onClick={readAgain} tone="outlined" type="button">Try again</Button>
          </div>
        ) : null}
      </div>

      <div
        className={cn(
          "grid border-b border-border/70 py-3",
          desktopUnavailable && "opacity-60"
        )}
      >
        <label
          className="flex min-h-11 items-start gap-3"
          htmlFor="start-minimized"
        >
          <input
            checked={stateIsKnown && startMinimized}
            disabled={busyStartMinimized || desktopUnavailable}
            id="start-minimized"
            onChange={event =>
              toggleStartMinimized(event.currentTarget.checked)
            }
            type="checkbox"
          />
          <span className="grid gap-1">
            <Caption className="font-medium text-foreground">
              Start minimized
            </Caption>
            <Caption className="text-muted-foreground">
              Start with the window hidden at startup. DataConnect keeps
              running in the menu bar or tray; open it from there. Off by default.
            </Caption>
          </span>
        </label>
      </div>

      <div
        className={cn(
          "grid border-b border-border/70 py-3",
          desktopUnavailable && "opacity-60"
        )}
      >
        <label className="flex min-h-11 items-start gap-3" htmlFor="close-to-tray">
          <input
            checked={stateIsKnown && closeToTray}
            disabled={busyCloseToTray || desktopUnavailable}
            id="close-to-tray"
            onChange={event => toggleCloseToTray(event.currentTarget.checked)}
            type="checkbox"
          />
          <span className="grid gap-1">
            <Caption className="font-medium text-foreground">
              Keep running when the window is closed
            </Caption>
            <Caption className="text-muted-foreground">
              Closing the window hides it to the menu bar or tray instead of quitting.
              DataConnect and its data sources stay active; quit
              from that icon’s menu to stop them. On by default.
            </Caption>
          </span>
        </label>
      </div>

      {error ? (
        <p
          className="rr-g-text-small text-destructive"
          role="alert"
        >
          {error}
        </p>
      ) : null}
    </div>
  )
}

/** The Settings row for This computer: its second line is the present keep-running state. */
export function ThisComputerRow() {
  const appConfig = useLiveQuery("desktop.app-config", loadAppConfigAction)
  const second = appConfig.data === undefined ? undefined
    : asCloseToTray(appConfig.data) ? "Keeps running when the window is closed" : "Quits when the window is closed"
  return <Row href="/settings/this-computer" name="This computer" second={second} />
}
