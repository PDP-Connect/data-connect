// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createOwnerAuthPlaceholder, type OwnerAuthPlaceholder } from "../server/owner-auth.ts";
import { createMemoryOwnerSessionStore } from "../server/owner-session.ts";
import { createOwnerPasswordVerifier } from "../server/owner-password-verifier.ts";
import { closeDb, initDb } from "../server/db.ts";
import { createPeopleStore } from "../server/stores/people-store.ts";
import { hashRecoveryCode } from "../server/owner-recovery-code.ts";
import { createEphemeralInstanceIdentity } from "../server/instance-identity.ts";
import { issueSignInHelpLink, setSignInHelp } from "../server/people-sign-in-help.ts";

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
    loginRateLimit: { max: 1, maxLocal: 1 },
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
    : source === "app" ? /Forgot it\? <a href="\/owner\/recover">See the ways back in<\/a>/ : /Forgot it\? The password is set where DataConnect was installed\. Change it there\. <a href="\/owner\/recover">See the ways back in<\/a>/;
  assert.match(html, expected);
  assert.ok(html.indexOf('id="hosted-ui-password"') < html.search(source === "desktop" ? /Open DataConnect on this computer/ : /Forgot it/));
  const csrf = html.match(/name="_csrf" value="([^"]+)"/)?.[1]; assert.ok(csrf);
  const cookies = headers.get("Set-Cookie");
  const cookie = (Array.isArray(cookies) ? cookies : [cookies]).filter(Boolean).map(value => value?.split(';')[0]).join('; ');
  const submit = () => post({ headers: { accept: "text/html", "content-type": "application/x-www-form-urlencoded", cookie }, body: { password: "incorrect", _csrf: csrf } }, response, () => response);
  await submit();
  assert.match(html, /That password did not work/);
  assert.match(html, expected);
  // At the limit the page names the ways in that stay open.
  await submit();
  const others = {
    app: "sign in from a browser you signed in with before, or use your recovery code, or set a new password on the computer the server runs on.",
    desktop: "sign in from a browser you signed in with before, or open DataConnect on the computer it runs on.",
    env: "sign in from a browser you signed in with before, or get a one-time code on the computer the server runs on.",
  };
  assert.match(html, /Too many attempts\. Try again in about \d+ seconds\./);
  assert.ok(html.includes(`You can also ${others[source]}`));
  } finally {
    closeDb();
  }
});

