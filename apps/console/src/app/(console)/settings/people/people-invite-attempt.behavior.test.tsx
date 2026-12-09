// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * An invitation saved whose answer was lost must never be made twice by the page, whatever the page does
 * between the presses. These tests mount the real People roster with the real invite box, placed as the
 * page places it, and stand in for the server with one rule it keeps (people-invite-idempotency.test.ts):
 * the same key and name return the invitation already made. A refresh re-renders the roster from what the
 * server holds, as the page's server render does.
 */

import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import type { Root } from "react-dom/client";
import type { PeopleRosterModel } from "./people-model.ts";

type Answer = "save-then-lose-answer" | "address-unavailable" | "answer";

const saved = new Map<string, { id: string; name: string }>();
const sends: { key: string; name: string }[] = [];
let answer: Answer = "answer";
let rerender: () => Promise<void> = async () => undefined;

mock.module("next/navigation", {
  exports: {
    usePathname: () => "/settings/people",
    // The page re-renders after the click that asked for it, as router.refresh does.
    useRouter: () => ({ refresh: () => void setTimeout(() => void rerender(), 0) }),
  },
});
mock.module("./people-actions.ts", {
  exports: {
    createInvite: async (name: string, key: string) => {
      sends.push({ key, name });
      if (answer === "address-unavailable") {
        // The action's own check before it asks the server: nothing is sent and nothing is saved.
        return { ok: false, message: "Set up an address another device can open in Remote access before making an invitation." };
      }
      const invite = saved.get(key) ?? { id: `inv_${saved.size + 1}`, name };
      saved.set(key, invite);
      if (answer === "save-then-lose-answer") {
        return { ok: false, ambiguous: true, message: "Couldn’t confirm that the link was made. Trying again with the same name will not make a second invitation." };
      }
      return { ok: true, link: `https://home.example/invite#token=${invite.id}`, hasOutsideAddress: true };
    },
  },
});

const admin = {
  canRestore: false,
  canHelpSignIn: false,
  current: true,
  id: "per_admin",
  name: "Sam Rivera",
  role: "admin" as const,
  signInContact: null,
  signInMethod: "Password",
  signInName: "sam",
  state: "active" as const,
  storageBytes: 0,
};

function rosterFromServer(): PeopleRosterModel {
  return {
    now: 1_000_000,
    people: [admin],
    invites: [...saved.values()].map((invite) => ({ id: invite.id, name: invite.name, expiresAt: 1_000_000 + 7 * 86_400 })),
  };
}

async function mountPage() {
  saved.clear();
  sends.length = 0;
  answer = "answer";
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost/settings/people" });
  Object.assign(globalThis, { React, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
  for (const name of [
    "Element",
    "HTMLElement",
    "HTMLInputElement",
    "HTMLButtonElement",
    "HTMLFormElement",
    "Node",
    "Event",
    "KeyboardEvent",
    "MouseEvent",
    "FocusEvent",
    "ShadowRoot",
    "DocumentFragment",
    "MutationObserver",
    "getComputedStyle",
    "CSS",
    "FormData",
  ] as const) {
    Object.defineProperty(globalThis, name, { configurable: true, value: (dom.window as never)[name] });
  }
  Object.defineProperty(globalThis, "requestAnimationFrame", { configurable: true, value: (cb: () => void) => setTimeout(cb, 0) });
  Object.defineProperty(globalThis, "cancelAnimationFrame", { configurable: true, value: clearTimeout });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: dom.window.navigator });
  const { createRoot } = await import("react-dom/client");
  const { PeopleInvite } = await import("./people-invite.tsx");
  const { PeopleRoster } = await import("./people-roster.tsx");
  const root: Root = createRoot(document.querySelector("#root")!);
  // As page.tsx renders it: the same invite control handed to the roster, which places it.
  const page = () => (
    <PeopleRoster
      cancelInvite={async () => ({ ok: true })}
      changePerson={async () => ({ ok: true })}
      helpSignIn={async () => ({ ok: false, message: "unused" })}
      inviteOffered
      inviteAction={<PeopleInvite canInvite desktop={false} invitingAllowed inviterId={admin.id} outside startOpen={false} />}
      roster={rosterFromServer()}
    />
  );
  rerender = async () => {
    await React.act(async () => root.render(page()));
  };
  await rerender();
  await settle();
  return { dom, root };
}

const settle = () => React.act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
const dialog = () => document.querySelector("[role='dialog']") as HTMLElement | null;
const pageButton = (name: string) =>
  [...document.querySelectorAll("#root button")].find((button) => button.textContent === name) as HTMLButtonElement | undefined;
