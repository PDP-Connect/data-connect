"use client"

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { IcInput } from "@pdpp/brand-react"
import { continueWithService } from "pdpp-reference-implementation/sign-in-service-words"
import { useState } from "react"
import { Button } from "../components/button.tsx"
import { Field } from "../components/field.tsx"
import { Row, RowGroup } from "../components/row.tsx"
import { SIGN_IN_SERVICE_UNREADABLE, TOO_MANY_ATTEMPTS } from "./provider-words.ts"
import { READ_DEADLINE_MS, useProviderRead } from "./use-provider-read.ts"

/** Refusals of the typed password: they belong under the password field, which stays open. */
const PASSWORD_OUTCOMES: ReadonlySet<string> = new Set(["provider_link_password_required", "provider_password_rate_limited"])

function outcomeText(outcome: string | undefined, label: string): string | null {
  switch (outcome) {
    case undefined:
      return null
    case "success":
      return `${label} is now one of the ways you sign in.`
    case "unlinked":
      return `${label} is no longer one of the ways you sign in.`
    case "provider_no_other_way_in":
      return `${label} is the only way you sign in. Set a password first, then unlink it.`
    case "provider_link_password_required":
      return "That password didn’t match."
    case "provider_password_rate_limited":
      return TOO_MANY_ATTEMPTS
    case "provider_identity_already_linked":
      return `That ${label} account already belongs to someone here. Choose another account.`
    case "provider_already_linked":
      return `${label} is already one of the ways you sign in.`
    case "provider_cancelled":
      return `Signing in with ${label} was cancelled. Try again when you’re ready.`
    default:
      return `Couldn’t add ${label}. Try again.`
  }
}

/**
 * The person's own way to add the household's sign-in service to how they sign in.
 * It asks for the password again, because a signed-in browser alone is not proof
 * enough to attach a sign-in account to a person. Draws nothing when the
 * household has no sign-in service turned on.
 */
export function ProviderLinkSetting({
  outcome,
  readDeadlineMs = READ_DEADLINE_MS,
}: {
  outcome?: string | undefined
  readDeadlineMs?: number
}) {
  const { load, retry } = useProviderRead(readDeadlineMs)
  // A refused password sends the person back here: the form they typed it into stays open, and which form
  // it was follows from whether the provider is linked.
  const passwordRefused = outcome !== undefined && PASSWORD_OUTCOMES.has(outcome)
  const [asking, setAsking] = useState(passwordRefused)
  const startAsking = () => setAsking(true)
  const stopAsking = () => setAsking(false)

  if (load === null || load === "none") return null
  if (load === "unreadable") {
    return (
      <RowGroup id="provider-link" label="Ways to sign in">
        <p role="alert">{SIGN_IN_SERVICE_UNREADABLE}</p>
        <Button onClick={retry} tone="outlined">
          Try again
        </Button>
      </RowGroup>
    )
  }
  const message = outcomeText(outcome, load.label)
  const underField = passwordRefused ? message : null
  const alsoBelow = passwordRefused ? null : message
  const unlinking = asking && load.linked
  const open = asking && !load.linked
  return (
    <RowGroup id="provider-link" label="Ways to sign in">
      <Row label="provider" name={load.label} second={load.linked ? "Linked" : load.waiting ? "Waiting for your next sign-in" : "Not linked"} />
      {load.linked ? (
        load.hasPassword ? (
          unlinking ? (
            <form action="/owner/provider/unlink" aria-label={`Unlink ${load.label}`} className="rr-g-form" method="post">
              <input name="_csrf" type="hidden" value={load.csrfToken} />
              <p>Type your password to unlink {load.label}. You will sign in with your password instead.</p>
              <Field id="provider-unlink-password" label="Your password">
                <IcInput autoComplete="current-password" autoFocus={passwordRefused} id="provider-unlink-password" name="currentPassword" required type="password" />
              </Field>
              {underField ? <p role="alert">{underField}</p> : null}
              <div className="rr-g-form__submit">
                <Button tone="danger" type="submit">Unlink {load.label}</Button>
                <Button onClick={stopAsking} tone="outlined">
                  Cancel
                </Button>
              </div>
            </form>
          ) : (
            <div className="rr-g-form__submit">
              <Button onClick={startAsking} tone="outlined">
                Unlink
              </Button>
            </div>
          )
        ) : null
      ) : open ? (
        <form action="/owner/provider/link" aria-label={`Link ${load.label}`} className="rr-g-form" method="post">
          <input name="_csrf" type="hidden" value={load.csrfToken} />
          <p>Type your password to link {load.label}.</p>
          <Field id="provider-link-password" label="Your password">
            <IcInput autoComplete="current-password" autoFocus={passwordRefused} id="provider-link-password" name="currentPassword" required type="password" />
          </Field>
          {underField ? <p role="alert">{underField}</p> : null}
          <div className="rr-g-form__submit">
            <Button tone="outlined" type="submit">{continueWithService(load.label)}</Button>
            <Button onClick={stopAsking} tone="outlined">
              Cancel
            </Button>
          </div>
        </form>
      ) : (
        <div className="rr-g-form__submit">
          <Button onClick={startAsking} tone="outlined">
            Link {load.label}
          </Button>
        </div>
      )}
      {alsoBelow ? <p role={outcome === "success" || outcome === "unlinked" ? "status" : "alert"}>{alsoBelow}</p> : null}
    </RowGroup>
  )
}
