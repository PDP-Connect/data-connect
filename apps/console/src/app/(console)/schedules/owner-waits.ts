// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { unstable_rethrow } from "next/navigation";
import { scheduledOwnerWaitConnections } from "../lib/ref-client.ts";

/**
 * The connections whose last three scheduled syncs each waited for the person.
 * The answer only decides whether to suggest pausing the schedule, so a failed
 * read suggests nothing; a sign-in redirect still propagates.
 */
export async function connectionsThatAlwaysWait(connectionIds: readonly string[]): Promise<ReadonlySet<string>> {
  try {
    return new Set(await scheduledOwnerWaitConnections(connectionIds));
  } catch (error) {
    unstable_rethrow(error);
    return new Set();
  }
}
