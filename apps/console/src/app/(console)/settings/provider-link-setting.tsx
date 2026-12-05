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
    linked: z.boolean().optional(),
  }),
])

type Load = { label: string; csrfToken: string; linked: boolean } | "none" | null

function outcomeText(outcome: string | undefined, label: string): string | null {
  switch (outcome) {
    case undefined:
      return null
    case "success":
      return `${label} is now one of the ways you sign in.`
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
export function ProviderLinkSetting({ outcome }: { outcome?: string | undefined }) {
  const [load, setLoad] = useState<Load>(null)
  const [open, setOpen] = useState(false)

  useEffect(() => {
    const request = new AbortController()
    fetch("/owner/provider", { cache: "no-store", credentials: "same-origin", signal: request.signal })
      .then(async (response) => {
        const body = response.ok ? answer.safeParse(await response.json()) : null
        if (!body?.success) return setLoad("none")
        setLoad(
          body.data.provider === null
            ? "none"
            : { label: body.data.provider.label, csrfToken: body.data.csrfToken, linked: body.data.linked === true },
        )
      })
      .catch((cause: unknown) => {
        if (!(cause instanceof DOMException && cause.name === "AbortError")) setLoad("none")
      })
    return () => request.abort()
  }, [])

  if (load === null || load === "none") return null
  const message = outcomeText(outcome, load.label)
  return (
    <RowGroup id="provider-link" label="Ways to sign in">
      <Row
        expanded={load.linked ? undefined : open}
        label="provider"
        name={load.label}
        onClick={load.linked ? undefined : () => setOpen((current) => !current)}
        second={load.linked ? "Linked" : "Not linked"}
        time={load.linked ? undefined : "Add"}
      >
        {open && !load.linked ? (
          <form action="/owner/provider/link" aria-label={`Add ${load.label}`} className="rr-g-form" method="post">
            <input name="_csrf" type="hidden" value={load.csrfToken} />
            <p>Type your password to add {load.label}.</p>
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
        ) : null}
      </Row>
      {message ? <p role={outcome === "success" ? "status" : "alert"}>{message}</p> : null}
    </RowGroup>
  )
}
