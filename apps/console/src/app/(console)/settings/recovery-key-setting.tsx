"use client"

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { IcInput } from "@pdpp/brand-react";
import { RECOVERY_KEY_NO_PASSWORD, RECOVERY_KEY_TOO_MANY_TRIES, RECOVERY_KEY_WRONG_PASSWORD } from "./recovery-key-words.ts";
import { Diagnostics } from "./diagnostics.tsx"
import { useEffect, useRef, useState } from "react"
import { exportRecoveryKitAction } from "./recovery-key-actions.ts"
import { Button } from "../components/button.tsx";
import { Field } from "../components/field.tsx";
import { StateMark } from "../components/state-mark.tsx";

/**
 * Exports the Personal Server recovery kit as a printable code. The kit holds
 * encryption keys only: the credential-vault key, plus the SQLite database key
 * when this server uses an encrypted SQLite vault. It does not back up the
 * database file or a Postgres database.
 *
 * The warning copy below is deliberately about CUSTODY, not phishing: per
 * ai/research/product-design/local-vault-key-recovery-artifact-should-be-a-checksummed-code-not-a-raw-keyfile-or-bip39-mnemonic.md,
 * none of 1Password/Signal/Bitwarden/Proton/Apple/age treat phishing as the
 * primary risk for a recovery artifact like this one -- the risk is where
 * the physical/digital copy ends up, since it is never routinely typed into
 * any UI during normal use.
 */
type Notice = "wrong" | "not-set" | "too-many" | "failed"

const NOTICE_WORDS: Record<Exclude<Notice, "failed">, string> = {
  "not-set": RECOVERY_KEY_NO_PASSWORD,
  "too-many": RECOVERY_KEY_TOO_MANY_TRIES,
  wrong: RECOVERY_KEY_WRONG_PASSWORD,
}

/** Fixed inputs for the development-only practice states (`?demo=recovery-*`). */
export type RecoveryPracticeState = "asking" | "wrong" | "no-password" | "shown"

/** The one paragraph above the recovery code. With several people it speaks of everyone's sign-ins and data. */
export function recoveryKeyWords(severalPeople: boolean): string {
  const signIns = severalPeople ? "everyone’s saved sign-ins" : "your saved sign-ins"
  const data = severalPeople ? "everyone’s data" : "your data"
  return `DataConnect locks ${signIns} with a key that this computer keeps. If the computer ever loses that key, this code unlocks them again. If your DataConnect database is encrypted, it also restores the key that unlocks ${data}. Keep it somewhere safe, such as a password manager. It does not hold ${data}: keep a backup of your DataConnect files as well. Anyone who has both can read everything.`
}

const PRACTICE_CODE = "0200-0000-036B-6579-E5EA"

