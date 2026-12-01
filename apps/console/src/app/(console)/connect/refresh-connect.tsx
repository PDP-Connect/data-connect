// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
"use client";
import type { ReactNode } from "react";
import { ConnectView } from "./connect-page.tsx";
import type { ConnectModel } from "./load-connect.ts";
import { useConnectRead, useConnectStatus } from "./use-connect-status.ts";
/** Approvals and app access have no owner-live topic. Refresh a visible page every five seconds. */
// Only status is refreshed now; labels and setup data stay in this page's initial model.
export function RefreshConnect({
  initial,
  appId,
  requestId,
  practice = false,
  remoteAccess,
}: {
  initial: ConnectModel;
  appId?: string;
  requestId?: string;
  practice?: boolean;
  remoteAccess?: ReactNode;
}) {
  const model = useConnectStatus(initial, appId, practice, requestId);
  if (!practice && model.approvedGrantIds?.length) {
    return <LiveConnectRead model={model} grantIds={model.approvedGrantIds} appId={appId} />;
  }
  return <ConnectView {...model} appId={appId} remoteAccess={remoteAccess} />;
}

function LiveConnectRead({ model, grantIds, appId }: { model: ConnectModel; grantIds: string[]; appId?: string }) {
  const read = useConnectRead(grantIds);
  return <ConnectView {...model} appId={appId} latestRead={read.data} latestReadFailed={read.isError} />;
}
