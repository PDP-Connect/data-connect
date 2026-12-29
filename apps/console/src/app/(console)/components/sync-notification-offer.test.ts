// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { canOfferSyncNotifications } from "./sync-notification-offer.ts";

test("offer once on a checked, capable device that has not made its choice", () => {
  const eligible = { checked: true, canSubscribe: true, subscribed: false, permission: "default" as const, offered: false };
  assert.equal(canOfferSyncNotifications(eligible), true);
  for (const change of [{ offered: true }, { subscribed: true }, { checked: false }, { canSubscribe: false }, { permission: "denied" as const }, { permission: "unknown" as const }, { permission: "granted" as const }]) {
    assert.equal(canOfferSyncNotifications({ ...eligible, ...change }), false);
  }
});

test("a waiting sync reuses the notification settings button", async () => {
  const home = await readFile(new URL("./views/standing-overview.tsx", import.meta.url), "utf8");
  const route = await readFile(new URL("../page.tsx", import.meta.url), "utf8");
  const offer = await readFile(new URL("./waiting-sync-notification-offer.tsx", import.meta.url), "utf8");
  const push = await readFile(new URL("./web-push-settings.tsx", import.meta.url), "utf8");
  assert.match(home, /find\(\(item\) => item.kind === "waiting_sync"\)/);
  assert.doesNotMatch(home, /getWebPushConfig|\.\.\/\.\.\/lib\/ref-client/);
  assert.match(offer, /<WebPushSettings[^>]*offerOnWait/);
  assert.match(offer, /listWebPushSubscriptions\(\)/);
  assert.doesNotMatch(route, /listWebPushSubscriptions|getWebPushConfig/);
  assert.match(route, /notificationOffer=\{<Suspense fallback=\{null\}><WaitingSyncNotificationOffer/);
  assert.match(push, /onClick=\{enable\}[^>]*>Turn on notifications<\/Button>/);
});
