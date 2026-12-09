"use server";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { revalidatePath } from "next/cache";
import { requireDashboardAccess } from "../../lib/dashboard-access.ts";
import { redirectToOwnerLogin } from "../../lib/login-redirect.ts";
import { getAsInternalUrl, withOwnerSessionCookie } from "../../lib/owner-token.ts";
import { SIGN_IN_HELP_PATH } from "./sign-in-help-words.ts";

export type SignInHelpActionResult = { ok: true } | { ok: false; message: string };

async function post(path: string, body: object, returnTo: string): Promise<SignInHelpActionResult> {
  await requireDashboardAccess(returnTo);
  let response: Response;
  try {
    response = await fetch(
      `${getAsInternalUrl()}${path}`,
      await withOwnerSessionCookie({
        cache: "no-store",
        redirect: "error",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        method: "POST",
        body: JSON.stringify(body),
      })
    );
  } catch {
    return { ok: false, message: "That change couldn’t be saved. Try again." };
  }
  if (response.status === 401) {
    await redirectToOwnerLogin(returnTo);
  }
  if (response.status === 204) {
    revalidatePath("/", "layout");
    return { ok: true };
  }
  const error = (await response.json().catch(() => null)) as { error?: { message?: unknown } } | null;
  return {
    ok: false,
    message: typeof error?.error?.message === "string" ? error.error.message : "That change couldn’t be saved. Try again.",
  };
}

/** Turn the signed-in person's own admin help on (with their password) or off. */
export async function setSignInHelpAction(on: boolean, currentPassword = ""): Promise<SignInHelpActionResult> {
  if (typeof on !== "boolean" || typeof currentPassword !== "string") {
    return { ok: false, message: "That change couldn’t be saved. Try again." };
  }
  return await post("/owner/sign-in-help", on ? { on, currentPassword } : { on }, SIGN_IN_HELP_PATH);
}

export async function dismissSignInHelpNoticeAction(): Promise<SignInHelpActionResult> {
  return await post("/owner/sign-in-help/notice/dismiss", {}, "/");
}
