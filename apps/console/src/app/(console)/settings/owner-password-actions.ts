"use server"

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { revalidatePath } from "next/cache"
import {
  ownerOsReauthAllowsChange,
  ownerOsReauthSucceeded,
  readOwnerOsReauthRequest,
  requestOwnerOsReauth,
  requestOwnerPasswordWindow,
} from "pdpp-reference-implementation/owner-password-owner-set"
import { requireDashboardAccess } from "../lib/dashboard-access.ts"
import { hasValidDesktopWindowProofCookie } from "../lib/owner-credential-client.ts"
import { redirectToOwnerLogin } from "../lib/login-redirect.ts"
import { getAsInternalUrl, referenceFetch, withOwnerSessionCookie } from "../lib/owner-token.ts"
import { loadOtherSignIns } from "./other-sign-ins-data.ts"
import { DESKTOP_PASSWORD_CHANGE_FAILED, OS_REAUTH_FAILED } from "./password-window-words.ts"

export interface ChangeOwnerPasswordResult {
  ok: boolean
  message?: string
  linuxPolkitUnverified?: boolean
}

interface OwnerPasswordError {
  error?: {
    code?: string
    message?: string
  }
}

const OWNER_OS_REAUTH_TIMEOUT_MS = 120_000
const OWNER_OS_REAUTH_POLL_MS = 250

const dataDir = () => process.env.PDPP_DATA_DIR || "data"

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

type OwnerOsReauthResult =
  | {
      ok: true
      linuxPolkitUnverified: boolean
      grantId?: string
      requestId: number
    }
  | { ok: false; message: string }

// Every action here starts an OS prompt or a window on the owner's desktop,
// so it must come from the desktop's own webview: the verified local proof
// cookie, checked before any request file is written. A browser reaching
// the console over remote access cannot start either. Linux has no verified
// OS prompt yet (polkit), so there the proof is the whole gate for a change.
async function requireOwnerOsReauthGrant(): Promise<OwnerOsReauthResult> {
  await requireDashboardAccess("/settings")
  if (process.env.PDPP_MANAGED_DESKTOP_HOST !== "1") {
    return {
      ok: false,
      message: "Open the DataConnect desktop app to confirm this action.",
    }
  }
  if (!(await hasValidDesktopWindowProofCookie())) {
    return {
      ok: false,
      message:
        "Open Settings from the local desktop app to change the owner password.",
    }
  }
  const { requestId } = await requestOwnerOsReauth(dataDir())
  const deadline = Date.now() + OWNER_OS_REAUTH_TIMEOUT_MS
  while (Date.now() < deadline) {
    const state = await readOwnerOsReauthRequest(dataDir(), requestId)
    if (state.completedRequestId === requestId) {
      if (state.error) {
        // The desktop writes its own error text here (an operating-system error), so the page gets words and the log gets the text.
        console.error("[owner-password] The desktop could not confirm your identity", state.error)
        return { ok: false, message: OS_REAUTH_FAILED }
      }
      const reauthSucceeded =
        process.platform === "linux"
          ? ownerOsReauthAllowsChange(state, requestId)
          : ownerOsReauthSucceeded(state, requestId)
      if (!reauthSucceeded) {
        return {
          ok: false,
          message: "OS re-authentication did not finish successfully.",
        }
      }
      return {
        grantId: state.grantId,
        linuxPolkitUnverified:
          state.status === "skipped_linux_polkit_unverified",
        ok: true,
        requestId,
      }
    }
    await sleep(OWNER_OS_REAUTH_POLL_MS)
  }
  return { ok: false, message: "OS re-authentication did not finish." }
}

export async function requestReauthenticatedOwnerPasswordWindowAction(): Promise<ChangeOwnerPasswordResult> {
  const reauth = await requireOwnerOsReauthGrant()
  if (!reauth.ok) return reauth
  if (!reauth.grantId)
    return {
      ok: false,
      message: "OS re-authentication did not issue a password-change grant.",
    }
  await requestOwnerPasswordWindow(dataDir(), {
    grantForRequestId: reauth.requestId,
    grantId: reauth.grantId,
    // Said to the window, which shows the sentence about signing others out only when one may be signed in.
    otherSignIns: await loadOtherSignIns(),
    purpose: "change",
  })
  revalidatePath("/settings", "layout")
  return { ok: true, linuxPolkitUnverified: reauth.linuxPolkitUnverified }
}

export async function requestDesktopOwnerPasswordChangeAction(): Promise<ChangeOwnerPasswordResult> {
  await requireDashboardAccess("/settings")
  if (
    process.env.PDPP_MANAGED_DESKTOP_HOST !== "1" ||
    process.env.PDPP_OWNER_PASSWORD_SOURCE !== "desktop_generated"
  ) {
    return {
      ok: false,
      message: "Desktop password change is unavailable in this mode.",
    }
  }
  try {
    return await requestReauthenticatedOwnerPasswordWindowAction()
  } catch (err) {
    // The error can carry a file path or an operating-system code, so the page gets words and the server log gets the error.
    console.error("[owner-password] Could not start the desktop password change", err)
    return { ok: false, message: DESKTOP_PASSWORD_CHANGE_FAILED }
  }
}

export async function changeOwnerPasswordAction(
  currentPassword: string,
  newPassword: string
): Promise<ChangeOwnerPasswordResult> {
  await requireDashboardAccess("/settings")
  const response = await referenceFetch(
    `${getAsInternalUrl()}/owner/password/change`,
    await withOwnerSessionCookie({
      cache: "no-store",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      method: "POST",
      body: JSON.stringify({ currentPassword, newPassword }),
    })
  )
  if (response.status === 204) {
    revalidatePath("/settings", "layout")
    return { ok: true }
  }

  const body = (await response
    .json()
    .catch(() => null)) as OwnerPasswordError | null
  if (
    response.status === 401 &&
    body?.error?.code === "owner_session_required"
  ) {
    await redirectToOwnerLogin("/settings")
  }
  return {
    ok: false,
    message: body?.error?.message ?? "Could not change the owner password.",
  }
}
