// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";

// The shared Input (operator-ui) is compiled for a global React, as the console provides one.
Object.assign(globalThis, { React });

mock.module("next/navigation", { exports: { usePathname: () => "/settings/people/before-invite", useRouter: () => ({ refresh: () => undefined }) } });
const claimCalls: string[] = [];
mock.module("./people-actions.ts", {
  exports: {
    checkFirstInvite: async () => ({ ok: false, message: "unused" }),
    claimUnassigned: async () => {
      claimCalls.push("claim");
      return { ok: false, message: "unused" };
    },
  },
});
mock.module("../owner-password-first-setup-actions.ts", { exports: { requestOwnerPasswordWindowAction: async () => ({ ok: true }) } });

async function render(props: {
  displayName?: string | null;
  invitingAllowed: boolean;
  passwordSet: boolean;
  signInName: string | null;
}) {
  const { BeforeInviteCheck } = await import("./before-invite-check.tsx");
  const { document } = new JSDOM(
    renderToStaticMarkup(
      <BeforeInviteCheck
        passwordSet={props.passwordSet}
        state={{
          displayName: props.displayName ?? null,
          serviceName: null,
          invitingAllowed: props.invitingAllowed,
          hasOutsideAddress: false,
          signInName: props.signInName,
        }}
        title="Before you invite someone"
      />
    )
  ).window;
  return document;
}

test("the sign-in name is its own small step with one act, Continue", async () => {
  const document = await render({ invitingAllowed: false, passwordSet: true, signInName: null });
  assert.equal(document.querySelector("h2")?.textContent, "Choose your sign-in name");
  assert.ok(document.body.textContent?.includes("You type it when you sign in."));
  assert.doesNotMatch(document.body.textContent ?? "", /Everything here is yours|must belong to you|Check what is already here/);
  assert.equal(document.querySelector<HTMLInputElement>("input[name='display-name']")?.required, true);
  assert.equal(document.querySelector<HTMLInputElement>("input[name='sign-in-name']")?.readOnly, false);
  assert.deepEqual([...document.querySelectorAll("button")].map((b) => b.textContent), ["Continue"]);
  assert.equal(document.querySelector("button[type='submit']")?.textContent, "Continue");
  assert.equal(claimCalls.length, 0, "nothing is made the admin's by showing the page");
});

test("without a password the admin is asked for one before the check", async () => {
  const document = await render({ invitingAllowed: false, passwordSet: false, signInName: null });
  assert.equal(document.querySelector("h2")?.textContent, "Choose a password first");
  assert.ok(document.body.textContent?.includes("You need a password before you invite someone."));
  assert.equal(document.querySelector("input[name='sign-in-name']"), null);
  assert.equal(document.querySelector("button")?.textContent, "Choose a password");
});
