// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";

const calls: string[] = [];
const pushed: string[] = [];
/**
 * The server, as far as this page can tell: the names it holds, which only a check writes (and not once a pass
 * fixed them), and what the check leaves that is not the admin's. The server makes what has no owner the
 * admin's on its own (reference-implementation/test/people-first-invite-auto-claim.test.ts), so here a check
 * either passes or names what is left.
 */
const server: { displayName: string; signInName: string; passed: boolean } = { displayName: "", signInName: "", passed: false };
/** What the check leaves that is not the admin's (`ownership`), and what "Make them mine" would move of it (`plan`). */
type Left = { summary: string; unowned: Record<string, number>; plan: { counts: Record<string, number> } | null };
let left: Left | null = null;
/** The server has only ever had this admin. */
let onlyEverOne = false;
/** What "Make them mine" cannot make the admin's (records of a data source whose connector is gone): left after the press. */
let stuck: Left | null = null;
let checkRefusal: unknown;
mock.module("next/navigation", { exports: { usePathname: () => "/settings/people/before-invite", useRouter: () => ({ push: (href: string) => pushed.push(href), refresh: () => undefined }) } });
/**
 * As runFirstInviteCheck answers (reference-implementation/server/people-upgrade.ts): "Make them mine" is offered when
 * the check did not pass, the server has only ever had this admin, and the press would move something.
 */
const answer = () => {
  const offered = !server.passed && onlyEverOne && left?.plan != null;
  return {
    ok: true,
    claimOffered: offered,
    claimPlan: offered ? left?.plan : null,
    displayName: server.displayName,
    invitingAllowed: server.passed,
    signInName: server.signInName,
    ownership: server.passed || !left ? null : { summary: left.summary, unowned: left.unowned },
  };
};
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
        server.passed = left === null;
      }
      // After a pass nothing is written: the answer carries the stored names, not the typed ones.
      return answer();
    },
    claimUnassigned: async (checked: { displayName: string; signInName: string }) => {
      calls.push(`claim ${checked.signInName} / ${checked.displayName}`);
      if (checked.displayName !== server.displayName || checked.signInName !== server.signInName) {
        return {
          ok: false,
          message: "Your names changed on another page. Check them, then press Continue.",
          changed: { displayName: server.displayName, signInName: server.signInName },
        };
      }
      // The server makes what is left the admin's, then runs the same check again; it never offers the press twice
      // (claimUnassigned in reference-implementation/server/people-upgrade.ts).
      left = stuck;
      server.passed = stuck === null;
      return { ...answer(), claimOffered: false, claimPlan: null };
    },
  },
});
mock.module("../owner-password-first-setup-actions.ts", { exports: { requestOwnerPasswordWindowAction: async () => ({ ok: true }) } });

function reset(options: { left?: Left; onlyEverOne?: boolean } = {}) {
  calls.length = 0;
  pushed.length = 0;
  Object.assign(server, { displayName: "", passed: false, signInName: "" });
  left = options.left ?? null;
  onlyEverOne = options.onlyEverOne ?? false;
  stuck = null;
  checkRefusal = undefined;
}

async function openCheck(savedName = "Sam Rivera", serviceName: string | null = null) {
  const dom = new JSDOM('<div id="root"></div>', { pretendToBeVisual: true, url: "http://localhost/settings/people/before-invite" });
  Object.assign(globalThis, { React, self: dom.window, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true });
  // The panel is a dialog drawn outside the page; it needs what a browser gives it to open and close.
  const names = ["Element", "HTMLElement", "HTMLInputElement", "HTMLButtonElement", "HTMLFormElement", "Node", "Event", "FormData", "DocumentFragment", "ShadowRoot", "MouseEvent", "KeyboardEvent", "FocusEvent", "PointerEvent", "MutationObserver", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "SVGElement"] as const;
  for (const name of names) {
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
        state={{ displayName: savedName, hasOutsideAddress: false, invitingAllowed: false, serviceName, signInName: "sam" }}
        title="Before you invite someone"
      />
    )
  );
  /** The button with this name, as a person reads it. */
  const button = (name: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === name);
  /** The open panel, if any: it is drawn outside the page, as a dialog. */
  const panel = () => document.querySelector("[role='dialog']");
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
  const text = () => container.textContent ?? "";
  return { button, container, dom, field, panel, press, root, text, type };
}

