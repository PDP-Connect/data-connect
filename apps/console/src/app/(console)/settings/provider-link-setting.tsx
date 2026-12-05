"use client"

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { useEffect, useState } from "react"
import { z } from "zod"
import { Button } from "../components/button.tsx"
import { Field } from "../components/field.tsx"
import { Row, RowGroup } from "../components/row.tsx"

const answer = z.union([
  z.object({ provider: z.null() }),
  z.object({
    provider: z.object({ label: z.string().min(1) }),
    csrfToken: z.string().min(1),
    // Both are required: the server leaves them out when nobody is signed in, and a missing answer must not
    // be read as "not linked" with a password form.
    linked: z.boolean(),
    hasPassword: z.boolean(),
  }),
])

type Load =
  | { label: string; csrfToken: string; linked: boolean; hasPassword: boolean }
  | "none"
  | "unreadable"
  | null

/** A read that has not answered by now is treated as unreadable, so the section shows its error and retry. */
const READ_DEADLINE_MS = 8_000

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
      return "That password didn’t match. Try again."
    case "provider_password_rate_limited":
      return "Too many attempts. Wait a moment before you try again."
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
  const [load, setLoad] = useState<Load>(null)
  const [open, setOpen] = useState(false)
  const [unlinking, setUnlinking] = useState(false)
  const [attempt, setAttempt] = useState(0)

  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` is the retry trigger.
  useEffect(() => {
    const request = new AbortController()
    const giveUp = setTimeout(() => {
      request.abort()
      setLoad("unreadable")
    }, readDeadlineMs)
    fetch("/owner/provider", { cache: "no-store", credentials: "same-origin", signal: request.signal })
      .then(async (response) => {
        const body = response.ok ? answer.safeParse(await response.json().catch(() => null)) : null
        // A failed read is not "no sign-in service": the person may have one they cannot see right now.
        if (!body?.success) return setLoad("unreadable")
        setLoad(
          body.data.provider === null
            ? "none"
            : {
                label: body.data.provider.label,
                csrfToken: body.data.csrfToken,
                linked: body.data.linked,
                hasPassword: body.data.hasPassword,
              },
        )
      })
      .catch((cause: unknown) => {
        if (!(cause instanceof DOMException && cause.name === "AbortError")) setLoad("unreadable")
      })
      .finally(() => clearTimeout(giveUp))
    return () => {
      clearTimeout(giveUp)
      request.abort()
    }
  }, [attempt, readDeadlineMs])

  if (load === null || load === "none") return null
  if (load === "unreadable") {
    return (
      <RowGroup id="provider-link" label="Ways to sign in">
        <p role="alert">Couldn’t check the sign-in service right now.</p>
        <Button
          onClick={() => {
            setLoad(null)
            setAttempt((current) => current + 1)
          }}
          tone="outlined"
        >
          Try again
        </Button>
      </RowGroup>
    )
  }
  const message = outcomeText(outcome, load.label)
  return (
    <RowGroup id="provider-link" label="Ways to sign in">
      <Row label="provider" name={load.label} second={load.linked ? "Linked" : "Not linked"} />
      {load.linked ? (
        load.hasPassword ? (
          unlinking ? (
            <form action="/owner/provider/unlink" aria-label={`Unlink ${load.label}`} className="rr-g-form" method="post">
              <input name="_csrf" type="hidden" value={load.csrfToken} />
              <p>Type your password to unlink {load.label}. You will sign in with your password instead.</p>
              <Field id="provider-unlink-password" label="Your password">
                <input autoComplete="current-password" id="provider-unlink-password" name="currentPassword" required type="password" />
              </Field>
              <div className="rr-g-form__submit">
                <Button type="submit">Unlink {load.label}</Button>
                <Button onClick={() => setUnlinking(false)} tone="outlined">
                  Cancel
                </Button>
              </div>
            </form>
          ) : (
            <Button onClick={() => setUnlinking(true)} tone="outlined">
              Unlink
            </Button>
          )
        ) : null
      ) : open ? (
        <form action="/owner/provider/link" aria-label={`Link ${load.label}`} className="rr-g-form" method="post">
          <input name="_csrf" type="hidden" value={load.csrfToken} />
          <p>Type your password to link {load.label}.</p>
          <Field id="provider-link-password" label="Your password">
            <input autoComplete="current-password" id="provider-link-password" name="currentPassword" required type="password" />
          </Field>
          <div className="rr-g-form__submit">
            <Button type="submit">Continue with {load.label}</Button>
            <Button onClick={() => setOpen(false)} tone="outlined">
              Cancel
            </Button>
          </div>
        </form>
      ) : (
        <Button onClick={() => setOpen(true)}>Link {load.label}</Button>
      )}
      {message ? <p role={outcome === "success" || outcome === "unlinked" ? "status" : "alert"}>{message}</p> : null}
    </RowGroup>
  )
}
