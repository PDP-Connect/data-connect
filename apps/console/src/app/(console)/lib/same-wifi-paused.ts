// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export const SAME_WIFI_PAUSED_LABEL = "Paused";
export const SAME_WIFI_PAUSED_NO_NETWORK = "DataConnect can’t find a network on this computer that “Same Wi-Fi only” can use right now. It turns back on by itself when there is one.";
export const SAME_WIFI_PAUSED_UNUSABLE_ADDRESS = "This network gave this computer an address that “Same Wi-Fi only” can’t use. It turns back on by itself when this computer is on your own network again.";
export const SAME_WIFI_PAUSED_UNUSABLE_ADDRESS_TECHNICAL = "“Same Wi-Fi only” works only with an address on your own network. The address DataConnect found is not one.";
export const SAME_WIFI_RETIRED_LABEL = "“Same Wi-Fi only” is no longer available";
export const SAME_WIFI_RETIRED = "DataConnect works on this computer only. To use it from another device, turn this off, then choose a way below.";

export type SameWifiPauseReason = "no_network" | "public_address" | "retired";

export function readSameWifiPauseReason(value: unknown): SameWifiPauseReason | undefined {
  return value === "no_network" || value === "public_address" || value === "retired" ? value : undefined;
}
