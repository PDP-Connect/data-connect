// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import Link from "next/link";
import type { ReactNode } from "react";

/**
 * Where the server, with sign-in off, says how to turn it on: the server's sign-in page shows that instruction
 * unfolded at this anchor (TURN_ON_SIGN_IN_ANCHOR in the reference server's owner-auth.ts).
 */
export const TURN_ON_SIGN_IN_HREF = "/owner/login#turn-on-sign-in";

export function TurnOnSignInLink({ children }: { children: ReactNode }) {
  return <Link href={TURN_ON_SIGN_IN_HREF}>{children}</Link>;
}

export function TurnOnServerSignIn() {
  return <p><TurnOnSignInLink>Turn on sign-in to manage this server.</TurnOnSignInLink></p>;
}
