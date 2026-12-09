// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { createOwnerAuthPlaceholder, type OwnerAuthPlaceholder } from "../server/owner-auth.ts";
import { createMemoryOwnerSessionStore } from "../server/owner-session.ts";
import { createOwnerPasswordVerifier } from "../server/owner-password-verifier.ts";
import { closeDb, initDb } from "../server/db.ts";
import { createPeopleStore } from "../server/stores/people-store.ts";
import { hashRecoveryCode } from "../server/owner-recovery-code.ts";
import { createEphemeralInstanceIdentity } from "../server/instance-identity.ts";

const ephemeralIdentity = createEphemeralInstanceIdentity();

type App = Parameters<OwnerAuthPlaceholder["attachRoutes"]>[0];
type Handler = Parameters<App["get"]>[1];
for (const source of ["desktop", "env", "app"] as const) test(`login recovery hint follows ${source} credential on initial and failed forms`, async () => {
  const routes = new Map<string, Handler>();
  // Sign-in checks a person, so the install has one.
  initDb(":memory:");
  const peopleStore = createPeopleStore();
  await peopleStore.adoptInstallOwner("owner_local");
  try {
  const auth = createOwnerAuthPlaceholder({
    instanceIdentity: () => ephemeralIdentity,
    peopleStore,
    ...(source === "app" ? { passwordVerifier: await createOwnerPasswordVerifier("test-only-not-a-real-password") } : { password: "test-only-not-a-real-password", passwordManagedByDesktop: source === "desktop" }),
    sessionStore: createMemoryOwnerSessionStore(),
  });
  auth.attachRoutes({ get(path, handler) { routes.set(`GET ${path}`, handler); }, post(path, handler) { routes.set(`POST ${path}`, handler); } });
  let html = "";
  const headers = new Map<string, string | string[]>();
  const response: Parameters<Handler>[1] = {
    end() {}, json() { return response; }, redirect() { assert.fail("unexpected redirect"); }, sendNotFound() { return response; },
    send(body) { html = body; return response; }, setHeader(name, value) { headers.set(name, value); return response; }, status() { return response; },
  };
  const get = routes.get("GET /owner/login"); const post = routes.get("POST /owner/login");
  assert.ok(get); assert.ok(post);
  await get({ headers: { accept: "text/html" }, query: {} }, response, () => response);
  // A password DataConnect keeps can be reset from the Forgot password page, so the hint links there.
  const expected = source === "desktop" ? /Open DataConnect on this computer, then go to Settings and choose My sign-in\./
    : source === "app" ? /Forgot it\? <a href="\/owner\/recover">See the ways back in<\/a>/ : /Forgot it\? Ask whoever installed DataConnect to set a new one\./;
  assert.match(html, expected);
  assert.ok(html.indexOf('id="hosted-ui-password"') < html.search(source === "desktop" ? /Open DataConnect on this computer/ : /Forgot it/));
  const csrf = html.match(/name="_csrf" value="([^"]+)"/)?.[1]; assert.ok(csrf);
  const cookies = headers.get("Set-Cookie");
  const cookie = (Array.isArray(cookies) ? cookies : [cookies]).filter(Boolean).map(value => value?.split(';')[0]).join('; ');
  await post({ headers: { accept: "text/html", "content-type": "application/x-www-form-urlencoded", cookie }, body: { password: "incorrect", _csrf: csrf } }, response, () => response);
  assert.match(html, /That password did not work/);
  assert.match(html, expected);
  } finally {
    closeDb();
  }
});

// One person: the Forgot password? page knows who forgot, so it offers the recovery code only for a password
// DataConnect keeps and only when they have a code, and the form refuses a code for any other, by the same rule.
// "app, no code": a password DataConnect keeps, added after joining through the sign-in service, so never given a code.
for (const variant of ["desktop", "env", "app", "app, no code"] as const) test(`the Forgot password? page offers a recovery code only when the form accepts one (${variant})`, async () => {
  const source = variant === "app, no code" ? "app" : variant;
  const routes = new Map<string, Handler>();
  initDb(":memory:");
  const peopleStore = createPeopleStore();
  await peopleStore.adoptInstallOwner("owner_local");
  if (variant !== "app, no code") await peopleStore.setRecoveryCodeHash("owner_local", hashRecoveryCode("a-code-they-saved"));
  try {
    const auth = createOwnerAuthPlaceholder({
      instanceIdentity: () => ephemeralIdentity,
      peopleStore,
      ...(source === "app" ? { passwordVerifier: await createOwnerPasswordVerifier("test-only-not-a-real-password") } : { password: "test-only-not-a-real-password", passwordManagedByDesktop: source === "desktop" }),
      sessionStore: createMemoryOwnerSessionStore(),
    });
    auth.attachRoutes({ get(path, handler) { routes.set(`GET ${path}`, handler); }, post(path, handler) { routes.set(`POST ${path}`, handler); } });
    let html = "";
    let status = 0;
    let json: Record<string, unknown> | null = null;
    const headers = new Map<string, string | string[]>();
    const response: Parameters<Handler>[1] = {
      end() {}, json(body) { json = body; return response; }, redirect() { assert.fail("unexpected redirect"); }, sendNotFound() { return response; },
      send(body) { html = body; return response; }, setHeader(name, value) { headers.set(name, value); return response; }, status(code) { status = code; return response; },
    };
    const page = routes.get("GET /owner/recover"); const submit = routes.get("POST /owner/recover"); const login = routes.get("GET /owner/login");
    assert.ok(page); assert.ok(submit); assert.ok(login);
    await page({ headers: { accept: "text/html" }, query: {} }, response, () => response);
    assert.equal(status, 200);
    assert.match(html, /<h1[^>]*>Forgot password\?<\/h1>/u);
    assert.match(html, /A device that is still signed in keeps working\. It can’t set a new password without the old one\./u);
    assert.match(html, /<summary>If you can’t get back in<\/summary>/u);
    if (variant === "app") {
      assert.match(html, /Use your recovery code/u);
      assert.match(html, /action="\/owner\/recover"/u);
    } else if (variant === "app, no code") {
      assert.doesNotMatch(html, /Use your recovery code|action="\/owner\/recover"/u, "no code, so no code form");
    } else {
      assert.doesNotMatch(html, /recovery code|action="\/owner\/recover"/iu, "a password kept elsewhere is not offered a recovery code");
      assert.match(html, source === "desktop" ? /Open DataConnect on this computer, then go to Settings and choose My sign-in\./u : /Forgot it\? Ask whoever installed DataConnect to set a new one\./u);
    }
    assert.doesNotMatch(html, /Sign in with|manages this DataConnect|Let an admin/u, "no sign-in service and no admin help here");

    // The form's answer follows the same rule: a code for a password kept elsewhere never resets it.
    await login({ headers: { accept: "text/html" }, query: {} }, response, () => response);
    const csrf = html.match(/name="_csrf" value="([^"]+)"/)?.[1]; assert.ok(csrf);
    const cookies = headers.get("Set-Cookie");
    const cookie = (Array.isArray(cookies) ? cookies : [cookies]).filter(Boolean).map(value => value?.split(';')[0]).join('; ');
    await submit({ headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded", cookie }, body: { _csrf: csrf, recoveryCode: "not-a-code", newPassword: "a long enough new password here" } }, response, () => response);
    assert.equal(status, 401);
    assert.deepEqual(json, { error: { code: "owner_recovery_invalid", message: "That recovery code did not work." } });
  } finally {
    closeDb();
  }
});
