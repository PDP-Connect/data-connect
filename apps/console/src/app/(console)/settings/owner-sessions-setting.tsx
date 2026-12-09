"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { NO_DEVICES_SIGNED_IN, SIGN_OUT_ALL_DEVICES_CONFIRM, SIGN_OUT_OTHER_DEVICES_CONFIRM, SIGN_OUT_THIS_DEVICE_CONFIRM } from "./sign-out-words.ts";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { relativeTime } from "@pdpp/display/relative-time";
import {
  revokeAllOwnerSessionsAction,
  revokeOtherOwnerSessionsAction,
  revokeOwnerBearerAction,
  revokeOwnerSessionAction,
} from "./owner-sessions-actions.ts";
import type { OwnerBearerView, OwnerSessionView } from "./owner-sessions-data.ts";
import { Button } from "../components/button.tsx";
import { usePersonDate } from "../history/person-date-context.tsx";
import { useViewerTimeZone } from "../explore/use-viewer-time-zone.ts";

interface OwnerSessionsSettingProps {
  bearersOnly?: boolean;
  sessions: OwnerSessionView[];
  bearers: OwnerBearerView[];
}

export function OwnerSessionsSetting({ sessions, bearers, bearersOnly = false }: OwnerSessionsSettingProps) {
  const router = useRouter();
  const zone = useViewerTimeZone(0);
  const { language } = usePersonDate();
  const [now] = useState(() => Date.now());
  const formatTimestamp = (value: number | string) => relativeTime(typeof value === "number" ? value * 1000 : value, { now, language, zone });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmingAction, setConfirmingAction] = useState<string | null>(null);
  const otherSessionCount = sessions.filter(session => !session.current).length;

  const runAction = async (action: () => Promise<{ ok: boolean; message?: string }>) => {
    setBusy(true);
    setError(null);
    try {
      const result = await action();
      if (!result.ok) {
        setError(result.message ?? "Could not update owner access.");
        return;
      }
      router.refresh();
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="grid gap-6">
      {error ? (
        <div role="alert">
          <p className="rr-g-text-small text-destructive">This could not be done. Try again.</p>
          <details className="mt-2">
            <summary className="rr-g-text-small min-h-11 cursor-pointer text-muted-foreground">Details</summary>
            <p className="rr-g-text-small break-words font-mono text-muted-foreground">{error}</p>
          </details>
        </div>
      ) : null}

      {bearersOnly ? null : <div className="grid gap-1">
        <div className="flex flex-wrap items-center justify-between gap-3 py-2">
          <h3 className="pdpp-label text-muted-foreground">Devices and browsers</h3>
          <div className="flex flex-wrap gap-2">
            {otherSessionCount > 0 ? (
              <Button tone="outlined"
                disabled={busy}
                onClick={() => setConfirmingAction("others")}
                type="button"
              >
                Sign out other devices
              </Button>
            ) : null}
            {sessions.length > 0 ? (
              <Button tone="outlined"
                disabled={busy}
                onClick={() => setConfirmingAction("all")}
                type="button"
              >
                Sign out all devices
              </Button>
            ) : null}
          </div>
        </div>
        {confirmingAction === "others" || confirmingAction === "all" ? (
          <div aria-labelledby="session-confirmation" className="grid gap-2 border-b border-border/70 py-3" role="alertdialog">
            <p className="rr-g-text-body text-foreground" id="session-confirmation">
              {confirmingAction === "others"
                ? SIGN_OUT_OTHER_DEVICES_CONFIRM
                : SIGN_OUT_ALL_DEVICES_CONFIRM}
            </p>
            <div className="flex flex-wrap gap-2">
              <Button tone="danger" disabled={busy} onClick={() => void runAction(confirmingAction === "others" ? revokeOtherOwnerSessionsAction : revokeAllOwnerSessionsAction)} type="button">
                Confirm sign out
              </Button>
              <Button tone="outlined" onClick={() => setConfirmingAction(null)} type="button">
                Cancel
              </Button>
            </div>
          </div>
        ) : null}
        {sessions.length === 0 ? <p className="pdpp-caption text-muted-foreground">{NO_DEVICES_SIGNED_IN}</p> : null}
        {sessions.map(session => (
          <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] gap-x-3 border-b border-border/70 py-3" key={session.id}>
            <div className="grid min-w-0 gap-1">
              <p className="rr-g-text-body text-foreground">
                {session.label}
                {session.current ? <span className="rr-g-text-small ml-2 text-muted-foreground">Current</span> : null}
              </p>
              <p className="rr-g-text-small text-muted-foreground">
                Last seen {formatTimestamp(session.lastSeenAt)}
              </p>
              <details className="rr-g-text-small text-muted-foreground">
                <summary className="min-h-11 cursor-pointer">Details</summary>
                <p>Started {formatTimestamp(session.createdAt)} · IP address: {session.ipAddress ?? "Unavailable"}</p>
              </details>
            </div>
            <Button tone="outlined"
              className="self-start"
              disabled={busy}
              onClick={() => setConfirmingAction(`session:${session.id}`)}
              type="button"
            >
              Sign out
            </Button>
            {confirmingAction === `session:${session.id}` ? (
              <div aria-labelledby={`session-confirmation-${session.id}`} className="col-span-full grid gap-2 border-t border-border/70 pt-3" role="alertdialog">
                <p className="rr-g-text-body text-foreground" id={`session-confirmation-${session.id}`}>{SIGN_OUT_THIS_DEVICE_CONFIRM}</p>
                <div className="flex flex-wrap gap-2">
                  <Button tone="danger" disabled={busy} onClick={() => void runAction(() => revokeOwnerSessionAction(session.id))} type="button">Confirm sign out</Button>
                  <Button tone="outlined" onClick={() => setConfirmingAction(null)} type="button">Cancel</Button>
                </div>
              </div>
            ) : null}
          </div>
        ))}
      </div>}

      <div className="grid gap-1">
        <h3 className="pdpp-label py-2 text-muted-foreground">Apps and scripts signed in as you</h3>
        {bearers.length === 0 ? <p className="rr-g-text-small py-2 text-muted-foreground">No apps or scripts are signed in as you.</p> : null}
        {bearers.map(bearer => (
          <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] gap-x-3 border-b border-border/70 py-3" key={bearer.id}>
            <div className="grid min-w-0 gap-1">
              <p className="rr-g-text-body text-foreground">{bearer.label}</p>
              <p className="rr-g-text-small text-muted-foreground">Created {formatTimestamp(bearer.createdAt)}</p>
              <p className="rr-g-text-small text-muted-foreground">
                Expires {bearer.expiresAt ? formatTimestamp(bearer.expiresAt) : "Never"}
              </p>
            </div>
            <Button tone="danger"
              className="self-start"
              disabled={busy}
              onClick={() => setConfirmingAction(`bearer:${bearer.id}`)}
              type="button"
            >
              Revoke access token
            </Button>
            {confirmingAction === `bearer:${bearer.id}` ? (
              <div aria-labelledby={`bearer-confirmation-${bearer.id}`} className="col-span-full grid gap-2 border-t border-border/70 pt-3" role="alertdialog">
                <p className="rr-g-text-body text-foreground" id={`bearer-confirmation-${bearer.id}`}>Revoke this access token? It will stop working.</p>
                <div className="flex flex-wrap gap-2">
                  <Button tone="danger" disabled={busy} onClick={() => void runAction(() => revokeOwnerBearerAction(bearer.id))} type="button">Confirm revoke</Button>
                  <Button tone="outlined" onClick={() => setConfirmingAction(null)} type="button">Cancel</Button>
                </div>
              </div>
            ) : null}
          </div>
        ))}
      </div>
    </div>
  );
}
