// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export const SYNC_NOTIFICATION_OFFER_KEY = "pdpp-saw-sync-notification-offer";

export function canOfferSyncNotifications(input: {
  checked: boolean;
  canSubscribe: boolean;
  subscribed: boolean;
  permission: NotificationPermission | "unknown";
  offered: boolean;
}): boolean {
  return input.checked && input.canSubscribe && !input.subscribed &&
    !input.offered && input.permission === "default";
}