export function RecoveryKeySetting({
  exportKit: suppliedExportKit,
  passwordSource,
  practice = false,
  practiceState,
  severalPeople = false,
}: {
  exportKit?: typeof exportRecoveryKitAction
  /** "desktop" means the desktop app keeps the password, so it is changed in the app. */
  passwordSource?: "app" | "env" | "desktop" | "provider" | null
  practice?: boolean
  practiceState?: RecoveryPracticeState
  /** Two or more people share the install: the key protects everyone's sign-ins and data, not only the admin's. */
  severalPeople?: boolean
} = {}) {
  const exportKit = suppliedExportKit ?? exportRecoveryKitAction
  const [code, setCode] = useState<string | null>(practiceState === "shown" ? PRACTICE_CODE : null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<Notice | null>(
    practiceState === "wrong" ? "wrong" : practiceState === "no-password" ? "not-set" : null
  )
  const [view, setView] = useState<"hidden" | "asking" | "revealed">(
    practiceState === "shown" ? "revealed" : practiceState !== undefined ? "asking" : "hidden"
  )
  const attempt = useRef(0)
  useEffect(() => () => { attempt.current += 1 }, [])
  const [password, setPassword] = useState("")
  const [busy, setBusy] = useState(false)
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle")

  const cancel = () => {
    attempt.current += 1
    setView("hidden")
    setCode(null)
    setCopyState("idle")
    setBusy(false)
    setPassword("")
    setNotice(null)
    setError(null)
  }

  const runExport = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    // The typed password lives only in this local for the one call; the field
    // is cleared before the request starts, so it is never in state afterwards.
    const typed = password
    setPassword("")
    if (practice) {
      setNotice(null)
      setError("This is a practice state. Your recovery code is unchanged.")
      return
    }
    const ticket = ++attempt.current
    setBusy(true)
    setError(null)
    setNotice(null)
    setCopyState("idle")
    void exportKit(typed)
      .then(result => {
        if (ticket !== attempt.current) return
        if (!result.ok) {
          if (result.reason === "failed") setError(result.message)
          else setNotice(result.reason)
          return
        }
        setCode(result.code)
        setView("revealed")
      })
      .catch(reason => { if (ticket === attempt.current) setError(String(reason)) })
      .finally(() => { if (ticket === attempt.current) setBusy(false) })
  }

  const copyCode = () => {
    if (!code || !navigator.clipboard?.writeText) {
      setCopyState("failed")
      return
    }
    const ticket = attempt.current
    void navigator.clipboard
      .writeText(code)
      .then(() => { if (ticket === attempt.current) setCopyState("copied") })
      .catch(() => { if (ticket === attempt.current) setCopyState("failed") })
  }

  return (
    <div className="rr-g-stack">
      <p className="rr-g-second">{recoveryKeyWords(severalPeople)}</p>

      {notice ? (
        <p role="alert">
          <StateMark tone="attention">
            {NOTICE_WORDS[notice === "failed" ? "wrong" : notice]}
            {notice === "not-set" ? (
              <>
                {" "}
                <a className="underline" href="/settings/password-and-sign-in">My sign-in</a>
              </>
            ) : null}
          </StateMark>
        </p>
      ) : null}

      {error ? (
        <>
        <p role="alert">
          <StateMark tone="attention">Could not show the recovery code. Try again.</StateMark>
        </p>
        <Diagnostics><pre>{error}</pre></Diagnostics></>
      ) : null}

      {view === "revealed" && code ? (
        <div className="rr-g-stack">
          <pre className="rr-g-code select-all">
            {code}
          </pre>
          <div className="rr-g-buttons">
            <Button tone="outlined"
              onClick={copyCode}
              type="button"
            >
              {copyState === "copied" ? "Copied" : "Copy"}
            </Button>
            <Button tone="outlined" onClick={cancel} type="button">
              Done
            </Button>
            {copyState === "failed" ? (
              <span className="rr-g-second">
                Could not copy automatically. Select the code above and copy it manually.
              </span>
            ) : null}
          </div>
        </div>
      ) : null}

      {view === "asking" ? (
        <form className="rr-g-form" onSubmit={runExport}>
          <Field
            help={passwordSource === "desktop" ? <>You can change your password under <a className="underline" href="/settings/password-and-sign-in">My sign-in</a>.</> : undefined}
            id="recovery-password"
            label="Enter your password to show your recovery code"
          >
            <IcInput
              autoComplete="current-password"
              id="recovery-password"
              onChange={event => setPassword(event.target.value)}
              required
              type="password"
              unstyled
              value={password}
            />
          </Field>
          <div className="rr-g-form__submit">
            <Button tone="outlined" disabled={busy} type="submit">
              {busy ? "Checking…" : "Show recovery code"}
            </Button>
            <Button tone="outlined" disabled={busy} onClick={cancel} type="button">
              Cancel
            </Button>
          </div>
        </form>
      ) : view === "hidden" ? (
        <Button tone="outlined"
          onClick={() => {
            setCode(null)
            setView("asking")
          }}
          type="button"
        >
          Show recovery code
        </Button>
      ) : null}
    </div>
  )
}
