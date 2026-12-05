// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import { ConfirmedOwnerAccountContext, OwnerAccountScopeBoundary } from "./shell-account.tsx";

const SCOPE = { kind: "open", preferencesScope: "test-scope" } as const;

/**
 * For a test that draws a page's content in static markup: the session read never runs there, so the
 * account gate would show "Checking your session…" for ever. This confirms an open-install account
 * and the matching expected scope, and the gate then checks them as it does for a real session.
 */
export function WithConfirmedOwnerAccount({ children }: { children: ReactNode }) {
  return (
    <OwnerAccountScopeBoundary scope={SCOPE}>
      <ConfirmedOwnerAccountContext.Provider value={{ name: null, csrfToken: null, preferencesScope: SCOPE.preferencesScope }}>
        {children}
      </ConfirmedOwnerAccountContext.Provider>
    </OwnerAccountScopeBoundary>
  );
}
