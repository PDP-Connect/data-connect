// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { JSDOM } from "jsdom";
import { ManualUploadForm } from "./manual-upload-form.tsx";
Object.assign(globalThis, { React });
const existingSources = [
  { connection_id: "account-1", display_name: "Personal archive", detail: "Personal" },
  { connection_id: "account-2", display_name: "Work archive", detail: "Work" },
];
const setup = { connector_id: "archive/export", display_name: "Archive", accepted_file_extensions: [".zip"], accepted_file_names: [], validation_expectations: [] };
test("a targeted import names its existing account and offers a separate import before upload", () => {
  const html = renderToStaticMarkup(React.createElement(ManualUploadForm, { existingSources, name: "Archive", setup, targetConnectionId: "account-2" }));
  const dom = new JSDOM(html);
  try {
    const form = dom.window.document.querySelector("form")!;
    assert.equal(form.querySelector<HTMLInputElement>('input[name="connection_id"]')?.value, "account-2");
    assert.match(form.textContent ?? "", /This file will be added to Work archive/);
    const escape = [...form.querySelectorAll("a")].find(link => /separate (?:data )?source/i.test(link.textContent ?? ""));
    assert.ok(escape);
    assert.equal(escape.getAttribute("href"), "/connect/manual-upload/archive%2Fexport");
    assert.ok(escape.compareDocumentPosition(form.querySelector('input[type="file"]')!) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING);
    const unnamed = renderToStaticMarkup(React.createElement(ManualUploadForm, { existingSources: [], name: "Archive", setup, targetConnectionId: "account-2" }));
    assert.match(unnamed, /This file will be added to the existing source you came from/);
    const fresh = renderToStaticMarkup(React.createElement(ManualUploadForm, { existingSources, name: "Archive", setup }));
    assert.doesNotMatch(fresh, /This file will be added/);
  } finally { dom.window.close(); }
});

test("a first file source has no destination choice or account name", () => {
  const html = renderToStaticMarkup(React.createElement(ManualUploadForm, { existingSources: [], name: "Archive", setup }));
  const dom = new JSDOM(html);
  try {
    const form = dom.window.document.querySelector("form");
    assert.ok(form);
    assert.equal(form.querySelector('input[name="source_target"]'), null);
    assert.equal(form.querySelector('input[name="display_name"]'), null);
    assert.ok(form.querySelector('input[type="file"]'));
  } finally {
    dom.window.close();
  }
});