async function close({ dom, root }: Awaited<ReturnType<typeof openCheck>>) {
  await React.act(async () => root.unmount());
  dom.window.close();
}

test("the sign-in name is its own step, and a pass opens the invite form with nothing to read first", async () => {
  reset();
  const page = await openCheck();
  try {
    assert.equal(page.container.querySelector("h2")?.textContent, "Choose your sign-in name");
    assert.deepEqual([...page.container.querySelectorAll("button")].map((b) => b.textContent), ["Continue"], "one act");
    await page.type("Your sign-in name", "  SAM ");
    await page.press("Continue");
    assert.deepEqual(calls, ["check   SAM  / Sam Rivera / only if unnamed"]);
    assert.deepEqual(pushed, ["/settings/people?invite=1"], "the invite form opens");
    assert.doesNotMatch(page.text(), /Everything here is yours|must belong to you/, "no panel and no list of what is theirs");
  } finally {
    await close(page);
  }
});

test("what cannot be the admin's is one sentence in a person's words, no panel; the server's list is under Technical details", async () => {
  reset({
    left: {
      plan: { counts: { app: 2, other: 1 } },
      summary: "Some things here have no owner: 2 client metadata documents, 1 webhooks. Inviting stays off until they are sorted out.",
      unowned: { "client metadata documents": 2, webhooks: 1 },
    },
  });
  const page = await openCheck();
  try {
    await page.press("Continue");
    assert.deepEqual(pushed, [], "inviting is still off");
    assert.equal(Boolean(page.panel()), false, "no panel");
    const status = page.container.querySelector("[role='status']");
    assert.equal(status?.textContent, "Some things here are not yours: apps and other items. Inviting is off until they are.");
    assert.deepEqual([...page.container.querySelectorAll("form button")].map((b) => b.textContent), ["Continue"], "one act");
    const details = page.container.querySelector("details");
    assert.equal(details?.querySelector("summary")?.textContent, "Technical details");
    assert.match(details?.textContent ?? "", /2 client metadata documents, 1 webhooks/);
    assert.doesNotMatch(page.container.querySelector("form")?.textContent ?? "", /client metadata documents|sorted out/, "the server's kinds stay under Technical details");
    assert.equal(page.field("Your sign-in name").value, "sam", "the names the server saved");
  } finally {
    await close(page);
  }
});

/**
 * Saved under an owner id that names no person: a data source (its records move with it) and apps. The server's row
 * counts are not the panel's numbers: the panel says the distinct things the press moves.
 */
const SAVED_BEFORE: Left = {
  plan: { counts: { app: 2, "data source": 1 } },
  summary: "Some things here have no owner: 1 sources, 3 apps, records from 1 sources that are not yours.",
  unowned: { apps: 3, records: 1, sources: 1 },
};

test("on a server that has only ever had this admin, a panel says what was saved before their sign-in, and Make them mine opens the invite form", async () => {
  reset({ left: SAVED_BEFORE, onlyEverOne: true });
  const page = await openCheck();
  try {
    await page.press("Continue");
    const panel = page.panel();
    assert.equal(Boolean(panel), true, "the panel opens");
    assert.equal(panel?.querySelector("h2")?.textContent, "Already on this server");
    assert.equal(
      panel?.querySelector("p")?.textContent,
      "This server holds some things saved before your sign-in was set up: 1 data source and 2 apps. Only you have ever had an account here, so they are yours."
    );
    assert.deepEqual([...(panel?.querySelectorAll("button") ?? [])].map((b) => b.textContent), ["Cancel", "Make them mine"]);
    assert.equal(Boolean(page.container.querySelector("[role='status']")), false, "the sentence is in the panel only");
    const words = [...(panel?.querySelectorAll("h2, p, small, [class*='help'], [class*='hint']") ?? [])].map((el) => el.tagName);
    assert.deepEqual(words, ["H2", "P"], "one heading and one sentence, set at one size by the panel (before-invite-check.module.css)");
    await page.press("Make them mine");
    assert.deepEqual(calls, ["check sam / Sam Rivera / only if unnamed", "claim sam / Sam Rivera"], "the names the server checked");
    assert.deepEqual(pushed, ["/settings/people?invite=1"], "the same check ran again and passed, so the invite form opens");
  } finally {
    await close(page);
  }
});

