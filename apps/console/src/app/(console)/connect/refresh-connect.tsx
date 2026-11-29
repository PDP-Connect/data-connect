// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
"use client";
import type { ReactNode } from "react";
import { ConnectView } from "./connect-page.tsx";
import type { ConnectModel } from "./load-connect.ts";
import { useConnectStatus } from "./use-connect-status.ts";
/** Approvals and app access have no owner-live topic. Refresh a visible page every five seconds. */
// Only status is refreshed now; labels and setup data stay in this page's initial model.
export function RefreshConnect({
  initial,
  appId,
  practice = false,
  remoteAccess,
}: {
  initial: ConnectModel;
  appId?: string;
  practice?: boolean;
  remoteAccess?: ReactNode;
}) {
  const model = useConnectStatus(initial, appId, practice);
  return <ConnectView {...model} appId={appId} remoteAccess={remoteAccess} />;
}
