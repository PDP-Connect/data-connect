// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import "server-only";

import { notFound } from "next/navigation";
import { isInvitedPerson } from "./invited-person.ts";
import { loadOwnerSessionInventory, type OwnerSessionInventory } from "./owner-sessions-data.ts";

/** Admission rejects expired, paused, removed and signed-out sessions. A signed-in member gets a 404. */
export async function requireAdminConsolePage(returnTo: string): Promise<OwnerSessionInventory> {
  const inventory = await loadOwnerSessionInventory(returnTo);
  if (isInvitedPerson(inventory)) notFound();
  return inventory;
}

/** Whether the signed-in person was invited to this server, for pages that word things for them. */
export async function readIsInvitedPerson(returnTo: string): Promise<boolean> {
  return isInvitedPerson(await loadOwnerSessionInventory(returnTo));
}
