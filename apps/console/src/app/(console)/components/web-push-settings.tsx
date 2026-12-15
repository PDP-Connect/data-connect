"use client";
import { labelOwnerSession } from "@pdpp/display";
import { personDateTime, TIME_NOT_AVAILABLE } from "@pdpp/display/date-words";
import { countWords } from "@pdpp/display/plain-words";
import { needsYouOf } from "@pdpp/display/standing-words";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { Button, buttonClass } from "./button.tsx";
import { useEffect, useReducer, useState, useSyncExternalStore } from "react";
import type { WebPushConfig, WebPushSubscriptionSummary } from "../lib/ref-client.ts";
import {
  type DeviceCapabilities,
  describeWebPushUnavailable,
  isServerCause,
  type WebPushUnavailableCause,
  webPushUnavailableCause,
} from "../lib/web-push-availability.ts";
import { BoundedLoading } from "./bounded-loading.tsx";
import { canOfferSyncNotifications, SYNC_NOTIFICATION_OFFER_KEY } from "./sync-notification-offer.ts";
import type { PersonZone } from "../history/day-cut.ts";
import { usePersonDate } from "../history/person-date-context.tsx";
import { deviceNameWithDates, webPushDeviceDates } from "./web-push-device-dates.ts";

type SwState = "registered" | "absent" | "unknown" | "unsupported";

// The runtime state for *this* browser/device: what the browser supports, the
// notification permission, the service-worker registration, and the active push
// endpoint, plus the human-readable status line. These all change together as
// the async inspection settles and as the owner enables/disables this device,
// so they live in one reducer (atomic transitions, no cascading re-renders).
// Whether notifications can work here is not stored: it is derived from this
// state and the server config by webPushUnavailableCause on every render.
interface DeviceState {
  capabilities: DeviceCapabilities | null;
  endpoint: string | null;
  permission: NotificationPermission | "unknown";
  status: string;
  swState: SwState;
}

type DeviceAction =
  | {
      type: "supportDetected";
      capabilities: DeviceCapabilities;
      permission: NotificationPermission | "unknown";
      status: string;
    }
  | { type: "swState"; swState: SwState; status?: string }
  | { type: "subscribed"; endpoint: string; status: string }
  | { type: "disabled"; status: string }
  | { type: "endpoint"; endpoint: string | null }
  | { type: "permission"; permission: NotificationPermission | "unknown" }
  | { type: "status"; status: string };

function deviceReducer(state: DeviceState, action: DeviceAction): DeviceState {
  switch (action.type) {
    case "supportDetected":
      return { ...state, capabilities: action.capabilities, permission: action.permission, status: action.status };
    case "swState":
      return action.status === undefined
        ? { ...state, swState: action.swState }
        : { ...state, status: action.status, swState: action.swState };
    case "subscribed":
      return { ...state, endpoint: action.endpoint, status: action.status };
    case "disabled":
      return { ...state, endpoint: null, status: action.status };
    case "endpoint":
      return { ...state, endpoint: action.endpoint };
    case "permission":
      return { ...state, permission: action.permission };
    case "status":
      return { ...state, status: action.status };
    default:
      return state;
  }
}

const INITIAL_DEVICE_STATE: DeviceState = {
  capabilities: null,
  endpoint: null,
  permission: "unknown",
  status: "Checking this browser…",
  swState: "unknown",
};

function urlBase64ToUint8Array(base64String: string) {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const rawData = window.atob(base64);
  return Uint8Array.from([...rawData].map((char) => char.charCodeAt(0)));
}

// Each row in the diagnostic checklist. Unknown state means indeterminate,
// so the owner can distinguish "checked and fine" from "could not tell here".
type DiagnosticState = "ok" | "warn" | "fail" | "unknown";
interface DiagnosticRow {
  detail: string;
  label: string;
  state: DiagnosticState;
}

interface DeviceStatus {
  detail: string;
  title: string;
}

interface SetupStep {
  detail: string;
  label: string;
  state: DiagnosticState;
}

// Practice pages show a cause without a real browser behind them.
const PRACTICE_CAUSES: Readonly<Record<string, WebPushUnavailableCause>> = {
  blocked: "permission_denied",
  insecure: "insecure_context",
  unsupported: "no_push_api",
};

function readDeviceCapabilities(): DeviceCapabilities {
  return {
    hasNotificationApi: "Notification" in window,
    hasPushManager: "PushManager" in window,
    hasServiceWorker: "serviceWorker" in navigator,
    isSecureContext: window.isSecureContext,
  };
}

/**
 * Effect-mount subscription probe: registers the service worker, updates it
 * (best-effort), and surfaces the existing push subscription if one exists.
 * `isCancelled` is checked after every await so a fast unmount (config
 * change, navigation) never dispatches into a stale effect.
 */
async function detectExistingSubscription(dispatch: (action: DeviceAction) => void, isCancelled: () => boolean) {
  try {
    const registration = await navigator.serviceWorker.getRegistration("/");
    if (isCancelled()) {
      return;
    }
    try {
      await registration?.update();
    } catch {
      // Update check failing is not fatal to inspecting the existing subscription.
    }
    const existing = await registration?.pushManager.getSubscription();
    if (isCancelled()) {
      return;
    }
    if (existing) {
      dispatch({ endpoint: existing.endpoint, status: "Web Push is enabled for this browser.", type: "subscribed" });
    }
    dispatch({ swState: registration ? "registered" : "absent", type: "swState" });
  } catch {
    if (!isCancelled()) {
      dispatch({
        status: "Could not inspect this browser’s Web Push subscription.",
        swState: "unknown",
        type: "swState",
      });
    }
  }
}

function diagnosticMarker(state: DiagnosticState) {
  if (state === "ok") {
    return "[ok]";
  }
  if (state === "warn") {
    return "[!]";
  }
  if (state === "fail") {
    return "[x]";
  }
  return "[?]";
}

function hasWindowFeature(feature: string) {
  return typeof window !== "undefined" && feature in window;
}

