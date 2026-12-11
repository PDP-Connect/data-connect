// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import type { WebPushConfig } from "./ref-client.ts";
import {
  type DeviceCapabilities,
  describeWebPushUnavailable,
  type WebPushUnavailableCause,
  webPushUnavailableCause,
} from "./web-push-availability.ts";

const READY: WebPushConfig = { enabled: true, object: "web_push_config", public_key: "key", unavailable_reason: null };
const CAPABLE: DeviceCapabilities = {
  hasNotificationApi: true,
  hasPushManager: true,
  hasServiceWorker: true,
  isSecureContext: true,
};

function serverOff(cause: WebPushConfig["unavailable_cause"]): WebPushConfig {
  return { enabled: false, object: "web_push_config", public_key: null, unavailable_cause: cause, unavailable_reason: "off" };
}

const CASES: ReadonlyArray<[WebPushUnavailableCause, Parameters<typeof webPushUnavailableCause>[0]]> = [
  ["no_encryption_key", { config: serverOff("no_encryption_key"), device: CAPABLE, permission: "default" }],
  ["incomplete_override", { config: serverOff("incomplete_override"), device: CAPABLE, permission: "default" }],
  ["stored_keys_unreadable", { config: serverOff("stored_keys_unreadable"), device: CAPABLE, permission: "default" }],
  ["not_configured", { config: serverOff("not_configured"), device: CAPABLE, permission: "default" }],
  ["server_not_ready", { config: serverOff("keys_expired" as WebPushConfig["unavailable_cause"]), device: CAPABLE, permission: "default" }],
  ["insecure_context", { config: READY, device: { ...CAPABLE, isSecureContext: false }, permission: "default" }],
  ["no_service_worker", { config: READY, device: { ...CAPABLE, hasServiceWorker: false }, permission: "default" }],
  ["no_push_api", { config: READY, device: { ...CAPABLE, hasPushManager: false }, permission: "default" }],
  ["no_notification_api", { config: READY, device: { ...CAPABLE, hasNotificationApi: false }, permission: "unknown" }],
  ["permission_denied", { config: READY, device: CAPABLE, permission: "denied" }],
];

for (const [cause, input] of CASES) {
  test(`${cause} is the verdict for its own situation`, () => {
    assert.equal(webPushUnavailableCause(input), cause);
  });
}

test("a capable browser with a ready server has nothing blocking setup", () => {
  assert.equal(webPushUnavailableCause({ config: READY, device: CAPABLE, permission: "default" }), null);
  assert.equal(webPushUnavailableCause({ config: READY, device: CAPABLE, permission: "granted" }), null);
});

test("the server cause is known before the browser has been inspected, and wins over a browser cause", () => {
  assert.equal(webPushUnavailableCause({ config: serverOff("no_encryption_key"), device: null, permission: "unknown" }), "no_encryption_key");
  assert.equal(
    webPushUnavailableCause({ config: serverOff("no_encryption_key"), device: { ...CAPABLE, isSecureContext: false }, permission: "denied" }),
    "no_encryption_key"
  );
  assert.equal(webPushUnavailableCause({ config: READY, device: null, permission: "unknown" }), null);
});

test("browser causes follow the order a browser needs them", () => {
  const nothing: DeviceCapabilities = { hasNotificationApi: false, hasPushManager: false, hasServiceWorker: false, isSecureContext: false };
  assert.equal(webPushUnavailableCause({ config: READY, device: nothing, permission: "denied" }), "insecure_context");
  assert.equal(webPushUnavailableCause({ config: READY, device: { ...nothing, isSecureContext: true }, permission: "denied" }), "no_service_worker");
});

test("a server that is off without a known cause still reads as a server problem", () => {
  assert.equal(webPushUnavailableCause({ config: serverOff(undefined), device: CAPABLE, permission: "default" }), "server_not_ready");
  assert.equal(
    webPushUnavailableCause({ config: serverOff("future_cause" as WebPushConfig["unavailable_cause"]), device: CAPABLE, permission: "default" }),
    "server_not_ready"
  );
  // Enabled without a public key cannot subscribe either.
  assert.equal(webPushUnavailableCause({ config: { ...READY, public_key: null }, device: CAPABLE, permission: "default" }), "server_not_ready");
  // A cause the console does not understand never gets a prescribed fix.
  const copy = describeWebPushUnavailable("server_not_ready");
  assert.doesNotMatch(`${copy.sentence} ${copy.action}`, /encryption key/i);
  assert.equal(copy.setting, undefined);
});

test("every cause has its own plain sentence and an action, with no developer words", () => {
  const sentences = new Set<string>();
  for (const [cause] of CASES) {
    const copy = describeWebPushUnavailable(cause);
    assert.ok(copy.sentence.endsWith("."), cause);
    assert.ok(copy.action.length > 0, cause);
    assert.doesNotMatch(`${copy.sentence} ${copy.action}`, /\b(vapid|push api|service worker|environment|PDPP|instance|connector|owner|unavailable)\b/i, cause);
    sentences.add(copy.sentence);
  }
  assert.equal(sentences.size, CASES.length);
});

test("the missing encryption key names that fix, not notification keys in the environment", () => {
  const copy = describeWebPushUnavailable("no_encryption_key");
  assert.match(copy.sentence, /no encryption key/);
  assert.match(copy.action, /credential encryption key/);
  assert.match(copy.setting ?? "", /PDPP_CREDENTIAL_ENCRYPTION_KEY/);
  assert.doesNotMatch(`${copy.sentence} ${copy.action}`, /environment/);
});
