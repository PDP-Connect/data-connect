// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Sweep D row 48 (the disabled-reason half): the greyed submit on a manifest-declared key form names the
 * first empty required field, in displayed order, by its label. Optional fields never count.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import { act } from "react";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost" });
Object.assign(globalThis, {
  React,
  document: dom.window.document,
  Event: dom.window.Event,
  HTMLElement: dom.window.HTMLElement,
  HTMLInputElement: dom.window.HTMLInputElement,
  IS_REACT_ACT_ENVIRONMENT: true,
  // next/link reads `self` when it mounts (the sign-in form links to the service's help).
  self: dom.window,
  window: dom.window,
});
Object.defineProperty(globalThis, "navigator", { configurable: true, value: dom.window.navigator });

type Spec = import("./credential-fields.tsx").CredentialFieldSpec;
const spec = (name: string, label: string, required: boolean, extra: Partial<Spec> = {}): Spec => ({
  autocomplete: null,
  label,
  name,
  placeholder: null,
  required,
  secret: false,
  type: "text",
  ...extra,
});
const MIXED = [spec("server", "Server address", true), spec("note", "Nickname", false), spec("token", "API key", true, { secret: true, type: "password" })];

async function mounted(fields: readonly Spec[], keyIsOptional: boolean, run: (c: HTMLElement) => Promise<void>) {
  const { createRoot } = await import("react-dom/client");
  const { CredentialFields } = await import("./credential-fields.tsx");
  const { SubmitButton } = await import("./submit-button.tsx");
  const container = dom.window.document.createElement("div");
  dom.window.document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <form>
          <CredentialFields fields={fields} idPrefix="key" required={!keyIsOptional} />
          <SubmitButton gate={{ enforced: !keyIsOptional, fields }}>Connect</SubmitButton>
        </form>,
      ),
    );
    await run(container);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
}

const submit = (c: HTMLElement) => c.querySelector<HTMLButtonElement>("button")!;
const reasonOf = (c: HTMLElement) => {
  const id = submit(c).getAttribute("aria-describedby");
  return id ? dom.window.document.getElementById(id)?.textContent : null;
};
async function type(c: HTMLElement, name: string, value: string) {
  const input = c.querySelector<HTMLInputElement>(`input[name="${name}"]`)!;
  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  });
}

test("two empty required fields: the greyed submit names the first one shown, skipping the optional one between", async () => {
  await mounted(MIXED, false, async (c) => {
    assert.equal(submit(c).disabled, true);
    assert.equal(reasonOf(c), "Fill in Server address first.");
    await type(c, "server", "https://jelly.example.test");
    assert.equal(submit(c).disabled, true);
    assert.equal(reasonOf(c), "Fill in API key first.", "the optional Nickname is never asked for");
    await type(c, "token", "synthetic-key");
    assert.equal(submit(c).disabled, false);
    assert.equal(reasonOf(c), null);
    assert.doesNotMatch(c.textContent ?? "", /Fill in/);
  });
});

test("spaces alone do not fill a required field, the same way the server reads it", async () => {
  await mounted(MIXED, false, async (c) => {
    await type(c, "server", "   ");
    assert.equal(reasonOf(c), "Fill in Server address first.");
  });
});

test("a saved value on a retry counts; a saved secret never does", async () => {
  const fields = [spec("server", "Server address", true, { defaultValue: "https://kept.example.test" }), spec("token", "API key", true, { secret: true, defaultValue: "must-not-count" })];
  await mounted(fields, false, async (c) => {
    assert.equal(reasonOf(c), "Fill in API key first.");
  });
});

test("a capture where a blank submit is valid is never greyed", async () => {
  await mounted(MIXED, true, async (c) => {
    assert.equal(submit(c).disabled, false);
    assert.equal(reasonOf(c), null);
  });
});

test("when no field is individually required, one secret box must still be filled, and the submit names them", async () => {
  await mounted([spec("user", "Username", false), spec("pass", "Password", false, { secret: true, type: "password" }), spec("key", "API key", false, { secret: true, type: "password" })], false, async (c) => {
    assert.equal(submit(c).disabled, true);
    assert.equal(reasonOf(c), "Fill in Password or API key first.");
    await type(c, "key", "synthetic-key");
    assert.equal(submit(c).disabled, false);
    assert.equal(reasonOf(c), null);
  });
});

test("an optional capture is live while blank, then waits for its required boxes once one box is filled", async () => {
  await mounted(MIXED, true, async (c) => {
    await type(c, "note", "work");
    assert.equal(reasonOf(c), "Fill in Server address first.");
    await type(c, "note", "");
    assert.equal(submit(c).disabled, false);
  });
});

