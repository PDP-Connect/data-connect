// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
"use client";
import { useEffect, useState } from "react";
import { selectedAssistant } from "./assistants.ts";
import { type ConnectStatus, approvedFromWait, connectedRecordKinds, connectionApps, waitedClientIds } from "./connect-status.ts";
import type { ConnectModel } from "./load-connect.ts";
import { startConnectPolling } from "./poll-connect-status.ts";

export async function readConnectStatus(appId: string, signal: AbortSignal): Promise<ConnectStatus> {
  const response = await fetch(`/api/connect-status?app=${encodeURIComponent(appId)}`, {
    signal,
    cache: "no-store",
    credentials: "same-origin",
  });
  if (!response.ok || response.redirected) {
    throw new Error("Connection status unavailable");
  }
  return (await response.json()) as ConnectStatus;
}

export function useConnectStatus(initial: ConnectModel, appId?: string, practice = false) {
  const [model, setModel] = useState(initial);
  const [shown, setShown] = useState({ appId, initial });
  if (shown.appId !== appId || shown.initial !== initial) {
    setShown({ appId, initial });
    setModel(initial);
  }
  const connected = approvedFromWait(initial.apps, initial.waited).length > 0;
  useEffect(() => {
    if (!(appId && selectedAssistant(appId)) || connected || practice) {
      return;
    }
    let waited = initial.waited;
    return startConnectPolling({
      visibility: document,
      read: (signal) => readConnectStatus(appId, signal),
      onStatus: (status) => {
        const apps = connectionApps(status, initial.sourceNames);
        waited = waitedClientIds(waited, apps);
        const approved = approvedFromWait(apps, waited);
        setModel({ ...initial, apps, waited, moreApprovals: status.moreApprovals, readFailed: false, heldKinds: connectedRecordKinds(approved, initial.heldSources) });
        return approved.length === 0;
      },
      onError: () => setModel((current) => ({ ...current, readFailed: true })),
    });
  }, [appId, connected, initial, practice]);
  return model;
}
