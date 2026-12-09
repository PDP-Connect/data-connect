// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// biome-ignore-all lint/performance/useTopLevelRegex: hosted-page assertions keep their semantic patterns beside each assertion.

// Needs jsdom, so it lives in its own file and type-checks in test/tsconfig.dom.json
// (see the comment on `exclude` in tsconfig.json).
import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { renderHostedDocument, renderNewPasswordField } from "../server/hosted-ui.ts";

test("hosted-ui: a new-password box says what it takes before typing, and its Show control works once a script runs", () => {
  const html = renderHostedDocument({
    body: `<form>${renderNewPasswordField({ id: "pw", label: "New password", name: "newPassword" })}${renderNewPasswordField({ id: "pw2", label: "Again", name: "again" })}</form>`,
    providerName: "DataConnect",
    title: "DataConnect - New password",
  });
  // Without a script the box is still complete and the control that would do nothing is not shown.
  const bare = new JSDOM(html).window.document;
  const bareInput = bare.querySelector<HTMLInputElement>("input#pw");
  assert.ok(bareInput);
  assert.equal(bareInput.type, "password");
  assert.equal(bareInput.minLength, 15);
  assert.equal(bareInput.autocomplete, "new-password");
  assert.equal(bareInput.getAttribute("aria-describedby"), "pw-hint");
  assert.equal(bare.querySelector("#pw-hint")?.textContent, "At least 15 characters.");
  assert.equal(bare.querySelector<HTMLButtonElement>('button[data-show-password="pw"]')?.hidden, true);

  const page = new JSDOM(html, { runScripts: "dangerously" }).window.document;
  for (const id of ["pw", "pw2"]) {
    const input = page.querySelector<HTMLInputElement>(`input#${id}`);
    const show = page.querySelector<HTMLButtonElement>(`button[data-show-password="${id}"]`);
    assert.ok(input && show);
    assert.equal(show.hidden, false);
    input.value = "maple-orbit-canyon-velvet";
    show.click();
    assert.equal(
      input.type,
      "text",
      `${id} shows what was typed after one press, so a second box on the page did not bind the first twice`
    );
    assert.equal(input.value, "maple-orbit-canyon-velvet");
    assert.equal(show.textContent, "Hide");
    show.click();
    assert.equal(input.type, "password");
    assert.equal(show.getAttribute("aria-pressed"), "false");
  }
});
