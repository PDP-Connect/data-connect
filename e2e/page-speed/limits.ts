// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export const PROPOSED_LIMIT_MS = { cold: 3000, warm: 1000 } as const
export const LIMITS: Readonly<Record<string, { readonly cold: number; readonly warm: number }>> = {
  Home: PROPOSED_LIMIT_MS,
  "Data sources": PROPOSED_LIMIT_MS,
  "One source's page": PROPOSED_LIMIT_MS,
  Explore: PROPOSED_LIMIT_MS,
  "Messages (source)": PROPOSED_LIMIT_MS,
  "Messages (Explore)": PROPOSED_LIMIT_MS,
  "Chat messages (source)": PROPOSED_LIMIT_MS,
  "/v1/streams": PROPOSED_LIMIT_MS,
  "/v1/schema": PROPOSED_LIMIT_MS,
}
