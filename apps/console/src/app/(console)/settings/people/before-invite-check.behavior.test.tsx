// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";

const calls: string[] = [];
/** The server, as far as this page can tell: what a check saved, and what a claim and a pass then fix. */
const server: { displayName: string; signInName: string; passed: boolean } = { displayName: "", signInName: "", passed: false };
let offered = true;
let ownership: { claimable: number; counts: Record<string, number>; summary: string; unowned: Record<string, number> } = {
  claimable: 2,
  counts: {},
  summary: "2 records have no owner.",
  unowned: { records: 0 },
};
let claimAnswer: unknown;
mock.module("next/navigation", { exports: { useRouter: () => ({ refresh: () => undefined }) } });
mock.module("./people-actions.ts", {
  exports: {
    checkFirstInvite: async (signInName: string, displayName: string) => {
      calls.push(`check ${signInName} / ${displayName}`);
      server.displayName = displayName.trim();
      server.signInName = signInName.trim().toLowerCase();
      return { ok: true, claimOffered: offered, invitingAllowed: false, signInName: server.signInName, ownership };
    },
    claimUnassigned: async () => {
      calls.push("claim");
      if (claimAnswer) {
        return claimAnswer;
      }
      // The claim sends no names: it rechecks the ones the server saved, and answers with them.
      server.passed = true;
      return passed(server.signInName);
    },
  },
});
mock.module("../owner-password-first-setup-actions.ts", { exports: { requestOwnerPasswordWindowAction: async () => ({ ok: true }) } });

const passed = (signInName: string) => ({
  ok: true,
  claimOffered: false,
  invitingAllowed: true,
  signInName,
  ownership: { claimable: 0, counts: { sources: 2, apps: 1, tokens: 3 }, summary: "", unowned: {} },
});

