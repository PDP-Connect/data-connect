// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createContext, useContext } from "react";
import { savedViewPreferencesScope } from "../explore/explore-saved-views.ts";

/** `name` is null while the person has not chosen one. */
export type SignedInOwnerAccount = { name: string | null; csrfToken: string; preferencesScope: string; sessionRef?: string | null };
export type OwnerAccount = SignedInOwnerAccount | { name: string | null; csrfToken: null; preferencesScope: string };

export const OwnerAccountContext = createContext<OwnerAccount | null>(null);

export function useOwnerPreferencesScope(): string | null {
  const account = useContext(OwnerAccountContext);
  if (!account?.preferencesScope) return null;
  return savedViewPreferencesScope(account.preferencesScope, account.csrfToken === null);
}
