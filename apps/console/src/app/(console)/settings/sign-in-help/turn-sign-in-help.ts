// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { CHANGE_NOT_SAVED } from "./sign-in-help-words.ts";

export type TurnSignInHelpResult = { ok: true } | { ok: false; message: string };

/**
 * Turn the signed-in person's own admin help on (with their password) or off, from their browser. It is posted
 * from the browser, not through a server action, because turning help on leaves the secret a link needs in this
 * browser (people-sign-in-help.ts on the server): a link then works only here.
 */
export async function turnSignInHelp(on: boolean, currentPassword?: string): Promise<TurnSignInHelpResult> {
  try {
    const response = await fetch("/owner/sign-in-help", {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      credentials: "same-origin",
      redirect: "error",
      cache: "no-store",
      body: JSON.stringify(on ? { on, currentPassword: currentPassword ?? "" } : { on }),
    });
    if (response.status === 204) {
      return { ok: true };
    }
    const body = (await response.json().catch(() => null)) as { error?: { message?: unknown } } | null;
    return { ok: false, message: typeof body?.error?.message === "string" ? body.error.message : CHANGE_NOT_SAVED };
  } catch {
    return { ok: false, message: CHANGE_NOT_SAVED };
  }
}
