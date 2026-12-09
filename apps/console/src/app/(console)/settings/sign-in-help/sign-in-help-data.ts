// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import "server-only";

import { getAsInternalUrl, withOwnerSessionCookie } from "../../lib/owner-token.ts";
import type { SignInHelpEvent, SignInHelpState, } from "./sign-in-help-words.ts";
import { signInHelpActivity, signInHelpState } from "./sign-in-help-words.ts";

async function read(path: string): Promise<unknown> {
  try {
    const response = await fetch(
      `${getAsInternalUrl()}${path}`,
      await withOwnerSessionCookie({ cache: "no-store", redirect: "error", headers: { Accept: "application/json" } })
    );
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  }
}

/** The signed-in person's own choice and notice, or null when the server did not answer (nothing is shown then). */
export async function loadSignInHelp(): Promise<SignInHelpState | null> {
  const parsed = signInHelpState.safeParse(await read("/owner/sign-in-help"));
  return parsed.success ? parsed.data : null;
}

/** Help links the signed-in person made or that were for them; empty when the server did not answer. */
export async function loadSignInHelpActivity(): Promise<SignInHelpEvent[]> {
  const parsed = signInHelpActivity.safeParse(await read("/owner/sign-in-help/activity"));
  return parsed.success ? parsed.data.events : [];
}
