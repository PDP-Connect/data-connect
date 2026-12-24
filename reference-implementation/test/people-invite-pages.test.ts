// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The browser pages around an invite, checked as a browser meets them.
 *
 * - The sign-in form once several people exist has one "Forgot password?" line with the recovery code as its link.
 * - That form posts with the CSRF field the page itself renders (`_csrf`), and a
 *   form that sends any other field name is refused. The invite pages reach the
 *   same CSRF check: a form-encoded post needs the pair, a JSON post does not.
 * - The invite routes tell a caller with no valid token nothing about who invited or who lives here.
 */

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { hashRecoveryCode } from "../server/owner-recovery-code.ts";
import { OWNER_SESSION_COOKIE_NAME } from "../server/owner-session.ts";
import { createPeopleStore } from "../server/stores/people-store.ts";
import {
  B_PASSWORD,
  OWNER_PASSWORD,
  type PeopleWorld,
  SIGN_IN_NAMES,
  startPeopleWorld,
} from "./helpers/people/world.ts";

let world: PeopleWorld;

before(async () => {
  world = await startPeopleWorld();
  // B has a password DataConnect keeps and, like anyone who joined with a password, a recovery code.
  await createPeopleStore().setRecoveryCodeHash(world.people.B.subject, hashRecoveryCode("b-saved-code"));
});

after(async () => world?.close());

/** A signed-out browser: it keeps the cookies the server sets and sends them back. */
function browser() {
  const jar = new Map<string, string>();
  return {
    cookie: () => [...jar].map(([name, value]) => `${name}=${value}`).join("; "),
    async send(path: string, init: RequestInit & { form?: Record<string, string> } = {}) {
      const { form, ...rest } = init;
      const response = await fetch(new URL(path, world.asUrl), {
        redirect: "manual",
        ...rest,
        ...(form ? { body: new URLSearchParams(form) } : {}),
        headers: {
          Accept: "text/html",
          Cookie: [...jar].map(([name, value]) => `${name}=${value}`).join("; "),
          ...(form ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
          ...(rest.headers as Record<string, string> | undefined),
        },
      });
      for (const entry of response.headers.getSetCookie()) {
        const [pair] = entry.split(";");
        const eq = pair?.indexOf("=") ?? -1;
        if (pair && eq > 0) jar.set(pair.slice(0, eq), pair.slice(eq + 1));
      }
      return response;
    },
  };
}

async function loginForm(page: ReturnType<typeof browser>) {
  const response = await page.send("/owner/login");
  assert.equal(response.status, 200);
  const html = await response.text();
  const csrf = html.match(/name="_csrf" value="([^"]+)"/u)?.[1];
  assert.ok(csrf, "the sign-in form carries a CSRF field");
  return { csrf, html };
}

test("the hosted sign-in page for several people explains recovery inline", async () => {
  const { html } = await loginForm(browser());
  assert.equal(html.match(/Forgot password\?/gu)?.length, 1, "Forgot password? appears once");
  assert.match(
    html,
    /<p class="pdpp-body">Forgot password\? <a href="\/owner\/recover">See the ways back in<\/a>\. Need an invite\? Ask an admin\.<\/p>/u,
  );
  // Admin help is not built yet, so the page must not offer it.
  assert.doesNotMatch(html, /turned on help|ask them\./iu);
  assert.doesNotMatch(html, /<details/u, "nothing about signing in is folded away");
  assert.doesNotMatch(html, /Help signing in/u);
  // The single-person hint names a person who may no longer be the one to ask.
  assert.doesNotMatch(html, /whoever installed DataConnect|Change it there/u);
});