function hasNavigatorFeature(feature: string) {
  return typeof navigator !== "undefined" && feature in navigator;
}

async function webPushResponseError(response: Response, fallbackAction: string) {
  let detail: string | null;
  try {
    const body = (await response.json()) as { error?: { code?: string; message?: string }; message?: string };
    detail = body.error?.message || body.message || body.error?.code || null;
  } catch {
    detail = null;
  }
  return new Error(detail ? `${fallbackAction}: ${detail}` : `${fallbackAction} (${response.status})`);
}

function diagnosticToneClass(state: DiagnosticState) {
  if (state === "ok") {
    return "text-muted-foreground";
  }
  if (state === "warn") {
    return "text-attention";
  }
  if (state === "fail") {
    return "text-destructive";
  }
  return "text-muted-foreground";
}

function setupStepToneClass(state: DiagnosticState) {
  if (state === "ok") {
    return "border-border bg-muted/40 text-foreground";
  }
  if (state === "fail") {
    return "border-destructive bg-muted/40 text-foreground";
  }
  if (state === "warn") {
    return "border-border bg-muted/40 text-foreground";
  }
  return "border-border bg-muted/40 text-foreground";
}

function secureContextRow(): DiagnosticRow {
  if (typeof window === "undefined") {
    return { detail: "Server-rendered", label: "Secure context (HTTPS/localhost)", state: "unknown" };
  }
  if (window.isSecureContext) {
    return { detail: window.location.origin, label: "Secure context (HTTPS/localhost)", state: "ok" };
  }
  return {
    detail: "This page is not on a secure address. Notifications need one.",
    label: "Secure context (HTTPS/localhost)",
    state: "fail",
  };
}

function featureRow(label: string, present: boolean, presentDetail: string, missingDetail: string): DiagnosticRow {
  return present ? { detail: presentDetail, label, state: "ok" } : { detail: missingDetail, label, state: "fail" };
}

function vapidRow(cause: WebPushUnavailableCause | null): DiagnosticRow {
  if (!isServerCause(cause)) {
    return {
      detail: "/_ref/web-push/config reports enabled",
      label: "Server VAPID keys configured",
      state: "ok",
    };
  }
  return {
    detail: describeWebPushUnavailable(cause).sentence,
    label: "Server VAPID keys configured",
    state: "fail",
  };
}

function swRow(swState: "registered" | "absent" | "unknown" | "unsupported"): DiagnosticRow {
  const label = "Service worker registered";
  if (swState === "registered") {
    return { detail: "The DataConnect service worker controls /.", label, state: "ok" };
  }
  if (swState === "absent") {
    return { detail: "Not registered yet - use Turn on notifications.", label, state: "warn" };
  }
  if (swState === "unsupported") {
    return { detail: "Browser lacks serviceWorker.", label, state: "fail" };
  }
  return { detail: "Could not inspect registration.", label, state: "unknown" };
}

function permissionRow(permission: NotificationPermission | "unknown"): DiagnosticRow {
  const label = "Notification permission granted";
  if (permission === "granted") {
    return { detail: 'Notification.permission === "granted"', label, state: "ok" };
  }
  if (permission === "denied") {
    return {
      detail: "Notifications are blocked in this browser. Change the browser or system settings to allow them. Code: Notification.permission = denied",
      label,
      state: "fail",
    };
  }
  if (permission === "default") {
    return {
      detail: "Permission has not been requested on this device - use Turn on notifications.",
      label,
      state: "warn",
    };
  }
  return { detail: "Notification API not available.", label, state: "unknown" };
}

function browserSubscriptionRow(endpoint: string | null, matchesThisBrowser: boolean): DiagnosticRow {
  const label = "Browser push subscription active";
  if (!endpoint) {
    return {
      detail:
        "This device is not set up for notifications. Use Turn on notifications. Installing the app alone does not set it up.",
      label,
      state: "warn",
    };
  }
  if (matchesThisBrowser) {
    return { detail: "The server knows this browser.", label, state: "ok" };
  }
  return {
    detail:
      "This browser is signed up, but the server does not know it. Use Turn on notifications to sign it up again.",
    label,
    state: "warn",
  };
}

function deliveryHealthRow(lastSubscription: WebPushSubscriptionSummary | undefined, when: (at: string | null | undefined) => string): DiagnosticRow {
  const label = "Last delivery health";
  if (lastSubscription?.last_failure_reason) {
    return {
      detail: `Most recent failure: ${lastSubscription.last_failure_reason} (${when(lastSubscription.last_failure_at)}). Use Turn on notifications on the affected device to re-subscribe.`,
      label,
      state: "warn",
    };
  }
  if (lastSubscription?.last_success_at) {
    return { detail: `Last success: ${when(lastSubscription.last_success_at)}.`, label, state: "ok" };
  }
  return { detail: "No delivery attempt recorded yet.", label, state: "unknown" };
}

function deviceStatus({
  unavailable,
  permission,
  endpoint,
  matchesThisBrowser,
  swState,
}: {
  unavailable: WebPushUnavailableCause | null;
  permission: NotificationPermission | "unknown";
  endpoint: string | null;
  matchesThisBrowser: boolean;
  swState: "registered" | "absent" | "unknown" | "unsupported";
}): DeviceStatus {
  if (unavailable) {
    const copy = describeWebPushUnavailable(unavailable);
    return { detail: copy.action, title: copy.sentence };
  }
  if (permission === "unknown" && swState === "unknown") {
    return {
      detail: "Inspecting browser permission and subscription state.",
      title: "Checking this device…",
    };
  }
  if (permission === "denied") {
    return {
      detail: "Change browser or OS notification settings, then return here and enable this device.",
      title: "Notifications are blocked for this browser.",
    };
  }
  if (matchesThisBrowser) {
    return {
      detail: "Pending connector interactions can send browser notifications to this browser or installed app.",
      title: "This device is subscribed.",
    };
  }
  if (endpoint) {
    return {
      detail: "Turn on notifications again to repair the server-side subscription.",
      title: "Notifications are not on for this browser.",
    };
  }
  if (permission === "granted") {
    return {
      detail: "Turn on notifications once so DataConnect can send alerts here.",
      title: "Notifications are allowed, but this device is not subscribed.",
    };
  }
  return {
    detail: "Installing the PWA only adds the app icon. You still need to enable notifications from this device.",
    title: "This device is not subscribed yet.",
  };
}

