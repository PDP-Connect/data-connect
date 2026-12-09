// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { isLoopbackListenHost } from "../trusted-resource.ts";

export type DesktopLanPauseReason = "no_network" | "public_address";

/** The only launcher observations we accept. An old boolean does not explain why. */
export function parseDesktopLanPauseReason(value: unknown): DesktopLanPauseReason | undefined {
  return value === "no_network" || value === "public_address" ? value : undefined;
}

/** Only the launcher's managed loopback fallback can represent a paused Same Wi-Fi address. */
export async function readPausedSameWifiAddress(
  resource: string | null,
  hasOtherAddress: boolean,
  read: (() => Promise<DesktopLanPauseReason | undefined>) | undefined,
): Promise<DesktopLanPauseReason | undefined> {
  if (hasOtherAddress || !resource || !read) return undefined;
  const address = URL.parse(resource);
  if (
    !address || (address.protocol !== "http:" && address.protocol !== "https:") ||
    !address.pathname.endsWith("/mcp") || address.search || address.hash || !isLoopbackListenHost(address.hostname)
  ) {
    return undefined;
  }
  return parseDesktopLanPauseReason(await read().catch(() => undefined));
}
