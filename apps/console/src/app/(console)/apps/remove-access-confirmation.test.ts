// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { JSDOM } from "jsdom";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { RemoveAccessConfirmation, RemoveThisAccess } from "./remove-access-confirmation.tsx";

// The vendored button compiles with the classic JSX runtime under tests.
(globalThis as { React?: typeof React }).React = React;

function noAction(): void {
  // Rendering proof only.
}

const BANNED = /\b(grant|bearer|scope|manifest|stream|connector|OAuth|PKCE)\b/i;
const FORM_RE = /<form[^>]*>([\s\S]*?)<\/form>/;
const CANCEL_RE = /<button[^>]*type="button"[^>]*>[\s\S]*?Cancel[\s\S]*?<\/button>/;

test("the confirmation posts the named ids with the confirmation field, and Cancel sits outside the form", () => {
  const html = renderToStaticMarkup(
    React.createElement(RemoveAccessConfirmation, {
      action: noAction,
      app: "Chat helper",
      retention: ["Chat helper states no limit for keeping your data."],
      fields: [
        ["grant_id", "access-1"],
        ["return_to", "/apps/access-1"],
      ],
      id: "remove-1",
      onCancel: noAction,
      sentence: "Chat helper will no longer read Gmail.",
      submitLabel: "Remove this access",
    })
  );
  // RAISE-RULES 5: the step names what will happen in one sentence.
  assert.match(html, /role="alertdialog"/);
  assert.match(html, /Chat helper will no longer read Gmail\./);
  // Sweep 12-14 row 17: the question is in heading weight, asked once.
  assert.match(html, /<p class="[^"]*font-semibold[^"]*" id="remove-1">/);
  assert.equal(html.match(/Remove this access/g)?.length, 1);
  const form = FORM_RE.exec(html)?.[1] ?? "";
  assert.ok(form, html);
  assert.match(form, /name="grant_id"[^>]*value="access-1"/);
  assert.match(form, /name="confirm_revoke"[^>]*value="yes"/);
  assert.match(form, /type="submit"[\s\S]*?Remove this access/);
  // Cancel is a plain button and is not inside the form, so it cannot post anything.
  assert.doesNotMatch(form, /Cancel/);
  assert.match(html.slice(html.indexOf("</form>")), CANCEL_RE);
  assert.doesNotMatch(html.replace(/name="grant_id"/g, ""), BANNED);
});

test("the confirmation asks what happens to the data, chooses nothing itself, and waits for the answer", async () => {
  const dom = new JSDOM('<div id="root"></div>');
  const previous = { document: globalThis.document, window: globalThis.window };
  Object.assign(globalThis, { document: dom.window.document, window: dom.window, IS_REACT_ACT_ENVIRONMENT: true });
  const root = createRoot(dom.window.document.getElementById("root")!);
  try {
    await act(async () => root.render(React.createElement(RemoveAccessConfirmation, {
      action: noAction, app: "Chat helper", retention: ["Chat helper states no limit for keeping your data."],
      fields: [["grant_id", "access-1"]], id: "remove-1", onCancel: noAction, sentence: "Access will end.", submitLabel: "Remove access",
    })));
    const choices = [...dom.window.document.querySelectorAll<HTMLInputElement>('input[name="pdpp_disposition"]')];
    assert.deepEqual(choices.map((choice) => [choice.value, choice.checked]), [["keep", false], ["delete", false]]);
    assert.match(dom.window.document.querySelector('[data-ending-terms="keep"]')?.textContent ?? "", /states no limit for keeping your data/);
    const submit = dom.window.document.querySelector<HTMLButtonElement>("[data-ending-submit]")!;
    assert.equal(submit.disabled, true);
    await act(async () => choices[1]!.click());
    assert.equal(submit.disabled, false);
  } finally { await act(async () => root.unmount()); Object.assign(globalThis, previous); dom.window.close(); }
});

test("Cancel closes the confirmation without calling the removal action", async () => {
  let actionCalls = 0;
  let cancelCalls = 0;
  const dom = new JSDOM('<div id="root"></div>');
  const previous = { document: globalThis.document, window: globalThis.window };
  Object.assign(globalThis, { document: dom.window.document, window: dom.window, IS_REACT_ACT_ENVIRONMENT: true });
  const root = createRoot(dom.window.document.getElementById("root")!);
  try {
    await act(async () => root.render(React.createElement(RemoveAccessConfirmation, {
      action: () => { actionCalls += 1; }, app: "Chat helper", retention: [], fields: [["package_id", "package-1"]], id: "remove-package",
      onCancel: () => { cancelCalls += 1; }, sentence: "Access will be removed.", submitLabel: "Remove access",
    })));
    await act(async () => dom.window.document.querySelector<HTMLButtonElement>('button[type="button"]')!.click());
    assert.equal(cancelCalls, 1);
    assert.equal(actionCalls, 0);
  } finally { await act(async () => root.unmount()); Object.assign(globalThis, previous); dom.window.close(); }
});

test("Remove this access starts closed: a plain button, no form", () => {
  const html = renderToStaticMarkup(
    React.createElement(RemoveThisAccess, {
      action: noAction,
      app: "Chat helper",
      retention: ["Chat helper states no limit for keeping your data."],
      grantId: "access-1",
      returnTo: "/apps/access-1",
      sentence: "Chat helper will no longer read Gmail.",
    })
  );
  assert.match(html, /<button[^>]*type="button"[^>]*>[\s\S]*?Remove this access[\s\S]*?<\/button>/);
  assert.doesNotMatch(html, /<form/);
});

test("a missing access message stays in the open confirmation", async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: "https://console.example/apps" });
  const previous = { document: globalThis.document, window: globalThis.window, FormData: globalThis.FormData };
  Object.assign(globalThis, { document: dom.window.document, window: dom.window, FormData: dom.window.FormData, IS_REACT_ACT_ENVIRONMENT: true });
  const root = createRoot(dom.window.document.getElementById("root")!);
  try {
    await act(async () => root.render(React.createElement(RemoveAccessConfirmation, {
      action: async () => ({ message: "That access was already removed." }), app: "Chat helper", retention: [], fields: [["package_id", "missing"]],
      id: "remove-package", onCancel: noAction, sentence: "Access will be removed.", submitLabel: "Remove access",
    })));
    await act(async () => dom.window.document.querySelector("form")!.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })));
    assert.equal(dom.window.document.querySelector('[role="alert"]')?.textContent, "That access was already removed.");
    assert.ok(dom.window.document.querySelector('[role="alertdialog"]'));
  } finally { await act(async () => root.unmount()); Object.assign(globalThis, previous); dom.window.close(); }
});
