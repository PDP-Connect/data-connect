// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import {
  SAME_WIFI_PAUSED_LABEL,
  SAME_WIFI_PAUSED_NO_NETWORK,
  SAME_WIFI_PAUSED_UNUSABLE_ADDRESS,
  SAME_WIFI_PAUSED_UNUSABLE_ADDRESS_TECHNICAL,
  SAME_WIFI_RETIRED,
  SAME_WIFI_RETIRED_LABEL,
  type SameWifiPauseReason,
} from "../lib/same-wifi-paused.ts";

export function SameWifiPausedNotice({
  reason,
  technical = false,
}: { reason: SameWifiPauseReason | undefined; technical?: boolean }) {
  const unusableAddressCopy = technical
    ? SAME_WIFI_PAUSED_UNUSABLE_ADDRESS_TECHNICAL
    : SAME_WIFI_PAUSED_UNUSABLE_ADDRESS;
  return (
    <div className="rr-g-stack" role="status">
      <p className="rr-g-text-body font-medium">{reason === "retired" ? SAME_WIFI_RETIRED_LABEL : SAME_WIFI_PAUSED_LABEL}</p>
      {reason === undefined ? null : (
        <p className="rr-g-text-body text-muted-foreground">
          {reason === "retired" ? SAME_WIFI_RETIRED : reason === "no_network" ? SAME_WIFI_PAUSED_NO_NETWORK : unusableAddressCopy}
        </p>
      )}
    </div>
  );
}
