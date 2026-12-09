// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { needsYouOf } from "@pdpp/display/standing-words";
import type { Metadata } from "next";
import { RecordroomShellWithPalette } from "@/app/(console)/components/recordroom-shell-with-palette.tsx";
import { WebPushSettings } from "@/app/(console)/components/web-push-settings.tsx";
import { SupportCopy } from "../components/support-copy.tsx";
import { ReferenceServerUnreachableError } from "../lib/owner-token.ts";
import { getWebPushConfig, listWebPushSubscriptions } from "../lib/ref-client.ts";
import type { ReactNode } from "react";
import { ListPage } from "../components/page-kinds.tsx";
import { settingsTrail } from "../settings/settings-trail.ts";
import { readPersonZone } from "../history/server-day.ts";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Notifications",
};

// The moment this request reads the devices, so their dates say "today" against the same clock.
async function readDeviceClock() {
  return { deviceZone: await readPersonZone(), deviceNow: Date.now() };
}

async function loadNotificationState() {
  const [config, subscriptions] = await Promise.all([getWebPushConfig(), listWebPushSubscriptions()]);
  return { config, subscriptions: subscriptions.data };
}

export default async function NotificationsPage({ searchParams }: { searchParams?: Promise<{ demo?: string }> }) {
  const params = await searchParams;
  const { deviceZone, deviceNow } = await readDeviceClock();
  const practice = process.env.NODE_ENV !== "production" && ["off", "on", "blocked", "unsupported", "insecure", "devices"].includes(params?.demo ?? "") ? params!.demo : undefined;
  if (practice) return <RecordroomShellWithPalette><NotificationsFrame><WebPushSettings plain practice={practice} deviceZone={deviceZone} deviceNow={deviceNow} config={{ object: "web_push_config", enabled: true, public_key: "practice", unavailable_reason: null }} subscriptions={[]} /></NotificationsFrame></RecordroomShellWithPalette>;
  let state: Awaited<ReturnType<typeof loadNotificationState>> | null = null;
  let unreachable = false;
  let loadError = "Notifications could not be loaded";

  try {
    state = await loadNotificationState();
  } catch (err) {
    if (err instanceof ReferenceServerUnreachableError) {
      unreachable = true;
      loadError = err.message;
    } else {
      throw err;
    }
  }

  if (unreachable || !state) {
    return (
      <RecordroomShellWithPalette>
        <NotificationsFrame>
          <p>
            Couldn’t load notification settings. <a className="text-primary underline" href="/notifications">Try again</a>.
          </p>
          <SupportCopy kind="load_failed" />
        </NotificationsFrame>
      </RecordroomShellWithPalette>
    );
  }

  return (
    <RecordroomShellWithPalette>
      <NotificationsFrame>
        <WebPushSettings plain deviceZone={deviceZone} deviceNow={deviceNow} config={state.config} subscriptions={state.subscriptions} />
      </NotificationsFrame>
    </RecordroomShellWithPalette>
  );
}

function NotificationsFrame({ children }: { children: ReactNode }) {
  return (
    <ListPage intro={`A message on this device when ${needsYouOf("a data source")}.`} title="Notifications" trail={settingsTrail("Notifications")}>
      {children}
    </ListPage>
  );
}