const dialogButton = (name: string) =>
  [...(dialog()?.querySelectorAll("button") ?? [])].find((button) => button.textContent === name) as HTMLButtonElement | undefined;

async function openBox() {
  await React.act(async () => pageButton("Invite someone")!.click());
  await settle();
  assert.ok(dialog(), "the invite box opened");
}

async function press(name: string) {
  const input = dialog()!.querySelector("input") as HTMLInputElement;
  await React.act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(input, name);
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  await React.act(async () => {
    dialog()!.querySelector("form")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
  });
  await settle();
}

async function closeBox() {
  await React.act(async () => dialogButton("Cancel")!.click());
  await settle();
  assert.equal(dialog(), null, "the invite box closed");
}

async function unmount({ dom, root }: { dom: JSDOM; root: Root }) {
  await React.act(async () => root.unmount());
  dom.window.close();
}

test("a saved invitation whose answer was lost is not made twice when closing moves the box from under the roster to the page header", async () => {
  const page = await mountPage();
  try {
    const aloneWords = /Invite someone to keep their own data here/;
    assert.match(document.body.textContent ?? "", aloneWords, "alone, the control sits under the roster");
    await openBox();
    answer = "save-then-lose-answer";
    await press("Alex Rivera");
    assert.match(dialog()!.textContent ?? "", /will not make a second invitation/);
    // Closing refreshes the page: the server now lists the invitation, so the admin is no longer alone and the
    // roster renders the invite control in the page header instead of under the list, a new component.
    await closeBox();
    await settle();
    assert.doesNotMatch(document.body.textContent ?? "", aloneWords, "after the refresh the control is in the page header");
    assert.match(document.body.textContent ?? "", /Invitations/, "the refresh shows the saved invitation");
    await openBox();
    assert.equal((dialog()!.querySelector("input") as HTMLInputElement).value, "Alex Rivera", "the name of the unconfirmed attempt is filled in");
    assert.match(dialog()!.textContent ?? "", /will not make a second invitation/);
    answer = "answer";
    await press("Alex Rivera");
    assert.match(dialog()!.textContent ?? "", /Send it only to Alex\./);
    assert.equal(sends.length, 2);
    assert.equal(sends[1]?.key, sends[0]?.key, "the retry sends the first attempt's key");
    assert.equal(saved.size, 1, "exactly one invitation");
  } finally {
    await unmount(page);
  }
});

test("a refusal before sending, such as the shareable address being unavailable for now, does not forget an attempt whose answer was lost", async () => {
  const page = await mountPage();
  try {
    await openBox();
    answer = "save-then-lose-answer";
    await press("Alex Rivera");
    answer = "address-unavailable";
    await press("Alex Rivera");
    assert.match(dialog()!.textContent ?? "", /Set up an address another device can open/);
    assert.ok(dialogButton("Try again"), "the attempt is still unconfirmed");
    answer = "answer";
    await press("Alex Rivera");
    assert.match(dialog()!.textContent ?? "", /Send it only to Alex\./);
    assert.deepEqual(
      sends.map((send) => send.key),
      [sends[0]?.key, sends[0]?.key, sends[0]?.key],
      "every press with that name sends the first attempt's key"
    );
    assert.equal(saved.size, 1, "exactly one invitation");
  } finally {
    await unmount(page);
  }
});

test("a refusal of a fresh attempt settles it: nothing was sent before, so the next press is a new attempt", async () => {
  const page = await mountPage();
  try {
    await openBox();
    answer = "address-unavailable";
    await press("Alex Rivera");
    assert.equal(dialogButton("Try again"), undefined);
    answer = "answer";
    await press("Alex Rivera");
    assert.notEqual(sends[1]?.key, sends[0]?.key);
    assert.equal(saved.size, 1);
  } finally {
    await unmount(page);
  }
});

test("a reload keeps the unconfirmed attempt for the same admin and never shows it to another", async () => {
  const page = await mountPage();
  try {
    await openBox();
    answer = "save-then-lose-answer";
    await press("Alex Rivera");
    const { readInviteAttempt } = await import("./invite-attempt.ts");
    assert.equal(readInviteAttempt(admin.id)?.key, sends[0]?.key, "kept in this tab's storage, so a reload finds it");
    assert.equal(readInviteAttempt("per_other_admin"), null, "another admin on this tab has none");
  } finally {
    await unmount(page);
  }
});
