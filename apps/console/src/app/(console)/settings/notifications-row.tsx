"use client";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { useEffect, useState } from "react";
import { useDesktopWebview } from "../components/use-desktop-webview.ts";
import { Row } from "../components/row.tsx";

type Check = "checking" | "off" | "on" | "unavailable" | "insecure" | "failed";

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
  }
}

export function NotificationsRow({ practice = false }: { practice?: boolean }) {
  const [check, setCheck] = useState<Check>("checking");
  const desktop = useDesktopWebview();
  useEffect(() => {
    if (practice) { setCheck("off"); return; }
    let active = true;
    if (!window.isSecureContext) { setCheck("insecure"); return; }
    if (!("Notification" in window) || !("serviceWorker" in navigator) || !("PushManager" in window)) {
      setCheck("unavailable"); return;
    }
    void navigator.serviceWorker.getRegistration().then(async registration => {
      const subscription = await registration?.pushManager.getSubscription();
      if (active) setCheck(subscription && Notification.permission === "granted" ? "on" : "off");
    }).catch(() => { if (active) setCheck("failed"); });
    return () => { active = false; };
  }, [practice]);
  return <Row href="/notifications" name="Notifications" second={notificationsWords(check, desktop)} />;
}
