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

test("when no field is individually required there is nothing to name and the submit stays live", async () => {
  await mounted([spec("user", "Username", false), spec("pass", "Password", false, { secret: true, type: "password" })], false, async (c) => {
    assert.equal(submit(c).disabled, false);
    assert.equal(reasonOf(c), null);
  });
});
