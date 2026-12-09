"use client"

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { continueWithService } from "pdpp-reference-implementation/sign-in-service-words"
import { useEffect, useState } from "react"
import { z } from "zod"

const answer = z.object({ provider: z.object({ label: z.string().min(1) }).nullable(), linked: z.boolean().optional() })

/**
 * An app's sign-in page leads with the household's sign-in service, so a person
 * who uses it is told which button to press. Draws nothing for anyone else.
 */
export function ProviderSignInHint() {
  const [label, setLabel] = useState<string | null>(null)
  useEffect(() => {
    const request = new AbortController()
    fetch("/owner/provider", { cache: "no-store", credentials: "same-origin", signal: request.signal })
      .then(async (response) => {
        const body = response.ok ? answer.safeParse(await response.json()) : null
        if (body?.success && body.data.provider && body.data.linked === true) setLabel(body.data.provider.label)
      })
      .catch(() => undefined)
    return () => request.abort()
  }, [])
  return label ? <p className="rr-g-second">When the app asks you to sign in, choose {continueWithService(label)}.</p> : null
}
