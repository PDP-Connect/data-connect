// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";

const calls: string[] = [];
let checkAnswer: unknown;
let claimAnswer: unknown;
mock.module("next/navigation", { exports: { useRouter: () => ({ refresh: () => undefined }) } });
mock.module("./people-actions.ts", {
  exports: {
    checkFirstInvite: async (signInName: string, displayName: string) => {
      calls.push(`check ${signInName} / ${displayName}`);
      return checkAnswer;
    },
    claimUnassigned: async () => {
      calls.push("claim");
      return claimAnswer;
    },
  },
});
mock.module("../owner-password-first-setup-actions.ts", { exports: { requestOwnerPasswordWindowAction: async () => ({ ok: true }) } });

const failed = (claimOffered: boolean) => ({
  ok: true,
  claimOffered,
  invitingAllowed: false,
  signInName: "sam",
  ownership: {
    claimable: 2,
    counts: {},
    summary: "2 records have no owner.",
  },
});
const passed = {
  ok: true,
  claimOffered: false,
  invitingAllowed: true,
  signInName: "sam",
  ownership: { claimable: 0, counts: { sources: 2, apps: 1, tokens: 3 }, summary: "" },
};

async function openCheck() {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/settings/people/before-invite" });
  Object.assign(globalThis, { React, self: dom.window, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
  for (const name of ["Element", "HTMLElement", "HTMLInputElement", "HTMLFormElement", "Node", "Event", "FormData"] as const) {
    Object.defineProperty(globalThis, name, { configurable: true, value: (dom.window as never)[name] });
  }
  const { createRoot } = await import("react-dom/client");
  const { BeforeInviteCheck } = await import("./before-invite-check.tsx");
  const container = document.querySelector("#root") as HTMLElement;
  const root = createRoot(container);
  await React.act(async () =>
    root.render(
      <BeforeInviteCheck
        passwordSet
        state={{ displayName: "Sam Rivera", hasOutsideAddress: false, invitingAllowed: false, signInName: "sam" }}
      />
    )
  );
  const submit = async () =>
    React.act(async () => {
      container.querySelector("form")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
    });
  const button = (name: string) => [...container.querySelectorAll("button")].find((b) => b.textContent === name);
  return { container, dom, root, submit, button };
}

test("records with no owner are offered to the only person here, and the check then passes on the same screen", async () => {
  calls.length = 0;
  checkAnswer = failed(true);
  claimAnswer = passed;
  const { container, dom, root, submit, button } = await openCheck();
  try {
    await submit();
    assert.deepEqual(calls, ["check sam / Sam Rivera"]);
    assert.match(
      container.textContent ?? "",
      /2 records aren’t assigned to anyone\. They were copied before this server had people\. Make them yours to turn on inviting\./
    );
    assert.equal(container.querySelector("a"), null);
    await React.act(async () => button("Make them mine")!.click());
    assert.deepEqual(calls, ["check sam / Sam Rivera", "claim"]);
    assert.match(container.textContent ?? "", /Everything here is yours\. 2 data sources, 1 app and 3 tokens\./);
    assert.equal(button("Make them mine"), undefined);
    assert.equal(container.querySelector("a")?.getAttribute("href"), "/settings/people?invite=1");
  } finally {
    await React.act(async () => root.unmount());
    dom.window.close();
  }
});

test("with two or more people the button is absent and the text says inviting is off until these are assigned", async () => {
  calls.length = 0;
  checkAnswer = failed(false);
  const { container, dom, root, submit, button } = await openCheck();
  try {
    await submit();
    assert.match(container.textContent ?? "", /Inviting is off until these are assigned\./);
    assert.equal(button("Make them mine"), undefined);
    assert.equal(button("Invite someone")?.disabled, true);
    assert.deepEqual(calls, ["check sam / Sam Rivera"]);
    // The check stays available, and the names stay editable, so it can be run again without a reload.
    assert.ok(button("Check again"), "Check stays after a failed check");
    assert.equal(container.querySelector<HTMLInputElement>("#invite-sign-in-name")?.readOnly, false);
    checkAnswer = passed;
    await submit();
    assert.deepEqual(calls, ["check sam / Sam Rivera", "check sam / Sam Rivera"]);
    assert.equal(button("Check again"), undefined);
    assert.equal(container.querySelector("a")?.getAttribute("href"), "/settings/people?invite=1");
  } finally {
    await React.act(async () => root.unmount());
    dom.window.close();
  }
});

test("a refused claim says so and leaves the offer in place", async () => {
  calls.length = 0;
  checkAnswer = failed(true);
  claimAnswer = { ok: false, message: "This is only possible while you are the only person here." };
  const { container, dom, root, submit, button } = await openCheck();
  try {
    await submit();
    await React.act(async () => button("Make them mine")!.click());
    assert.match(container.textContent ?? "", /only possible while you are the only person here/);
    assert.ok(button("Make them mine"));
    assert.ok(button("Check again"), "a refused claim does not remove the check");
  } finally {
    await React.act(async () => root.unmount());
    dom.window.close();
  }
});
