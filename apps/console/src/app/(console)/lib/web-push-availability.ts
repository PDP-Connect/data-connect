// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The one verdict on whether this device can get DataConnect notifications,
// and if not, why and what the owner can do. Every notification surface reads
// it; none decides availability on its own. Pure: the caller passes what it
// observed, so each cause is testable without a browser.

import type { WebPushConfig, WebPushServerUnavailableCause } from "./ref-client.ts";

export type ServerUnavailableCause = WebPushServerUnavailableCause;

export type DeviceUnavailableCause =
  | "insecure_context"
  | "no_service_worker"
  | "no_push_api"
  | "no_notification_api"
  | "permission_denied";

export type WebPushUnavailableCause = ServerUnavailableCause | DeviceUnavailableCause;

/** What this browser exposes. Null until the page has looked (server render, first paint). */
export interface DeviceCapabilities {
  hasNotificationApi: boolean;
  hasPushManager: boolean;
  hasServiceWorker: boolean;
  isSecureContext: boolean;
}

export interface UnavailableCopy {
  /** What the owner can do about it. */
  action: string;
  /** Where the action is done, when it is done in this app. */
  href?: string;
  /** One plain sentence: what is wrong. */
  sentence: string;
  /** The server setting involved, for the technical view only. */
  setting?: string;
}

const SERVER_CAUSES: readonly ServerUnavailableCause[] = [
  "incomplete_override",
  "no_encryption_key",
  "not_configured",
  "stored_keys_unreadable",
];

/**
 * Server first: no device can receive alerts the server cannot send, and the
 * server answer is known before the browser has been inspected. Then the
 * browser checks, in the order a browser needs them. Null when nothing blocks
 * setup (or the browser has not been inspected yet).
 */
export function webPushUnavailableCause({
  config,
  device,
  permission,
}: {
  config: WebPushConfig;
  device: DeviceCapabilities | null;
  permission: NotificationPermission | "unknown";
}): WebPushUnavailableCause | null {
  if (!(config.enabled && config.public_key)) {
    const cause = config.unavailable_cause;
    // An unknown code (a newer server) still reads as "the server is not ready".
    return cause && SERVER_CAUSES.includes(cause) ? cause : "not_configured";
  }
  if (!device) return null;
  if (!device.isSecureContext) return "insecure_context";
  if (!device.hasServiceWorker) return "no_service_worker";
  if (!device.hasPushManager) return "no_push_api";
  if (!device.hasNotificationApi) return "no_notification_api";
  if (permission === "denied") return "permission_denied";
  return null;
}

export function isServerCause(cause: WebPushUnavailableCause | null): cause is ServerUnavailableCause {
  return cause !== null && (SERVER_CAUSES as readonly string[]).includes(cause);
}

const ENCRYPTION_KEY_SETTING = "PDPP_CREDENTIAL_ENCRYPTION_KEY (or PDPP_CREDENTIAL_ENCRYPTION_KEY_FILE)";

const COPY: Readonly<Record<WebPushUnavailableCause, UnavailableCopy>> = {
  insecure_context: {
    action: "Turn on remote access to get one.",
    href: "/settings/remote-access",
    sentence: "Notifications need a secure address.",
  },
  no_service_worker: {
    action: "If this is a private window, open a normal one. Otherwise use Chrome, Edge or Firefox.",
    sentence: "This browser doesn’t support the background service that delivers notifications.",
  },
  no_push_api: {
    action: "On an iPhone or iPad, add DataConnect to the Home Screen and open it from there. Otherwise use Chrome, Edge or Firefox.",
    sentence: "This browser can’t receive notifications from DataConnect.",
  },
  no_notification_api: {
    action: "Use Chrome, Edge or Firefox, or the installed DataConnect app.",
    sentence: "This browser can’t show notifications.",
  },
  permission_denied: {
    action: "Allow notifications for DataConnect in this browser’s site settings, then check again.",
    sentence: "This browser is blocking notifications from DataConnect.",
  },
  no_encryption_key: {
    action: "Add a credential encryption key to the server’s configuration and restart it. The server then makes its own notification keys.",
    sentence: "Notifications are off because this server has no encryption key to keep their keys safe.",
    setting: ENCRYPTION_KEY_SETTING,
  },
  incomplete_override: {
    action: "Set both notification keys in the server’s configuration, or remove both so the server uses its own, then restart it.",
    sentence: "Notifications are off because the server’s configuration has only one of its two notification keys.",
    setting: "PDPP_WEB_PUSH_VAPID_PUBLIC_KEY and PDPP_WEB_PUSH_VAPID_PRIVATE_KEY",
  },
  stored_keys_unreadable: {
    action: "Check that the server still has the credential encryption key it was set up with, then restart it.",
    sentence: "Notifications are off because the server can’t read its saved notification keys.",
    setting: ENCRYPTION_KEY_SETTING,
  },
  not_configured: {
    action: "Add a credential encryption key to the server’s configuration and restart it.",
    sentence: "Notifications are off because this server has no notification keys.",
    setting: ENCRYPTION_KEY_SETTING,
  },
};

export function describeWebPushUnavailable(cause: WebPushUnavailableCause): UnavailableCopy {
  return COPY[cause];
}
