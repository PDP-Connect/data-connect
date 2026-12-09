// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import type { ServerAddressResponse } from "../lib/ref-client.ts";
import { readSameWifiPauseReason, type SameWifiPauseReason } from "../lib/same-wifi-paused.ts";
import { addressReach } from "./remote-access.ts";

export type ServerAddress = (
  | { kind: "public"; address: string; mcpUrl: string }
  | { kind: "this-computer"; address: string; mcpUrl: string }
  | { kind: "unknown"; address?: never; mcpUrl?: never; sameWifiPaused?: SameWifiPauseReason }
) & {
  /** Set when the person looking is a member of someone else's server, who cannot set its address up. */
  member?: true;
  /**
   * Set when the read that says whether this person runs the server failed or did not say. The page then
   * shows owner setup advice to no one: it says it could not check, and offers a retry. Never with `member`.
   */
  unread?: true;
};

type AddressDiagnostics = Pick<ServerAddressResponse, "mcp_resource" | "same_wifi_paused">;

export function classifyServerAddress(diagnostics: AddressDiagnostics | null): ServerAddress {
  const resource = diagnostics?.mcp_resource;
  if (resource === undefined) {
    // The reference server attributes the pause to its selected address; it
    // returns the reason instead of that address, never both.
    const sameWifiPaused = readSameWifiPauseReason(diagnostics?.same_wifi_paused);
    if (sameWifiPaused !== undefined) return { kind: "unknown", sameWifiPaused };
  }
  if (typeof resource !== "string") return { kind: "unknown" };
  const url = URL.parse(resource);
  if (!url?.pathname.endsWith("/mcp") || url.search || url.hash) {
    return { kind: "unknown" };
  }
  const reach = addressReach(resource).kind;
  if (reach === "public" && url.protocol === "https:") {
    return { kind: "public", address: url.origin, mcpUrl: resource };
  }
  if (reach === "this-computer") {
    return { kind: "this-computer", address: url.origin, mcpUrl: resource };
  }
  return { kind: "unknown" };
}

/**
 * Host setup (the desktop's password step and its remote-access panel) is the admin's job and reads state only
 * an admin may read. A member, and a person whose role could not be read, are shown the member flow only.
 */
export function isConfirmedAdmin(address: ServerAddress): boolean {
  return address.member !== true && address.unread !== true;
}
