// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import "server-only";

import { unstable_rethrow } from "next/navigation";

import { type OtherSignIns, otherSignIns } from "./other-sign-ins.ts";
import { loadOwnerSessionInventory } from "./owner-sessions-data.ts";

/** Whether another browser or a command-line token is signed in; "unknown" when the sign-ins could not be read. */
export async function loadOtherSignIns(): Promise<OtherSignIns> {
  try {
    return otherSignIns(await loadOwnerSessionInventory());
  } catch (cause) {
    unstable_rethrow(cause);
    return "unknown";
  }
}