test("the Forgot password? page lists the recovery code, then what is lost, and no way it cannot do", async () => {
  const page = browser();
  const response = await page.send("/owner/recover");
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /<h1[^>]*>Forgot password\?<\/h1>/u);
  assert.match(html, /A device that is still signed in keeps working\. It can’t set a new password without the old one\./u);
  // The old advice sent a person to Change password, which needs the password they forgot.
  assert.doesNotMatch(html, /choose Change password|If you still have a device signed in/u);
  const device = html.indexOf("A device that is still signed in keeps working.");
  const code = html.indexOf("Use your recovery code");
  const lost = html.indexOf("If you can’t get back in");
  assert.ok(device > -1 && code > device && lost > code, "the ways come in that order");
  assert.match(html, /<label for="r-code">Recovery code<\/label>/u);
  // The recovery-code way, as ruled: what to do above the form, the new password's rule under its field, and what a
  // reset does before the button. Each is said once.
  const instruction = html.indexOf('<p class="pdpp-body">Enter your recovery code and choose a new password.</p>');
  const field = html.indexOf('id="r-pw"');
  const rule = html.indexOf('<span id="r-pw-hint">At least 15 characters.</span>');
  const effect = html.indexOf("This signs you out on every device and ends access for your scripts and tools. Apps you approved keep their access; you can end that under Apps.");
  const button = html.indexOf(">Set new password</button>");
  assert.ok(instruction > code && rule > instruction && effect > rule && button > effect && lost > button, "instruction, rule, effect, button, what is lost");
  assert.ok(field > instruction && field < rule, "the rule is under the new password");
  assert.equal(html.match(/every device/gu)?.length, 1, "what a reset does is said once");
  assert.equal(html.match(/Enter (?:your|the) recovery code/gu)?.length, 1, "the recovery code is asked for once");
  assert.doesNotMatch(html, /You will need to sign in again|Enter the recovery code you saved/u);
  // A screen reader hears the rule on the field and what a reset does on the button: each names the text it describes.
  const describedBy = (tag: RegExp) => {
    const id = tag.exec(html)?.[0].match(/aria-describedby="([^"]+)"/u)?.[1];
    assert.ok(id, `${tag} names a description`);
    return new RegExp(`id="${id}"[^>]*>([^<]*)<`, "u").exec(html)?.[1];
  };
  assert.equal(describedBy(/<input id="r-pw"[^>]*>/u), "At least 15 characters.");
  assert.equal(
    describedBy(/<button type="submit"[^>]*>Set new password<\/button>/u),
    "This signs you out on every device and ends access for your scripts and tools. Apps you approved keep their access; you can end that under Apps.",
  );
  assert.match(html, /<details class="hosted-ui-details"><summary>If you can’t get back in<\/summary>/u);
  // The server's own guide has a way back for an admin, so the page names that before it says what is lost.
  assert.match(
    html,
    /<p class="pdpp-body">Ask the person who runs this server first\. If you are an admin, they can set a new password for you there\. Your records, connections and app approvals stay\.<\/p><p class="pdpp-body">If that is not possible: Your records, connections and app approvals here can’t be reached again\./u,
  );
  assert.match(html, /Your records, connections and app approvals here can’t be reached again\. Sources you connect again will bring back what those services still keep\. Files you uploaded and history a service no longer keeps are gone\./u);
  // The recovery code is the only way this page can submit. Admin help requires an admin to send a link.
  assert.doesNotMatch(html, /Sign in with/u);
  const forms = html.match(/<form\b[^>]*>/gu) ?? [];
  assert.equal(forms.length, 1, "only the recovery code form is offered");
  assert.match(forms[0]!, /\saction="\/owner\/recover"/u);
  assert.match(
    html,
    /<p class="pdpp-body">If you turned on “Let an admin help me get back in”, ask your admin for a link to choose a new password\.<\/p>/u,
  );
  assert.doesNotMatch(html, /download/iu, "no download is offered: there is none to offer");
});

test("a wrong recovery code shows the same page with the words and the error", async () => {
  const page = browser();
  const html = await (await page.send("/owner/recover")).text();
  const csrf = html.match(/name="_csrf" value="([^"]+)"/u)?.[1];
  assert.ok(csrf, "the recover form carries a CSRF field");
  const failed = await page.send("/owner/recover", {
    form: { _csrf: csrf, newPassword: "a long enough new password", recoveryCode: "not-a-code", signInName: SIGN_IN_NAMES.B },
    method: "POST",
  });
  assert.equal(failed.status, 401);
  const after = await failed.text();
  assert.match(after, /That recovery code did not work\./u);
  assert.match(after, /<h1[^>]*>Forgot password\?<\/h1>/u);
  assert.match(after, /If you can’t get back in/u);
});

test("the rendered sign-in form signs a person in, and a form with the wrong field name gets the 403", async () => {
  const page = browser();
  const { csrf, html } = await loginForm(page);
  assert.doesNotMatch(html, /name="csrf_token"/u, "the form uses one CSRF field name");
  const fields = { password: B_PASSWORD, return_to: "", signInName: SIGN_IN_NAMES.B };

  const mismatched = await page.send("/owner/login", { form: { ...fields, csrf_token: csrf }, method: "POST" });
  assert.equal(mismatched.status, 403);

  const wrong = await page.send("/owner/login", { form: { ...fields, _csrf: csrf, password: "not the password" }, method: "POST" });
  assert.notEqual(wrong.status, 403, "a wrong password is a sign-in failure, not a CSRF failure");
  assert.match(await wrong.text(), /Sign-in did not work/u);

  const right = await page.send("/owner/login", { form: { ...fields, _csrf: csrf }, method: "POST" });
  assert.equal(right.status, 302);
  assert.ok(
    right.headers.getSetCookie().some((entry) => entry.startsWith(`${OWNER_SESSION_COOKIE_NAME}=`)),
    "the form signs the person in",
  );
});

test("the invite routes take the same CSRF pair as the hosted forms", async () => {
  const page = browser();
  const { csrf } = await loginForm(page);
  const token = "A".repeat(43);

  const bare = await page.send("/owner/invite/preview", { form: { token }, method: "POST" });
  assert.equal(bare.status, 403, "a form-encoded post with no CSRF pair is refused");

  const paired = await page.send("/owner/invite/preview", {
    form: { _csrf: csrf, token },
    headers: { Accept: "application/json" },
    method: "POST",
  });
  assert.equal(paired.status, 404, "a made-up token passes CSRF and is then unavailable");
  assert.deepEqual(await paired.json(), {
    error: { code: "invite_unavailable", message: "This invite can't be used any more." },
  });
});

test("an invite link says nothing about who lives here without a valid token", async () => {
  const noToken = await fetch(new URL("/owner/invite/preview", world.asUrl), {
    body: JSON.stringify({}),
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    method: "POST",
  });
  const madeUp = await fetch(new URL("/owner/invite/preview", world.asUrl), {
    body: JSON.stringify({ token: "B".repeat(43) }),
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    method: "POST",
  });
  assert.equal(noToken.status, 404);
  assert.equal(madeUp.status, 404);
  const body = await noToken.text();
  assert.equal(body, await madeUp.text());
  for (const name of Object.values(SIGN_IN_NAMES)) assert.doesNotMatch(body, new RegExp(name, "u"));
  assert.doesNotMatch(body, new RegExp(OWNER_PASSWORD, "u"));
});
