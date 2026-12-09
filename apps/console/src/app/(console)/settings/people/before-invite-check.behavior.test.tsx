// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";

const calls: string[] = [];
/**
 * The server, as far as this page can tell: the names it holds, which only a check writes (and not once a
 * pass fixed them), and what a claim does with the names it is sent. The route's own behavior is proven
 * against both stores in reference-implementation/test/people-claim-unowned-two-pages.test.ts.
 */
const server: { displayName: string; signInName: string; passed: boolean } = { displayName: "", signInName: "", passed: false };
let offered = true;
let ownership: { claimable: number; counts: Record<string, number>; summary: string; unowned: Record<string, number> } = {
  claimable: 2,
  counts: {},
  summary: "2 records have no owner.",
  unowned: { records: 0 },
};
let claimAnswer: unknown;
let checkRefusal: unknown;
const passedCounts = { claimable: 0, counts: { sources: 2, apps: 1, tokens: 3 }, summary: "", unowned: {} };
mock.module("next/navigation", { exports: { useRouter: () => ({ refresh: () => undefined }) } });
mock.module("./people-actions.ts", {
  exports: {
    checkFirstInvite: async (signInName: string, displayName: string, onlyIfUnnamed?: boolean) => {
      calls.push(`check ${signInName} / ${displayName}${onlyIfUnnamed ? " / only if unnamed" : ""}`);
      if (checkRefusal) {
        return checkRefusal;
      }
      if (!server.passed) {
        // `onlyIfUnnamed` keeps a name the admin already saved, as the route does
        // (reference-implementation/test/people-first-invite-kept-name.test.ts).
        if (!onlyIfUnnamed || server.displayName === "") server.displayName = displayName.trim();
        server.signInName = signInName.trim().toLowerCase();
      }
      // After a pass nothing is written: the answer carries the stored names, not the typed ones.
      return {
        ok: true,
        claimOffered: !server.passed && offered,
        displayName: server.displayName,
        invitingAllowed: server.passed,
        signInName: server.signInName,
        ownership: server.passed ? passedCounts : ownership,
      };
    },
    claimUnassigned: async (names: { displayName: string; signInName: string }) => {
      calls.push(`claim ${names.signInName} / ${names.displayName}`);
      if (claimAnswer) {
        return claimAnswer;
      }
      if (names.displayName !== server.displayName || names.signInName !== server.signInName) {
        return {
          ok: false,
          changed: { displayName: server.displayName, signInName: server.signInName },
          message: "Your name or sign-in name changed since you checked. Check again.",
        };
      }
      server.passed = true;
      return passed(server.displayName, server.signInName);
    },
  },
});
mock.module("../owner-password-first-setup-actions.ts", { exports: { requestOwnerPasswordWindowAction: async () => ({ ok: true }) } });

const passed = (displayName: string, signInName: string) => ({
  ok: true,
  claimOffered: false,
  displayName,
  invitingAllowed: true,
  signInName,
  ownership: passedCounts,
});

function reset(options: { claimOffered?: boolean; unowned?: Record<string, number> } = {}) {
  calls.length = 0;
  Object.assign(server, { displayName: "", passed: false, signInName: "" });
  offered = options.claimOffered ?? true;
  ownership = { claimable: 2, counts: {}, summary: "2 records have no owner.", unowned: options.unowned ?? { records: 0 } };
  claimAnswer = undefined;
  checkRefusal = undefined;
}

async function openCheck(savedName = "Sam Rivera") {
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
        state={{ displayName: savedName, hasOutsideAddress: false, invitingAllowed: false, signInName: "sam" }}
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
  /** The two names drawn as text once the check has passed: label, then value. */
  const names = () => [...container.querySelectorAll("dt, dd")].map((el) => el.textContent);
  const tone = (name: string) => button(name)?.getAttribute("data-tone");
  const filled = () => container.querySelectorAll("button[data-tone='filled']").length;
  return { button, container, dom, field, filled, link, names, press, root, tone, type };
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
    assert.deepEqual(calls, ["check sam / Sam Rivera", "claim sam / Sam Rivera"]);
    assert.match(page.container.textContent ?? "", /Everything here is yours\. 2 data sources, 1 app, and 3 tokens\./);
    assert.equal(page.button("Make them mine"), undefined);
    assert.equal(page.button("Check again"), undefined);
    assert.equal(page.link("Invite someone")?.getAttribute("href"), "/settings/people?invite=1");
    assert.equal(page.container.querySelector("form button"), null, "the link is the one action left");
    // The names are text now, the server's own; nothing on the page can be typed into.
    assert.deepEqual(page.names(), ["Your name", "Sam Rivera", "Your sign-in name", "sam"]);
    assert.equal(page.container.querySelectorAll("input").length, 0, "no textbox after a pass");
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
    assert.deepEqual(page.names(), ["Your name", "Sam Rivera", "Your sign-in name", "sam2"]);
    assert.equal(page.names()[3], server.signInName, "the screen and the server agree");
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
    assert.equal(page.names()[1], "Samantha Rivera");
    assert.equal(page.names()[1], server.displayName);
  } finally {
    await close(page);
  }
});

