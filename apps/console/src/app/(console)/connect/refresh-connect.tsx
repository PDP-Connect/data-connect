// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
"use client";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { SignedOutError, assertOwnerResponse } from "../lib/owner-fetch.ts";
import { isConnectRequestId } from "../lib/connect-request-id.ts";
import type { ViewerTimeZone } from "../explore/record-calendar-day.ts";
import { ConnectView } from "./connect-page.tsx";
import { connectedRecordKinds } from "./connect-status.ts";
import type { ConnectModel } from "./load-connect.ts";
import { useConnectRead, useConnectStatus } from "./use-connect-status.ts";
import { usePasswordGate } from "../settings/password-gate.ts";
import { isConfirmedAdmin } from "./server-address.ts";
const passwordWindowUnavailable = async () => ({ ok: false as const, message: "Open DataConnect on this computer to set a password." });

type ConnectOutcome = {
  state: "waiting" | "approved" | "refused" | "expired";
  name: string | null;
  address: string | null;
  clientId?: string | null;
};

function isConnectOutcome(value: unknown): value is ConnectOutcome {
  if (!value || typeof value !== "object") {
    return false;
  }
  const outcome = value as Record<string, unknown>;
  return (
    ["waiting", "approved", "refused", "expired"].includes(String(outcome.state))
    && (outcome.name === null || typeof outcome.name === "string")
    && (outcome.address === null || typeof outcome.address === "string")
    && (outcome.clientId === undefined || outcome.clientId === null || typeof outcome.clientId === "string")
  );
}
/** Approvals and app access have no owner-live topic. Refresh a visible page every five seconds. */
// Only status is refreshed now; labels and setup data stay in this page's initial model.
export function RefreshConnect({
  initial,
  appId,
  requestId,
  practice = false,
  remoteAccess,
  desktop = false,
  zone = 0,
  openPasswordWindow = passwordWindowUnavailable,
}: {
  initial: ConnectModel;
  appId?: string;
  requestId?: string;
  practice?: boolean;
  remoteAccess?: ReactNode;
  desktop?: boolean;
  /** The person's zone as the server read it. */
  zone?: ViewerTimeZone;
  openPasswordWindow?: () => Promise<{ ok: true } | { ok: false; message: string }>;
}) {
  // Host setup is for a confirmed admin: a member or an unread role gets the member flow, and nothing here reads admin-only state.
  const hostSetup = desktop && isConfirmedAdmin(initial.serverAddress);
  const passwordGate = usePasswordGate(hostSetup, openPasswordWindow);
  const [statusRefresh, setStatusRefresh] = useState(0);
  const onStatusRefresh = useCallback(() => setStatusRefresh((count) => count + 1), []);
  const model = useConnectStatus(initial, appId, practice, requestId, onStatusRefresh);
  const [outcome, setOutcome] = useState<ConnectOutcome | null>(null);
  const [outcomeSignedOut, setOutcomeSignedOut] = useState(false);
  useEffect(() => {
    let generation = statusRefresh;
    const load = () => {
      const current = ++generation;
      if (!isConnectRequestId(requestId)) return;
      const request = requestId;
      fetch(`/api/connect-outcome?request=${encodeURIComponent(request)}`, { cache: "no-store" })
        .then((response) => { assertOwnerResponse(response, "Connect outcome unavailable"); return response.json(); })
        .then((value) => { if (generation === current && isConnectOutcome(value)) setOutcome(value); })
        .catch((error) => { if (error instanceof SignedOutError && generation === current) setOutcomeSignedOut(true); });
    };
    load();
    // A first load also fires pageshow; only a history restore needs a fresh read.
    const restored = (event: PageTransitionEvent) => { if (event.persisted) load(); };
    window.addEventListener("pageshow", restored);
    return () => { generation++; window.removeEventListener("pageshow", restored); };
  }, [requestId, statusRefresh]);
  const outcomeClientId = outcome?.state === "approved" ? outcome.clientId : null;
  const outcomeApp = outcomeClientId
    ? model.apps.find((app) => app.state === "reading" && app.clientIds.includes(outcomeClientId))
    : undefined;
  if (!practice && outcome?.state === "approved" && outcomeApp?.grantIds.length) {
    return <LiveConnectRead model={model} grantIds={outcomeApp.grantIds} appId={appId} outcome={outcome} zone={zone} />;
  }
  if (!outcome && !practice && model.approvedGrantIds?.length) {
    return <LiveConnectRead model={model} grantIds={model.approvedGrantIds} appId={appId} zone={zone} />;
  }
  return <ConnectView {...model} signedOut={model.signedOut || outcomeSignedOut} heldKinds={outcomeHeldKinds(model, outcome)} appId={appId} zone={zone} remoteAccess={hostSetup ? remoteAccess : undefined} passwordGate={hostSetup ? passwordGate : undefined} outcome={outcome} onStartAgain={() => setOutcome(null)} />;
}

/** An approved request's questions come only from its own reading app: a fresh load has no wait list, and another app's kinds are not this request's. */
export function outcomeHeldKinds(model: Pick<ConnectModel, "apps" | "heldKinds" | "heldSources">, outcome: { state: string; clientId?: string | null } | null): string[] {
  if (outcome?.state !== "approved") return model.heldKinds;
  const clientId = outcome.clientId;
  const app = clientId ? model.apps.find((candidate) => candidate.state === "reading" && candidate.clientIds.includes(clientId)) : undefined;
  return app ? connectedRecordKinds([app], model.heldSources) : [];
}

function LiveConnectRead({ model, grantIds, appId, outcome, zone }: { model: ConnectModel; grantIds: string[]; appId?: string; outcome?: ConnectOutcome; zone: ViewerTimeZone }) {
  const read = useConnectRead(grantIds);
  return <ConnectView {...model} heldKinds={outcomeHeldKinds(model, outcome ?? null)} appId={appId} latestRead={read.data} latestReadFailed={read.isError} outcome={outcome} zone={zone} />;
}