async function mountedOptionalSignIn(run: (c: HTMLElement) => Promise<void>, savedEmail?: string) {
  const { createRoot } = await import("react-dom/client");
  const { OptionalSignIn } = await import("./credential-fields.tsx");
  const { SubmitButton } = await import("./submit-button.tsx");
  const fields = [spec("email", "Email", true, savedEmail ? { defaultValue: savedEmail } : {}), spec("password", "Password", true, { secret: true, type: "password" })];
  const container = dom.window.document.createElement("div");
  dom.window.document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <form>
          <SubmitButton gate={{ enforced: false, fields, whenChecked: "remember" }}>Connect</SubmitButton>
          <OptionalSignIn checkboxName="remember" fields={fields} home="server" name="Example" />
        </form>,
      ),
    );
    await run(container);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
}

test("the optional sign-in on Connect: live until one box is typed, then names the missing box, live again when unticked", async () => {
  await mountedOptionalSignIn(async (c) => {
    assert.equal(submit(c).disabled, false);
    const tick = c.querySelector<HTMLInputElement>('input[name="remember"]')!;
    await act(async () => tick.click());
    assert.equal(submit(c).disabled, false, "ticked but nothing typed is a blank submission");
    await type(c, "email", "someone@example.test");
    assert.equal(submit(c).disabled, true);
    assert.equal(reasonOf(c), "Fill in Password first.");
    await act(async () => tick.click());
    assert.equal(submit(c).disabled, false, "unticked: the boxes are not sent, so nothing is needed");
    assert.equal(reasonOf(c), null);
    await act(async () => tick.click());
    await type(c, "email", "someone@example.test");
    await type(c, "password", "synthetic-secret");
    assert.equal(submit(c).disabled, false);
  });
});

test("the optional sign-in with a saved box: ticking it greys the button at once and names the empty box", async () => {
  await mountedOptionalSignIn(async (c) => {
    assert.equal(submit(c).disabled, false, "unticked: nothing is sent");
    await act(async () => c.querySelector<HTMLInputElement>('input[name="remember"]')!.click());
    assert.equal(c.querySelector<HTMLInputElement>('input[name="email"]')!.value, "kept@example.test");
    assert.equal(submit(c).disabled, true);
    assert.equal(reasonOf(c), "Fill in Password first.");
  }, "kept@example.test");
});

test("the Connect sign-in gate: always for a required capture, only while the save box is ticked for an optional one", async () => {
  const { signInGate } = await import("./connect-bodies.tsx");
  const fields = [spec("email", "Email", true)];
  const capture = (required: boolean) => ({ checkboxName: "remember", fields, required }) as never;
  assert.deepEqual(signInGate(capture(true)), { enforced: true, fields });
  assert.deepEqual(signInGate(capture(false)), { enforced: false, fields, whenChecked: "remember" });
  assert.equal(signInGate(null), undefined);
});

// The real Connect sign-in form, not a hand-wired copy: the gate must be handed to the button in connect-bodies.tsx,
// and its save box name must be the one the optional form draws.
async function mountedSignInBody(required: boolean, run: (c: HTMLElement) => Promise<void>) {
  const { createRoot } = await import("react-dom/client");
  const { SignInConnectBody } = await import("./connect-bodies.tsx");
  const fields = [spec("email", "Email", true), spec("password", "Password", true, { secret: true, type: "password" })];
  const container = dom.window.document.createElement("div");
  dom.window.document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <SignInConnectBody
          canConnect
          capture={{ checkboxName: "remember", fields, required }}
          service={{ accounts: [], connectorKey: "example", icon: null, name: "Example", tier: null }}
        />,
      ),
    );
    await run(container);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
}

test("SignInConnectBody with an optional capture: ticking the save box and filling one box greys its own Connect button", async () => {
  await mountedSignInBody(false, async (c) => {
    assert.equal(submit(c).disabled, false);
    await act(async () => c.querySelector<HTMLInputElement>('input[name="remember"]')!.click());
    assert.equal(submit(c).disabled, false, "ticked but nothing typed is a blank submission");
    await type(c, "email", "someone@example.test");
    assert.equal(submit(c).disabled, true);
    assert.equal(reasonOf(c), "Fill in Password first.");
    await type(c, "password", "synthetic-secret");
    assert.equal(submit(c).disabled, false);
  });
});

test("SignInConnectBody with a required capture: Connect is greyed until the boxes are filled", async () => {
  await mountedSignInBody(true, async (c) => {
    assert.equal(submit(c).disabled, true);
    assert.equal(reasonOf(c), "Fill in Email first.");
    await type(c, "email", "someone@example.test");
    assert.equal(reasonOf(c), "Fill in Password first.");
    await type(c, "password", "synthetic-secret");
    assert.equal(submit(c).disabled, false);
  });
});
