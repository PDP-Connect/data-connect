"use server"

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { revalidatePath } from "next/cache"
import { requireDashboardAccess } from "../lib/dashboard-access.ts"
import { redirectToOwnerLogin } from "../lib/login-redirect.ts"
import { getAsInternalUrl, withOwnerSessionCookie } from "../lib/owner-token.ts"
import { YOUR_NAME_SAVE_FAILED } from "./your-name-words.ts"

const MY_SIGN_IN_PATH = "/settings/password-and-sign-in"

export type SaveYourNameResult = { ok: true } | { ok: false; message: string }

/**
 * Saves the signed-in person's own name. The server's name rule decides what is accepted and says why not; the
 * request names no person, because the server changes only the caller's own name.
 */
export async function saveYourName(name: string): Promise<SaveYourNameResult> {
  await requireDashboardAccess(MY_SIGN_IN_PATH)
  if (typeof name !== "string") return { ok: false, message: YOUR_NAME_SAVE_FAILED }
  return postOwnName("/owner/me/name", { name })
}

/** Goes back to the sign-in service's name for the signed-in person; the request names no person. */
export async function restoreServiceName(): Promise<SaveYourNameResult> {
  await requireDashboardAccess(MY_SIGN_IN_PATH)
  return postOwnName("/owner/me/name/use-service", {})
}

async function postOwnName(path: string, body: Record<string, unknown>): Promise<SaveYourNameResult> {
  let response: Response
  try {
    response = await fetch(
      `${getAsInternalUrl()}${path}`,
      await withOwnerSessionCookie({
        body: JSON.stringify(body),
        cache: "no-store",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        method: "POST",
        redirect: "error",
      }),
    )
  } catch {
    return { ok: false, message: YOUR_NAME_SAVE_FAILED }
  }
  if (response.status === 401) await redirectToOwnerLogin(MY_SIGN_IN_PATH)
  if (response.status === 204) {
    revalidatePath(MY_SIGN_IN_PATH)
    return { ok: true }
  }
  const answer = (await response.json().catch(() => null)) as { error?: { message?: unknown } } | null
  const message = answer?.error?.message
  return { ok: false, message: typeof message === "string" ? message : YOUR_NAME_SAVE_FAILED }
}
