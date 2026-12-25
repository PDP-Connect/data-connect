"use client"

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { NEW_PASSWORD_MIN_LENGTH, NEW_PASSWORD_TOO_SHORT } from "@pdpp/display/new-password"
import { PASSWORD_WINDOW_FAILED } from "./password-window-words.ts";
import { useRouter } from "next/navigation"
import { useEffect, useRef, useState } from "react"
import { requestOwnerPasswordWindowAction } from "./owner-password-first-setup-actions.ts"
import {
  changeOwnerPasswordAction,
  requestDesktopOwnerPasswordChangeAction,
} from "./owner-password-actions.ts"
import { CHOOSE_PASSWORD } from "./password-prompt.ts"
import type { OwnerPasswordSource } from "./owner-password-data.ts"
import { passwordHasControl } from "./owner-password-control.ts"
import { Button } from "../components/button.tsx";
import { requestOwnerAccountRecheck } from "../components/owner-account-recheck.ts";
import { NewPasswordField, PasswordField } from "../components/new-password-field.tsx";

/** Said wherever a password is changed once two or more people share the install. */
export const PER_PERSON_SIGN_IN = "Each person signs in with their own password."

/**
 * The one "Owner password" section. `source` comes from the RI
 * (`loadOwnerPasswordSource`). For "desktop", the password is chosen or changed
 * in the native window, and is never shown. `inDesktopApp` is true only in the
 * desktop's own webview.
 */
export function OwnerPasswordSetting({
  inDesktopApp = false,
  severalPeople = false,
  passwordSet = true,
  source,
  practice = false,
}: {
  practice?: boolean
  inDesktopApp?: boolean
  /** The server's `several_people`: true once there are two or more people; adds the per-person sentence. */
  severalPeople?: boolean
  /** False while the owner has not chosen a password yet (desktop only). */
  passwordSet?: boolean
  source: Exclude<OwnerPasswordSource, "provider">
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
    if (Array.from(newPassword).length < NEW_PASSWORD_MIN_LENGTH) {
      setMessage(NEW_PASSWORD_TOO_SHORT)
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
      // The account answer gives this browser its new sign-in mark; the old one ended with the password.
      requestOwnerAccountRecheck()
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
          PASSWORD_WINDOW_FAILED
        )
        return
      }
    } catch {
      setMessage(
        PASSWORD_WINDOW_FAILED
      )
    } finally {
      setBusy(false)
    }
  }

  if (!passwordHasControl({ inDesktopApp, severalPeople, source })) {
    return source === "env"
      ? <p className="rr-g-second">This password was set where DataConnect was installed. Change it there, then restart DataConnect.</p>
      : (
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
        {severalPeople ? (
          <p className="rr-g-second">{PER_PERSON_SIGN_IN} To change yours, choose Change password.</p>
        ) : (
          <p className="rr-g-second">
            {passwordSet ? "Password set." : "You haven’t chosen a password yet. DataConnect asks for one when you turn on remote access."}
          </p>
        )}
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
          {busy ? "Opening…" : passwordSet ? "Change password" : CHOOSE_PASSWORD}
        </Button>
      </div>
    )
  }

  return (
    <form className="rr-g-form" onSubmit={event => void submit(event)}>
      <p className="rr-g-second">
        Changing your password signs out your other devices. This browser stays signed in.
      </p>
      {message ? (
        <p className="rr-g-second" role="status">
          {message}
        </p>
      ) : null}
      <PasswordField autoComplete="current-password" id="owner-current-password" label="Current password"
        onChange={event => setCurrentPassword(event.target.value)} required value={currentPassword} />
      <NewPasswordField
        id="owner-new-password"
        label="New password"
        minLength={NEW_PASSWORD_MIN_LENGTH}
        onChange={event => setNewPassword(event.target.value)}
        required
        value={newPassword}
      />
      <NewPasswordField
        hint={false}
        id="owner-confirm-password"
        label="Confirm new password"
        minLength={NEW_PASSWORD_MIN_LENGTH}
        onChange={event => setConfirmation(event.target.value)}
        required
        value={confirmation}
      />
      <div className="rr-g-form__submit">
        <Button tone="filled" disabled={busy} type="submit">
          {busy ? "Changing…" : "Change password"}
        </Button>
      </div>
    </form>
  )
}
