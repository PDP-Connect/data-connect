"use server";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { unstable_rethrow } from "next/navigation";
import { revokeOwnerClientToken } from "../lib/ref-client.ts";
import { revokeOwnerBearerAction } from "../settings/owner-sessions-actions.ts";
import type { FullAccessToken } from "./full-access.ts";

export async function removeFullAccess(token: FullAccessToken): Promise<boolean> {
  if (!/^tok_[A-Za-z0-9_-]{43}$/u.test(token.id)) return false;
  try {
    if (token.issuedClientId) {
      // Revoke just this bearer. Removing a client would also end its scoped approvals.
      await revokeOwnerClientToken(token.issuedClientId, token.id);
      return true;
    }
    return (await revokeOwnerBearerAction(token.id)).ok;
  } catch (error) {
    unstable_rethrow(error);
    return false;
  }
}
