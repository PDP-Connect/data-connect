// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
"use client";

import { SyncNowButton } from "../../sources/[connector]/sync-now-button.tsx";
import { useNeedActionTone } from "../needs-you.tsx";

export function HomeNeedSync({
  connectionId,
  connectorId,
  displayName,
  label,
  retryOlderItems,
}: {
  connectionId: string;
  connectorId: string;
  displayName: string;
  label: string;
  retryOlderItems?: boolean | undefined;
}) {
  const tone = useNeedActionTone();
  return (
    <div className="rr-g-need-action">
      <SyncNowButton
        connectionId={connectionId}
        connectorId={connectorId}
        displayName={displayName}
        idleLabel={label}
        initialRunning={false}
        retryOlderItems={retryOlderItems}
        variant={tone === "filled" ? "default" : "outline"}
      />
    </div>
  );
}
