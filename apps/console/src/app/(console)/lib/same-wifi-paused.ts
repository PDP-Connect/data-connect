// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export const SAME_WIFI_PAUSED_LABEL = "Paused";
export const SAME_WIFI_PAUSED_NO_NETWORK = "DataConnect can’t find a network on this computer that “Same Wi-Fi only” can use right now. It turns back on by itself when there is one.";
export const SAME_WIFI_PAUSED_PUBLIC_ADDRESS = "This network gave this computer a public address, so “Same Wi-Fi only” stays off here. It turns back on by itself when this computer is on your own network again.";

export type SameWifiPauseReason = "no_network" | "public_address";

export function readSameWifiPauseReason(value: unknown): SameWifiPauseReason | undefined {
  return value === "no_network" || value === "public_address" ? value : undefined;
}