// One person: the Forgot password? page knows who forgot, so its form follows from where their password is kept: a
// code and a new password for one DataConnect keeps, a one-time code for one in the server's settings, and no form for
// the desktop app's. Anyone can open the page, so it is the same whether or not they have a code.
// "app, no code": a password DataConnect keeps, added after joining through the sign-in service, so never given a code.
const codePages = new Set<string>();
for (const variant of ["desktop", "env", "app", "app, no code"] as const) test(`the Forgot password? page offers the code form that fits where the password is kept (${variant})`, async () => {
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
    if (source === "app") {
      // The server can always set a new password, so this page must not say that everything is lost.
      assert.match(html, /If you run this server<\/h2>\s*<p[^>]*>You can set a new password on the computer it runs on\. Your records, connections and app approvals stay\. <a href=/u);
      assert.match(html, /href="https:\/\/github\.com\/PDP-Connect\/data-connect\/blob\/main\/deploy\/docker\/README\.md#lost-password"/u);
      assert.doesNotMatch(html, /can’t be reached again|If you can’t get back in/u);
      const guide = readFileSync(new URL("../../deploy/docker/README.md", import.meta.url), "utf8");
      assert.match(guide, /^## Lost password$/mu, "the link lands on a section that exists");
    } else if (source === "env") {
      assert.match(html, /If you run this server<\/h2>\s*<p[^>]*>On the computer it runs on, you can change the password in the server’s settings, or get a one-time code for this page\./u);
      assert.doesNotMatch(html, /can’t be reached again|If you can’t get back in/u);
    } else {
      assert.match(html, /<summary>If you can’t get back in<\/summary>/u);
    }
    if (source === "app") {
      assert.match(html, /Use your recovery code/u);
      assert.match(html, /action="\/owner\/recover"/u);
      codePages.add(html.replace(/name="_csrf" value="[^"]+"/u, ""));
      assert.equal(codePages.size, 1, "the page does not tell whether there is a code");
    } else {
      assert.doesNotMatch(html, /recovery code|name="newPassword"/iu, "a password kept elsewhere is not replaced here");
      assert.equal(/action="\/owner\/recover"/u.test(html) && /Use a one-time code/u.test(html), source === "env");
      assert.match(html, source === "desktop" ? /Open DataConnect on this computer, then go to Settings and choose My sign-in\./u : /Forgot it\? The password is set where DataConnect was installed\. Change it there\./u);
    }
    assert.doesNotMatch(html, /Sign in with|manages this DataConnect|whoever installed|Let an admin/u, "no sign-in service and no admin help here");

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

test("the wrong-browser help offer follows the recovery form after the install password source changes", async () => {
  initDb(":memory:");
  try {
    const peopleStore = createPeopleStore();
    // No sign-in or recovery code submission: seed only the fixture records and use the read-only route decisions.
    const verifier = await createOwnerPasswordVerifier("test-only-not-a-real-password");
    const target = await peopleStore.createPerson({
      isAdmin: true, name: "Fixture owner", signInName: "fixture-owner", subjectId: "owner_local", verifier,
    });
    const helper = await peopleStore.createPerson({
      isAdmin: true, name: "Fixture helper", signInName: "fixture-helper", subjectId: "fixture-helper", verifier,
    });
    await peopleStore.adoptInstallOwner(target.subjectId);
    await peopleStore.setRecoveryCodeHash(target.subjectId, "stored-fixture-marker-not-a-code");
    assert.equal(await setSignInHelp(target, { on: true, deviceSecret: "fixture-browser-marker", origin: null }), "changed");
    const link = await issueSignInHelpLink(helper, target);
    if (link.kind !== "issued") assert.fail("could not create the fixture help link");
    const fixtureLink = link.token;

    async function check(source: "app" | "env", offersCode: boolean, showsCodeForm: boolean): Promise<void> {
      // Keep the same people, help state and stored code; only the install's password source changes.
      const auth = createOwnerAuthPlaceholder({
        instanceIdentity: () => ephemeralIdentity,
        peopleStore,
        subjectId: target.subjectId,
        ...(source === "app" ? { passwordVerifier: verifier } : { password: "fixture-external-password-setting" }),
        sessionStore: createMemoryOwnerSessionStore(),
      });
      const routes = new Map<string, Handler>();
      auth.attachRoutes({
        get(path, handler) { routes.set(`GET ${path}`, handler); },
        post(path, handler) { routes.set(`POST ${path}`, handler); },
      });
      const preview = routes.get("POST /owner/sign-in-help/preview");
      const recoverPage = routes.get("GET /owner/recover");
      assert.ok(preview && recoverPage);
      let html = "";
      let status = 0;
      let body: Record<string, unknown> | null = null;
      const response: Parameters<Handler>[1] = {
        end() {}, json(value) { body = value; return response; }, redirect() { assert.fail("unexpected redirect"); },
        sendNotFound() { return response; }, send(value) { html = value; return response; },
        setHeader() { return response; }, status(value) { status = value; return response; },
      };
      await preview({ headers: { "content-type": "application/json" }, body: { token: fixtureLink } }, response, () => response);
      assert.equal(status, 403);
      assert.deepEqual(body, {
        error: { code: "sign_in_help_other_browser", message: "Only the browser where sign-in help was turned on can use this link." },
        hasRecoveryCode: offersCode,
      }, "the signed-out response has only the existing words and the eligible-code bit, never the matched identity");

      await recoverPage({ headers: { accept: "text/html" }, query: {} }, response, () => response);
      assert.equal(status, 200);
      assert.equal(html.includes('name="recoveryCode"'), showsCodeForm);
    }

    await check("app", true, true);
    await check("env", false, true);
    // The general form is shown for others too, but that does not make this link's person eligible.
    await peopleStore.setRecoveryCodeHash(helper.subjectId, "unrelated-stored-fixture-marker");
    await check("env", false, true);
  } finally {
    closeDb();
  }
});
