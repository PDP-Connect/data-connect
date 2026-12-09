"use client"

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { IcInput } from "@pdpp/brand-react"
import { continueWithService } from "pdpp-reference-implementation/sign-in-service-words"
import { useState } from "react"
import { FORGOT_PASSWORD_WORDS } from "pdpp-reference-implementation/forgot-password-words"
import { Button } from "../components/button.tsx"
import { Field } from "../components/field.tsx"
import { SIGN_IN_SERVICE_UNREADABLE } from "./provider-words.ts"
import { READ_DEADLINE_MS, useProviderRead } from "./use-provider-read.ts"

/** Matches the server's rule for a sign-in name (`SIGN_IN_NAME_PATTERN`): the server stays the judge. */
const SIGN_IN_NAME_PATTERN = "[a-z0-9][a-z0-9._\\-]{1,31}"
const PASSWORD_MIN_LENGTH = 15

/** What a reset does: the same words the "Forgot password?" page uses for its own reset. */
const RESET_EFFECT = FORGOT_PASSWORD_WORDS.resetEffect

function outcomeText(outcome: string | undefined, label: string, replace: boolean): string | null {
  switch (outcome) {
    case undefined:
    case "added":
    case "replaced":
      return null
    case "owner_password_changed":
      return "Your password changed while you were confirming. Nothing else was changed. Start again."
    case "owner_password_too_short":
      return `Use at least ${PASSWORD_MIN_LENGTH} characters for the password.`
    case "owner_password_too_common":
      return "That password is too common. Choose a longer or less predictable one."
    case "owner_password_mismatch":
      return "The two passwords don’t match."
    case "sign_in_name_invalid":
      return "Use 2 to 32 lowercase letters, numbers, dots, dashes or underscores, starting with a letter or number."
    case "sign_in_name_taken":
      return "That name is taken. Try another."
    case "provider_wrong_account":
      return `That wasn’t the ${label} account you use here. Sign in with your own and try again.`
    case "provider_verification_failed":
      return `${label} couldn’t confirm it’s you. Try again.`
    case "provider_cancelled":
      return `Signing in with ${label} was cancelled. Nothing was changed.`
    case "invalid_provider_attempt":
      return "That took too long, or was already used. Nothing was changed. Start again."
    case "provider_password_unavailable":
      return replace ? "You can’t set a new password here." : "You can’t add a password here."
    default:
      return `Couldn’t ${replace ? "set a new" : "add a"} password. Nothing was changed. Try again.`
  }
}

/**
 * A password set without the old one, confirmed by the household's sign-in service. `mode="first"` is the Password
 * section for someone who signs in only through the service: they have no password to change. `mode="replace"` sits
 * under Change password for someone who forgot theirs. Either way there is no current password to ask for: the
 * service confirms it is them with a fresh sign-in, and only then is the new password set. The form posts to the
 * server, which sends them to the service and brings them back here. `signInName` is asked for only when a first
 * password is added to someone with none, because the password page cannot find a person without one.
 */
export function ProviderPasswordSetting({
  mode = "first",
  outcome,
  readDeadlineMs = READ_DEADLINE_MS,
  signInName,
}: {
  mode?: "first" | "replace"
  outcome?: string | undefined
  readDeadlineMs?: number
  signInName: string | null
}) {
  const { load, retry } = useProviderRead(readDeadlineMs)
  const [asking, setAsking] = useState(outcome !== undefined && outcome !== "added")
  const startAsking = () => setAsking(true)
  const stopAsking = () => setAsking(false)

  const replace = mode === "replace"
  const providerName = (load && typeof load === "object" && load.linked ? load.label.trim() : "") || "a sign-in service"
  const lead = replace ? null : <p className="rr-g-second">You sign in through {providerName}. You haven’t set a password of your own.</p>
  if (replace && outcome === "replaced") {
    return <p role="status">Password changed. Every device was signed out.</p>
  }
  if (load === null || load === "none") return lead
  if (load === "unreadable") {
    // The same unknown state in both modes: say the check failed and let them try again, rather than drop the way.
    return (
      <div className="rr-g-stack">
        {lead}
        <p role="alert">{SIGN_IN_SERVICE_UNREADABLE}</p>
        <Button onClick={retry} tone="outlined">
          Try again
        </Button>
      </div>
    )
  }
  // A password is confirmed through the account that is linked to them; without it there is nothing to confirm with.
  if (!load.linked) return lead
  const message = outcomeText(outcome, load.label, replace)
  const action = replace ? "Set a new password" : "Add a password"
  return (
    <div className="rr-g-stack">
      {lead}
      {asking ? (
        <form action="/owner/provider/password" aria-label={action} className="rr-g-form" method="post">
          <input name="_csrf" type="hidden" value={load.csrfToken} />
          <p>
            {replace
              ? `You’ll confirm it’s you with ${load.label} first. ${RESET_EFFECT} Then sign in with your new password.`
              : `You’ll confirm it’s you with ${load.label} first, then come back here. Your other devices are signed out.`}
          </p>
          {!replace && signInName === null ? (
            <Field
              help="You’ll type this with your password. Lowercase letters, numbers, dots and dashes."
              id="provider-password-sign-in-name"
              label="Sign-in name"
            >
              <IcInput
                autoCapitalize="none"
                autoComplete="username"
                id="provider-password-sign-in-name"
                name="signInName"
                pattern={SIGN_IN_NAME_PATTERN}
                required
                spellCheck={false}
                type="text"
              />
            </Field>
          ) : null}
          <Field id="provider-password-new" label="New password">
            <IcInput autoComplete="new-password" id="provider-password-new" minLength={PASSWORD_MIN_LENGTH} name="newPassword" required type="password" />
          </Field>
          <Field help={`Use at least ${PASSWORD_MIN_LENGTH} characters.`} id="provider-password-confirm" label="Confirm new password">
            <IcInput autoComplete="new-password" id="provider-password-confirm" minLength={PASSWORD_MIN_LENGTH} name="confirmPassword" required type="password" />
          </Field>
          {message ? <p role="alert">{message}</p> : null}
          <div className="rr-g-form__submit">
            <Button tone="outlined" type="submit">{continueWithService(load.label)}</Button>
            <Button onClick={stopAsking} tone="outlined">
              Cancel
            </Button>
          </div>
        </form>
      ) : (
        <div className="rr-g-form__submit">
          {replace ? <p className="rr-g-second">Forgot your password? Set a new one with {load.label}.</p> : null}
          <Button onClick={startAsking} tone="outlined">
            {action}
          </Button>
        </div>
      )}
      {!asking && message ? <p role="alert">{message}</p> : null}
    </div>
  )
}
