// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { addressReach } from "../../connect/remote-access.ts";

/** Use the same public origin the console uses for its invite links, not an internal listener address. */
export function serverInviteTarget(origin: string) {
  const kind = addressReach(origin).kind;
  if (kind !== "private-network" && kind !== "public") return { kind: "unavailable" as const };
  return { kind: "server" as const, outside: kind === "public" };
}
