// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import {
  SAME_WIFI_PAUSED_LABEL,
  SAME_WIFI_PAUSED_NO_NETWORK,
  SAME_WIFI_PAUSED_PUBLIC_ADDRESS,
  type SameWifiPauseReason,
} from "../lib/same-wifi-paused.ts";

export function SameWifiPausedNotice({ reason }: { reason: SameWifiPauseReason | undefined }) {
  return (
    <div className="grid gap-1" role="status">
      <p className="rr-g-text-body font-medium">{SAME_WIFI_PAUSED_LABEL}</p>
      {reason === undefined ? null : (
        <p className="rr-g-text-body text-muted-foreground">
          {reason === "no_network" ? SAME_WIFI_PAUSED_NO_NETWORK : SAME_WIFI_PAUSED_PUBLIC_ADDRESS}
        </p>
      )}
    </div>
  );
}
