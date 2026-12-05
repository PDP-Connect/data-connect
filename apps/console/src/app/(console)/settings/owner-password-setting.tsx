"use client"

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { useRouter } from "next/navigation"
import { useEffect, useRef, useState } from "react"
import { requestOwnerPasswordWindowAction } from "./owner-password-first-setup-actions.ts"
import {
  changeOwnerPasswordAction,
  requestDesktopOwnerPasswordChangeAction,
} from "./owner-password-actions.ts"
import type { OwnerPasswordSource } from "./owner-password-data.ts"
import { Button } from "../components/button.tsx";
import { Field } from "../components/field.tsx";

/**
 * The one "Owner password" section. `source` comes from the RI
 * (`loadOwnerPasswordSource`). For "desktop", the password is chosen or changed
 * in the native window, and is never shown. `inDesktopApp` is true only in the
 * desktop's own webview.
 */
export function OwnerPasswordSetting({
  inDesktopApp = false,
  passwordSet = true,
  source,
  practice = false,
}: {
  practice?: boolean
  inDesktopApp?: boolean
  managedDesktop?: boolean
  /** False while the owner has not chosen a password yet (desktop only). */
  passwordSet?: boolean
  source: OwnerPasswordSource
}) {
  const router = useRouter()
  const [currentPassword, setCurrentPassword] = useState("")
  const [newPassword, setNewPassword] = useState("")
  const [confirmation, setConfirmation] = useState("")
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string | null>(null)

  // Enter in a password field submits even while the button is disabled, and
  // two Enters in one tick both read busy as false. A ref closes both.
  const submitting = useRef(false)

  useEffect(() => {
    if (source !== "desktop" || !inDesktopApp || practice) return
    function onPasswordWindowClosed() {
      router.refresh()
    }
    window.addEventListener("dataconnect:password-window-closed", onPasswordWindowClosed)
    return () => window.removeEventListener("dataconnect:password-window-closed", onPasswordWindowClosed)
  }, [inDesktopApp, practice, router, source])

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (submitting.current) return
    if (practice) { setMessage("This is a practice state. Your password is unchanged."); return }
    setMessage(null)
    if (Array.from(newPassword).length < 15) {
      setMessage("Use at least 15 characters for the new password.")
      return
    }
    if (newPassword !== confirmation) {
      setMessage("The new passwords do not match.")
      return
    }

    submitting.current = true
    setBusy(true)
    try {
      const result = await changeOwnerPasswordAction(
        currentPassword,
        newPassword
      )
      if (!result.ok) {
        setMessage("Could not change the password. Try again.")
        return
      }
      setCurrentPassword("")
      setNewPassword("")
      setConfirmation("")
      setMessage(
        "Password changed. Other signed-in devices have been signed out."
      )
      router.refresh()
    } catch {
      setMessage(
        "Could not change the password. Try again."
      )
    } finally {
      submitting.current = false
      setBusy(false)
    }
  }

  async function requestDesktopChange() {
    if (practice) { setMessage("This is a practice state. Your password is unchanged."); return }
    setMessage(null)
    setBusy(true)
    try {
      const result = passwordSet
        ? await requestDesktopOwnerPasswordChangeAction()
        : await requestOwnerPasswordWindowAction()
      if (!result.ok) {
        setMessage(
          "Could not open the password window. Try again."
        )
        return
      }
    } catch {
      setMessage(
        "Could not open the password window. Try again."
      )
    } finally {
      setBusy(false)
    }
  }

  if (source === "env") {
    return <p className="rr-g-second">This password is set where DataConnect was installed. Change it there, then restart DataConnect.</p>
  }

  if (source === "desktop" && !inDesktopApp) {
    return (
      <p className="rr-g-second">
        {passwordSet
          ? "You chose a password. Change it in the DataConnect app on the computer that runs it."
          : "You haven’t chosen a password yet. Choose one in the DataConnect app on the computer that runs it."}
      </p>
    )
  }

  if (source === "desktop") {
    return (
      <div className="rr-g-stack">
        <p className="rr-g-second">
          {passwordSet ? "You chose this password." : "You haven’t chosen a password yet. DataConnect asks for one when you turn on remote access."}
        </p>
        {message ? (
          <p className="rr-g-second" role="status">
            {message}
          </p>
        ) : null}
        <Button tone="filled"
          disabled={busy}
          onClick={() => void requestDesktopChange()}
          type="button"
        >
          {busy ? "Opening…" : passwordSet ? "Change password" : "Choose a password"}
        </Button>
      </div>
    )
  }

  return (
    <form className="rr-g-form" onSubmit={event => void submit(event)}>
      <p className="rr-g-second">
        Use at least 15 characters. This browser stays signed in. Your other
        devices are signed out.
      </p>
      {message ? (
        <p className="rr-g-second" role="status">
          {message}
        </p>
      ) : null}
      <Field id="owner-current-password" label="Current password">
        <input
          autoComplete="current-password"
          id="owner-current-password"
          onChange={event => setCurrentPassword(event.target.value)}
          required
          type="password"
          value={currentPassword}
        />
      </Field>
      <Field id="owner-new-password" label="New password">
        <input
          autoComplete="new-password"
          id="owner-new-password"
          minLength={15}
          onChange={event => setNewPassword(event.target.value)}
          required
          type="password"
          value={newPassword}
        />
      </Field>
      <Field id="owner-confirm-password" label="Confirm new password">
        <input
          autoComplete="new-password"
          id="owner-confirm-password"
          minLength={15}
          onChange={event => setConfirmation(event.target.value)}
          required
          type="password"
          value={confirmation}
        />
      </Field>
      <div className="rr-g-form__submit">
        <Button tone="filled" disabled={busy} type="submit">
          {busy ? "Changing…" : "Change password"}
        </Button>
      </div>
    </form>
  )
}
