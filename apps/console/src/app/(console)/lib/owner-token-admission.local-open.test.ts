// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Intentionally open local development: neither the console nor the
 * reference server has `PDPP_OWNER_PASSWORD`, and the reference server runs
 * in its loopback posture, which admits owner routes without a session.
 *
 * The console does not decide this from its own missing password; the split
 * tests show the same console refusing when the AS holds a password. Here the
 * AS admits the request, so the owner bearer is available without a cookie,
 * as it was before.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { asRequest, installNextRequestMocks, recordFetches, startReference } from "./owner-token-admission.harness.ts";

type OwnerTokenModule = typeof import("./owner-token.ts");
type SettingsActions = typeof import("../settings/desktop-settings-actions.ts");

let reference: Awaited<ReturnType<typeof startReference>>;
let fetches: ReturnType<typeof recordFetches>;
let getOwnerToken: OwnerTokenModule["getOwnerToken"];
let loadAppConfigAction: SettingsActions["loadAppConfigAction"];
let saveAppConfigAction: SettingsActions["saveAppConfigAction"];

test.before(async () => {
  installNextRequestMocks(test, { renderCache: true });
  delete process.env.PDPP_OWNER_PASSWORD;
  // Loopback bind, no password: the reference server derives its open
  // local-dev posture itself (a hosted bind without a password refuses to boot).
  reference = await startReference({ ownerAuthSubjectId: "owner_open_fixture" });
  ({ getOwnerToken } = await import("./owner-token.ts"));
  ({ loadAppConfigAction, saveAppConfigAction } = await import("../settings/desktop-settings-actions.ts"));
  fetches = recordFetches();
});

test.after(async () => {
  fetches.restore();
  await reference.stop();
});

function count(path: string): number {
  return fetches.calls.filter((url) => url === `${reference.asUrl}${path}`).length;
}

test("local-open: the AS admits a cookie-less request, so the owner bearer is available", async () => {
  const token = await asRequest(null, () => getOwnerToken());
  assert.ok(token.length > 0);
  assert.ok(count("/owner/session") > 0, "the console asked the AS instead of assuming it is open");
});

test("local-open: two cookie-less requests, even overlapping, each ask the AS and mint for themselves", async () => {
  const [sessions, mints] = [count("/owner/session"), count("/oauth/owner_bearer")];
  const tokens = await Promise.all([asRequest(null, () => getOwnerToken()), asRequest(null, () => getOwnerToken())]);
  assert.ok(tokens.every((token) => token.length > 0));
  assert.equal(count("/owner/session"), sessions + 2, "no admission is shared between requests");
  assert.equal(count("/oauth/owner_bearer"), mints + 2, "no mint is shared between requests");
  await asRequest(null, () => getOwnerToken());
  assert.equal(count("/oauth/owner_bearer"), mints + 3, "a later cookie-less request does not reuse the earlier bearer");
});

test("local-open: one request that fans out to many reads mints once", async () => {
  const [sessions, mints] = [count("/owner/session"), count("/oauth/owner_bearer")];
  const tokens = await asRequest(null, () => Promise.all(Array.from({ length: 8 }, () => getOwnerToken())));
  assert.equal(new Set(tokens).size, 1);
  assert.equal(count("/owner/session"), sessions + 1);
  assert.equal(count("/oauth/owner_bearer"), mints + 1);
});

test("local-open: install settings are readable, but the single local owner can also change them", async () => {
  const config = await asRequest(null, () => loadAppConfigAction());
  assert.ok(config);
  assert.equal(
    fetches.calls.some((url) => url.endsWith("/v1/owner/app-config")),
    true,
    "the shared owner token reads the install settings",
  );
  const save = await asRequest(null, () => saveAppConfigAction({ ...config, closeToTray: !config.closeToTray }));
  assert.equal(save.ok, true);
});
