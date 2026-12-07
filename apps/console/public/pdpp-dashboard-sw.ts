// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

interface DashboardPayload {
  type: string;
  [key: string]: unknown;
}

interface DashboardClient {
  focus: () => Promise<unknown>;
  navigate: (url: string) => Promise<{ url: string } | null>;
  url: string;
}

interface DashboardClients {
  claim: () => Promise<unknown>;
  matchAll: (options: { includeUncontrolled: boolean; type: "window" }) => Promise<DashboardClient[]>;
  openWindow: (url: string) => Promise<unknown>;
}

interface DashboardRegistration {
  showNotification: (
    title: string,
    options: { body: string; data: { url: string }; renotify: boolean; tag: string }
  ) => Promise<void>;
}

interface DashboardPushEvent extends Event {
  data: { json: () => unknown } | null;
  waitUntil: (promise: Promise<unknown>) => void;
}

interface DashboardLifecycleEvent extends Event {
  waitUntil: (promise: Promise<unknown>) => void;
}

interface DashboardNotificationClickEvent extends Event {
  notification: { close: () => void; data: unknown };
  waitUntil: (promise: Promise<unknown>) => void;
}

interface Window {
  clients: DashboardClients;
  registration: DashboardRegistration;
  skipWaiting: () => void;
}

const dashboardWindow: Window = self;

const PDPP_KNOWN_PUSH_TYPES = new Set([
  "pdpp.assistance_requested",
  "pdpp.escalation",
  "pdpp.pending_interaction",
  "pdpp.test_notification",
]);
// Clean owner-route topology (redesign-owner-console-product-experience §10.B):
// the console owner control plane serves clean top-level nouns off root. The
// test notification lands on the overview; run notifications land on Syncs.
const PDPP_TEST_NOTIFICATION_URL = "/";
const PDPP_RUNS_URL = "/sync-history";
// Clean owner-route prefixes the SW will click through to.
const PDPP_ALLOWED_URL_PREFIXES = [
  "/data-sources",
  "/sources",
  PDPP_RUNS_URL,
  "/activity",
  "/explore",
  "/apps",
  "/connect-an-app",
  "/connect",
  "/notifications",
  "/schedules",
  "/server-checks",
  "/deployment",
  "/device-exporters",
  "/webhooks",
  "/event-subscriptions",
  "/search",
  "/stream-playground",
];

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  if (!isDashboardLifecycleEvent(event)) {
    return;
  }
  event.waitUntil(self.clients.claim());
});

function isDashboardLifecycleEvent(event: Event): event is DashboardLifecycleEvent {
  return "waitUntil" in event && typeof event.waitUntil === "function";
}

function isDashboardPushEvent(event: Event): event is DashboardPushEvent {
  return "data" in event && "waitUntil" in event && typeof event.waitUntil === "function";
}

function isDashboardNotificationClickEvent(event: Event): event is DashboardNotificationClickEvent {
  return "notification" in event && "waitUntil" in event && typeof event.waitUntil === "function";
}

function pdppDefaultFallbackUrl(type: string): string {
  return type === "pdpp.test_notification" ? PDPP_TEST_NOTIFICATION_URL : PDPP_RUNS_URL;
}

function pdppDefaultTag(payload: DashboardPayload): string {
  if (payload.type === "pdpp.test_notification") {
    const suffix = typeof payload.timestamp === "string" ? payload.timestamp : Date.now();
    return `pdpp-test-notification-${suffix}`;
  }
  // Escalation tag is per-connector + reason so deduplication collapses
  // repeated pushes for the same human-required state into one notification.
  // The scheduler already emits at most one escalation per streak, but the
  // service-worker tag provides a second dedup layer at the OS level.
  if (payload.type === "pdpp.escalation") {
    const connName = typeof payload.connector_display_name === "string" ? payload.connector_display_name : "connector";
    const reason = typeof payload.escalation_reason === "string" ? payload.escalation_reason : "escalation";
    return `pdpp-escalation-${connName}-${reason}`;
  }
  if (typeof payload.assistance_request_id === "string") {
    return `pdpp-${payload.assistance_request_id}`;
  }
  if (typeof payload.interaction_id === "string") {
    return `pdpp-${payload.interaction_id}`;
  }
  return "pdpp-pending-interaction";
}

function pdppDefaultTitle(type: string): string {
  return type === "pdpp.test_notification" ? "DataConnect" : "DataConnect needs you";
}

function pdppDefaultBody(type: string): string {
  return type === "pdpp.test_notification"
    ? "This is a test. Notifications work on this device."
    : "Open DataConnect to see what it needs.";
}

