"use client"

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { continueWithService } from "pdpp-reference-implementation/sign-in-service-words"
import { useEffect, useState } from "react"
import { z } from "zod"

const answer = z.object({
  provider: z.object({ label: z.string().min(1) }).nullable(),
  linked: z.boolean().optional(),
  hasPassword: z.boolean().optional(),
})

/**
 * An app's sign-in page leads with the sign-in service, so a person who has no password of their own is told
 * which button to press. Both facts come from the server's own record of how this person signs in; an answer
 * that does not say (nobody signed in, an older server) draws nothing, never a guess. A person with a password
 * keeps the page as it was.
 */
export function ProviderSignInHint() {
  const [label, setLabel] = useState<string | null>(null)
  useEffect(() => {
    const request = new AbortController()
    fetch("/owner/provider", { cache: "no-store", credentials: "same-origin", signal: request.signal })
      .then(async (response) => {
        const body = response.ok ? answer.safeParse(await response.json()) : null
        if (body?.success && body.data.provider && body.data.linked === true && body.data.hasPassword === false) setLabel(body.data.provider.label)
      })
      .catch(() => undefined)
    return () => request.abort()
  }, [])
  return label ? <p className="rr-g-second">When the app asks you to sign in, choose {continueWithService(label)}.</p> : null
}
