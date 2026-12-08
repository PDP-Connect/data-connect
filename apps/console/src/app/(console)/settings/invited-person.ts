// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { OwnerSessionInventory } from "./owner-sessions-data.ts";

/**
 * A signed-in person who is not an admin: someone invited to a server another person runs.
 * Without sign-in (sessions off) there is only the one owner, so no one is invited.
 */
export function isInvitedPerson(inventory: Pick<OwnerSessionInventory, "enabled" | "isAdmin">): boolean {
  return inventory.enabled && !inventory.isAdmin;
}
