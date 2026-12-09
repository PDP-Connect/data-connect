"use client";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { Button } from "../components/button.tsx";
import { useEffect, useState } from "react";
import { BoundedLoading } from "../components/bounded-loading.tsx";
import { useDesktopWebview } from "../components/use-desktop-webview.ts";
import { Row } from "../components/row.tsx";

type Check = "checking" | "off" | "on" | "unavailable" | "insecure" | "failed" | "unknown";

/** The place the check is about: the desktop app is not a browser. */
export function notificationsWords(check: Check, desktop: boolean): string {
  const place = desktop ? "this app" : "this browser";
  switch (check) {
    case "checking": return "Checking…";
    case "off": return "Off";
    case "on": return `On for ${place}`;
    case "unavailable": return `Not available in ${place}`;
    case "insecure": return "Needs a secure address";
    case "failed": return `Could not check ${place}`;
    case "unknown": return `Could not tell for ${place}`;
  }
}

/** What the check reads from the page it runs in; a test supplies its own. */
export interface NotificationEnvironment {
  secure: boolean;
  supported: boolean;
  /** Whether the person has allowed notifications. */
  granted: () => boolean;
  /** Whether this page's service worker holds a push subscription. It may never settle. */
  subscribed: () => Promise<boolean>;
}

/** How long to wait for the subscription before saying the answer is unknown. */
export const NOTIFICATION_CHECK_LIMIT_MS = 5000;

/** `signal` ends the wait at once (the row went away): no timer outlives it. */
export async function checkNotifications(env: NotificationEnvironment, limitMs = NOTIFICATION_CHECK_LIMIT_MS, signal?: AbortSignal): Promise<Check> {
  if (!env.secure) return "insecure";
  if (!env.supported) return "unavailable";
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<Check>(resolve => {
    timer = setTimeout(() => resolve("unknown"), limitMs);
    signal?.addEventListener("abort", () => resolve("unknown"), { once: true });
  });
  const answer = env.subscribed().then<Check, Check>(on => (on && env.granted() ? "on" : "off"), () => "failed");
  try { return await Promise.race([answer, limit]); } finally { clearTimeout(timer); }
}

function pageEnvironment(): NotificationEnvironment {
  return {
    secure: window.isSecureContext,
    supported: "Notification" in window && "serviceWorker" in navigator && "PushManager" in window,
    granted: () => Notification.permission === "granted",
    subscribed: async () => Boolean(await (await navigator.serviceWorker.getRegistration())?.pushManager.getSubscription()),
  };
}

export function NotificationsRow({ practice = false }: { practice?: boolean }) {
  const [check, setCheck] = useState<Check>("checking");
  const [attempt, setAttempt] = useState(0);
  const desktop = useDesktopWebview();
  useEffect(() => {
    if (practice) return;
    const abort = new AbortController();
    void checkNotifications(pageEnvironment(), NOTIFICATION_CHECK_LIMIT_MS, abort.signal).then(result => { if (!abort.signal.aborted) setCheck(result); });
    return () => { abort.abort(); };
  }, [practice, attempt]);
  const shown: Check = practice ? "off" : check;
  const tryAgain = () => { setCheck("checking"); setAttempt(count => count + 1); };
  const retry = shown === "unknown" || shown === "failed"
    ? <Button className="rr-g-text-small text-primary hover:underline" tone="link" onClick={tryAgain} type="button">Try again</Button>
    : undefined;
  const words = notificationsWords(shown, desktop);
  return (
    <Row action={retry} href="/notifications" name="Notifications" second={shown === "checking" ? undefined : words}>
      {shown === "checking" ? <BoundedLoading><p className="rr-g-second" role="status">{words}</p></BoundedLoading> : null}
    </Row>
  );
}
