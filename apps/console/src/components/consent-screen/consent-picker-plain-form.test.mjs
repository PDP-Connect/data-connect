// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The picker as a browser without scripts has it: the server's markup, and what the browser would post from it.
// Allow is the only control that may send the confirmation the server requires.

import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";

const React = await import("react");
globalThis.React = React;
const { createElement } = React;
const { renderToString } = await import("react-dom/server");
const { ConsentScreen } = await import("./consent-screen-client.tsx");
const { buildConsentDemoModel } = await import("./consent-screen-demo.ts");
const { decisionFromFields, pickerSources, PICK_FORM_ID } = await import("./consent-form-decision.ts");

const done = async () => ({ ok: true, redirectUrl: "" });
const demo = buildConsentDemoModel("some");
const offered = { ...demo, sources: pickerSources(demo.sources) };

function served() {
  const html = renderToString(createElement(ConsentScreen, {
    acceptAction: done,
    allowFormAction: async () => {},
    denyFormAction: async () => {},
    model: demo,
    rejectAction: done,
  }));
  const { window } = new JSDOM(`<!doctype html><body>${html}</body>`);
  const form = window.document.getElementById(PICK_FORM_ID);
  const allow = window.document.querySelector('[data-approval-action="allow"]');
  return { allow, form, window };
}

/** The fields a press of `submitter` posts. */
function posted({ form, window }, submitter) {
  return new window.FormData(form, submitter);
}

test("without scripts, a press of Allow posts the length and the confirmation with the ticks", () => {
  const page = served();
  assert.equal(page.allow.form, page.form);
  assert.equal(page.allow.disabled, false);
  // What the person can do without scripts: tick boxes the server drew.
  const box = page.window.document.querySelector('input[name="stream"]');
  box.checked = true;
  const fields = posted(page, page.allow);
  assert.equal(fields.get("duration"), demo.grantExpiry.defaultId);
  assert.equal(fields.get("confirm_reviewed_decision"), "1");
  const read = decisionFromFields(offered, fields);
  assert.equal(read.ok, true, JSON.stringify(read));
  assert.equal(read.decision.confirmed, true);
});

test("without scripts, another length chosen in the list is the length posted", () => {
  const page = served();
  page.window.document.querySelector('input[name="stream"]').checked = true;
  const select = page.form.elements.namedItem("duration");
  assert.equal(select.tagName, "SELECT");
  select.value = "once";
  const read = decisionFromFields(offered, posted(page, page.allow));
  assert.equal(read.ok, true);
  assert.equal(read.decision.accessMode, "single_use");
  // A day picked by hand needs the page's scripts, so the served list does not offer it.
  assert.equal([...select.options].some(option => option.value === "custom"), false);
});

test("only the Allow button posts the confirmation", () => {
  const page = served();
  page.window.document.querySelector('input[name="stream"]').checked = true;
  assert.equal(new page.window.FormData(page.form).get("confirm_reviewed_decision"), null);
  // Enter in a field presses the form's first submit button that is not switched off, so the first one must be on and
  // must send nothing: it closes a dialog, and it is in none. The browser's own part is in consent-without-scripts.spec.ts.
  const first = [...page.form.elements].find(element => element.type === "submit");
  assert.notEqual(first, page.allow);
  assert.equal(first.disabled, false);
  assert.equal(first.getAttribute("formmethod"), "dialog");
  assert.equal(first.closest("dialog"), null);
  assert.equal(first.getAttribute("name"), null);
  assert.equal(page.window.document.querySelectorAll('input[name="confirm_reviewed_decision"]').length, 0);
});
