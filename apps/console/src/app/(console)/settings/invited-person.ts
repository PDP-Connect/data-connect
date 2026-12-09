// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { OwnerSessionInventory } from "./owner-sessions-data.ts";

/** People without administrator authority see the invited-person pages. */
export function isInvitedPerson(inventory: Pick<OwnerSessionInventory, "isAdmin">): boolean {
  return !inventory.isAdmin;
}
