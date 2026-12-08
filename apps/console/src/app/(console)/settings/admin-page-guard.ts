// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import "server-only";

import { notFound } from "next/navigation";
import { isInvitedPerson } from "./invited-person.ts";
import { loadOwnerSessionInventory } from "./owner-sessions-data.ts";

/** Pages about running this server answer "Page not found" to an invited person, as People does. */
export async function requireAdminConsolePage(returnTo: string): Promise<void> {
  if (await readIsInvitedPerson(returnTo)) notFound();
}

/** Whether the signed-in person was invited to this server, for pages that word things for them. */
export async function readIsInvitedPerson(returnTo: string): Promise<boolean> {
  return isInvitedPerson(await loadOwnerSessionInventory(returnTo));
}