test("after a pass the page shows the names the server answered with, not what was typed", async () => {
  reset();
  const page = await openCheck();
  try {
    await page.type("Your sign-in name", "  SAM ");
    await page.press("Check");
    assert.equal(page.field("Your sign-in name").value, "sam", "the server's answer replaces what was typed");
    await page.press("Make them mine");
    assert.deepEqual(page.names(), ["Your name", "Sam Rivera", "Your sign-in name", "sam"]);
  } finally {
    await close(page);
  }
});

test("another page changed the name after this one checked: the claim is refused, the page shows the server's name, and nothing is assigned until it checks again", async () => {
  reset();
  const page = await openCheck();
  try {
    await page.press("Check");
    // Another page saves a new display name on its own failed check.
    server.displayName = "Sam B";
    await page.press("Make them mine");
    assert.equal(server.passed, false, "nothing was assigned");
    assert.match(page.container.textContent ?? "", /changed since you checked\. Check again\./);
    assert.equal(page.field("Your name").value, "Sam B", "the page shows what the server holds");
    assert.equal(page.button("Make them mine")?.disabled, true, "off until the names are checked again");
    assert.equal(page.tone("Check again"), "filled");
    await page.press("Check again");
    assert.equal(page.button("Make them mine")?.disabled, false);
    await page.press("Make them mine");
    assert.deepEqual(page.names(), ["Your name", "Sam B", "Your sign-in name", "sam"]);
    assert.equal(page.names()[1], server.displayName);
  } finally {
    await close(page);
  }
});

test("a page that is out of date after the pass is shown the stored name, not the one it sent", async () => {
  reset();
  const page = await openCheck();
  try {
    await page.press("Check");
    // Another page passes the check with a different display name.
    Object.assign(server, { displayName: "Sam B", passed: true });
    await page.press("Check again");
    assert.deepEqual(page.names(), ["Your name", "Sam B", "Your sign-in name", "sam"]);
    assert.equal(page.container.querySelectorAll("input").length, 0, "no textbox after a pass");
    assert.equal(page.link("Invite someone")?.getAttribute("href"), "/settings/people?invite=1");
  } finally {
    await close(page);
  }
});

test("a page that opened with no name keeps one saved in another tab since, and shows it", async () => {
  reset();
  const page = await openCheck("");
  try {
    // Another tab saves the admin's name after this page opened with none.
    server.displayName = "Ada Lovelace";
    await page.type("Your name", "Ada");
    await page.press("Check");
    assert.deepEqual(calls, ["check sam / Ada / only if unnamed"]);
    assert.equal(server.displayName, "Ada Lovelace", "the other tab's name stays");
    assert.equal(page.field("Your name").value, "Ada Lovelace", "the page shows the saved name");
    // The page now shows a name, so an edit made here is the person's choice and replaces it.
    await page.type("Your name", "Ada L");
    await page.press("Check again");
    assert.deepEqual(calls.slice(1), ["check sam / Ada L"]);
    assert.equal(server.displayName, "Ada L");
  } finally {
    await close(page);
  }
});

test("a name the page was shown after a refused claim is the stored one: an edit made after it replaces it", async () => {
  reset();
  const page = await openCheck("");
  try {
    await page.type("Your name", "Ada");
    await page.press("Check");
    assert.deepEqual(calls, ["check sam / Ada / only if unnamed"]);
    // Another tab changes the name; the claim is refused and the page shows the stored name.
    server.displayName = "Ada Lovelace";
    await page.press("Make them mine");
    assert.equal(page.field("Your name").value, "Ada Lovelace");
    // The person edits it on purpose: the check saves the edit.
    await page.type("Your name", "Ada L");
    await page.press("Check again");
    assert.deepEqual(calls.slice(2), ["check sam / Ada L"]);
    assert.equal(server.displayName, "Ada L");
    assert.equal(page.field("Your name").value, "Ada L");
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

test("a check the server could not finish says so and keeps the names typed, ready to send again", async () => {
  reset();
  checkRefusal = { ok: false, message: "Couldn't turn on invitations. Try again." };
  const page = await openCheck();
  try {
    await page.type("Your name", "Ada Lovelace");
    await page.type("Your sign-in name", "ada");
    await page.press("Check");
    assert.deepEqual(calls, ["check ada / Ada Lovelace"]);
    assert.match(page.container.textContent ?? "", /Couldn't turn on invitations\. Try again\./);
    assert.equal(page.field("Your name").value, "Ada Lovelace");
    assert.equal(page.field("Your sign-in name").value, "ada");
    assert.ok(page.button("Check") && !page.button("Check")?.disabled, "the person can send it again");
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