test("what a press could not make the admin's is said on the page, and the panel does not open again", async () => {
  reset({ left: SAVED_BEFORE, onlyEverOne: true });
  stuck = { plan: null, summary: "Some things here have no owner: records from 1 sources that are not yours.", unowned: { records: 1 } };
  const page = await openCheck();
  try {
    await page.press("Continue");
    await page.press("Make them mine");
    assert.equal(Boolean(page.panel()), false, "no panel loop");
    assert.deepEqual(pushed, []);
    const said = "Some things here are not yours: records. Inviting is off until they are.";
    assert.equal(page.container.querySelector("[role='status']")?.textContent, said);
    await page.press("Continue");
    assert.equal(Boolean(page.panel()), false, "a second Continue checks again: nothing left can be moved, so no panel");
    assert.equal(page.container.querySelector("[role='status']")?.textContent, said);
    assert.deepEqual(calls, ["check sam / Sam Rivera / only if unnamed", "claim sam / Sam Rivera", "check sam / Sam Rivera / only if unnamed"]);
  } finally {
    await close(page);
  }
});

test("on a server that has only ever had this admin, nothing the press could move shows no panel: the page says what is left", async () => {
  reset({ left: { plan: null, summary: "Some things here have no owner: 1 source settings.", unowned: { "source settings": 1 } }, onlyEverOne: true });
  const page = await openCheck();
  try {
    await page.press("Continue");
    assert.equal(Boolean(page.panel()), false, "no panel and no Make them mine");
    assert.equal(page.button("Make them mine"), undefined);
    assert.equal(
      page.container.querySelector("[role='status']")?.textContent,
      "Some things here are not yours: data sources. Inviting is off until they are."
    );
    assert.deepEqual(pushed, []);
  } finally {
    await close(page);
  }
});

test("closing the panel cancels: nothing is made the admin's and inviting stays off", async () => {
  reset({ left: SAVED_BEFORE, onlyEverOne: true });
  const page = await openCheck();
  try {
    await page.press("Continue");
    await page.press("Cancel");
    assert.equal(Boolean(page.panel()), false, "the panel is closed");
    assert.deepEqual(calls, ["check sam / Sam Rivera / only if unnamed"], "no claim");
    assert.deepEqual(pushed, []);
    assert.equal(page.button("Continue")?.disabled, false, "Continue opens it again");
  } finally {
    await close(page);
  }
});

test("names changed on another page between the check and the press: nothing is claimed, the stored names show, Continue checks them", async () => {
  reset({ left: SAVED_BEFORE, onlyEverOne: true });
  const page = await openCheck();
  try {
    await page.press("Continue");
    server.signInName = "samb";
    await page.press("Make them mine");
    assert.equal(Boolean(page.panel()), false);
    assert.deepEqual(pushed, []);
    assert.equal(left, SAVED_BEFORE, "nothing was claimed");
    assert.equal(page.field("Your sign-in name").value, "samb");
    assert.match(page.text(), /Your names changed on another page/);
  } finally {
    await close(page);
  }
});

test("every sentence on the step is set at one size: plain paragraphs, nothing smaller or larger", async () => {
  reset({ left: { plan: null, summary: "Some things here have no owner: 1 apps.", unowned: { apps: 1 } } });
  const page = await openCheck();
  try {
    await page.press("Continue");
    const form = page.container.querySelector("form")!;
    // A field's own help keeps the console's one field-help style (Field); every other sentence is a plain paragraph.
    const sentences = [...form.querySelectorAll("p, small, [class*='help'], [class*='hint']")].filter((el) => !el.closest(".pdpp-field"));
    assert.ok(sentences.length >= 2, "the step's sentence and the verdict");
    for (const sentence of sentences) {
      assert.equal(sentence.tagName, "P", `"${sentence.textContent}" is a paragraph`);
      assert.equal(sentence.getAttribute("class"), null, `"${sentence.textContent}" carries no size of its own`);
    }
  } finally {
    await close(page);
  }
});

