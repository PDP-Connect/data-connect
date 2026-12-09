// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
"use client";
import { useEffect, useState } from "react";
import { useLiveQuery } from "../components/live-provider.tsx";
import { SignedOutError, assertOwnerResponse } from "../lib/owner-fetch.ts";
import type { loadLatestAppRead } from "../lib/load-app-records.ts";
import { selectedAssistant } from "./assistants.ts";
import { type ConnectStatus, approvedFromWait, connectionApps, waitedClientIds } from "./connect-status.ts";
import type { ConnectModel } from "./load-connect.ts";
import { startConnectPolling } from "./poll-connect-status.ts";

export async function readConnectStatus(appId: string, signal: AbortSignal, requestId?: string): Promise<ConnectStatus> {
  const query = new URLSearchParams({ app: appId });
  if (requestId) query.set("request", requestId);
  const response = await fetch(`/api/connect-status?${query}`, {
    signal,
    cache: "no-store",
    credentials: "same-origin",
  });
  assertOwnerResponse(response, "Connection status unavailable");
  return (await response.json()) as ConnectStatus;
}

export function useConnectStatus(initial: ConnectModel, appId?: string, practice = false, requestId?: string, onStatusRefresh?: () => void) {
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
    const priorGrantIds = new Set(initial.apps.flatMap(app => app.grantIds));
    return startConnectPolling({
      visibility: document,
      read: (signal) => readConnectStatus(appId, signal, requestId),
      onStatus: (status) => {
        onStatusRefresh?.();
        const apps = connectionApps(status, initial.sourceNames);
        waited = waitedClientIds(waited, apps);
        const approved = approvedFromWait(apps, waited, [...priorGrantIds]);
        waited = [...new Set([...waited, ...approved.flatMap(app => app.clientIds)])];
        const pendingClients = new Set(status.approvals.map(request => request.client_id));
        const approvedClients = approved[0]?.clientIds.filter(id => waited.includes(id) && !pendingClients.has(id)) ?? [];
        const newGrants = status.access
          .filter(app => approvedClients.includes(app.client_id))
          .map(app => ({
            clientId: app.client_id,
            ids: app.sources.flatMap(source => source.active_grant_ids).filter(id => !priorGrantIds.has(id)),
          }))
          .filter(({ ids }) => ids.length > 0);
        setModel({
          ...initial, apps, waited, moreApprovals: status.moreApprovals, readFailed: false,
          approvedGrantIds: [...new Set(newGrants.flatMap(({ ids }) => ids))].sort(),
          approvedClientId: newGrants.length === 1 ? newGrants[0]?.clientId : undefined,
        });
        if (approved.length) {
          return false;
        }
        for (const app of apps) {
          for (const id of app.grantIds) {
            priorGrantIds.add(id);
          }
        }
        return true;
      },
      onError: (error) => {
        // Signed out: say so once and stop asking; every other failure keeps the "couldn't load" state and the backoff.
        if (error instanceof SignedOutError) {
          setModel((current) => ({ ...current, signedOut: true }));
          return "stop";
        }
        setModel((current) => ({ ...current, readFailed: true }));
        return undefined;
      },
    });
  }, [appId, connected, initial, onStatusRefresh, practice, requestId]);
  return model;
}

export type LatestAppRead = Awaited<ReturnType<typeof loadLatestAppRead>>;

export function useConnectRead(grantIds: readonly string[]) {
  return useLiveQuery("app-reads", async () => {
    const query = new URLSearchParams();
    for (const id of grantIds) {
      query.append("grant", id);
    }
    const response = await fetch(`/api/connect-read?${query}`, { cache: "no-store", credentials: "same-origin" });
    assertOwnerResponse(response, "Reading activity unavailable");
    return (await response.json()) as LatestAppRead;
  }, grantIds);
}
