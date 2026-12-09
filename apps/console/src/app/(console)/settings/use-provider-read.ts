// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { useEffect, useState } from "react"
import { z } from "zod"

const answer = z.union([
  z.object({ provider: z.null() }),
  z.object({
    provider: z.object({ label: z.string().min(1) }),
    csrfToken: z.string().min(1),
    // Both are required: the server leaves them out when nobody is signed in, and a missing answer must not
    // be read as "not linked" with a password form.
    linked: z.boolean(),
    // A link made before links carried a client: not yet linked, and proven by the next sign-in through the service.
    waiting: z.boolean().default(false),
    hasPassword: z.boolean(),
  }),
])

export type ProviderRead =
  | { label: string; csrfToken: string; linked: boolean; waiting: boolean; hasPassword: boolean }
  | "none"
  | "unreadable"
  | null

/** A read that has not answered by now is treated as unreadable, so the section shows its error and retry. */
export const READ_DEADLINE_MS = 8_000

/**
 * What the signed-in person's own pages need from the server about the household's sign-in service: its name,
 * the token their forms post with, and whether it is already part of their sign-in. `null` while reading.
 */
export function useProviderRead(readDeadlineMs: number = READ_DEADLINE_MS): { load: ProviderRead; retry: () => void } {
  const [load, setLoad] = useState<ProviderRead>(null)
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
                waiting: body.data.waiting,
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

  return {
    load,
    retry: () => {
      setLoad(null)
      setAttempt((current) => current + 1)
    },
  }
}