// Apps and Activity used to live at /grants and /audit. A notification stored before the move, or sent by a
// server that has not been updated yet, still carries the old address: open the page at its present address.
const PDPP_LEGACY_URL_PREFIXES: readonly (readonly [string, string])[] = [
  ["/grants", "/apps"],
  ["/audit", "/activity"],
  ["/syncs", PDPP_RUNS_URL],
];
const PDPP_URL_PATH_END = /[?#]/;
const PDPP_ENCODED_SEPARATORS = /%(?:2f|5c)/i;
const PDPP_GRANT_REVOKE_PATH = /^\/grants\/[^/]+\/revoke$/;

function pdppPathOf(url: string): string {
  return url.split(PDPP_URL_PATH_END, 1)[0] ?? "";
}

function pdppCurrentDashboardPath(path: string): string {
  // `/grants/<id>/revoke` is the server's protocol address, not a page, so it is not carried over.
  if (PDPP_GRANT_REVOKE_PATH.test(path)) {
    return path;
  }
  for (const [legacy, current] of PDPP_LEGACY_URL_PREFIXES) {
    if (path === legacy || path.startsWith(`${legacy}/`)) {
      return `${current}${path.slice(legacy.length)}`;
    }
  }
  return path;
}

function pdppAllowedDashboardUrl(rawUrl: unknown): URL | null {
  if (typeof rawUrl !== "string" || !rawUrl.startsWith("/")) {
    return null;
  }
  const origin = dashboardWindow.location.origin;
  let url: URL;
  try {
    url = new URL(rawUrl, origin);
  } catch {
    return null;
  }
  if (url.origin !== origin || url.pathname !== pdppPathOf(rawUrl) || PDPP_ENCODED_SEPARATORS.test(url.pathname)) {
    return null;
  }
  const path = pdppCurrentDashboardPath(url.pathname);
  if (path !== "/" && !PDPP_ALLOWED_URL_PREFIXES.some((prefix) => path === prefix || path.startsWith(`${prefix}/`))) {
    return null;
  }
  url.pathname = path;
  return url;
}

self.addEventListener("push", (event) => {
  if (!isDashboardPushEvent(event)) {
    return;
  }
  event.waitUntil(
    (async () => {
      let payload: DashboardPayload = { type: "" };
      try {
        const parsed: unknown = event.data ? event.data.json() : {};
        if (typeof parsed === "object" && parsed !== null) {
          payload = parsed as DashboardPayload;
        }
      } catch {
        payload = { type: "" };
      }
      if (!PDPP_KNOWN_PUSH_TYPES.has(payload.type)) {
        return;
      }
      const fallbackUrl = pdppDefaultFallbackUrl(payload.type);
      const targetUrl = pdppAllowedDashboardUrl(payload.url);
      const storedUrl = targetUrl ? `${targetUrl.pathname}${targetUrl.search}${targetUrl.hash}` : fallbackUrl;
      const title = typeof payload.title === "string" ? payload.title : pdppDefaultTitle(payload.type);
      const body = typeof payload.body === "string" ? payload.body : pdppDefaultBody(payload.type);
      const isTestNotification = payload.type === "pdpp.test_notification";
      await self.registration.showNotification(title, {
        body,
        data: { url: storedUrl },
        renotify: isTestNotification,
        tag: pdppDefaultTag(payload),
      });
    })()
  );
});

// This worker trusts the address declared by its own server, not the notification.
async function pdppCurrentWebOrigin(origin: string): Promise<string> {
  try {
    const response = await fetch(new URL("/_ref/web-push/config", origin).href, {
      cache: "no-store",
      credentials: "same-origin",
      redirect: "error",
      signal: AbortSignal.timeout(1500),
    });
    if (!response.ok) {
      return origin;
    }
    const config: unknown = await response.json();
    if (typeof config !== "object" || config === null || !("current_web_origin" in config)) {
      return origin;
    }
    const candidate = config.current_web_origin;
    if (typeof candidate !== "string") {
      return origin;
    }
    const url = new URL(candidate);
    return url.protocol === "https:" && candidate === url.origin ? candidate : origin;
  } catch {
    return origin;
  }
}

const dashboardClicks = new Map<string, Promise<void>>();
let recentCrossOriginOpen: { url: string; expiresAt: number } | undefined;

async function pdppFocusWindow(url: URL): Promise<boolean> {
  const windows = await self.clients.matchAll({ includeUncontrolled: true, type: "window" }).catch(() => []);
  for (const client of windows) {
    try {
      if (new URL(client.url).origin !== url.origin || !("focus" in client)) {
        continue;
      }
      // biome-ignore lint/performance/noAwaitInLoops: Try the next tab only if focusing this one fails.
      await client.focus();
      if (client.url === url.href) {
        return true;
      }
      if ("navigate" in client) {
        // biome-ignore lint/performance/noAwaitInLoops: Only reuse a tab if it reaches this exact URL.
        const navigated = await client.navigate(url.href);
        if (navigated?.url === url.href) {
          return true;
        }
      }
    } catch {
      // The tab can disappear between enumeration and focus.
    }
  }
  return false;
}

async function pdppOpenDashboard(path: string, workerOrigin: string): Promise<void> {
  const currentOrigin = await pdppCurrentWebOrigin(workerOrigin);
  const url = new URL(path, currentOrigin);
  if (await pdppFocusWindow(url)) {
    return;
  }
  const moved = currentOrigin !== workerOrigin;
  // A moved-origin window may not be enumerable by the old service worker.
  // Avoid a duplicate during a quick second tap without blocking a later tap.
  if (moved && recentCrossOriginOpen?.url === url.href && recentCrossOriginOpen.expiresAt > Date.now()) {
    return;
  }
  try {
    await self.clients.openWindow(url.href);
    if (moved) {
      recentCrossOriginOpen = { url: url.href, expiresAt: Date.now() + 1500 };
    }
  } catch {
    if (!(await pdppFocusWindow(url)) && moved) {
      await pdppFocusWindow(new URL(path, workerOrigin));
    }
  }
}

self.addEventListener("notificationclick", (event) => {
  if (!isDashboardNotificationClickEvent(event)) {
    return;
  }
  event.notification.close();
  const notificationData = event.notification.data;
  const targetUrl = pdppAllowedDashboardUrl(
    typeof notificationData === "object" && notificationData !== null && "url" in notificationData
      ? notificationData.url
      : null
  );
  const path = targetUrl ? `${targetUrl.pathname}${targetUrl.search}${targetUrl.hash}` : PDPP_RUNS_URL;
  let pending = dashboardClicks.get(path);
  if (!pending) {
    pending = pdppOpenDashboard(path, dashboardWindow.location.origin).finally(() => {
      dashboardClicks.delete(path);
    });
    dashboardClicks.set(path, pending);
  }
  event.waitUntil(pending);
});
