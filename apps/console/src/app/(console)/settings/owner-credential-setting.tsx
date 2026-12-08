"use client"

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { Diagnostics } from "./diagnostics.tsx"
import { useState } from "react"
import { revealOwnerCredentialAction } from "./owner-credential-actions.ts"
import { Button } from "../components/button.tsx";
import { StateMark } from "../components/state-mark.tsx";

/** Said wherever a password is shown or changed once two or more people share the install. */
export const PER_PERSON_SIGN_IN = "Each person signs in with their own password."

/**
 * Reveals the owner's own auto-generated login password
 * (src-tauri/src/owner_credential.rs) so it can be typed into a second
 * device's `/owner/login` page. Unlike the recovery key below, this is the
 * LIVE login credential, not an offline backup: it is typed on other
 * devices routinely, not transcribed once during an incident, so the
 * warning copy is framed around who can see the screen right now, not
 * where a written-down copy might end up.
 *
 * See ai/research/product-design/auto-generated-owner-credentials-need-an-explicit-reveal-moment-not-just-mint-and-verify.md:
 * before this route existed, there was no way for the owner to learn this
 * password at all -- the desktop app logs itself in silently on the machine
 * that generated it, and this was the one and only place a human is ever
 * asked to type it.
 */
export function OwnerCredentialSetting({
  reveal: suppliedReveal,
  practice = false,
  revealPeopleAllowed = true,
}: {
  reveal?: typeof revealOwnerCredentialAction
  practice?: boolean
  /** The server's `credential_reveal_people_allowed`: false once the install has several people. */
  revealPeopleAllowed?: boolean
}) {
  const reveal = suppliedReveal ?? revealOwnerCredentialAction
  const [password, setPassword] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [linuxPolkitUnverified, setLinuxPolkitUnverified] = useState(false)
  const [busy, setBusy] = useState(false)
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle")

  const runReveal = () => {
    if (practice) { setError("This is a practice state. No password was shown."); return }
    setBusy(true)
    setError(null)
    setLinuxPolkitUnverified(false)
    setCopyState("idle")
    void reveal()
      .then(result => {
        if (!result.ok) {
          setError(result.message)
          return
        }
        setLinuxPolkitUnverified(Boolean(result.linuxPolkitUnverified))
        setPassword(result.password)
      })
      .catch(reason => setError(String(reason)))
      .finally(() => setBusy(false))
  }

  const copyPassword = () => {
    if (!password || !navigator.clipboard?.writeText) {
      setCopyState("failed")
      return
    }
    void navigator.clipboard
      .writeText(password)
      .then(() => setCopyState("copied"))
      .catch(() => setCopyState("failed"))
  }

  if (!revealPeopleAllowed) {
    return (
      <p className="rr-g-second">
        {PER_PERSON_SIGN_IN} To change yours, choose Change password.
      </p>
    )
  }

  return (
    <div className="rr-g-stack">
      <p className="rr-g-second">
        Make sure no one else can see your screen before revealing the password.
      </p>

      {error ? (
        <>
        <p role="alert">
          <StateMark tone="attention">Could not show the password. Try again.</StateMark>
        </p>
        <Diagnostics><pre>{error}</pre></Diagnostics></>
      ) : null}

      {password ? (
        <div className="rr-g-stack">
          {linuxPolkitUnverified ? (
            <p className="rr-g-second" role="status">
              This build shows the password without asking you to unlock this computer.
            </p>
          ) : null}
          <pre className="rr-g-code select-all">
            {password}
          </pre>
          <div className="rr-g-buttons">
            <Button tone="outlined"
              onClick={copyPassword}
              type="button"
            >
              {copyState === "copied" ? "Copied" : "Copy to clipboard"}
            </Button>
            {copyState === "failed" ? (
              <span className="rr-g-second">
                Could not copy automatically. Select the text above and copy it manually.
              </span>
            ) : null}
          </div>
        </div>
      ) : null}

      <Button tone="outlined"
        disabled={busy}
        onClick={runReveal}
        type="button"
      >
        {busy ? "Revealing…" : password ? "Reveal again" : "Show password"}
      </Button>
    </div>
  )
}
