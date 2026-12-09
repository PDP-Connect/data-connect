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
import { OwnerCredentialSetting, PER_PERSON_SIGN_IN } from "./owner-credential-setting.tsx"
import type { OwnerPasswordSource } from "./owner-password-data.ts"
import { passwordHasControl } from "./owner-password-control.ts"
import { Button } from "../components/button.tsx";
import { Field } from "../components/field.tsx";

/**
 * The one "Owner password" section. `source` comes from the RI
 * (`loadOwnerPasswordSource`). For "desktop", the DataConnect keychain holds
 * the password: reveal it for another device, or set a new one through the
 * native window. `canReveal` is true only in the desktop's own webview.
 */
export function OwnerPasswordSetting({
  canReveal = false,
  credentialRevealPeopleAllowed = true,
  passwordSet = true,
  source,
  practice = false,
}: {
  practice?: boolean
  canReveal?: boolean
  /** The server's `credential_reveal_people_allowed`: false once there are two or more people; shows the per-person sentence instead of a reveal button. */
  credentialRevealPeopleAllowed?: boolean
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
    if (source !== "desktop" || !canReveal || practice) return
    function onPasswordWindowClosed() {
      router.refresh()
    }
    window.addEventListener("dataconnect:password-window-closed", onPasswordWindowClosed)
    return () => window.removeEventListener("dataconnect:password-window-closed", onPasswordWindowClosed)
  }, [canReveal, practice, router, source])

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

  if (!passwordHasControl({ canReveal, credentialRevealPeopleAllowed, source })) {
    return source === "env"
      ? <p className="rr-g-second">This password is set where DataConnect was installed. Change it there, then restart DataConnect.</p>
      : <p className="rr-g-second">Change or show the password in the DataConnect app on the computer that runs it.</p>
  }

  if (source === "desktop") {
    return (
      <div className="rr-g-stack">
        {credentialRevealPeopleAllowed ? (
          <p className="rr-g-second">
            {passwordSet ? "You chose this password." : "You haven’t set a password. You can use the one DataConnect made to sign in from another device."}
          </p>
        ) : null}
        {canReveal || !credentialRevealPeopleAllowed ? <OwnerCredentialSetting practice={practice} revealPeopleAllowed={credentialRevealPeopleAllowed} /> : null}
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
          {busy ? "Opening…" : passwordSet ? "Change password" : "Set a password"}
        </Button>
      </div>
    )
  }

  return (
    <form className="rr-g-form" onSubmit={event => void submit(event)}>
      {credentialRevealPeopleAllowed ? null : <p className="rr-g-second">{PER_PERSON_SIGN_IN}</p>}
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
