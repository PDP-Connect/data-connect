// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { JSDOM } from "jsdom";
import { renderToStaticMarkup } from "react-dom/server";

mock.module("next/navigation", { exports: { useRouter: () => ({ refresh: () => undefined }) } });
mock.module("./people-actions.ts", { exports: { checkFirstInvite: async () => ({ ok: false, message: "unused" }) } });
mock.module("../owner-password-first-setup-actions.ts", { exports: { requestOwnerPasswordWindowAction: async () => ({ ok: true }) } });

async function render(props: { invitingAllowed: boolean; passwordSet: boolean; signInName: string | null }) {
  const { BeforeInviteCheck } = await import("./before-invite-check.tsx");
  const { document } = new JSDOM(
    renderToStaticMarkup(
      <BeforeInviteCheck
        passwordSet={props.passwordSet}
        state={{ invitingAllowed: props.invitingAllowed, hasOutsideAddress: false, signInName: props.signInName }}
      />
    )
  ).window;
  return document;
}

test("before the check passes the admin picks a sign-in name and can only check", async () => {
  const document = await render({ invitingAllowed: false, passwordSet: true, signInName: null });
  assert.ok(document.body.textContent?.includes("Check what is already here"));
  assert.ok(
    document.body.textContent?.includes("Every data source, record, app, token, collector, schedule and alert must belong to you.")
  );
  assert.equal(document.querySelector<HTMLInputElement>("input[name='sign-in-name']")?.readOnly, false);
  assert.equal(document.querySelector("button[type='submit']")?.textContent, "Check");
  assert.equal(document.querySelector("a"), null);
});

test("a passed check shows that it passed, fixes the name, and leads to the invitation", async () => {
  const document = await render({ invitingAllowed: true, passwordSet: false, signInName: "sam" });
  assert.ok(document.body.textContent?.includes("Everything here is yours."));
  const input = document.querySelector<HTMLInputElement>("input[name='sign-in-name']");
  assert.equal(input?.value, "sam");
  assert.equal(input?.readOnly, true);
  assert.equal(document.querySelector("button[type='submit']"), null);
  const link = document.querySelector("a");
  assert.equal(link?.textContent, "Invite someone");
  assert.equal(link?.getAttribute("href"), "/settings/people?invite=1");
});

test("without a password the admin is asked for one before the check", async () => {
  const document = await render({ invitingAllowed: false, passwordSet: false, signInName: null });
  assert.ok(document.body.textContent?.includes("Choose your own password before inviting someone."));
  assert.equal(document.querySelector("input[name='sign-in-name']"), null);
  assert.equal(document.querySelector("button")?.textContent, "Set a password");
});
