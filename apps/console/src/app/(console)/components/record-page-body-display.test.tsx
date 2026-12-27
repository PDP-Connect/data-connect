// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { JSDOM } from "jsdom";
import { navTrail } from "./navigation-trail.ts";
import { RecordPage } from "./record-page.tsx";

Object.assign(globalThis, { React });

type Props = Partial<React.ComponentProps<typeof RecordPage>>;
function renderRecord(props: Props, inspect: (document: Document) => void) {
  const dom = new JSDOM(renderToStaticMarkup(
    <RecordPage title="Invented record" origin="Invented source · Jan 5, 2001"
      trail={navTrail("/data-sources", { label: "Invented record" })}
      technical="/invented-technical" foldFields={false} {...props} />,
  ));
  try {
    inspect(dom.window.document);
  } finally {
    dom.window.close();
  }
}

test("a named sender keeps the source and date beside the sender in the intro", () => {
  renderRecord({ sender: "Invented sender", body: "Invented body" }, document => {
    const bodyText = document.body.textContent ?? "";
    assert.ok(bodyText.includes("From Invented sender · Invented source · Jan 5, 2001"), bodyText);
    assert.ok(bodyText.indexOf("From Invented sender") < bodyText.indexOf("Invented body"));
  });
});

test("a record's own multiline body remains before its additional text groups", () => {
  const ownBody = "Own invented opening.\n\nSecond invented paragraph.";
  renderRecord({
    body: ownBody,
    text: <><p>First invented child text.</p><p>Second invented child text.</p></>,
  }, document => {
    const paragraphs = [...document.querySelectorAll("p")].map(p => p.textContent);
    assert.equal(paragraphs.filter(text => text === ownBody).length, 1);
    assert.ok(paragraphs.indexOf(ownBody) < paragraphs.indexOf("First invented child text."));
    assert.ok(paragraphs.indexOf("First invented child text.") < paragraphs.indexOf("Second invented child text."));
  });
});

test("a record's own formatted body keeps its declared Markdown presentation", () => {
  renderRecord({
    body: "An **important invented phrase**.\n\n- First invented item\n- Second invented item",
    bodyMarkdown: true,
  }, document => {
    const content = document.querySelector(".rr-g-record-text");
    assert.equal(content?.querySelector("strong")?.textContent, "important invented phrase");
    assert.deepEqual([...content!.querySelectorAll("li")].map(item => item.textContent), [
      "First invented item", "Second invented item",
    ]);
  });
});
