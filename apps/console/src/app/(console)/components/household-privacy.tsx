// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";

/**
 * What a shared server's people can see. The caller adds what comes after it: Privacy folds the
 * technical part, and the invitation, which has no fold, says the one thing that matters in a line.
 */
export function HouseholdPrivacy({ children }: { children?: ReactNode }) {
  return (
    <section className="rr-g-prose">
      <h2>Who can see your data</h2>
      <p>On a shared server, each person sees only their own data, apps and activity in DataConnect.</p>
      <p>
        The people who manage this server can see your name, how you sign in and how much space you use.
        They can see your role and access status, and can pause or remove access.
      </p>
      {children}
    </section>
  );
}