// One sentence for the cause and one for what the owner can do, with a link
// when the fix is a page in this app.
function UnavailableNotice({ cause }: { cause: WebPushUnavailableCause }) {
  const copy = describeWebPushUnavailable(cause);
  return (
    <p className="rr-g-text-body text-muted-foreground">
      {copy.sentence}{" "}
      {copy.href ? <a className="underline" href={copy.href}>{copy.action}</a> : copy.action}
    </p>
  );
}

export function receivingDeviceLabel(subscription: Pick<WebPushSubscriptionSummary, "endpoint" | "device_label" | "user_agent">, currentEndpoint: string | null): string {
  if (subscription.endpoint === currentEndpoint) return "This device";
  const label = subscription.device_label?.trim() || "Another device";
  return subscription.user_agent ? `${label} · ${labelOwnerSession(subscription.user_agent)}` : label;
}

export function isCurrentBrowserSubscriptionRegistered(
  endpoint: string | null,
  subscriptions: WebPushSubscriptionSummary[]
): boolean {
  return endpoint ? subscriptions.some((subscription) => subscription.endpoint === endpoint && !subscription.revoked_at) : false;
}

function buildSetupSteps({
  unavailable,
  permission,
  endpoint,
  matchesThisBrowser,
  testStatus,
}: {
  unavailable: WebPushUnavailableCause | null;
  permission: NotificationPermission | "unknown";
  endpoint: string | null;
  matchesThisBrowser: boolean;
  testStatus: string | null;
}): SetupStep[] {
  const testNotificationAccepted = isTestNotificationAccepted(testStatus);

  return [
    {
      detail: "This page configures notifications only for the browser or installed app you are using right now.",
      label: "Open the right device",
      state: "ok",
    },
    {
      detail: setupPermissionDetail(permission),
      label: "Allow notifications",
      state: setupPermissionState(permission, unavailable),
    },
    {
      detail: setupSubscriptionDetail({ endpoint, matchesThisBrowser }),
      label: "Subscribe this device",
      state: setupSubscriptionState({ matchesThisBrowser, unavailable }),
    },
    {
      detail: testNotificationAccepted
        ? "The service accepted the test. Only the device can confirm that it showed."
        : "Use Send test notification after this device is subscribed.",
      label: "Send a test",
      state: setupTestState({ matchesThisBrowser, testNotificationAccepted }),
    },
  ];
}

function setupPermissionState(
  permission: NotificationPermission | "unknown",
  unavailable: WebPushUnavailableCause | null
): DiagnosticState {
  if (permission === "granted") {
    return "ok";
  }
  if (permission === "denied" || unavailable) {
    return "fail";
  }
  return "warn";
}

function setupPermissionDetail(permission: NotificationPermission | "unknown"): string {
  if (permission === "granted") {
    return "Browser permission is granted.";
  }
  if (permission === "denied") {
    return "Browser or OS settings currently block notifications.";
  }
  return "Tap Turn on notifications and approve the browser prompt.";
}

function setupSubscriptionState({
  matchesThisBrowser,
  unavailable,
}: {
  matchesThisBrowser: boolean;
  unavailable: WebPushUnavailableCause | null;
}): DiagnosticState {
  if (matchesThisBrowser) {
    return "ok";
  }
  if (unavailable) {
    return "fail";
  }
  return "warn";
}

function setupSubscriptionDetail({
  endpoint,
  matchesThisBrowser,
}: {
  endpoint: string | null;
  matchesThisBrowser: boolean;
}): string {
  if (matchesThisBrowser) {
    return "The server recognizes this browser’s push subscription.";
  }
  if (endpoint) {
    return "The browser has a local subscription, but the server needs it re-registered.";
  }
  return "A PWA install is not enough; this step creates the push subscription.";
}

function setupTestState({
  matchesThisBrowser,
  testNotificationAccepted,
}: {
  matchesThisBrowser: boolean;
  testNotificationAccepted: boolean;
}): DiagnosticState {
  if (testNotificationAccepted || matchesThisBrowser) {
    return "unknown";
  }
  return "warn";
}

function isTestNotificationAccepted(testStatus: string | null): boolean {
  return (
    testStatus?.startsWith("Test notification sent") === true ||
    testStatus?.startsWith("Test notification delivered") === true
  );
}

function buildDiagnostics({
  unavailable,
  swState,
  permission,
  endpoint,
  matchesThisBrowser,
  subscriptions,
  lastSubscription,
  when,
}: {
  unavailable: WebPushUnavailableCause | null;
  swState: "registered" | "absent" | "unknown" | "unsupported";
  permission: NotificationPermission | "unknown";
  endpoint: string | null;
  matchesThisBrowser: boolean;
  subscriptions: WebPushSubscriptionSummary[];
  lastSubscription: WebPushSubscriptionSummary | undefined;
  /** A server time as the person's own date; the time is not available before the page knows the person's clock. */
  when: (at: string | null | undefined) => string;
}): DiagnosticRow[] {
  return [
    secureContextRow(),
    featureRow(
      "Service Worker API available",
      hasNavigatorFeature("serviceWorker"),
      "navigator.serviceWorker present",
      "Browser does not expose serviceWorker."
    ),
    featureRow(
      "Push API (PushManager) available",
      hasWindowFeature("PushManager"),
      "window.PushManager present",
      "Browser does not expose PushManager."
    ),
    featureRow(
      "Notification API available",
      hasWindowFeature("Notification"),
      "window.Notification present",
      "Browser does not expose Notification."
    ),
    vapidRow(unavailable),
    swRow(swState),
    permissionRow(permission),
    browserSubscriptionRow(endpoint, matchesThisBrowser),
    {
      detail:
        subscriptions.length > 0
          ? `${subscriptions.length} saved across your devices.`
          : "The server has no notification devices for you yet.",
      label: "Notification devices the server has for you",
      state: subscriptions.length > 0 ? "ok" : "warn",
    },
    deliveryHealthRow(lastSubscription, when),
  ];
}

