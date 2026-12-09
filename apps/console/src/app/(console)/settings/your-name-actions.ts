"use server"

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { revalidatePath } from "next/cache"
import { requireDashboardAccess } from "../lib/dashboard-access.ts"
import { redirectToOwnerLogin } from "../lib/login-redirect.ts"
import { getAsInternalUrl, withOwnerSessionCookie } from "../lib/owner-token.ts"
import { YOUR_NAME_SAVE_FAILED } from "./your-name-words.ts"

const MY_SIGN_IN_PATH = "/settings/password-and-sign-in"

/**
 * `alreadyNamed`: the save asked for `onlyIfUnnamed` and the person has a name already, chosen since the form opened;
 * the message names it.
 */
export type SaveYourNameResult = { ok: true } | { ok: false; message: string; alreadyNamed?: true }

/**
 * Saves the signed-in person's own name. The server's name rule decides what is accepted and says why not; the
 * request names no person, because the server changes only the caller's own name. A step that asks only a person
 * with no name sends `onlyIfUnnamed`, so a form opened before they chose one cannot replace that choice.
 */
export async function saveYourName(name: string, options: { onlyIfUnnamed?: boolean } = {}): Promise<SaveYourNameResult> {
  await requireDashboardAccess(MY_SIGN_IN_PATH)
  if (typeof name !== "string") return { ok: false, message: YOUR_NAME_SAVE_FAILED }
  let response: Response
  try {
    response = await fetch(
      `${getAsInternalUrl()}/owner/me/name`,
      await withOwnerSessionCookie({
        body: JSON.stringify(options.onlyIfUnnamed === true ? { name, onlyIfUnnamed: true } : { name }),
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
  const body = (await response.json().catch(() => null)) as { error?: { code?: unknown; message?: unknown } } | null
  const message = body?.error?.message
  const failed = { ok: false as const, message: typeof message === "string" ? message : YOUR_NAME_SAVE_FAILED }
  return response.status === 409 && body?.error?.code === "name_already_chosen" ? { ...failed, alreadyNamed: true } : failed
}
