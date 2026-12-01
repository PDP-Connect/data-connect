// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
"use client";
import { useEffect, useState, type ReactNode } from "react";
import { ConnectView } from "./connect-page.tsx";
import { isConnectRequestId } from "../lib/connect-request-id.ts";
import type { ConnectModel } from "./load-connect.ts";
import { connectedRecordKinds } from "./connect-status.ts";
import { useConnectRead, useConnectStatus } from "./use-connect-status.ts";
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
  const [outcome, setOutcome] = useState<{ state: "waiting" | "approved" | "refused" | "expired"; name: string | null; address: string | null; clientId?: string | null } | null>(null);
  useEffect(() => {
    let generation = 0;
    const load = () => {
      const current = ++generation;
      const request = new URL(window.location.href).searchParams.get("request");
      if (!isConnectRequestId(request)) { setOutcome(null); return; }
      fetch(`/api/connect-outcome?request=${encodeURIComponent(request)}`, { cache: "no-store" })
        .then((response) => response.ok && !response.redirected ? response.json() : null)
        .then((value) => { if (generation === current) setOutcome(value); })
        .catch(() => { if (generation === current) setOutcome(null); });
    };
    load();
    window.addEventListener("pageshow", load);
    return () => { generation++; window.removeEventListener("pageshow", load); };
  }, []);
  if (!outcome && !practice && model.approvedGrantIds?.length) {
    return <LiveConnectRead model={model} grantIds={model.approvedGrantIds} appId={appId} />;
  }
  // An approved request's questions come from its own app, since a fresh load has no wait list.
  const outcomeApp = outcome?.state === "approved" && outcome.clientId
    ? model.apps.find((app) => app.state === "reading" && app.clientIds.includes(outcome.clientId!))
    : undefined;
  const heldKinds = outcomeApp ? connectedRecordKinds([outcomeApp], model.heldSources) : model.heldKinds;
  return <ConnectView {...model} heldKinds={heldKinds} appId={appId} remoteAccess={remoteAccess} outcome={outcome} onStartAgain={() => setOutcome(null)} />;
}

function LiveConnectRead({ model, grantIds, appId }: { model: ConnectModel; grantIds: string[]; appId?: string }) {
  const read = useConnectRead(grantIds);
  return <ConnectView {...model} appId={appId} latestRead={read.data} latestReadFailed={read.isError} />;
}