test("with no name yet, the name field's help is the one sentence in the field style; the rest are plain paragraphs", async () => {
  reset();
  const page = await openCheck("");
  try {
    const form = page.container.querySelector("form")!;
    assert.equal(form.querySelector(".pdpp-field .pdpp-field__hint")?.textContent, "The invitation shows it.", "the field's own help is there");
    const sentences = [...form.querySelectorAll("p, small, [class*='help'], [class*='hint']")].filter((el) => !el.closest(".pdpp-field"));
    assert.ok(sentences.length >= 1, "the step's sentence");
    for (const sentence of sentences) {
      assert.equal(sentence.tagName, "P", `"${sentence.textContent}" is a paragraph`);
      assert.equal(sentence.getAttribute("class"), null, `"${sentence.textContent}" carries no size of its own`);
    }
  } finally {
    await close(page);
  }
});

test("a page that is out of date after the pass is shown the stored name and still opens the invite form", async () => {
  reset();
  Object.assign(server, { displayName: "Sam B", passed: true, signInName: "sam" });
  const page = await openCheck();
  try {
    await page.type("Your sign-in name", "sam-c");
    await page.press("Continue");
    assert.equal(page.field("Your sign-in name").value, "sam");
    assert.deepEqual(pushed, ["/settings/people?invite=1"]);
  } finally {
    await close(page);
  }
});

test("a check the server could not finish says so and keeps the names typed, ready to send again", async () => {
  reset();
  checkRefusal = { ok: false, message: "Couldn't turn on invitations. Try again." };
  const page = await openCheck("");
  try {
    await page.type("Your name", "Ada Lovelace");
    await page.type("Your sign-in name", "ada");
    await page.press("Continue");
    assert.deepEqual(calls, ["check ada / Ada Lovelace / only if unnamed"]);
    assert.match(page.text(), /Couldn't turn on invitations\. Try again\./);
    assert.equal(page.field("Your name").value, "Ada Lovelace");
    assert.equal(page.field("Your sign-in name").value, "ada");
    assert.equal(page.button("Continue")?.disabled, false, "the person can send it again");
  } finally {
    await close(page);
  }
});

test("an admin with no name yet gives it in the same step, and can then invite", async () => {
  reset();
  const page = await openCheck("");
  try {
    assert.ok(page.container.querySelector("input[name='display-name']"), "the step asks for a name");
    const hint = page.container.querySelector("#invite-display-name")?.closest(".pdpp-field")?.querySelector(".pdpp-field__hint");
    assert.equal(hint?.textContent, "The invitation shows it.", "the field says why the name is asked, as field help");
    assert.doesNotMatch(page.text(), /Add your name in Settings/, "the step asks here; it does not also send the admin to Settings");
    await page.type("Your name", "Ada");
    await page.type("Your sign-in name", "ada");
    await page.press("Continue");
    assert.deepEqual(calls, ["check ada / Ada / only if unnamed"]);
    assert.equal(server.displayName, "Ada", "the name is saved");
    assert.deepEqual(pushed, ["/settings/people?invite=1"], "the invite form opens");
    assert.equal(page.container.querySelector("input[name='display-name']"), null, "named now, so not asked again");
  } finally {
    await close(page);
  }
});

test("an admin who has a name is asked only for the sign-in name; another tab's name is kept", async () => {
  reset();
  server.displayName = "Sam B";
  const page = await openCheck();
  try {
    assert.equal(page.container.querySelector("input[name='display-name']"), null, "no name field");
    assert.ok(page.field("Your sign-in name"), "the sign-in name field");
    await page.press("Continue");
    assert.deepEqual(calls, ["check sam / Sam Rivera / only if unnamed"]);
    assert.equal(server.displayName, "Sam B", "this step never renames the admin");
  } finally {
    await close(page);
  }
});

test("an admin with no name yet is offered the service's name, already filled in", async () => {
  reset();
  const page = await openCheck("", "Ada Service");
  try {
    assert.equal(page.field("Your name").value, "Ada Service", "the service's name prefills the field");
    await page.type("Your sign-in name", "ada");
    await page.press("Continue");
    assert.deepEqual(calls, ["check ada / Ada Service / only if unnamed"], "left unchanged, it is sent as it was offered");
  } finally {
    await close(page);
  }
});
