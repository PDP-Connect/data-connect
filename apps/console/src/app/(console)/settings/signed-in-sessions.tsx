"use client";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { formatCount } from "@pdpp/display/plain-words";
import { SIGN_OUT_ALL_DEVICES_CONFIRM, SIGN_OUT_OTHER_DEVICES_CONFIRM, SIGN_OUT_THIS_DEVICE_CONFIRM } from "./sign-out-words.ts";
import { personDate } from "../history/day-cut.ts";
import { usePersonDate } from "../history/person-date-context.tsx";
import { useViewerTimeZone } from "../explore/use-viewer-time-zone.ts";
import { Text } from "@pdpp/brand-react";
import { formatRelative } from "@pdpp/display";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { revokeAllOwnerSessionsAction, revokeOtherOwnerSessionsAction, revokeOwnerSessionAction } from "./owner-sessions-actions.ts";
import type { OwnerSessionView } from "./owner-sessions-data.ts";
import { buildSignedInModel } from "./signed-in-model.ts";
import { Button } from "../components/button.tsx";
import { requestOwnerAccountRecheck } from "../components/owner-account-recheck.ts";
import { useDesktopWebview } from "../components/use-desktop-webview.ts";
export function SignedInSessions({ sessions, practice = false }: { sessions: OwnerSessionView[]; practice?: boolean }) {
  const router = useRouter();
  const zone = useViewerTimeZone(0);
  const { language } = usePersonDate();
  const [now] = useState(() => Date.now());
  const desktop = useDesktopWebview();
  const [showAll, setShowAll] = useState(false);
  const [confirm, setConfirm] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const model = buildSignedInModel(sessions, showAll);
  async function signOut() {
    if (!confirm || practice) return;
    setBusy(true); setError(null);
    try {
      const result = await (confirm === "others" ? revokeOtherOwnerSessionsAction() : confirm === "all" ? revokeAllOwnerSessionsAction() : revokeOwnerSessionAction(confirm));
      if (result.ok) {
        setConfirm(null);
        // Signing devices out ends the sign-in marks of all browsers. The account answer gives this one a new mark.
        if (confirm !== "all") requestOwnerAccountRecheck();
        router.refresh();
      }
      else setError(result.message ?? "Sign out failed");
    } catch (reason) { setError(String(reason)); }
    finally { setBusy(false); }
  }
  return <div className="grid gap-3">
    <div className="flex flex-wrap gap-2">
      {model.otherCount ? <Button tone="outlined" disabled={busy} onClick={() => setConfirm("others")} type="button">Sign out everywhere else</Button> : null}
      {model.total ? <Button tone="outlined" disabled={busy} onClick={() => setConfirm("all")} type="button">Sign out all devices</Button> : null}
    </div>
    {confirm ? <div aria-label="Confirm sign out" className="grid gap-3 border-y border-border py-3" role="alertdialog">
      <Text as="p">{confirm === "others" ? SIGN_OUT_OTHER_DEVICES_CONFIRM : confirm === "all" ? SIGN_OUT_ALL_DEVICES_CONFIRM : SIGN_OUT_THIS_DEVICE_CONFIRM}</Text>
      <div className="flex gap-2"><Button tone="filled" disabled={busy || practice} onClick={() => void signOut()} type="button">Confirm sign out</Button><Button tone="outlined" onClick={() => setConfirm(null)} type="button">Cancel</Button></div>
    </div> : null}
    {error ? <div role="alert"><Text as="p">Could not sign out. Try again.</Text><Button tone="outlined" onClick={() => void navigator.clipboard?.writeText(error)} type="button">Copy details for support</Button></div> : null}
    {model.rows.map((row, index) => <div className={`flex items-start justify-between gap-3 py-3${index < model.rows.length - 1 ? " border-b border-border/70" : ""}`} key={row.id}>
      <div className="grid gap-1"><Text as="p">{row.label}{row.current ? <span className="text-sm text-muted-foreground">{` · ${desktop ? "This app" : "This browser"}`}</span> : null}</Text>
      <Text as="p" color="muted" size="small">Last seen {formatRelative(row.lastSeenAt * 1000, now, { language, zone })} · signed in {personDate(row.createdAt * 1000, zone, language, now)}{row.ipAddress ? ` · ${row.ipAddress}` : ""}</Text></div>
      {!row.current ? <Button tone="outlined" disabled={busy} onClick={() => setConfirm(row.id)} type="button">Sign out</Button> : null}
    </div>)}
    {model.hidden > 0 ? <Button tone="quiet" className="justify-self-start" onClick={() => setShowAll(true)} type="button">Show all {formatCount(model.total, language)}</Button> : null}
  </div>;
}