function reset(options: { claimOffered?: boolean; unowned?: Record<string, number> } = {}) {
  calls.length = 0;
  Object.assign(server, { displayName: "", passed: false, signInName: "" });
  offered = options.claimOffered ?? true;
  ownership = { claimable: 2, counts: {}, summary: "2 records have no owner.", unowned: options.unowned ?? { records: 0 } };
  claimAnswer = undefined;
}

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
  /** The button with this name, as a person reads it. */
  const button = (name: string) => [...container.querySelectorAll("button")].find((b) => b.textContent === name);
  const link = (name: string) => [...container.querySelectorAll("a")].find((a) => a.textContent === name);
  /** Press a real button: a submit button runs the form's own submit, as a click does in a browser. */
  const press = async (name: string) => {
    const target = button(name);
    assert.ok(target, `a button named "${name}"`);
    await React.act(async () => target.click());
  };
  const field = (label: string) => container.querySelector<HTMLInputElement>(`input[name='${label === "Your name" ? "display-name" : "sign-in-name"}']`)!;
  /** Type into a field the way a person does: the input event React listens to. */
  const type = async (label: string, value: string) =>
    React.act(async () => {
      const input = field(label);
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
  const tone = (name: string) => button(name)?.getAttribute("data-tone");
  const filled = () => container.querySelectorAll("button[data-tone='filled']").length;
  return { button, container, dom, field, filled, link, press, root, tone, type };
}

async function close({ dom, root }: Awaited<ReturnType<typeof openCheck>>) {
  await React.act(async () => root.unmount());
  dom.window.close();
}

test("records with no owner are offered to the only person here, and Check, Make them mine, Invite someone run on one screen", async () => {
  reset();
  const page = await openCheck();
  try {
    assert.equal(page.tone("Check"), "filled", "the only action is the filled one");
    await page.press("Check");
    assert.deepEqual(calls, ["check sam / Sam Rivera"]);
    assert.match(
      page.container.textContent ?? "",
      /2 records aren’t assigned to anyone\. They were copied before this server had people\. Make them yours to turn on inviting\./
    );
    assert.equal(page.link("Invite someone"), undefined);
    assert.equal(page.tone("Make them mine"), "filled");
    assert.equal(page.tone("Check again"), "outlined");
    assert.equal(page.filled(), 1, "never two filled buttons");
    await page.press("Make them mine");
    assert.deepEqual(calls, ["check sam / Sam Rivera", "claim"]);
    assert.match(page.container.textContent ?? "", /Everything here is yours\. 2 data sources, 1 app and 3 tokens\./);
    assert.equal(page.button("Make them mine"), undefined);
    assert.equal(page.button("Check again"), undefined);
    assert.equal(page.link("Invite someone")?.getAttribute("href"), "/settings/people?invite=1");
    assert.equal(page.container.querySelector("form button"), null, "the link is the one action left");
    // The fields show what the server holds, and the server holds what the check saved.
    assert.deepEqual({ name: page.field("Your name").value, signIn: page.field("Your sign-in name").value }, { name: "Sam Rivera", signIn: "sam" });
    assert.equal(page.field("Your sign-in name").readOnly, true);
    assert.deepEqual(server, { displayName: "Sam Rivera", passed: true, signInName: "sam" });
  } finally {
    await close(page);
  }
});

test("a sign-in name edited after a failed check cannot be claimed under: Check again comes first, and the page shows what the server saved", async () => {
  reset();
  const page = await openCheck();
  try {
    await page.press("Check");
    assert.equal(server.signInName, "sam");
    await page.type("Your sign-in name", "sam2");
    assert.equal(page.button("Make them mine")?.disabled, true, "the claim is off while the field differs from the last check");
    assert.equal(page.tone("Check again"), "filled");
    assert.equal(page.tone("Make them mine"), "outlined");
    assert.equal(page.filled(), 1, "never two filled buttons");
    await page.press("Make them mine");
    assert.deepEqual(calls, ["check sam / Sam Rivera"], "the disabled button sends nothing");
    // Typing the checked name back makes the last check current again.
    await page.type("Your sign-in name", "sam");
    assert.equal(page.button("Make them mine")?.disabled, false);
    await page.type("Your sign-in name", "sam2");
    await page.press("Check again");
    assert.deepEqual(calls, ["check sam / Sam Rivera", "check sam2 / Sam Rivera"]);
    assert.equal(server.signInName, "sam2");
    assert.equal(page.button("Make them mine")?.disabled, false);
    assert.equal(page.tone("Make them mine"), "filled");
    await page.press("Make them mine");
    assert.equal(page.field("Your sign-in name").value, "sam2");
    assert.equal(page.field("Your sign-in name").value, server.signInName, "the screen and the server agree");
    assert.equal(server.passed, true);
  } finally {
    await close(page);
  }
});

test("a display name edited after a failed check is checked before anything is assigned", async () => {
  reset();
  const page = await openCheck();
  try {
    await page.press("Check");
    await page.type("Your name", "Samantha Rivera");
    assert.equal(page.button("Make them mine")?.disabled, true);
    assert.equal(page.tone("Check again"), "filled");
    await page.press("Check again");
    assert.equal(server.displayName, "Samantha Rivera");
    await page.press("Make them mine");
    assert.equal(page.field("Your name").value, "Samantha Rivera");
    assert.equal(page.field("Your name").value, server.displayName);
  } finally {
    await close(page);
  }
});

test("after a pass the fields show the server's sign-in name, not what was typed", async () => {
  reset();
  const page = await openCheck();
  try {
    await page.type("Your sign-in name", "  SAM ");
    await page.press("Check");
    claimAnswer = passed("sam");
    await page.press("Make them mine");
    assert.equal(page.field("Your sign-in name").value, "sam");
  } finally {
    await close(page);
  }
});

test("Enter in a field checks: the form's default button is Check again, never Make them mine", async () => {
  reset();
  const page = await openCheck();
  try {
    await page.press("Check");
    // Implicit submission presses the first submit button in the form.
    const first = page.container.querySelector<HTMLButtonElement>("form button[type='submit']");
    assert.equal(first?.textContent, "Check again");
    assert.equal(first?.disabled, false);
    assert.equal(page.button("Make them mine")?.getAttribute("type"), "button");
    await page.type("Your sign-in name", "sam3");
    await page.press("Check again");
    assert.deepEqual(calls, ["check sam / Sam Rivera", "check sam3 / Sam Rivera"]);
  } finally {
    await close(page);
  }
});

test("when records cannot all be assigned the blocker stays on the screen beside the offer", async () => {
  reset({ unowned: { records: 1 } });
  ownership.summary = "Some things here have no owner: 2 apps, records from 1 sources that are not yours. Inviting stays off until they are sorted out.";
  const page = await openCheck();
  try {
    await page.press("Check");
    const text = page.container.textContent ?? "";
    assert.match(text, /Make them yours, then deal with what is left\./);
    assert.doesNotMatch(text, /to turn on inviting/);
    assert.match(text, /records from 1 sources that are not yours\. Inviting stays off/);
    assert.ok(page.button("Make them mine"));
  } finally {
    await close(page);
  }
});

test("with two or more people the button is absent and the text says inviting is off until these are assigned", async () => {
  reset({ claimOffered: false });
  const page = await openCheck();
  try {
    await page.press("Check");
    assert.match(page.container.textContent ?? "", /Inviting is off until these are assigned\./);
    assert.equal(page.button("Make them mine"), undefined);
    assert.equal(page.button("Invite someone")?.disabled, true);
    assert.equal(page.tone("Invite someone"), "outlined");
    assert.equal(page.tone("Check again"), "filled");
    assert.deepEqual(calls, ["check sam / Sam Rivera"]);
    // The check stays available, and the names stay editable, so it can be run again without a reload.
    assert.equal(page.field("Your sign-in name").readOnly, false);
    ownership = { claimable: 0, counts: { sources: 2, apps: 1, tokens: 3 }, summary: "", unowned: {} };
    offered = false;
    await page.press("Check again");
    assert.deepEqual(calls, ["check sam / Sam Rivera", "check sam / Sam Rivera"]);
  } finally {
    await close(page);
  }
});

test("a refused claim says so and leaves the offer in place", async () => {
  reset();
  claimAnswer = { ok: false, message: "This is only possible while you are the only person here." };
  const page = await openCheck();
  try {
    await page.press("Check");
    await page.press("Make them mine");
    assert.match(page.container.textContent ?? "", /only possible while you are the only person here/);
    assert.ok(page.button("Make them mine"));
    assert.ok(page.button("Check again"), "a refused claim does not remove the check");
  } finally {
    await close(page);
  }
});
