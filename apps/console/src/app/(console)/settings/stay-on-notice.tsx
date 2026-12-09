"use client";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// The address that stays on, as Home and Connect show it: the same words the Settings card shows
// (stay-on-status.ts), read from the same /state answer. Nothing shows while it is plainly on or off.
import Link from "next/link";
import { useEffect, useState } from "react";
import { CopyAddress } from "../connect/copy-address.tsx";
import { usePersonDate } from "../history/person-date-context.tsx";
import { NEW_ADDRESS_LEAD, OLD_ADDRESS_LEAD, type StayOnDisplayState, stayOnForDisplay, stayOnWords } from "./stay-on-status.ts";

/** How often the notice reads the status again; the same pace as the server's own check. */
export const STAY_ON_NOTICE_POLL_MS = 5_000;

/** `showAction` is off where the page's own Turn on is the one button (the Settings card). */
export function StayOnNoticeView({ status, showAction = true }: { status: StayOnDisplayState | null; showAction?: boolean }) {
  const dates = usePersonDate();
  const words = stayOnWords(status, dates);
  if (!words || (words.headline === "On" && !words.newAddress)) return null;
  return (
    <section aria-label="Remote access" className="rr-g-stack" role="status">
      {words.headline !== "On" ? <p className="rr-g-text-body font-medium">{words.headline === "Off" ? "Remote access is off" : `Remote access: ${words.headline}`}</p> : null}
      {words.sentence ? <p className="rr-g-text-body">{words.sentence}</p> : null}
      {words.oldAddress ? (
        // Plain text on purpose: an address that no longer works is never offered to copy.
        <p className="rr-g-text-body">
          {OLD_ADDRESS_LEAD} <span className="break-all">{words.oldAddress}</span>
        </p>
      ) : null}
      {words.newAddress ? (
        <>
          <p className="rr-g-text-body">{NEW_ADDRESS_LEAD}</p>
          <CopyAddress address={words.newAddress} />
        </>
      ) : null}
      {words.action && showAction ? (
        <p>
          <Link className="rr-g-link" href="/settings/remote-access">{words.action}</Link>
        </p>
      ) : null}
    </section>
  );
}

/**
 * Reads the status itself and keeps it current while the page is open. A person who is not the
 * owner gets no answer from the owner's remote access, so the notice stays empty and stops reading.
 */
export function StayOnNotice() {
  const [status, setStatus] = useState<StayOnDisplayState | null>(null);
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      const response = await fetch("/api/reachability/state", { cache: "no-store", credentials: "same-origin" }).catch(() => null);
      // Every answer is read to its end, refusals and errors too: a body left unread keeps the request
      // open, and a page that reads again every few seconds would never finish loading.
      const payload = response ? ((await response.json().catch(() => null)) as { ok?: boolean; data?: unknown } | null) : null;
      if (!active) return;
      if (response && (response.status === 401 || response.status === 403)) return;
      if (response?.ok && payload?.ok) setStatus(stayOnForDisplay(payload.data));
      timer = setTimeout(() => void read(), STAY_ON_NOTICE_POLL_MS);
    };
    void read();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, []);
  return <StayOnNoticeView status={status} />;
}
