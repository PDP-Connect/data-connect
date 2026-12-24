// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createContext, useContext } from "react";
import { savedViewPreferencesScope } from "../explore/explore-saved-views.ts";

/** `name` is null while the person has not chosen one. */
export type SignedInOwnerAccount = { name: string | null; csrfToken: string; preferencesScope: string; sessionRef?: string | null; /** The signed-in person's id, for their picture address; null when the answer carries none. */ personId?: string | null; /** A picture from their sign-in service is stored; the account menu shows it. */ hasPicture?: boolean };
export type OwnerAccount = SignedInOwnerAccount | { name: string | null; csrfToken: null; preferencesScope: string };

export const OwnerAccountContext = createContext<OwnerAccount | null>(null);

export function useOwnerPreferencesScope(): string | null {
  const account = useContext(OwnerAccountContext);
  if (!account?.preferencesScope) return null;
  return savedViewPreferencesScope(account.preferencesScope, account.csrfToken === null);
}