// Collapsible per-precondition checklist. Presentational: the parent owns the
// device state and re-inspection, this only renders the rows and the toggle.
function DiagnosticsDisclosure({
  diagnostics,
  expanded,
  onToggle,
}: {
  diagnostics: DiagnosticRow[];
  expanded: boolean;
  onToggle: () => void;
}) {
  return (
    <div className="mt-4 border-border/60 border-t pt-3">
      <button
        aria-controls="web-push-diagnostics"
        aria-expanded={expanded}
        className="pdpp-caption text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
        onClick={onToggle}
        type="button"
      >
        {expanded ? "Hide diagnostics" : "Show diagnostics"}
      </button>
      {expanded ? (
        <ul aria-label="Web Push diagnostics" className="mt-3 space-y-1.5" id="web-push-diagnostics">
          {diagnostics.map((row) => (
            <li className="pdpp-caption flex items-start gap-2" key={row.label}>
              <span
                aria-hidden="true"
                className={`inline-block w-10 shrink-0 font-mono ${diagnosticToneClass(row.state)}`}
              >
                {diagnosticMarker(row.state)}
              </span>
              <span className="min-w-0">
                <span className="font-medium text-foreground">{row.label}</span>
                <span className="ml-2 text-muted-foreground">{row.detail}</span>
              </span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

const noBrowserOrigin = () => null;
const readBrowserOrigin = () => window.location.origin;

function earlierAddress(webOrigin: string | null | undefined, currentOrigin: string | null): boolean {
  return Boolean(webOrigin && currentOrigin && webOrigin !== currentOrigin);
}
const subscribeBrowser = () => () => {};
// Whether the sync-wait offer was already made before this page load. Read once
// and kept, so the offer stays on screen for the visit that records it.
let syncOfferMadeBeforeLoad: boolean | undefined;
function readSyncOfferMadeBeforeLoad(): boolean {
  if (syncOfferMadeBeforeLoad === undefined) {
    try {
      syncOfferMadeBeforeLoad = localStorage.getItem(SYNC_NOTIFICATION_OFFER_KEY) !== null;
    } catch {
      // If remembering the choice is unavailable, do not offer it at all.
      syncOfferMadeBeforeLoad = true;
    }
  }
  return syncOfferMadeBeforeLoad;
}
const syncOfferMadeOnServer = () => true;

export function WebPushSettings({
  config,
  subscriptions,
  plain = false,
  offerOnWait = false,
  practice,
  deviceZone = 0,
  deviceNow,
}: {
  plain?: boolean;
  offerOnWait?: boolean;
  practice?: string;
  deviceZone?: PersonZone;
  deviceNow?: number;
  config: WebPushConfig;
  subscriptions: WebPushSubscriptionSummary[];
}) {
  const browserOrigin = useSyncExternalStore(subscribeBrowser, readBrowserOrigin, noBrowserOrigin);
  const configuredOrigin = config.current_web_origin ? URL.parse(config.current_web_origin) : null;
  const currentOrigin = configuredOrigin?.protocol === "https:" ? configuredOrigin.origin : browserOrigin;
  const browserAgent = useSyncExternalStore(subscribeBrowser, () => navigator.userAgent, () => "");
  const [currentSubscriptions, setCurrentSubscriptions] = useState(subscriptions);
  // The clock the device dates are computed against: the page's read until a
  // client refresh replaces it with that refresh's server time, read with the
  // new list. Dates then move with the data instead of staying frozen at the
  // first render's read, and render never calls Date.now() itself.
  const [refreshedNow, setRefreshedNow] = useState<number | null>(null);
  const now = refreshedNow ?? deviceNow;
  const { language } = usePersonDate();
  const [device, dispatch] = useReducer(deviceReducer, INITIAL_DEVICE_STATE);
  const { capabilities, status, endpoint, permission, swState } = device;
  const unavailable = practice
    ? (PRACTICE_CAUSES[practice] ?? null)
    : webPushUnavailableCause({ config, device: capabilities, permission });
  const [busy, setBusy] = useState(false);
  const [testStatus, setTestStatus] = useState<string | null>(null);
  const [showDetails, setShowDetails] = useState(false);
  const [confirmingEndpoint, setConfirmingEndpoint] = useState<string | null>(null);
  const [pendingLocalCleanup, setPendingLocalCleanup] = useState<string | null>(null);
  const [removedEndpoints, setRemovedEndpoints] = useState<string[]>([]);

  async function refreshSubscriptions() {
    try {
      const response = await fetch("/_ref/web-push/subscriptions", {
        credentials: "same-origin",
        headers: { Accept: "application/json" },
        method: "GET",
      });
      if (!response.ok) {
        throw await webPushResponseError(response, "Refresh device list failed");
      }
      const body = (await response.json()) as { data?: unknown };
      if (!Array.isArray(body.data)) {
        throw new Error("Device list response was not valid.");
      }
      // Date rows against the server's own clock, which this response's Date
      // header carries: the browser's wall clock can lag the server, putting a
      // just-stamped last_used_at in the browser's future and hiding the label.
      // An absent or unparsable header falls back to the browser clock.
      const serverClock = Date.parse(response.headers.get("Date") ?? "");
      // HTTP Date has whole-second precision; include valid activity in that second.
      setRefreshedNow(Number.isFinite(serverClock) ? serverClock + 999 : Date.now());
      setCurrentSubscriptions(body.data as WebPushSubscriptionSummary[]);
    } catch {
      dispatch({ status: "The device list could not be refreshed.", type: "status" });
    }
  }

  async function refreshSubscriptionState() {
    if (!hasNavigatorFeature("serviceWorker")) {
      dispatch({ swState: "unsupported", type: "swState" });
      return;
    }
    try {
      const registration = await navigator.serviceWorker.getRegistration("/");
      await registration?.update().catch(() => undefined);
      dispatch({ swState: registration ? "registered" : "absent", type: "swState" });
      const existing = await registration?.pushManager.getSubscription();
      dispatch({ endpoint: existing?.endpoint ?? null, type: "endpoint" });
    } catch {
      dispatch({ swState: "unknown", type: "swState" });
    }
  }

  useEffect(() => {
    if (practice) return;
    const detected = readDeviceCapabilities();
    const detectedPermission = detected.hasNotificationApi ? Notification.permission : "unknown";
    const cause = webPushUnavailableCause({ config, device: detected, permission: detectedPermission });
    dispatch({
      capabilities: detected,
      permission: detectedPermission,
      status: cause ? "Unavailable" : `Permission: ${detectedPermission}`,
      type: "supportDetected",
    });
    if (cause) {
      return;
    }
    let cancelled = false;
    detectExistingSubscription(dispatch, () => cancelled);
    return () => {
      cancelled = true;
    };
  }, [config, practice]);

  async function enable() {
    if (!config.public_key) {
      return;
    }
    setBusy(true);
    setTestStatus(null);
    try {
      // Ask in the button gesture, before any asynchronous worker registration.
      const result = Notification.permission === "granted" ? "granted" : await Notification.requestPermission();
      dispatch({ permission: result, type: "permission" });
      if (result !== "granted") {
        dispatch({
          status:
            result === "denied"
              ? "Permission denied. Enable notifications in browser settings."
              : "Permission was not granted.",
          type: "status",
        });
        return;
      }
      const registration = await navigator.serviceWorker.register("/pdpp-dashboard-sw.js");
      dispatch({ swState: "registered", type: "swState" });
      const subscription =
        (await registration.pushManager.getSubscription()) ??
        (await registration.pushManager.subscribe({
          applicationServerKey: urlBase64ToUint8Array(config.public_key),
          userVisibleOnly: true,
        }));
      const response = await fetch("/_ref/web-push/subscriptions", {
        body: JSON.stringify({
          device_label: "DataConnect browser",
          platform: navigator.platform || null,
          subscription: subscription.toJSON(),
        }),
        credentials: "same-origin",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        method: "POST",
      });
      if (!response.ok) {
        throw await webPushResponseError(response, "Subscription failed");
      }
      dispatch({
        endpoint: subscription.endpoint,
        status: "Web Push is enabled for this browser.",
        type: "subscribed",
      });
      await refreshSubscriptions();
    } catch (err) {
      dispatch({ status: err instanceof Error ? err.message : "Failed to enable Web Push.", type: "status" });
    } finally {
      setBusy(false);
    }
  }

  async function sendTest() {
    setBusy(true);
    setTestStatus("Sending test notification…");
    try {
      const response = await fetch("/_ref/web-push/test", {
        credentials: "same-origin",
        headers: { Accept: "application/json" },
        method: "POST",
      });
      if (!response.ok) {
        throw await webPushResponseError(response, "Test notification failed");
      }
      const body = (await response.json()) as {
        attempted?: number;
        failed?: boolean;
        sent?: number;
        unavailable?: boolean;
      };
      const sent = body.sent ?? 0;
      if (body.unavailable) {
        setTestStatus("Web Push is unavailable on the server.");
      } else if (sent > 0) {
        setTestStatus(`Test notification sent to ${countWords(sent, { one: "subscription", other: "subscriptions" }, language)}.`);
      } else if (body.failed) {
        setTestStatus("Push provider did not accept the test notification. Re-enable Web Push for this browser.");
      } else if ((body.attempted ?? 0) === 0) {
        setTestStatus("No devices are set up for notifications yet. Turn on notifications first.");
      } else {
        setTestStatus("The service did not accept the test notification. Turn on notifications again for this browser.");
      }
    } catch (err) {
      setTestStatus(err instanceof Error ? err.message : "Failed to send test notification.");
    } finally {
      setBusy(false);
    }
  }

  async function disable(targetEndpoint: string) {
    setBusy(true);
    setTestStatus(null);
    try {
      if (targetEndpoint === endpoint && hasNavigatorFeature("serviceWorker")) {
        const registration = await navigator.serviceWorker.getRegistration("/");
        const subscription = await registration?.pushManager.getSubscription();
        if (subscription?.endpoint === targetEndpoint && !(await subscription.unsubscribe())) {
          throw new Error("Could not turn off notifications on this browser.");
        }
        dispatch({ status: "Off on this browser. Confirming removal from the server…", type: "disabled" });
        setRemovedEndpoints((current) => [...current, targetEndpoint]);
        setPendingLocalCleanup(targetEndpoint);
        setConfirmingEndpoint(null);
      }
      const response = await fetch("/_ref/web-push/subscriptions", {
        body: JSON.stringify({ endpoint: targetEndpoint }),
        credentials: "same-origin",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        method: "DELETE",
      });
      if (!response.ok) {
        throw await webPushResponseError(response, "Unsubscribe failed");
      }
      setRemovedEndpoints((current) => [...current, targetEndpoint]);
      setPendingLocalCleanup((current) => current === targetEndpoint ? null : current);
      setConfirmingEndpoint(null);
      if (targetEndpoint === endpoint) {
        dispatch({ status: "Web Push is disabled for this browser.", type: "disabled" });
      }
      await refreshSubscriptions();
    } catch (err) {
      dispatch({ status: err instanceof Error ? err.message : "Failed to disable Web Push.", type: "status" });
    } finally {
      setBusy(false);
    }
  }

  // Per-device install reminder. Each browser/PWA install needs its own
  // pushManager.subscribe() — installing the PWA does not create a push
  // subscription on its own.
  const caveat =
    "Mobile browsers may require opening the installed DataConnect app before notifications can arrive. Each phone, tablet, and browser profile must be enabled separately.";

  const [lastSubscription] = currentSubscriptions;
  const matchesThisBrowser = isCurrentBrowserSubscriptionRegistered(endpoint, currentSubscriptions);
  const currentDeviceStatus = deviceStatus({ endpoint, matchesThisBrowser, permission, swState, unavailable });
  const setupSteps = buildSetupSteps({ endpoint, matchesThisBrowser, permission, testStatus, unavailable });

  const diagnostics = buildDiagnostics({
    endpoint,
    lastSubscription,
    matchesThisBrowser,
    permission,
    subscriptions: currentSubscriptions,
    swState,
    unavailable,
    when: (at) => (now === undefined || !at ? TIME_NOT_AVAILABLE : personDateTime(at, deviceZone, language, now)),
  });

  const enabled = matchesThisBrowser && !unavailable;
  const checking = status === "Checking this browser…";
  const receivingDevices = currentSubscriptions.filter(
    (subscription) => !subscription.revoked_at && !removedEndpoints.includes(subscription.endpoint)
  );

  const confirmingEarlier = receivingDevices.some((row) => row.endpoint === confirmingEndpoint && earlierAddress(row.web_origin, currentOrigin));
  const switchAddress = currentOrigin && browserOrigin && currentOrigin !== browserOrigin
    ? new URL("/notifications", currentOrigin).href
    : null;
  const enableAtCurrentAddress = switchAddress
    ? <a className={buttonClass({ tone: "outlined" })} href={switchAddress}>Turn on alerts here</a>
    : <Button tone="outlined" disabled={busy || Boolean(practice) || !config.enabled} onClick={enable} type="button">Turn on alerts here</Button>;
  const cleanupNotice = pendingLocalCleanup ? <div role="alert"><p>Off on this browser. Could not confirm removal from the server.</p><Button tone="outlined" disabled={busy} onClick={() => disable(pendingLocalCleanup)}>Retry removal</Button></div> : null;

  const syncOfferMade = useSyncExternalStore(subscribeBrowser, readSyncOfferMadeBeforeLoad, syncOfferMadeOnServer);
  // Practice previews the offer regardless of this browser's eligibility.
  const offerShown = offerOnWait && (practice === "offer" || canOfferSyncNotifications({
    checked: swState === "registered" || swState === "absent",
    canSubscribe: config.enabled && Boolean(config.public_key) && !unavailable && !switchAddress,
    subscribed: endpoint !== null,
    // Granted but not subscribed here (for example just after pressing the offer):
    // keep the offer so "Finish setting up notifications" shows.
    permission: permission === "granted" ? "default" : permission,
    offered: syncOfferMade,
  }));
  const rememberOffer = offerShown && !practice;
  useEffect(() => {
    if (!rememberOffer) return;
    try {
      localStorage.setItem(SYNC_NOTIFICATION_OFFER_KEY, "1");
    } catch {
      // Storage refused the write; the offer may show again on a later visit.
    }
  }, [rememberOffer]);

  if (offerOnWait) {
    if (!offerShown) return null;
    return <div className="rr-g-stack">
      <p>{`Want a message on this device the next time ${needsYouOf("a data source")}?`}</p>
      <Button tone="outlined" disabled={busy || Boolean(practice)} onClick={enable} type="button">Turn on notifications</Button>
      {!practice && !busy && permission === "granted" ? <a href="/notifications">Finish setting up notifications</a> : null}
    </div>;
  }
  // These two Settings presentations never coexist; enable is the same action.
  const enableNotifications = <Button tone="filled" className="w-fit" disabled={busy || Boolean(practice)} onClick={enable} type="button">Turn on notifications</Button>;


  if (plain || practice) {
    const on = practice ? ["on", "devices"].includes(practice) : enabled;
    const onAtEarlierAddress = !practice && on && receivingDevices.some(
      (row) => row.endpoint === endpoint && earlierAddress(row.web_origin, currentOrigin),
    );
    const otherDevices = practice === "devices" ? [3, 4].map((days) => ({
      endpoint: `practice-browser-${days}`,
      device_label: "DataConnect browser",
      user_agent: null,
      web_origin: null,
      ...(now === undefined ? {} : {
        created_at: new Date(now - days * 86_400_000).toISOString(),
        last_used_at: new Date(now - (days - 3) * 86_400_000).toISOString(),
      }),
    })) : receivingDevices.filter((row) => row.endpoint !== endpoint);
    const confirmingRow = otherDevices.find((row) => row.endpoint === confirmingEndpoint);
    const confirmingName = confirmingRow
      ? deviceNameWithDates(receivingDeviceLabel(confirmingRow, endpoint), now === undefined ? "" : webPushDeviceDates(confirmingRow, deviceZone, now, language))
      : "this device";
    return <section aria-label="Notification settings" className="grid gap-4">
      {unavailable === "permission_denied" ? <>
        <p>{describeWebPushUnavailable(unavailable).sentence}</p>
        <p className="rr-g-text-body text-muted-foreground">{notificationSettingsSteps(browserAgent)[0]}<br />{notificationSettingsSteps(browserAgent)[1]}</p>
        <Button className="w-fit" tone="outlined" disabled={Boolean(practice)} onClick={() => window.location.reload()}>Check again</Button>
      </> : unavailable ? <UnavailableNotice cause={unavailable} /> : !practice && checking ? <BoundedLoading><p role="status">Checking this device…</p></BoundedLoading> : on ? <>
        <div>
          <p>On for this browser.</p>
          {onAtEarlierAddress ? <p>Turned on at an earlier address</p> : null}
        </div>
        <div className="flex flex-wrap gap-2">{onAtEarlierAddress ? enableAtCurrentAddress : null}<Button tone="outlined" disabled={busy || Boolean(practice)} onClick={sendTest}>Send a test</Button><Button tone="outlined" disabled={busy || Boolean(practice)} onClick={() => endpoint && setConfirmingEndpoint(endpoint)}>Turn off</Button></div>
      </> : <>
        <p>Only when {needsYouOf("a data source")} to sign in or approve something. The message never contains your data.</p>
        {enableNotifications}
      </>}
      {cleanupNotice}
      {otherDevices.length ? <div className="grid gap-2">
        <h2>Other devices that get notifications</h2>
        <ul className="divide-y divide-border">{otherDevices.map((row) => {
          const earlier = earlierAddress(row.web_origin, currentOrigin);
          return <li className="flex items-center justify-between gap-3 py-3" key={row.endpoint}>
            <div>
              <p>{receivingDeviceLabel(row, endpoint)}</p>
              {now === undefined ? null : <p className="rr-g-text-small text-muted-foreground">{webPushDeviceDates(row, deviceZone, now, language)}</p>}
              {earlier ? <p>Turned on at an earlier address</p> : null}
            </div>
            <div className="rr-g-buttons">
              {earlier && !on ? enableAtCurrentAddress : null}
              <Button tone="outlined" disabled={busy || Boolean(practice)} onClick={() => setConfirmingEndpoint(row.endpoint)}>{earlier ? "Remove" : "Turn off"}</Button>
            </div>
          </li>;
        })}</ul>
      </div> : null}
      {confirmingEndpoint ? <div role="alertdialog" aria-label={confirmingEarlier ? `Remove ${confirmingName}` : `Turn off notifications for ${confirmingName}`} className="grid gap-2"><p>Turn off notifications for {confirmingName}? It will stop receiving them.</p><div className="flex gap-2"><Button tone="danger" disabled={busy || Boolean(practice)} onClick={() => disable(confirmingEndpoint)}>{confirmingEarlier ? "Remove" : "Turn off"}</Button><Button tone="outlined" onClick={() => setConfirmingEndpoint(null)}>Cancel</Button></div></div> : null}
      {testStatus ? <p role="status">{testStatus.startsWith("Test notification sent") ? "Test sent. Check your notifications." : "The test could not be sent. Try again."}</p> : null}
      {pendingLocalCleanup || status.startsWith("Permission:") || status === "Checking this browser…" || status.includes("enabled") || status.includes("disabled") || status === "Unavailable" ? null : <div role="status"><p>This could not be completed. Try again.</p><Button tone="outlined" onClick={() => navigator.clipboard.writeText(status)}>Copy details for support</Button></div>}
    </section>;
  }

  return (
    <section aria-label="Notification settings" className="grid gap-4">
      {cleanupNotice}
      {unavailable ? (
        <UnavailableNotice cause={unavailable} />
      ) : checking ? (
        <BoundedLoading>
          <p aria-live="polite" className="rr-g-text-body text-muted-foreground" role="status">Checking this device…</p>
        </BoundedLoading>
      ) : null}

      {!unavailable && !checking && !enabled ? enableNotifications : null}

      {receivingDevices.length > 0 ? (
        <ul aria-label="Devices receiving notifications" className="divide-y divide-border/70 border-y border-border/70">
          {receivingDevices.map((subscription) => {
            const label = receivingDeviceLabel(subscription, endpoint);
            const dates = now === undefined ? "" : webPushDeviceDates(subscription, deviceZone, now, language);
            const confirming = confirmingEndpoint === subscription.endpoint;
            const earlier = earlierAddress(subscription.web_origin, currentOrigin);
            return (
              <li className="grid gap-2 py-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center" key={subscription.endpoint}>
                <div>
                  <p className="rr-g-text-body text-foreground">{label}</p>
                  {dates ? <p className="rr-g-text-small text-muted-foreground">{dates}</p> : null}
                  {earlier ? <p>Turned on at an earlier address</p> : null}
                </div>
                {confirming ? (
                  <div aria-label={`Turn off notifications for ${deviceNameWithDates(label, dates)}`} className="grid gap-2 sm:col-span-2" role="alertdialog">
                    <p className="rr-g-text-small text-muted-foreground">Turn off notifications for {label}? This device will stop receiving them.</p>
                    <div className="flex flex-wrap gap-2">
                      <Button tone="danger" disabled={busy} onClick={() => void disable(subscription.endpoint)} type="button">{earlier ? "Remove" : "Turn off"}</Button>
                      <Button tone="outlined" onClick={() => setConfirmingEndpoint(null)} type="button">Cancel</Button>
                    </div>
                  </div>
                ) : (
                  <div className="rr-g-buttons">
                    {earlier && !enabled ? enableAtCurrentAddress : null}
                    <Button tone="danger" disabled={busy} onClick={() => setConfirmingEndpoint(subscription.endpoint)} type="button">{earlier ? "Remove" : "Turn off"}</Button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      ) : null}

      <details
        className="border-t border-border/70"
        onToggle={(event) => {
          if (event.currentTarget.open) void refreshSubscriptionState();
        }}
      >
        <summary className="rr-g-text-small min-h-11 cursor-pointer py-3 text-muted-foreground">Your notification devices and details for someone helping you</summary>
        <WebPushSetupDetails
          busy={busy}
          caveat={caveat}
          detail={currentDeviceStatus.detail}
          diagnostics={diagnostics}
          endpoint={endpoint}
          confirmingEndpoint={confirmingEndpoint}
          lastSubscription={lastSubscription}
          onCancelRemoval={() => setConfirmingEndpoint(null)}
          onDisable={disable}
          onRemoveOldSubscription={() => endpoint && setConfirmingEndpoint(endpoint)}
          matchesThisBrowser={matchesThisBrowser}
          onTest={sendTest}
          onToggleDetails={async () => {
            const next = !showDetails;
            setShowDetails(next);
            if (next) await refreshSubscriptionState();
          }}
          setupSteps={setupSteps}
          showDetails={showDetails}
          serverSetting={isServerCause(unavailable) ? describeWebPushUnavailable(unavailable).setting : undefined}
          status={status}
          subscriptionsCount={currentSubscriptions.length}
          testStatus={testStatus}
          unavailable={unavailable}
        />
      </details>
    </section>
  );
}

// The full, on-demand setup surface for a single browser/device: the buttons,
// the four-step checklist, the live status lines, and the diagnostics
// disclosure. Kept presentational (the parent owns device state, the async
// flows, and the disclosure toggles) so WebPushSettings stays a lean
// orchestrator and this dense block only mounts when the owner opens it.
function WebPushSetupDetails({
  detail,
  caveat,
  busy,
  unavailable,
  endpoint,
  matchesThisBrowser,
  confirmingEndpoint,
  onCancelRemoval,
  onDisable,
  onRemoveOldSubscription,
  onTest,
  setupSteps,
  status,
  testStatus,
  subscriptionsCount,
  lastSubscription,
  diagnostics,
  serverSetting,
  showDetails,
  onToggleDetails,
}: {
  detail: string;
  caveat: string;
  busy: boolean;
  unavailable: WebPushUnavailableCause | null;
  endpoint: string | null;
  matchesThisBrowser: boolean;
  confirmingEndpoint: string | null;
  onCancelRemoval: () => void;
  onDisable: (endpoint: string) => void;
  onRemoveOldSubscription: () => void;
  onTest: () => void;
  setupSteps: SetupStep[];
  status: string;
  testStatus: string | null;
  subscriptionsCount: number;
  lastSubscription: WebPushSubscriptionSummary | undefined;
  diagnostics: DiagnosticRow[];
  serverSetting: string | undefined;
  showDetails: boolean;
  onToggleDetails: () => void;
}) {
  const { language } = usePersonDate();
  return (
    <div className="mt-4 border-border/60 border-t pt-4" id="web-push-setup">
      <p className="pdpp-caption max-w-3xl text-muted-foreground">{detail}</p>
      <p className="pdpp-caption mt-1 max-w-3xl text-muted-foreground">{caveat}</p>
      {serverSetting ? (
        <p className="pdpp-caption mt-1 max-w-3xl text-muted-foreground">
          Server setting: <code>{serverSetting}</code>.
        </p>
      ) : null}
      <div className="rr-g-text-small mt-4 grid gap-3 text-muted-foreground md:grid-cols-3">
        <p><strong className="text-foreground">Only alerts that need you.</strong> Notifications are for sign-ins and syncs that need your attention.</p>
        <p><strong className="text-foreground">Headline only.</strong> The message does not contain private data and brings you back to the console for details.</p>
        <p><strong className="text-foreground">Per device.</strong> Each phone, computer, and app must be enabled separately.</p>
      </div>
      {endpoint && !matchesThisBrowser ? (
        <div className="mt-4 grid gap-2 border-border/60 border-t pt-3">
          {confirmingEndpoint === endpoint ? (
            <div aria-label="Remove this browser’s old subscription" className="grid gap-2" role="alertdialog">
              <p className="rr-g-text-small text-muted-foreground">Remove this browser’s old subscription?</p>
              <div className="flex gap-2">
                <Button tone="danger" disabled={busy} onClick={() => onDisable(endpoint)} type="button">Remove subscription</Button>
                <Button tone="outlined" onClick={onCancelRemoval} type="button">Cancel</Button>
              </div>
            </div>
          ) : (
            <Button tone="link" disabled={busy} onClick={onRemoveOldSubscription} type="button">
              Remove this browser’s old subscription
            </Button>
          )}
        </div>
      ) : null}
      <div className="mt-3 flex flex-wrap gap-2">
        <Button tone="outlined"
          disabled={busy || !endpoint || Boolean(unavailable)}
          onClick={onTest}
          type="button"
        >
          Send test notification
        </Button>
      </div>
      <ol className="mt-4 grid gap-2 md:grid-cols-4">
        {setupSteps.map((step) => (
          <li className={`rounded-md border px-3 py-2 ${setupStepToneClass(step.state)}`} key={step.label}>
            <div className="pdpp-caption flex items-center gap-2 font-medium">
              <span aria-hidden="true" className={`font-mono ${diagnosticToneClass(step.state)}`}>
                {diagnosticMarker(step.state)}
              </span>
              {step.label}
            </div>
            <p className="pdpp-caption mt-1 text-muted-foreground">{step.detail}</p>
          </li>
        ))}
      </ol>
      <div aria-atomic="true" aria-live="polite" role="status">
        <p className="pdpp-caption mt-3 text-muted-foreground">Last check: {status}</p>
        {testStatus ? <p className="pdpp-caption mt-3 text-muted-foreground">{testStatus}</p> : null}
      </div>
      {subscriptionsCount > 0 ? (
        <p className="pdpp-caption mt-3 text-muted-foreground">
          {countWords(subscriptionsCount, { one: "saved browser subscription", other: "saved browser subscriptions" }, language)}. Last status:{" "}
          {lastSubscription?.last_failure_reason || lastSubscription?.last_success_at || "not used yet"}.
        </p>
      ) : null}

      <DiagnosticsDisclosure diagnostics={diagnostics} expanded={showDetails} onToggle={onToggleDetails} />
    </div>
  );
}

export function notificationSettingsSteps(userAgent: string): [string, string] {
  if (/Firefox/i.test(userAgent)) return ["Open Firefox Settings, then Privacy & Security.", "Under Permissions, allow notifications for DataConnect, then come back here."];
  if (/Safari/i.test(userAgent) && !/Chrome|Chromium|Edg/i.test(userAgent)) return ["Open Safari Settings, then Websites and Notifications.", "Allow notifications for DataConnect, then come back here."];
  if (/Chrome|Chromium|Edg/i.test(userAgent)) return ["Open this browser’s site settings for DataConnect.", "Set Notifications to Allow, then come back here."];
  return ["Open this browser’s settings for this site.", "Allow notifications, then come back here."];
}
